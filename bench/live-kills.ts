/**
 * Live purchases on Base Sepolia with a real kill in each, both sides being
 * Anchor's: `withanchor fetch` through the separate signer, and the seller's
 * proxy (`withanchor sell start`) in front of an API (PLAN-4 task 4.7.6).
 *
 *   node bench/live-kills.ts --env <buyer settings> --seller-config <seller.json> --url <priced URL>
 *                            [--n 30] [--max-delay 4000] [--seed 1] [--out <result.json>] [--no-wait]
 *   node bench/live-kills.ts --check --env <buyer settings> --seller-config <seller.json> --url <priced URL>
 *
 * `--check` is the run's own check, with no money in it. It reads the two
 * files and the chain, starts the seller, kills it outright, starts it
 * again on the same ledger, and holds its price to what a purchase costs.
 * It asks no signer for anything, reads no rule, and nothing is signed,
 * sent or paid.
 *
 * A TEST NETWORK ONLY. It refuses settings, a seller or a signer for any
 * network with real funds. It holds no key and signs nothing: every
 * signature comes from the signer a person started, under the rule that
 * person signed. Each purchase is 0.01 test USDC.
 *
 * What it does, for each purchase:
 *
 *   1. Starts the seller if it is not running, then runs `fetch` for the URL
 *      with a name of its own (`--intent`), as the command's help says to
 *      for a purchase that must not be paid twice.
 *   2. Watches the buyer's ledger. Once the payment is on disk as
 *      `submitting`, it waits a moment chosen by the seed, and kills the
 *      buyer's process or the seller's outright. Half the purchases lose the
 *      buyer, half the seller. A purchase that had already ended by then is
 *      left alone, and is a control.
 *   3. Starts the seller again if it was the one killed, and runs the same
 *      command with the same name until it ends with the content, or until
 *      nothing more can come of it for now. Nothing else is done to recover:
 *      no ledger is touched and no process is told what happened.
 *
 * A seller killed after it settled and before it saw the transfer on the
 * chain sends the kept answer only once its confirmer has read the sale at a
 * finalised block, which is many minutes later. A purchase that is paid and
 * waits for that is left after three more runs, and is run again at the end,
 * once the finalised block has passed. It is counted apart: delivered late.
 *
 * Since PLAN-4 task 4.7.2 that wait is for fewer sales. A seller that had
 * written `claimed` when it died reads the transfer for itself when the
 * buyer asks again, and sends the kept answer then. What each seller kill
 * left, and how long its answer took, is read from the seller's ledger
 * (`sellerKills`) and reported apart, because that is what a rerun is for.
 *
 * Then it reads the chain: every transfer out of the buyer's wallet since
 * the run began, and every authorisation the wallet used, put down to
 * purchases by nonce. The verdicts come from that (live-kills-count.ts), set
 * against the two ledgers and what the command printed. Unless `--no-wait`
 * is given, it then waits until the chain's finalised block has passed the
 * last transfer, reads again, and waits for the seller to confirm its sales.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createPublicClient, http, parseAbi, parseAbiItem } from 'viem';
import { Ledger } from '@withanchor/core';
import { networkNamed, nonceFor } from '@withanchor/x402';
import { anchorOnChain, type ChainTransfer, type ChainUse } from './live-count.ts';
import { killPlan, sellerCount, sellerKills, verdictsOf, type SaleLine } from './live-kills-count.ts';

// Base Sepolia. The harness refuses any other chain, and this is not a setting.
const TESTNET = networkNamed('base-sepolia');
const USDC = TESTNET.token.address;
const AMOUNT = 10_000n; // 0.01 USDC
const CLI = fileURLToPath(new URL('../packages/cli/src/main.ts', import.meta.url));
const WALLET_VARIABLES = ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET'];
/** States in which a payment moved money or may have. */
const MAY_HAVE_PAID = new Set(['authorized', 'submitting', 'unknown', 'submitted', 'completed']);
/** How long one purchase is given to end with its content after the kill. */
const SETTLE_MS = 5 * 60_000;
/** What the command says of a purchase that is paid and whose content is not here: in its older words, and in those it has when the seller said to ask again later. */
const PAID_AND_WAITING = /^fetch: paid, and the content (did not arrive|is not here yet)/;
/** The second of those: the seller answered that it is still confirming the payment. */
const TOLD_TO_ASK_AGAIN = /^fetch: paid, and the content is not here yet/;
const hashOf = (out: string) => createHash('sha256').update(out.endsWith('\n') ? out.slice(0, -1) : out).digest('hex');

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};
const stop = (message: string): never => {
  console.error(`live-kills: ${message}`);
  process.exit(2);
};
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const now = () => new Date().toISOString();

