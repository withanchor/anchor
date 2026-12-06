/**
 * Anchor's payer, as the benchmark runs it: one process, one payment.
 *
 * It does what a process using the engine does. It opens its ledger, asks
 * the chain about every payment a former life left open, and then pays under
 * the idempotency key it was given. If the ledger already holds a payment
 * for that key it sends nothing.
 *
 * With one exception, which is the safe way to try again. If the payment the
 * ledger holds for that key ended as `failed` on the chain's evidence (a
 * verified event: the authorisation expired and the chain shows its nonce
 * was never used), the money did not move and never can under that
 * authorisation. The payer then makes a new payment for the same purpose,
 * under the key with `#2` added, and after that one `#3`. Three attempts in
 * all. A payment in any other state is never made again: not one whose
 * outcome is unknown, not one the adapter only reported as failed.
 *
 *   node bench/anchor.ts --ledger <file> --url <paid URL> --pay-to <address> --amount <units>
 *                        --key <idempotency key> --budget <units> [--pause-at intent|recovery]
 *   node bench/anchor.ts --ledger <file> --recover
 *
 * The wallet is EVM_PRIVATE_KEY, a TEST wallet, and the chain is read at
 * RPC_URL. It pays on Base Sepolia or on the benchmark's fake of it and on
 * nothing else, and refuses to start beside a wallet for real funds.
 *
 * What it prints is described in supervisor.ts.
 */
import { generateKeyPairSync } from 'node:crypto';
import { writeSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy, TERMINAL, type Payment } from '@withanchor/core';
import { chainReaderFor, networkNamed, nonceFor, X402Adapter, type ChainReader } from '@withanchor/x402';

const TESTNET = networkNamed('base-sepolia'); // Not a setting.
const HTTP_TIMEOUT_MS = Number(process.env.BENCH_HTTP_TIMEOUT_MS ?? 5000);

if (process.env.EVM_PRIVATE_KEY_MAINNET !== undefined) throw new Error('the benchmark does not run beside a wallet for real funds');
const key = process.env.EVM_PRIVATE_KEY as `0x${string}` | undefined;
if (!key) throw new Error('Set EVM_PRIVATE_KEY (a TEST wallet only)');

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const needed = (name: string) => {
  const value = option(name);
  if (value === undefined) throw new Error(`${name} is needed`);
  return value;
};
const pauseAt = option('--pause-at');

const say = (line: string) => void writeSync(1, `${line}\n`);
/** Say where this process is and wait there, for ever, to be killed. */
const pause = (point: string): never => {
  say(`at ${point}`);
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

// TEST ONLY. The benchmark stands in for waiting by moving its fake chain's
// clock on. A payer started after that lives in the same later time, so its
// own clock is moved on by as much: what it signs is then valid on that
// chain. Never against a real chain, where it would sign the wrong times.
const aheadMs = Number(process.env.BENCH_CLOCK_AHEAD_S ?? 0) * 1000;
if (aheadMs !== 0) {
  if (!Number.isFinite(aheadMs) || aheadMs < 0) throw new Error('BENCH_CLOCK_AHEAD_S must be a number of seconds, zero or more');
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(process.env.RPC_URL ?? '')) throw new Error("the payer's clock is moved only against the benchmark's fake chain on this machine");
  const Real = Date;
  globalThis.Date = new Proxy(Real, {
    construct: (target, given) => (given.length === 0 ? new target(target.now() + aheadMs) : Reflect.construct(target, given)),
    get: (target, name, receiver) => (name === 'now' ? () => target.now() + aheadMs : Reflect.get(target, name, receiver)),
  });
}

/** How many payments are made for one purpose at most: the first, and one more after each that the chain shows failed. */
const ATTEMPTS = 3;
const provenFailed = (payment: Payment) => payment.state === 'failed' && payment.history.some((event) => event.kind === undefined && event.to === 'failed' && event.source === 'verified');

const ledger = new Ledger(needed('--ledger'), TESTNET);
const idempotencyKey = option('--key');

// For the fault "killed during recovery": stop at the moment the chain is
// asked about this payment, which is after recovery has written down that
// it does not know the outcome and before it has an answer.
const reader = chainReaderFor(TESTNET, process.env.RPC_URL ?? TESTNET.rpcUrl);
const mine = idempotencyKey === undefined ? undefined : ledger.findByKey(idempotencyKey)?.id;
const chain: ChainReader = {
  authorizationUsed: (token, authorizer, nonce) =>
    pauseAt === 'recovery' && mine !== undefined && nonce === nonceFor(mine) ? pause('recovery') : reader.authorizationUsed(token, authorizer, nonce),
  latestBlockTime: () => reader.latestBlockTime(),
  findAuthorizationUse: (...lookup) => reader.findAuthorizationUse(...lookup),
  authorizationUseIn: (...lookup) => reader.authorizationUseIn(...lookup),
};

const developer = generateKeyPairSync('ed25519');
const engine = new Engine({
  ledger,
  provider: new X402Adapter({
    signer: privateKeyToAccount(key),
    chain,
    network: TESTNET.id,
    asset: TESTNET.token.address,
    httpTimeoutMs: HTTP_TIMEOUT_MS,
    onDelivered: async (_reference, response) => void (await response.arrayBuffer()),
  }),
  developerPublicKey: developer.publicKey,
  submitTimeoutMs: 4 * HTTP_TIMEOUT_MS,
  // The engine's test hook, used as a place to stop: the intent is on disk
  // and nothing has been sent.
  testCrashAfterIntent: () => {
    if (pauseAt === 'intent') pause('intent');
  },
});

// What a process does first, every time it starts.
await engine.recover();

// This file ends by running out of work and never calls process.exit: on
// Windows, exiting straight after a fetch has been seen to abort Node.
if (args.includes('--recover')) {
  say(`result recovered, ${ledger.all().filter((payment) => !TERMINAL.has(payment.state)).length} still open`);
} else {
  const payTo = needed('--pay-to');
  const amount = needed('--amount');
  const policy = signPolicy(
    {
      id: 'pol_bench',
      version: 1,
      agentId: 'bench',
      asset: 'USDC',
      maxPerPayment: amount,
      maxTotal: needed('--budget'),
      allowedDestinations: [payTo],
      notBefore: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    developer.privateKey,
  );
  // Which attempt this is. Recovery has just run, so the ledger says of every
  // earlier attempt what the chain says. Only one the chain shows failed is
  // passed over; at any other, this stops, and the engine sends nothing.
  const first = needed('--key');
  const keyOf = (attempt: number) => (attempt === 1 ? first : `${first}#${attempt}`);
  let attempt = 1;
  while (attempt < ATTEMPTS) {
    const made = ledger.findByKey(keyOf(attempt));
    if (!made || !provenFailed(made)) break;
    attempt += 1;
  }
  const { payment, replayed } = await engine.pay(
    { idempotencyKey: keyOf(attempt), agentId: 'bench', destination: payTo, amount, asset: 'USDC', resource: needed('--url') },
    policy,
  );
  const said: string[] = [payment.state];
  if (attempt > 1) said.push(`attempt ${attempt}`);
  if (replayed) said.push('nothing sent: the ledger already had this payment');
  say(`result ${said.join(', ')}`);
}
ledger.close();
