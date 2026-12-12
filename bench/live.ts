/**
 * The double-payment benchmark, live: Anchor's payer and the naive payer on
 * Base Sepolia, against the local seller settling through the real test
 * facilitator, with real process kills. TEST NETWORK AND TEST WALLETS ONLY.
 *
 *   npm run bench:live                       30 payments for each payer
 *   npm run bench:live -- --payments 5       fewer
 *   npm run bench:live -- --seed 7           another order of faults
 *   npm run bench:live -- --out <folder>     write the two results files somewhere else
 *
 * Each payment is 0.01 test USDC from the wallet in .env to PAY_TO. The
 * naive payer pays some of them twice: that is what is being measured, and
 * it is why this must never be pointed at a network with real funds. It
 * cannot be: both payers know Base Sepolia only, and this file refuses to
 * start beside a wallet for real funds.
 *
 * What it does:
 *
 *   1. For each payer in turn, Anchor's first, makes the payments one at a
 *      time. The seller (examples/live/seller.ts) is a process of its own.
 *   2. Each payment meets one fault from the seeded schedule, the same for
 *      both payers. The payer is killed where it says it is waiting, or the
 *      moment the seller starts the facilitator's settle call. For "seller
 *      dies after settlement" the seller is run so that it stops once the
 *      settle call has been answered, and is killed there.
 *   3. A payer that died is started again for the same payment.
 *   4. Before the naive payer begins, Anchor's ledger is recovered until
 *      nothing is open. Then Anchor's payer is asked again, for the same
 *      intent, for every payment it did not say it completed, with no fault,
 *      and the ledger is recovered again: up to ASKS asks for a payment in
 *      all, as the local benchmark does. The engine makes a new payment only
 *      where the last one was proven failed.
 *   5. Reads the chain: every transfer out of the buyer since the run began,
 *      and every nonce it used. The counts come from that (see live-count.ts),
 *      and the page from live-page.ts.
 *
 * Standard output is the full record, with addresses and transaction
 * hashes: keep it out of the repository. The two results files hold counts
 * only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, parseAbi, parseAbiItem } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Ledger, TERMINAL, type Payment } from '@withanchor/core';
import { networkNamed, nonceFor } from '@withanchor/x402';
import { cost, KILLS, pauseFor, totalsOf, type Entry, type FaultCost, type Payer, type Totals } from './benchmark.ts';
import { anchorOnChain, naiveOnChain, type ChainTransfer, type ChainUse } from './live-count.ts';
import { renderLive, type LiveResults } from './live-page.ts';
import { LIVE_FAULTS, schedule, type Fault } from './schedule.ts';
import { runLife, runPayment, type LifeSpec, type Outcome, type Target } from './supervisor.ts';

// Base Sepolia. Neither the network nor the price is a setting.
const TESTNET = networkNamed('base-sepolia');
const USDC = TESTNET.token.address;
const AMOUNT = '10000'; // 0.01 test USDC: what examples/live/seller.ts charges for /report
const ANCHOR = fileURLToPath(new URL('./anchor.ts', import.meta.url));
const NAIVE = fileURLToPath(new URL('./naive.ts', import.meta.url));
const SELLER = fileURLToPath(new URL('../examples/live/seller.ts', import.meta.url));
const NAMES: Record<Payer, string> = { anchor: 'Anchor', naive: 'Naive payer' };
/** How often Anchor's payer is asked for one intended payment at most: once, and again after each recovery. As in the local benchmark. */
const ASKS = 3;