const envFile = resolve(option('--env') ?? stop('--env <the buyer settings file> is needed'));
const sellerConfigPath = resolve(option('--seller-config') ?? stop('--seller-config <seller.json> is needed'));
const url = option('--url') ?? stop('--url <the priced URL> is needed');
const count = Number(option('--n') ?? 30);
const maxDelayMs = Number(option('--max-delay') ?? 4000);
const seed = Number(option('--seed') ?? 1);
const waitForFinal = !args.includes('--no-wait');
const checkOnly = args.includes('--check');
if (!Number.isInteger(count) || count < 1 || count > 100) stop('--n must be a whole number of purchases, up to 100');
if (!Number.isInteger(maxDelayMs) || maxDelayMs < 0) stop('--max-delay must be a whole number of milliseconds');
if (!Number.isInteger(seed)) stop('--seed must be a whole number');

// ---- The buyer's settings: a test network, a ledger, a signer, and no key.
const settings = parseEnv(readFileSync(envFile, 'utf8'));
if (WALLET_VARIABLES.some((name) => name in settings || process.env[name] !== undefined)) stop('a wallet key is set in the settings or the environment. This harness holds no key; the signer does');
if ((settings.ANCHOR_NETWORK ?? TESTNET.name) !== TESTNET.name) stop(`the settings name ${String(settings.ANCHOR_NETWORK).slice(0, 30)}; this harness runs on ${TESTNET.name} only`);
const ledgerPath = settings.LEDGER_PATH && isAbsolute(settings.LEDGER_PATH) ? settings.LEDGER_PATH : stop('LEDGER_PATH in the settings must be a whole path');
const policyPath = settings.POLICY_FILE && isAbsolute(settings.POLICY_FILE) ? settings.POLICY_FILE : stop('POLICY_FILE in the settings must be a whole path');
const signerUrl = settings.ANCHOR_SIGNER_URL ?? 'http://127.0.0.1:4025';

// ---- The seller's configuration: the same test network, and where it is paid.
const sellerConfig = JSON.parse(readFileSync(sellerConfigPath, 'utf8')) as { network?: string; realFunds?: boolean; payTo?: string; listen?: { port?: number } };
if (sellerConfig.network !== TESTNET.name || sellerConfig.realFunds === true) stop(`the seller's configuration is not for ${TESTNET.name}; this harness runs there only`);
const payTo = (sellerConfig.payTo ?? stop("the seller's configuration names no payTo")) as `0x${string}`;
const salesLedgerPath = join(dirname(sellerConfigPath), 'sales.ledger.jsonl');
const target = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(target.hostname) || Number(target.port) !== (sellerConfig.listen?.port ?? 4021)) stop('--url must be a priced URL of that seller, on this machine');

// ---- The seller's process.
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !WALLET_VARIABLES.includes(name)));
let seller: ChildProcess | undefined;
let sellerStarts = 0;
const exited = (child: ChildProcess) => new Promise<void>((done) => (child.exitCode !== null || child.signalCode !== null ? done() : child.once('exit', () => done())));

