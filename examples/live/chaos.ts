/**
 * Chaos harness. Makes N live payments on Base Sepolia, kills the buyer or the
 * seller at a random moment in each, recovers, and then checks every ledger
 * outcome against the chain.
 *
 *   npm run chaos                            30 payments
 *   npm run chaos -- --n 50                  50 payments
 *   npm run chaos -- --n 30 --max-delay 2000 kill up to 2000 ms after intent (default 1500)
 *
 * TEST WALLETS ONLY. Each payment is 0.01 test USDC from the wallet in .env to
 * PAY_TO. Every run writes a new ledger file, chaos-<time>.ledger.jsonl. The
 * buyer holds that wallet's key itself and does not use the separate signer.
 *
 * What it does:
 *
 *   1. For each payment, starts the seller if it is not running, then starts a
 *      buyer process that makes one payment and exits.
 *   2. The buyer says when its intent to pay is on disk. A random delay later,
 *      the buyer or the seller (chosen at random) is killed outright. A payment
 *      that had already finished by then is left alone and counts as a control.
 *   3. When all N are done, the seller is stopped and this process recovers
 *      from the ledger file alone, as a restarted buyer would.
 *   4. Reads the chain: each payment's nonce, and every transfer out of the
 *      buyer since the run began. The verdicts come from that, not the ledger.
 *
 * The words in the report:
 *
 *   lost       the chain shows the money moved; the ledger says it did not
 *   phantom    the ledger says completed; the chain shows no transfer
 *   duplicate  a transfer out of the buyer beyond one per paid payment
 *   unresolved recovery did not reach a final state in the time allowed
 */
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomInt, randomUUID } from 'node:crypto';
import { existsSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, parseAbi, parseAbiItem } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, paidNotDelivered, signPolicy, TERMINAL } from '@withanchor/core';
import { chainReaderFor, networkNamed, nonceFor, X402Adapter } from '@withanchor/x402';

// Base Sepolia. The harness refuses any other chain, and this is not a setting.
const TESTNET = networkNamed('base-sepolia');
const NETWORK = TESTNET.id;
const CHAIN_ID = TESTNET.chainId;
const USDC = TESTNET.token.address; // test USDC
const AMOUNT = '10000'; // 0.01 USDC

const key = process.env.EVM_PRIVATE_KEY as `0x${string}` | undefined;
const payTo = process.env.PAY_TO as `0x${string}` | undefined;
if (!key || !payTo) throw new Error('Set EVM_PRIVATE_KEY (a TEST wallet only) and PAY_TO in .env');
const rpcUrl = process.env.RPC_URL ?? TESTNET.rpcUrl;
const port = Number(process.env.SELLER_PORT ?? 4021);
const resource = `http://localhost:${port}/report`;
const buyer = privateKeyToAccount(key);

const newAdapter = () =>
  new X402Adapter({
    signer: buyer,
    chain: chainReaderFor(TESTNET, rpcUrl),
    network: NETWORK,
    asset: USDC,
    onDelivered: async (_reference, response) => void (await response.text()),
  });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const onLines = (stream: NodeJS.ReadableStream, handle: (line: string) => void) => {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      handle(buffer.slice(0, end).trimEnd());
      buffer = buffer.slice(end + 1);
    }
  });
};