if (process.env.EVM_PRIVATE_KEY_MAINNET !== undefined) throw new Error('the benchmark does not run beside a wallet for real funds');
if (process.env.ANCHOR_NETWORK !== undefined && process.env.ANCHOR_NETWORK !== TESTNET.name) throw new Error(`the benchmark runs on ${TESTNET.name} only`);
const key = process.env.EVM_PRIVATE_KEY as `0x${string}` | undefined;
const payTo = process.env.PAY_TO as `0x${string}` | undefined;
if (!key || !payTo) throw new Error('Set EVM_PRIVATE_KEY (a TEST wallet only) and PAY_TO in .env');
const rpcUrl = process.env.RPC_URL ?? TESTNET.rpcUrl;
const port = Number(process.env.SELLER_PORT ?? 4021);
const resource = `http://localhost:${port}/report`;
const buyer = privateKeyToAccount(key).address;

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  return at < 0 ? undefined : args[at]!.includes('=') ? args[at]!.slice(name.length + 1) : args[at + 1];
};
const seed = option('--seed') ?? '1';
const count = Number(option('--payments') ?? 30);
if (!Number.isInteger(count) || count < 1) throw new Error(`--payments must be a whole number above zero, got ${option('--payments')}`);
const out = option('--out') ?? fileURLToPath(new URL('.', import.meta.url));
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const ledgerPath = `bench-live-${stamp}.ledger.jsonl`;
if (existsSync(ledgerPath)) throw new Error(`${ledgerPath} already exists; the benchmark wants a fresh ledger`);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const client = createPublicClient({ transport: http(rpcUrl) });
const rpc = async <T>(call: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      // A network that has dropped is waited for, for about ten minutes, before the run is given up.
      if (attempt === 60) throw error;
      if (attempt === 3) console.log('  (the RPC endpoint is not answering; waiting for it)');
      await sleep(Math.min(attempt * 1500, 10_000));
    }
  }
};
const facilitatorUrl = process.env.FACILITATOR_URL ?? 'https://x402.org/facilitator';
/**
 * Wait until the facilitator and the RPC endpoint both answer. A payment is
 * not started into a network that is down: its fault would not be the one
 * the schedule gave it.
 */
const online = async (): Promise<void> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const answer = await fetch(`${facilitatorUrl}/supported`, { signal: AbortSignal.timeout(10_000) });
      await answer.arrayBuffer();
      if (!answer.ok) throw new Error(`the facilitator answered HTTP ${answer.status}`);
      await client.getBlockNumber();
      return;
    } catch (error) {
      if (attempt === 60) throw new Error(`the network did not come back: ${error instanceof Error ? error.message : String(error)}`);
      if (attempt === 1) console.log('  (the facilitator or the RPC endpoint is not answering; waiting before the next payment)');
      await sleep(10_000);
    }
  }
};
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const balance = (owner: `0x${string}`) => rpc(() => client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [owner] }));
/** A block the chain has moved ten blocks past whatever was its head when this was asked. Ten blocks is about two seconds. */
const settledHead = async (): Promise<bigint> => {
  const from = await rpc(() => client.getBlockNumber());
  for (;;) {
    await sleep(1000);
    const now = await rpc(() => client.getBlockNumber());
    if (now >= from + 10n) return now;
  }
};

if ((await rpc(() => client.getChainId())) !== TESTNET.chainId) throw new Error('the RPC endpoint is not Base Sepolia; this benchmark runs on the test network only');
const before = { buyer: await balance(buyer), recipient: await balance(payTo) };
// Enough for every payment of both payers, with the naive payer paying each one three times over.
const needed = BigInt(count) * BigInt(AMOUNT) * 4n;
if (before.buyer < needed) throw new Error(`the buyer holds ${before.buyer} units of test USDC; this run wants ${needed} in hand`);

const faults = schedule(seed, count, LIVE_FAULTS);
console.log(`live benchmark: ${count} payments of 0.01 test USDC for each payer, seed ${seed}`);
console.log(`buyer ${buyer}  recipient ${payTo}  ledger ${ledgerPath}`);
console.log(`started ${new Date().toISOString()}\n`);