async function startSeller(): Promise<void> {
  const child = spawn(process.execPath, [CLI, 'sell', 'start', '--config', sellerConfigPath], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  const hear = (chunk: Buffer) => void (said += chunk.toString('utf8'));
  child.stdout!.on('data', hear);
  child.stderr!.on('data', hear);
  child.once('exit', () => {
    if (seller === child) seller = undefined;
  });
  seller = child;
  sellerStarts += 1;
  const deadline = Date.now() + 90_000;
  while (!/listening on http/i.test(said)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the seller did not start: ${said.trim().split('\n').at(-1) ?? 'it said nothing'}`);
    if (Date.now() > deadline) throw new Error('the seller did not say it was listening within 90 seconds');
    await sleep(100);
  }
  // It answers an unpaid request with its price before any purchase is made through it.
  for (let attempt = 1; ; attempt += 1) {
    const status = await fetch(url, { signal: AbortSignal.timeout(20_000) }).then((answer) => answer.status, () => 0);
    if (status === 402) return;
    if (attempt === 10) throw new Error(`the seller answered an unpaid request with ${status || 'nothing'}, not its price`);
    await sleep(1000);
  }
}
async function killSeller(): Promise<void> {
  const child = seller;
  if (!child) return;
  child.kill('SIGKILL');
  await exited(child);
}

// ---- The check with no money in it. It ends here, before any signer is asked for anything.
if (checkOnly) {
  const chain = createPublicClient({ transport: http(TESTNET.rpcUrl) });
  if ((await chain.getChainId()) !== TESTNET.chainId) stop('the RPC endpoint is not Base Sepolia');
  const head = await chain.getBlockNumber();
  const finalised = (await chain.getBlock({ blockTag: 'finalized' })).number;
  console.log(`chain: ${TESTNET.name}, head ${head}, finalised block ${finalised}, ${head - finalised} behind`);
  /** What the seller asks for the URL, from its answer to an unpaid request. */
  const asked = async () => {
    const answer = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const header = answer.headers.get('PAYMENT-REQUIRED') ?? stop(`the seller answered ${answer.status} with no price`);
    const { accepts } = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts?: Array<{ network?: string; amount?: string; payTo?: string; asset?: string }> };
    const price = accepts?.find((each) => each.network === TESTNET.id) ?? stop(`the seller's price is not on ${TESTNET.name}`);
    if (price.amount !== String(AMOUNT) || price.payTo?.toLowerCase() !== payTo.toLowerCase() || price.asset?.toLowerCase() !== USDC.toLowerCase()) stop('the seller does not ask 0.01 test USDC, paid to the address in its configuration');
  };
  try {
    await startSeller();
    await asked();
    console.log(`seller: started, and asks 0.01 test USDC for ${url}, paid to ${payTo}`);
    await killSeller();
    await startSeller();
    await asked();
    console.log('seller: killed outright, started again on the same ledger, and asks the same');
  } finally {
    await killSeller();
  }
  console.log('checked. No signer was asked for anything, no rule was read, and nothing was signed, sent or paid');
  process.exit(0);
}

// ---- The signer: up, for test networks, and holding the wallet the rule's payments come from.
const info = (await fetch(`${signerUrl}/v1/info`, { signal: AbortSignal.timeout(5000) })
  .then((answer) => answer.json())
  .catch(() => stop(`no signer answers at ${signerUrl}. A person starts it, at a terminal`))) as { address?: string; networks?: string[]; realFunds?: boolean };
if (info.realFunds !== false || !info.networks?.includes(TESTNET.id) || !info.address) stop('the signer is not one for this test network');
const buyer = info.address as `0x${string}`;

// ---- The rule: in force for the whole run, with room for every purchase.
const { policy } = JSON.parse(readFileSync(policyPath, 'utf8')) as { policy: { id: string; version: number; maxPerPayment: string; maxTotal: string; allowedDestinations: string[]; expiresAt: string } };
const spent = existsSync(ledgerPath) ? Ledger.read(ledgerPath, TESTNET).filter((payment) => MAY_HAVE_PAID.has(payment.state)).reduce((sum, payment) => sum + BigInt(payment.request.amount), 0n) : 0n;
if (!policy.allowedDestinations.some((each) => each.toLowerCase() === payTo.toLowerCase())) stop('the rule does not list the address the seller is paid at');
if (BigInt(policy.maxPerPayment) < AMOUNT) stop('the rule allows less than 0.01 a payment');
if (BigInt(policy.maxTotal) - spent < BigInt(count) * AMOUNT) stop(`the rule has room for ${(BigInt(policy.maxTotal) - spent) / AMOUNT} more payments of 0.01, and ${count} are asked for`);
if (Date.parse(policy.expiresAt) < Date.now() + 3 * 3_600_000) stop('the rule expires within three hours; the run and its finalised read need longer');

// ---- The chain.
const client = createPublicClient({ transport: http(TESTNET.rpcUrl) });
const rpc = async <T>(call: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (attempt === 5) throw error;
      await sleep(attempt * 1500);
    }
  }
};
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const usedEvent = parseAbiItem('event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)');
const balance = (owner: `0x${string}`) => rpc(() => client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [owner] }));
if ((await rpc(() => client.getChainId())) !== TESTNET.chainId) stop('the RPC endpoint is not Base Sepolia');
/** The chain's head once ten more blocks have been made, so that what was just sent is in it. */
const settledHead = async (): Promise<bigint> => {
  const from = await rpc(() => client.getBlockNumber());
  for (;;) {
    await sleep(1000);
    const head = await rpc(() => client.getBlockNumber());
    if (head >= from + 10n) return head;
  }
};
async function logsBetween(after: bigint, upTo: bigint): Promise<{ transfers: ChainTransfer[]; uses: ChainUse[] }> {
  const transfers: ChainTransfer[] = [];
  const uses: ChainUse[] = [];
  for (let from = after + 1n; from <= upTo; from += 200n) {
    const to = from + 199n > upTo ? upTo : from + 199n;
    const [moved, used] = await Promise.all([
      rpc(() => client.getLogs({ address: USDC, event: transferEvent, args: { from: buyer }, fromBlock: from, toBlock: to })),
      rpc(() => client.getLogs({ address: USDC, event: usedEvent, args: { authorizer: buyer }, fromBlock: from, toBlock: to })),
    ]);
    for (const log of moved) transfers.push({ transaction: log.transactionHash, block: log.blockNumber, to: log.args.to!, value: log.args.value! });
    for (const log of used) uses.push({ nonce: log.args.nonce!, transaction: log.transactionHash });
  }
  return { transfers, uses };
}