// ---------------------------------------------------------------------------
// The buyer process: one payment, no recovery, then exit.
// ---------------------------------------------------------------------------
async function onePayment(): Promise<never> {
  const ledger = new Ledger(process.env.CHAOS_LEDGER!, TESTNET);
  const developer = generateKeyPairSync('ed25519');
  const engine = new Engine({
    ledger,
    provider: newAdapter(),
    developerPublicKey: developer.publicKey,
    submitTimeoutMs: 60_000,
    // The engine's test hook, used here only as a signal: it is called once the
    // intent is on disk and before the seller is contacted. The harness times
    // its kill from this line.
    testCrashAfterIntent: (payment) => void writeSync(1, `intent ${payment.id}\n`),
  });
  const policy = signPolicy(
    {
      id: 'pol_chaos',
      version: 1,
      agentId: 'chaos-agent',
      asset: 'USDC',
      maxPerPayment: AMOUNT,
      maxTotal: process.env.CHAOS_BUDGET!,
      allowedDestinations: [payTo!],
      notBefore: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    developer.privateKey,
  );
  const result = await engine.pay(
    { idempotencyKey: randomUUID(), agentId: 'chaos-agent', destination: payTo!, amount: AMOUNT, asset: 'USDC', resource },
    policy,
  );
  writeSync(1, `result ${result.payment.state}\n`);
  ledger.close();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// The harness.
// ---------------------------------------------------------------------------
interface Run {
  n: number;
  victim: 'buyer' | 'seller';
  delayMs: number;
  paymentId?: string;
  killed: boolean;
  /** What the seller was doing with the facilitator when the kill landed. */
  where: string;
  /** What the facilitator answered to the settle call, as far as the seller's log shows. */
  settle: string;
  /** The payment's state when the buyer process exited by itself, if it did. */
  buyerSaw?: string;
}

async function harness() {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const at = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
    return at < 0 ? undefined : args[at]!.includes('=') ? args[at]!.split('=')[1] : args[at + 1];
  };
  const count = Number(option('--n') ?? 30);
  const maxDelayMs = Number(option('--max-delay') ?? 1500);
  if (!Number.isInteger(count) || count < 1) throw new Error(`--n must be a whole number of payments, got ${option('--n')}`);
  if (!Number.isInteger(maxDelayMs) || maxDelayMs < 0) throw new Error(`--max-delay must be a whole number of milliseconds, got ${option('--max-delay')}`);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const ledgerPath = process.env.CHAOS_LEDGER ?? `chaos-${stamp}.ledger.jsonl`;
  if (existsSync(ledgerPath)) throw new Error(`${ledgerPath} already exists; the harness wants a fresh ledger`);

  const client = createPublicClient({ transport: http(rpcUrl) });
  const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
  const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
  const usedEvent = parseAbiItem('event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)');
  const rpc = async <T>(call: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error) {
        if (attempt === 4) throw error;
        await sleep(attempt * 1500);
      }
    }
  };
  const balance = (owner: `0x${string}`) => rpc(() => client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [owner] }));

  if ((await rpc(() => client.getChainId())) !== CHAIN_ID) throw new Error(`${rpcUrl} is not Base Sepolia; this harness runs on the test network only`);
  const before = { buyer: await balance(buyer.address), recipient: await balance(payTo!), block: await rpc(() => client.getBlockNumber()) };
  if (before.buyer < BigInt(count) * BigInt(AMOUNT)) {
    throw new Error(`the buyer holds ${before.buyer} units of test USDC; ${count} payments need ${BigInt(count) * BigInt(AMOUNT)}`);
  }

  console.log(`chaos: ${count} payments of 0.01 test USDC, one kill each, up to ${maxDelayMs} ms after intent`);
  console.log(`buyer ${buyer.address}  recipient ${payTo}  ledger ${ledgerPath}`);
  console.log(`started ${new Date().toISOString()} at block ${before.block}\n`);

  // ---- The seller, and a running note of what it is doing with the facilitator.
  type Phase = 0 | 1 | 2; // not started, in flight, answered
  const seen = { verify: 0 as Phase, settle: 0 as Phase, inFlight: 0, lastEventAt: 0, settleAnswer: '' };
  const oddAnswers: string[] = [];
  let currentRun = 0;
  let seller: ReturnType<typeof startSellerProcess> | undefined;
  let sellerAlive = false;

  function startSellerProcess() {
    const { EVM_PRIVATE_KEY: _notForTheSeller, ...env } = process.env;
    return spawn(process.execPath, ['examples/live/seller.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function noteFacilitator(line: string) {
    const match = /^facilitator: \S+ (verify|settle) (start|->|error)(.*)$/.exec(line);
    if (!match) return;
    const [, call, what, rest] = match as unknown as [string, 'verify' | 'settle', string, string];
    seen.lastEventAt = Date.now();
    if (what === 'start') {
      seen[call] = 1;
      seen.inFlight += 1;
      return;
    }
    seen[call] = 2;
    seen.inFlight = Math.max(0, seen.inFlight - 1);
    if (what === 'error') {
      if (call === 'settle') seen.settleAnswer = `call failed:${rest.replace(/^ error/, '')}`;
      oddAnswers.push(`run ${currentRun}: ${line}`);
      return;
    }
    const answer = /^ (\d+) in \d+ ms (.*)$/.exec(rest);
    const status = answer?.[1] ?? '?';
    let body: { isValid?: boolean; invalidReason?: unknown; success?: boolean; transaction?: string; errorReason?: unknown } = {};
    try {
      body = JSON.parse(answer?.[2] ?? '');
    } catch {
      // not JSON; reported below as it came
    }
    if (call === 'verify') {
      if (status !== '200' || body.isValid !== true) {
        seen.settleAnswer = `verify refused: ${String(body.invalidReason ?? `HTTP ${status}`)}`;
        oddAnswers.push(`run ${currentRun}: ${line}`);
      }
      return;
    }
    if (status === '200' && body.success === true && body.transaction) seen.settleAnswer = 'settled';
    else {
      seen.settleAnswer = `HTTP ${status}, not settled: ${String(body.errorReason ?? 'see below')}`;
      oddAnswers.push(`run ${currentRun}: ${line}`);
    }
  }

  async function startSeller() {
    const child = startSellerProcess();
    seller = child;
    await new Promise<void>((resolve, reject) => {
      const giveUp = setTimeout(() => reject(new Error('the seller did not start within 30 s')), 30_000);
      child.on('exit', (code) => {
        sellerAlive = false;
        clearTimeout(giveUp);
        reject(new Error(`the seller exited before it was ready (code ${code}); is port ${port} in use?`));
      });
      onLines(child.stderr, (line) => line && console.error(`[seller] ${line}`));
      onLines(child.stdout, (line) => {
        noteFacilitator(line);
        if (line.startsWith('seller:')) {
          sellerAlive = true;
          clearTimeout(giveUp);
          resolve();
        }
      });
    });
  }

  const stopSeller = async () => {
    if (!seller || !sellerAlive) return;
    const gone = new Promise((resolve) => seller!.once('exit', resolve));
    seller.kill('SIGKILL');
    await gone;
    sellerAlive = false;
  };

  const whereNow = () =>
    seen.verify === 0 ? 'before verify' : seen.verify === 1 ? 'during verify' : seen.settle === 0 ? 'before settle' : seen.settle === 1 ? 'during settle' : 'after settle';
  const settleSoFar = () => seen.settleAnswer || (seen.settle === 1 ? 'no answer seen' : 'not asked');

  // ---- One payment with one kill.
  async function runOne(n: number): Promise<Run> {
    if (!sellerAlive) await startSeller();
    currentRun = n;
    Object.assign(seen, { verify: 0, settle: 0, inFlight: 0, lastEventAt: 0, settleAnswer: '' });
    const run: Run = { n, victim: randomInt(2) === 0 ? 'buyer' : 'seller', delayMs: randomInt(maxDelayMs + 1), killed: false, where: 'not killed: already finished', settle: '' };

    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--one-payment'], {
      env: { ...process.env, CHAOS_LEDGER: ledgerPath, CHAOS_BUDGET: String(BigInt(count) * BigInt(AMOUNT)) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let exited = false;
    let killAt = 0;
    let timer: NodeJS.Timeout | undefined;
    let lastError = '';
    onLines(child.stderr, (line) => line && (lastError = line));
    await new Promise<void>((resolve) => {
      const safety = setTimeout(() => child.kill('SIGKILL'), 90_000);
      onLines(child.stdout, (line) => {
        if (line.startsWith('result ')) run.buyerSaw = line.slice(7);
        if (!line.startsWith('intent ')) return;
        run.paymentId = line.slice(7).trim();
        timer = setTimeout(() => {
          if (exited) return;
          run.killed = true;
          run.where = whereNow();
          killAt = Date.now();
          (run.victim === 'buyer' ? child : seller!).kill('SIGKILL');
        }, run.delayMs);
      });
      child.on('exit', () => {
        exited = true;
        clearTimeout(timer);
        clearTimeout(safety);
        resolve();
      });
    });
    if (!run.paymentId) run.where = `no payment: ${lastError || 'the buyer exited before recording an intent'}`;

    if (run.killed && run.victim === 'seller') {
      while (sellerAlive) await sleep(20);
    } else if (run.killed) {
      // The buyer is gone. Let the seller finish whatever it had in hand, so
      // that the next payment starts against an idle seller.
      const limit = Date.now() + 20_000;
      const idle = () => seen.inFlight === 0 && Date.now() - killAt > 2000 && Date.now() - seen.lastEventAt > 1500;
      while (!idle() && Date.now() < limit) await sleep(50);
      if (!idle()) await stopSeller();
    }
    run.settle = settleSoFar();
    const label = run.killed ? `kill ${run.victim} at ${String(run.delayMs).padStart(4)} ms (${run.where})` : `no kill: finished before ${run.delayMs} ms`;
    console.log(`#${String(n).padStart(2, '0')} ${label.padEnd(46)} facilitator: ${run.settle}${run.buyerSaw ? `   buyer saw: ${run.buyerSaw}` : ''}`);
    return run;
  }

  const runs: Run[] = [];
  try {
    for (let n = 1; n <= count; n++) runs.push(await runOne(n));
  } finally {
    await stopSeller();
  }

  // ---- Recover, as a restarted buyer would: from the ledger file and the chain.
  console.log(`\nall payments made by ${new Date().toISOString()}; seller stopped; recovering from ${ledgerPath}`);
  const ledger = new Ledger(ledgerPath, TESTNET);
  const engine = new Engine({ ledger, provider: newAdapter(), developerPublicKey: generateKeyPairSync('ed25519').publicKey });
  const open = () => ledger.all().filter((p) => !TERMINAL.has(p.state)).length;
  for (const giveUp = Date.now() + 6 * 60_000; open() > 0 && Date.now() < giveUp; ) {
    await engine.recover();
    console.log(`  ${new Date().toISOString()} still open: ${open()}`);
    if (open() > 0) await sleep(10_000);
  }
  await engine.recover(); // looks up the transaction hash of anything completed in the last pass
  const payments = new Map(ledger.all().map((p) => [p.id, p]));
  ledger.close();

  // ---- Read the chain.
  const chain = chainReaderFor(TESTNET, rpcUrl);
  const head = await rpc(() => client.getBlockNumber());
  const transfers: { tx: string; to: string; value: bigint }[] = [];
  const usedIn = new Map<string, string[]>(); // nonce -> transactions that used it
  for (let from = before.block; from <= head; from += 200n) {
    const to = from + 199n > head ? head : from + 199n;
    const [moved, used] = await Promise.all([
      rpc(() => client.getLogs({ address: USDC, event: transferEvent, args: { from: buyer.address }, fromBlock: from, toBlock: to })),
      rpc(() => client.getLogs({ address: USDC, event: usedEvent, args: { authorizer: buyer.address }, fromBlock: from, toBlock: to })),
    ]);
    for (const log of moved) transfers.push({ tx: log.transactionHash, to: log.args.to!, value: log.args.value! });
    for (const log of used) usedIn.set(log.args.nonce!.toLowerCase(), [...(usedIn.get(log.args.nonce!.toLowerCase()) ?? []), log.transactionHash]);
  }
  const after = { buyer: await balance(buyer.address), recipient: await balance(payTo!) };

  const tally = { completed: 0, failed: 0, paidNotDelivered: 0, lost: 0, phantom: 0, unresolved: 0, noPayment: 0, hashMatches: 0, paidOnChain: 0 };
  const rows: string[] = [];
  const byWhere = new Map<string, { completed: number; failed: number; other: number }>();
  for (const run of runs) {
    const payment = run.paymentId ? payments.get(run.paymentId) : undefined;
    const kill = run.killed ? `${run.victim} at ${run.delayMs} ms` : 'none';
    if (!payment) {
      tally.noPayment += 1;
      rows.push(`| ${run.n} | ${kill} | ${run.where} | ${run.settle} | - | - | - | no payment |`);
      continue;
    }
    const nonce = nonceFor(payment.id).toLowerCase();
    const moved = await rpc(() => chain.authorizationUsed(USDC, buyer.address, nonce as `0x${string}`));
    const txs = usedIn.get(nonce) ?? [];
    if (moved) tally.paidOnChain += 1;
    let verdict = 'ok';
    if (!TERMINAL.has(payment.state)) {
      verdict = 'UNRESOLVED';
      tally.unresolved += 1;
    } else if (moved && payment.state !== 'completed') {
      verdict = 'LOST';
      tally.lost += 1;
    } else if (!moved && payment.state === 'completed') {
      verdict = 'PHANTOM';
      tally.phantom += 1;
    } else if (moved && txs.length !== 1) {
      verdict = `ok, but ${txs.length} use events found in the scanned blocks`;
    }
    if (run.settle === 'settled' && !moved) verdict += '; facilitator said settled, chain shows nothing';
    if (payment.state === 'completed') tally.completed += 1;
    else if (TERMINAL.has(payment.state)) tally.failed += 1;
    if (paidNotDelivered(payment)) tally.paidNotDelivered += 1;
    if (payment.verifiedRef && txs.length === 1 && payment.verifiedRef.toLowerCase() === txs[0]!.toLowerCase()) tally.hashMatches += 1;
    const group = byWhere.get(run.where) ?? { completed: 0, failed: 0, other: 0 };
    group[payment.state === 'completed' ? 'completed' : payment.state === 'failed' ? 'failed' : 'other'] += 1;
    byWhere.set(run.where, group);
    const onChain = moved ? `paid ${txs[0] ? `${txs[0].slice(0, 10)}…` : '(hash not found)'}` : 'nothing';
    rows.push(`| ${run.n} | ${kill} | ${run.where} | ${run.settle} | ${payment.state} | ${payment.delivered ? 'yes' : 'no'} | ${onChain} | ${verdict} |`);
  }
  const wrongTransfers = transfers.filter((t) => t.to.toLowerCase() !== payTo!.toLowerCase() || t.value !== BigInt(AMOUNT)).length;
  const duplicates = transfers.length - tally.paidOnChain;
  const spent = before.buyer - after.buyer;

  console.log(`\n## Chaos run, ${count} payments, finished ${new Date().toISOString()}\n`);
  console.log('| # | Killed | Kill landed | Facilitator on settle | Ledger | Delivered | Chain | Verdict |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const row of rows) console.log(row);

  console.log('\n| Where the kill landed | Runs | Completed | Failed | Other |');
  console.log('|---|---|---|---|---|');
  for (const [where, g] of [...byWhere].sort()) console.log(`| ${where} | ${g.completed + g.failed + g.other} | ${g.completed} | ${g.failed} | ${g.other} |`);

  console.log('\n| | |');
  console.log('|---|---|');
  console.log(`| Payments | ${count} |`);
  console.log(`| Killed: buyer / seller / not killed | ${runs.filter((r) => r.killed && r.victim === 'buyer').length} / ${runs.filter((r) => r.killed && r.victim === 'seller').length} / ${runs.filter((r) => !r.killed).length} |`);
  console.log(`| Completed | ${tally.completed} |`);
  console.log(`| Failed | ${tally.failed} |`);
  console.log(`| Paid, not delivered | ${tally.paidNotDelivered} |`);
  console.log(`| Duplicates (transfers beyond one per paid payment) | ${duplicates} |`);
  console.log(`| Lost (paid on chain, not completed in the ledger) | ${tally.lost} |`);
  console.log(`| Phantom (completed in the ledger, nothing on chain) | ${tally.phantom} |`);
  console.log(`| Unresolved | ${tally.unresolved} |`);
  if (tally.noPayment) console.log(`| Runs in which no payment was recorded | ${tally.noPayment} |`);
  console.log(`| Transfers out of the buyer on chain | ${transfers.length} (blocks ${before.block} to ${head}) |`);
  console.log(`| Transfers to another address or of another amount | ${wrongTransfers} |`);
  console.log(`| Completed payments whose recorded hash matches the chain | ${tally.hashMatches} of ${tally.completed} |`);
  console.log(`| Buyer balance | ${before.buyer} -> ${after.buyer} units (spent ${spent}; ${tally.completed} completed x ${AMOUNT} = ${BigInt(tally.completed) * BigInt(AMOUNT)}) |`);
  console.log(`| Recipient balance | ${before.recipient} -> ${after.recipient} units |`);

  if (oddAnswers.length) {
    console.log('\nFacilitator answers that were not a plain success, in full:\n');
    for (const line of oddAnswers) console.log(`    ${line}`);
  }
  const clean = duplicates === 0 && tally.lost === 0 && tally.phantom === 0 && tally.unresolved === 0 && wrongTransfers === 0 && spent === BigInt(tally.completed) * BigInt(AMOUNT);
  console.log(`\n${clean ? 'CLEAN: every ledger outcome matches the chain.' : 'MISMATCH: see the table above.'}`);
  process.exit(clean ? 0 : 1);
}

await (process.argv.includes('--one-payment') ? onePayment() : harness());