// ---------------------------------------------------------------------------
// The seller, and what it is doing with the facilitator.
// ---------------------------------------------------------------------------
const target: Target = {};
const seen = { inFlight: 0, lastEventAt: 0, settleStarts: 0, settled: 0, notSettled: 0 };
/** What the seller heard from the facilitator that was not a plain success: no answer at all, or an answer that was a failure. */
const oddAnswers: { payer: Payer; answered: boolean; line: string }[] = [];
let seller: ChildProcess | undefined;
let sellerAlive = false;
let sellerHolds = false;
/** Armed for one payment: kill the payer the moment the seller starts the settle call. */
let killPayerAtSettle = false;
let sellerKilledAtHold = false;
let current = '';
let paying: Payer = 'anchor';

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

function note(line: string): void {
  if (line.startsWith('seller: holding after settle')) {
    sellerKilledAtHold = true;
    seen.inFlight = 0;
    seen.lastEventAt = Date.now();
    seller?.kill('SIGKILL');
    return;
  }
  const match = /^facilitator: \S+ (verify|settle) (start|->|error)(.*)$/.exec(line);
  if (!match) return;
  const [, call, what, rest] = match as unknown as [string, 'verify' | 'settle', string, string];
  seen.lastEventAt = Date.now();
  if (what === 'start') {
    seen.inFlight += 1;
    if (call === 'settle') {
      seen.settleStarts += 1;
      if (killPayerAtSettle) {
        killPayerAtSettle = false;
        target.payer?.kill('SIGKILL');
      }
    }
    return;
  }
  seen.inFlight = Math.max(0, seen.inFlight - 1);
  let body: { isValid?: boolean; success?: boolean; transaction?: string } = {};
  try {
    body = JSON.parse(/^ \d+ in \d+ ms (.*)$/.exec(rest)?.[1] ?? '');
  } catch {
    // not JSON; kept below as it came
  }
  const fine = what === '->' && (call === 'verify' ? body.isValid === true : body.success === true && Boolean(body.transaction));
  if (call === 'settle') seen[fine ? 'settled' : 'notSettled'] += 1;
  if (!fine) oddAnswers.push({ payer: paying, answered: what === '->', line: `${current}: ${line}` });
}

async function startSeller(hold: boolean): Promise<void> {
  // The seller is never given the buyer's key.
  const { EVM_PRIVATE_KEY: _notForTheSeller, SELLER_HOLD_AFTER_SETTLE: _unset, ...env } = process.env;
  const child = spawn(process.execPath, [SELLER], { env: hold ? { ...env, SELLER_HOLD_AFTER_SETTLE: '1' } : env, stdio: ['ignore', 'pipe', 'pipe'] });
  seller = child;
  sellerHolds = hold;
  await new Promise<void>((resolve, reject) => {
    const giveUp = setTimeout(() => reject(new Error('the seller did not start within 30 s')), 30_000);
    child.on('exit', (code) => {
      if (seller === child) sellerAlive = false;
      clearTimeout(giveUp);
      reject(new Error(`the seller exited before it was ready (code ${code}); is port ${port} in use?`));
    });
    onLines(child.stderr!, (line) => line && console.error(`[seller] ${line}`));
    onLines(child.stdout!, (line) => {
      note(line);
      if (line.startsWith('seller:') && !line.startsWith('seller: holding')) {
        sellerAlive = true;
        clearTimeout(giveUp);
        resolve();
      }
    });
  });
}

async function stopSeller(): Promise<void> {
  const child = seller;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
  sellerAlive = false;
}

/**
 * A seller that has just started can take a long time over its first answer:
 * it asks the facilitator what it supports before it can name a price. That
 * wait is taken here, with a request that pays nothing, so that it does not
 * fall inside a payment.
 */
async function warmSeller(): Promise<void> {
  const began = Date.now();
  for (;;) {
    try {
      const answer = await fetch(resource, { signal: AbortSignal.timeout(30_000) });
      await answer.arrayBuffer();
      if (answer.status === 402) break;
      throw new Error(`HTTP ${answer.status}`);
    } catch (error) {
      if (Date.now() - began > 120_000) throw new Error(`the seller did not ask for payment within 120 s of starting: ${error instanceof Error ? error.message : String(error)}`);
      await sleep(1000);
    }
  }
  if (Date.now() - began > 5000) console.log(`  (a new seller took ${Math.round((Date.now() - began) / 1000)} s over its first answer)`);
}