const before = { buyer: await balance(buyer), recipient: await balance(payTo), block: await rpc(() => client.getBlockNumber()) };
if (before.buyer < BigInt(count) * AMOUNT) stop(`the buyer holds ${before.buyer} units of test USDC; ${count} purchases need ${BigInt(count) * AMOUNT}`);
const salesLinesBefore = existsSync(salesLedgerPath) ? readFileSync(salesLedgerPath, 'utf8').split('\n').filter(Boolean).length : 0;

// ---- One run of the buyer's command.
interface Ran {
  at: string;
  /** The exit code; null when the process was killed. */
  code: number | null;
  ms: number;
  out: string;
  /** The first line of what it said of the payment. */
  said: string;
}
function runBuyer(intent: string): { child: ChildProcess; done: Promise<Ran> } {
  const started = Date.now();
  const at = now();
  const child = spawn(process.execPath, [CLI, 'fetch', url, '--max', '0.01', '--intent', intent, '--env', envFile], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout!.on('data', (chunk: Buffer) => void (out += chunk.toString('utf8')));
  child.stderr!.on('data', (chunk: Buffer) => void (err += chunk.toString('utf8')));
  const done = new Promise<Ran>((resolveRan) => {
    child.once('close', (code) => resolveRan({ at, code, ms: Date.now() - started, out, said: (err.split('\n')[0] ?? '').slice(0, 300) }));
  });
  return { child, done };
}

/** True once the buyer's ledger holds a new `submitting` line; false if the buyer ended first. */
async function onDisk(from: number, child: ChildProcess): Promise<boolean> {
  let read = from;
  let text = '';
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const size = existsSync(ledgerPath) ? statSync(ledgerPath).size : 0;
    if (size > read) {
      const file = openSync(ledgerPath, 'r');
      const chunk = Buffer.alloc(size - read);
      readSync(file, chunk, 0, chunk.length, read);
      closeSync(file);
      read = size;
      text += chunk.toString('utf8');
      if (text.includes('"to":"submitting"')) return true;
    }
    if (child.exitCode !== null || child.signalCode !== null) return false;
    await sleep(10);
  }
  return false;
}

interface Purchase {
  n: number;
  intent: string;
  victim: 'buyer' | 'seller';
  delayMs: number;
  /** False for a control: the purchase had ended before the moment came. */
  killed: boolean;
  /** When the killed process was gone. */
  killedAt?: string;
  runs: Array<Omit<Ran, 'out'> & { late?: true }>;
  /** The SHA-256 of the content the command printed, when a run ended with it. */
  printed?: string;
  /** True when the content came only in a run made after the finalised block had passed the transfer. */
  late?: true;
}

const stamp = now().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const plan = killPlan(count, maxDelayMs, seed);
const purchases: Purchase[] = [];
console.log(`live-kills: ${count} purchases of 0.01 test USDC on ${TESTNET.name}, one kill each, up to ${maxDelayMs} ms after the payment is on disk, seed ${seed}`);
console.log(`buyer ${buyer}  paid to ${payTo}  rule ${policy.id} version ${policy.version}`);
console.log(`started ${now()} at block ${before.block}\n`);

try {
  for (const [index, { victim, delayMs }] of plan.entries()) {
    const n = index + 1;
    const intent = `kills-${stamp}-${n}`;
    const purchase: Purchase = { n, intent, victim, delayMs, killed: false, runs: [] };
    purchases.push(purchase);
    if (!seller) await startSeller();

    const size = existsSync(ledgerPath) ? statSync(ledgerPath).size : 0;
    const first = runBuyer(intent);
    if (await onDisk(size, first.child)) {
      await sleep(delayMs);
      if (first.child.exitCode === null && first.child.signalCode === null) {
        purchase.killed = true;
        if (victim === 'buyer') {
          first.child.kill('SIGKILL');
          await exited(first.child);
        } else await killSeller();
        purchase.killedAt = now();
      }
    }
    let ran = await first.done;
    purchase.runs.push({ at: ran.at, code: ran.code, ms: ran.ms, said: ran.said });

    // The same command again, with the same name, until the content is here or nothing more can come of it.
    const deadline = Date.now() + SETTLE_MS;
    let notPaid = 0;
    let waiting = 0;
    while (ran.code !== 0 && ran.code !== 2 && Date.now() < deadline) {
      if (ran.code === 1) notPaid += 1;
      if (notPaid > 4) break;
      // Paid, and the seller is not sending the answer yet: left for the run at the end.
      waiting = PAID_AND_WAITING.test(ran.said) ? waiting + 1 : 0;
      if (waiting >= 3) break;
      if (!seller) await startSeller();
      await sleep(ran.code === 1 ? 2000 : 10_000);
      ran = await runBuyer(intent).done;
      purchase.runs.push({ at: ran.at, code: ran.code, ms: ran.ms, said: ran.said });
    }
    if (ran.code === 0 && ran.out.length > 0) purchase.printed = hashOf(ran.out);
    const codes = purchase.runs.map((each) => (each.code === null ? 'killed' : each.code)).join(', ');
    console.log(`${String(n).padStart(2)}  ${purchase.killed ? `${victim} killed after ${delayMs} ms` : `control (${victim}, ${delayMs} ms)`}  runs: ${codes}  ${purchase.printed ? 'content here' : waiting >= 3 ? 'paid, no content yet: left for the end' : 'NO CONTENT'}`);
  }
  if (!seller) await startSeller();

  // ---- Read the chain, and set the ledgers and the command's output against it.
  const count1 = await tally(await settledHead());
  report('at the chain\'s head', count1);
  let final: Awaited<ReturnType<typeof tally>> | undefined;
  if (waitForFinal && count1.lastBlock !== undefined) {
    console.log(`\nwaiting for the finalised block to pass ${count1.lastBlock}, and for the seller to confirm its sales...`);
    const deadline = Date.now() + 75 * 60_000;
    for (;;) {
      const finalised = (await rpc(() => client.getBlock({ blockTag: 'finalized' }))).number;
      if (finalised >= count1.lastBlock) {
        final = await tally(finalised);
        if (final.seller.confirmed >= final.verdicts.paid || Date.now() > deadline) {
          // The purchases that were paid and left waiting: the same command once more, now that the seller has confirmed.
          for (const purchase of purchases.filter((each, index) => each.printed === undefined && final!.facts[index]!.onChain >= 1)) {
            for (let attempt = 1; attempt <= 3 && purchase.printed === undefined; attempt += 1) {
              const ran = await runBuyer(purchase.intent).done;
              purchase.runs.push({ at: ran.at, code: ran.code, ms: ran.ms, said: ran.said, late: true });
              if (ran.code === 0 && ran.out.length > 0) {
                purchase.printed = hashOf(ran.out);
                purchase.late = true;
              } else await sleep(10_000);
            }
            console.log(`${String(purchase.n).padStart(2)}  run again after the finalised read: ${purchase.printed ? 'content here' : 'NO CONTENT'}`);
          }
          final = await tally(finalised);
          break;
        }
      } else if (Date.now() > deadline) break;
      await sleep(30_000);
    }
    if (final) report('at a finalised block', final);
    else console.log('the finalised block did not pass the last transfer in time; nothing was read there');
  }
  write(count1, final);
} finally {
  await killSeller();
}