/** A seller of the kind the next payment needs: one that answers, or one that stops after settling. */
async function needSeller(hold: boolean): Promise<void> {
  if (sellerAlive && sellerHolds === hold) return;
  await stopSeller();
  await startSeller(hold);
  await warmSeller();
}

/** Wait until the seller has nothing in hand with the facilitator, or is dead. */
async function sellerIdle(): Promise<void> {
  const limit = Date.now() + 60_000;
  const idle = () => !sellerAlive || (seen.inFlight === 0 && Date.now() - seen.lastEventAt > 1500);
  while (!idle() && Date.now() < limit) await sleep(50);
}

// ---------------------------------------------------------------------------
// The payments.
// ---------------------------------------------------------------------------
interface Made {
  fault: Fault;
  outcome: Outcome;
  /** Whether the fault took effect as it was meant to. */
  landed: boolean;
  settled: number;
  notSettled: number;
}

const keyOf = (index: number) => `bench-live-${stamp}-${index}`;
const budget = String(BigInt(count) * BigInt(AMOUNT));
const env = { BENCH_HTTP_TIMEOUT_MS: '30000' };

/** One life of the payer for payment `index`. With no `life` it is an ask made later, on which no fault is placed. */
function spec(payer: Payer, index: number, life?: number): LifeSpec {
  const pause = life === undefined ? undefined : pauseFor(payer, faults[index]!, life);
  const stop = pause === undefined ? [] : ['--pause-at', pause];
  return payer === 'naive'
    ? { script: NAIVE, args: ['--url', resource, ...stop], env }
    : { script: ANCHOR, args: ['--ledger', ledgerPath, '--url', resource, '--pay-to', payTo!, '--amount', AMOUNT, '--intent', keyOf(index), '--budget', budget, ...stop], env, ledger: { path: ledgerPath, network: TESTNET } };
}

async function runPayer(payer: Payer): Promise<{ made: Made[]; boundaries: bigint[] }> {
  const made: Made[] = [];
  const boundaries = [await settledHead()];
  console.log(`${NAMES[payer]}: begins after block ${boundaries[0]}`);
  for (let index = 0; index < faults.length; index += 1) {
    const fault = faults[index]!;
    current = `${payer} #${index + 1}`;
    paying = payer;
    await needSeller(fault === 'seller-dies-after-settlement');
    await online();
    Object.assign(seen, { inFlight: 0, lastEventAt: 0, settleStarts: 0, settled: 0, notSettled: 0 });
    killPayerAtSettle = fault === 'kill-after-send' || fault === 'restart-during-recovery';
    sellerKilledAtHold = false;

    let outcome: Outcome;
    try {
      outcome = await runPayment(target, (life) => spec(payer, index, life));
    } catch (error) {
      outcome = { lives: [], result: `no result: ${error instanceof Error ? error.message : String(error)}` };
    }
    await sellerIdle();
    if (sellerKilledAtHold) await stopSeller();
    boundaries.push(await settledHead());

    const kills = outcome.lives.filter((life) => life.killed).length;
    const landed = outcome.lives.length > 0 && kills === KILLS[fault] && !killPayerAtSettle && (fault !== 'seller-dies-after-settlement' || sellerKilledAtHold);
    killPayerAtSettle = false;
    made.push({ fault, outcome, landed, settled: seen.settled, notSettled: seen.notSettled });
    console.log(
      `${current.padEnd(11)} ${fault.padEnd(29)} lives ${outcome.lives.length}, killed ${kills}${landed ? '' : '  FAULT DID NOT LAND'}` +
        `   seller: ${seen.settled} settled${seen.notSettled ? `, ${seen.notSettled} not` : ''}   payer: ${outcome.result}   window closed at block ${boundaries.at(-1)}`,
    );
  }
  return { made, boundaries };
}