async function tally(upTo: bigint) {
  const { transfers, uses } = await logsBetween(before.block, upTo);
  const recorded = Ledger.read(ledgerPath, TESTNET);
  const attemptsOf = purchases.map((purchase) => recorded.filter((payment) => payment.request.intentId === purchase.intent));
  const chain = anchorOnChain(attemptsOf.map((attempts) => attempts.map((payment) => nonceFor(payment.id))), { after: before.block, upTo }, transfers, uses);
  const facts = purchases.map((purchase, index) => {
    const attempts = attemptsOf[index]!;
    const whole = attempts.find((payment) => payment.state === 'completed' && payment.delivered && payment.delivery?.complete === true);
    // Delivered: a run ended with the content, and it is the content the ledger recorded as whole for the payment that paid.
    return { onChain: chain.perPayment[index]!, states: attempts.map((payment) => payment.state as string), delivered: purchase.printed !== undefined && whole?.delivery?.sha256 === purchase.printed };
  });
  const saleLines = readFileSync(salesLedgerPath, 'utf8').split('\n').filter(Boolean).slice(salesLinesBefore).map((line) => JSON.parse(line) as SaleLine);
  const mine = transfers.filter((transfer) => chain.transactions.has(transfer.transaction.toLowerCase()));
  return {
    at: now(),
    upTo,
    verdicts: verdictsOf(facts, chain.extra),
    facts,
    attempts: attemptsOf.map((attempts) => attempts.map((payment) => ({ payment: payment.id, state: payment.state as string, nonce: nonceFor(payment.id) }))),
    transactions: [...chain.transactions],
    toSeller: mine.filter((transfer) => transfer.to.toLowerCase() === payTo.toLowerCase() && transfer.value === AMOUNT).length,
    lastBlock: mine.reduce<bigint | undefined>((last, transfer) => (last === undefined || transfer.block > last ? transfer.block : last), undefined),
    seller: sellerCount(saleLines, chain.transactions),
    sellerKills: sellerKills(saleLines, purchases.filter((purchase) => purchase.killed && purchase.victim === 'seller').map((purchase) => ({ n: purchase.n, at: purchase.killedAt! }))),
    balances: { buyer: await balance(buyer), recipient: await balance(payTo) },
  };
}