/**
 * Anchor recovers, as a restarted payer would: from its ledger file and the
 * chain, until nothing in it is open. That takes as long as its last
 * authorisation takes to be used or to expire.
 */
async function recoverAnchor(): Promise<void> {
  for (const giveUp = Date.now() + 8 * 60_000; ; ) {
    const life = await runLife(target, { script: ANCHOR, args: ['--ledger', ledgerPath, '--recover'], env, ledger: { path: ledgerPath, network: TESTNET } });
    const said = life.lines.filter((line) => line.startsWith('result ')).at(-1) ?? '';
    console.log(`  ${new Date().toISOString()} ${said}`);
    if (/, 0 still open$/.test(said) || Date.now() > giveUp) break;
    await sleep(15_000);
  }
}

/**
 * Ask Anchor's payer again for every payment it has not said it completed,
 * as a caller would who was told "unknown", "submitted" or "failed". The
 * runner goes by what it was told, not by the ledger: what the payer then
 * does is the engine's decision. No fault is placed on these asks.
 */
async function askAnchorAgain(made: Made[]): Promise<void> {
  const told = made.map(({ outcome }) => outcome.result);
  for (let ask = 2; ask <= ASKS; ask += 1) {
    const again = told.flatMap((word, index) => (word.startsWith('completed') ? [] : [index]));
    if (again.length === 0) return;
    console.log(`\nask ${ask} of ${ASKS}: Anchor's payer is asked again for ${again.length} payment${again.length === 1 ? '' : 's'}`);
    for (const index of again) {
      current = `anchor #${index + 1} ask ${ask}`;
      paying = 'anchor';
      await needSeller(false);
      await online();
      Object.assign(seen, { inFlight: 0, lastEventAt: 0, settleStarts: 0, settled: 0, notSettled: 0 });
      killPayerAtSettle = false;
      let outcome: Outcome;
      try {
        outcome = await runPayment(target, () => spec('anchor', index));
      } catch (error) {
        outcome = { lives: [], result: `no result: ${error instanceof Error ? error.message : String(error)}` };
      }
      await sellerIdle();
      told[index] = outcome.result;
      console.log(`${current.padEnd(17)} seller: ${seen.settled} settled${seen.notSettled ? `, ${seen.notSettled} not` : ''}   payer: ${outcome.result}`);
    }
    console.log(`recovering ${ledgerPath}`);
    await recoverAnchor();
  }
}

const ran = {} as Record<Payer, { made: Made[]; boundaries: bigint[] }>;
let anchorEnd = 0n;
try {
  ran.anchor = await runPayer('anchor');
  console.log(`\nAnchor's payments made by ${new Date().toISOString()}; recovering ${ledgerPath}`);
  await recoverAnchor();
  await askAnchorAgain(ran.anchor.made);
  // Anchor's phase ends here: the naive payer's begins after it.
  anchorEnd = await settledHead();
  console.log(`Anchor's phase closed at block ${anchorEnd}\n`);
  ran.naive = await runPayer('naive');
} finally {
  await stopSeller();
}
console.log(`\nall payments made by ${new Date().toISOString()}; seller stopped`);

// ---- Read the chain.
const first = ran.anchor.boundaries[0]!;
const head = await settledHead();
const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const usedEvent = parseAbiItem('event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)');
const transfers: ChainTransfer[] = [];
const uses: ChainUse[] = [];
for (let from = first + 1n; from <= head; from += 200n) {
  const to = from + 199n > head ? head : from + 199n;
  const [moved, used] = await Promise.all([
    rpc(() => client.getLogs({ address: USDC, event: transferEvent, args: { from: buyer }, fromBlock: from, toBlock: to })),
    rpc(() => client.getLogs({ address: USDC, event: usedEvent, args: { authorizer: buyer }, fromBlock: from, toBlock: to })),
  ]);
  for (const log of moved) transfers.push({ transaction: log.transactionHash, block: log.blockNumber, to: log.args.to!, value: log.args.value! });
  for (const log of used) uses.push({ nonce: log.args.nonce!, transaction: log.transactionHash });
}
const after = { buyer: await balance(buyer), recipient: await balance(payTo) };

// Every payment the ledger holds for each intended payment: the first, and any made after it.
const recorded = Ledger.read(ledgerPath, TESTNET);
const attemptsOf = faults.map((_, index) => recorded.filter((payment) => payment.request.intentId === keyOf(index)));
/** The payment that says how an intended payment ended: its last. */
const ofAnchor: Array<Payment | undefined> = attemptsOf.map((attempts) => attempts.at(-1));
const anchorChain = anchorOnChain(
  attemptsOf.map((attempts) => attempts.map((payment) => nonceFor(payment.id))),
  { after: first, upTo: anchorEnd },
  transfers,
  uses,
);
const naiveChain = naiveOnChain(ran.naive.boundaries, transfers, anchorChain.transactions);

const entries: Record<Payer, Entry[]> = {
  anchor: ran.anchor.made.map(({ fault }, index) => {
    const attempts = attemptsOf[index]!;
    const unknown = attempts.some((payment) => payment.history.some((event) => event.to === 'unknown'));
    return {
      fault,
      transfers: anchorChain.perPayment[index]!,
      recordedPaid: attempts.some((payment) => payment.state === 'completed'),
      unknown,
      resolved: unknown && attempts.every((payment) => TERMINAL.has(payment.state)),
      delivered: attempts.some((payment) => payment.delivered),
      attempts: attempts.length,
    };
  }),
  naive: ran.naive.made.map(({ fault, outcome }, index) => ({
    fault,
    transfers: naiveChain.perPayment[index]!,
    recordedPaid: outcome.result.startsWith('paid'),
    unknown: outcome.lives.some((life) => life.killed || life.lines.includes('unanswered')),
    resolved: false,
    delivered: outcome.result.startsWith('paid'),
  })),
};

// A transfer that cannot be put down to one payment still counts against its payer, as a duplicate.
const loose: Record<Payer, number> = { anchor: anchorChain.extra, naive: naiveChain.late };
const totals = (payer: Payer): Totals => {
  const counted = totalsOf(entries[payer], entries[payer].reduce((sum, entry) => sum + entry.transfers, 0) + loose[payer]);
  return { ...counted, duplicates: counted.duplicates + loose[payer] };
};
const payers = { anchor: totals('anchor'), naive: totals('naive') };

const wrong = transfers.filter((t) => t.to.toLowerCase() !== payTo.toLowerCase() || t.value !== BigInt(AMOUNT)).length;
const spent = before.buyer - after.buyer;
const hashesMatch = ofAnchor.filter((payment) => payment?.state === 'completed' && payment.verifiedRef !== undefined && anchorChain.transactions.has(payment.verifiedRef.toLowerCase())).length;
const completed = ofAnchor.filter((payment) => payment?.state === 'completed').length;
const trouble = (answered: boolean): Record<Payer, number> => ({
  anchor: oddAnswers.filter((odd) => odd.payer === 'anchor' && odd.answered === answered).length,
  naive: oddAnswers.filter((odd) => odd.payer === 'naive' && odd.answered === answered).length,
});
const unanswered = trouble(false);
const refused = trouble(true);
const notLanded = { anchor: ran.anchor.made.filter((m) => !m.landed).length, naive: ran.naive.made.filter((m) => !m.landed).length };