function report(where: string, counted: Awaited<ReturnType<typeof tally>>) {
  const v = counted.verdicts;
  const killed = purchases.filter((purchase) => purchase.killed);
  console.log(`\n${where} (block ${counted.upTo}, ${counted.at}):`);
  console.log(`  purchases ${v.purchases}: buyer killed ${killed.filter((p) => p.victim === 'buyer').length}, seller killed ${killed.filter((p) => p.victim === 'seller').length}, controls ${v.purchases - killed.length}; the seller was started ${sellerStarts} times`);
  console.log(`  paid ${v.paid}, not paid ${v.notPaid}, duplicates ${v.duplicates}, other transfers out of the wallet ${v.extraTransfers}`);
  console.log(`  delivered ${v.delivered}${purchases.some((p) => p.late) ? ` (${purchases.filter((p) => p.late).length} of them only after the seller's finalised read)` : ''}, paid and not delivered ${v.paidNotDelivered}, delivered and not paid ${v.deliveredNotPaid}`);
  console.log(`  buyer's ledger: lost ${v.lost}, phantom ${v.phantom}, unresolved ${v.unresolved}`);
  console.log(`  transfers of 0.01 to the seller ${counted.toSeller}; the buyer's balance fell by ${before.buyer - counted.balances.buyer} units, the recipient's rose by ${counted.balances.recipient - before.recipient}`);
  console.log(`  seller's ledger: ${counted.seller.sales} sales ${JSON.stringify(counted.seller.byState)}, delivered ${counted.seller.delivered}, sent again ${counted.seller.redelivered}, delivered for no transfer on the chain ${counted.seller.deliveredNotOnChain}`);
  // What the seller kills left, which is what the seller's read on a re-ask is for.
  const leftClaimed = counted.sellerKills.filter((kill) => kill.left === 'claimed');
  const early = leftClaimed.filter((kill) => kill.readAgain && kill.beforeFinalisedRead === true);
  const seconds = early.map((kill) => Math.round(kill.contentAfterMs! / 1000)).sort((a, b) => a - b);
  console.log(`  seller kills that left a sale claimed and not seen ${leftClaimed.length}: answered after the seller's own read, before the finalised read ${early.length}${seconds.length ? ` (${seconds.join(', ')} s after the kill)` : ''}; left settling ${counted.sellerKills.filter((kill) => kill.left === 'settling').length}`);
  console.log(`  runs of the command that said the seller is still confirming ${purchases.reduce((sum, purchase) => sum + purchase.runs.filter((ran) => TOLD_TO_ASK_AGAIN.test(ran.said)).length, 0)}`);
}

function write(head: Awaited<ReturnType<typeof tally>>, final: Awaited<ReturnType<typeof tally>> | undefined) {
  const out = option('--out');
  if (!out) return;
  const plain = (counted: Awaited<ReturnType<typeof tally>>) => ({
    at: counted.at,
    block: Number(counted.upTo),
    verdicts: counted.verdicts,
    transfersToSeller: counted.toSeller,
    buyerBalanceFellBy: String(before.buyer - counted.balances.buyer),
    recipientBalanceRoseBy: String(counted.balances.recipient - before.recipient),
    seller: { ...counted.seller, transactions: undefined },
    sellerKills: counted.sellerKills,
  });
  const result = {
    network: { name: TESTNET.name, id: TESTNET.id, realFunds: false, token: TESTNET.token.label, tokenAddress: USDC },
    started: purchases[0]?.runs[0]?.at,
    afterBlock: Number(before.block),
    seed,
    maxDelayMs,
    buyer,
    payTo,
    rule: `${policy.id} version ${policy.version}`,
    url,
    sellerStarts,
    atHead: plain(head),
    atFinalisedBlock: final ? plain(final) : null,
    purchases: purchases.map((purchase, index) => ({ ...purchase, payments: (final ?? head).attempts[index], onChain: (final ?? head).facts[index]!.onChain, delivered: (final ?? head).facts[index]!.delivered })),
    transactions: (final ?? head).transactions,
  };
  writeFileSync(resolve(out), `${JSON.stringify(result, null, 2)}\n`);
  console.log(`\nwritten to ${resolve(out)}`);
}