// ---- The full record, for the private notebook.
console.log(`\n## Live benchmark, ${count} payments for each payer, finished ${new Date().toISOString()}\n`);
console.log('| Payer | # | Fault | Landed | Lives | Payer\'s word | Ledger | Transfers on chain |');
console.log('|---|---|---|---|---|---|---|---|');
for (const payer of ['anchor', 'naive'] as const) {
  ran[payer].made.forEach((m, index) => {
    const ledger = payer === 'anchor' ? `${ofAnchor[index]?.state ?? 'no payment'}${attemptsOf[index]!.some((payment) => payment.delivered) ? ', delivered' : ''}${attemptsOf[index]!.length > 1 ? `, ${attemptsOf[index]!.length} attempts` : ''}` : '-';
    console.log(`| ${NAMES[payer]} | ${index + 1} | ${m.fault} | ${m.landed ? 'yes' : 'NO'} | ${m.outcome.lives.length} | ${m.outcome.result.slice(0, 90)} | ${ledger} | ${entries[payer][index]!.transfers} |`);
  });
}
console.log(`\nTransfers out of the buyer, blocks ${first + 1n} to ${head}:`);
for (const t of transfers) console.log(`  block ${t.block}  ${t.transaction}  ${t.value} units to ${t.to}${anchorChain.transactions.has(t.transaction.toLowerCase()) ? '  (an Anchor payment\'s nonce)' : ''}`);
if (oddAnswers.length) {
  console.log('\nFacilitator answers that were not a plain success, in full:\n');
  for (const { line } of oddAnswers) console.log(`    ${line}`);
}
console.log(`\nBuyer balance ${before.buyer} -> ${after.buyer} units (spent ${spent}; ${transfers.length} transfers x ${AMOUNT} = ${BigInt(transfers.length) * BigInt(AMOUNT)})`);
console.log(`Recipient balance ${before.recipient} -> ${after.recipient} units`);

// ---- The results files: counts only. No address, hash, block or clock time.
const byFault = LIVE_FAULTS.map((fault) => {
  const of = (payer: Payer): FaultCost & { landed: number } => ({
    ...cost(entries[payer].filter((entry) => entry.fault === fault)),
    landed: ran[payer].made.filter((m) => m.fault === fault && m.landed).length,
  });
  return { fault, payments: faults.filter((f) => f === fault).length, anchor: of('anchor'), naive: of('naive') };
});
const results: LiveResults = {
  date: new Date().toISOString().slice(0, 10),
  network: 'Base Sepolia',
  facilitator: new URL(facilitatorUrl).host,
  seed,
  payments: count,
  asks: ASKS,
  payers,
  byFault,
  anchorMadeAgain: {
    intents: attemptsOf.filter((attempts) => attempts.length > 1).length,
    payments: attemptsOf.reduce((sum, attempts) => sum + Math.max(0, attempts.length - 1), 0),
  },
  naiveDeliveredAfterPayingTwice: entries.naive.filter((entry) => entry.delivered && entry.transfers > 1).length,
  checks: {
    faultsThatDidNotLand: notLanded,
    transfersNoPaymentAccountsFor: loose,
    transfersToAnotherAddressOrOfAnotherAmount: wrong,
    walletSpentWhatTheTransfersAddUpTo: spent === BigInt(transfers.length) * BigInt(AMOUNT),
    anchorCompletedPaymentsWhoseRecordedHashIsOnChain: `${hashesMatch} of ${completed}`,
  },
  notInTheSchedule: {
    facilitatorCallsWithNoAnswer: unanswered,
    facilitatorCallsAnsweredWithAFailure: refused,
  },
  schedule: faults,
};
const page = renderLive(results);

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'live-results.md'), page);
writeFileSync(join(out, 'live-results.json'), `${JSON.stringify(results, null, 2)}\n`);
console.log(`\n${page.split('\n').slice(6, 10).join('\n')}\n\nWritten to ${out}`);

const clean = payers.anchor.duplicates === 0 && payers.anchor.paidNotRecorded === 0 && payers.anchor.recordedPaidNothingOnChain === 0 && payers.anchor.unknownsLeft === 0;
if (!clean) {
  console.error('\nMISMATCH: Anchor paid twice, lost track of a payment, or left one unresolved. See the table.');
  process.exitCode = 1;
}
