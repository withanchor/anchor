/**
 * Anchor's payer, as the benchmark runs it: one process, one payment.
 *
 * It does what a process using the engine does. It opens its ledger, asks
 * the chain about every payment a former life left open, and then pays for
 * the intent it was given with `Engine.payIntent`, which decides from the
 * intent's last attempt (see `intent.ts` in core): while one is open, or
 * once one completed, it sends nothing; after one that failed, the money did
 * not move and never can under that authorisation, and it makes a new
 * payment for the same intent, up to three in all.
 *
 * Whenever it starts, and once more after it has paid, it asks the seller
 * again for every answer its ledger shows as paid for and not received
 * (`redeliver`). That is free: it carries the payment's identifier and no
 * payment, and only a seller that keeps answers has anything to send.
 *
 *   node bench/anchor.ts --ledger <file> --url <paid URL> --pay-to <address> --amount <units>
 *                        --intent <intent id> --budget <units> [--pause-at intent|recovery]
 *   node bench/anchor.ts --ledger <file> --recover
 *
 * The wallet is EVM_PRIVATE_KEY, a TEST wallet, and the chain is read at
 * RPC_URL. It pays on Base Sepolia or on the benchmark's fake of it and on
 * nothing else, and refuses to start beside a wallet for real funds.
 *
 * What it prints is described in supervisor.ts.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { writeSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { Engine, intentStatus, Ledger, signPolicy, TERMINAL, type Payment } from '@withanchor/core';
import { chainReaderFor, networkNamed, nonceFor, redeliver, X402Adapter, type ChainReader } from '@withanchor/x402';
import { moveClockAhead } from './clock.ts';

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

// TEST ONLY: this payer lives in the fake chain's time (clock.ts).
moveClockAhead();

const ledger = new Ledger(needed('--ledger'), TESTNET);
const intentId = option('--intent');

// For the fault "killed during recovery": stop at the moment the chain is
// asked about this payment, which is after recovery has written down that
// it does not know the outcome and before it has an answer.
const reader = chainReaderFor(TESTNET, process.env.RPC_URL ?? TESTNET.rpcUrl);
const mine = intentId === undefined ? undefined : intentStatus(ledger.all(), intentId).open?.id;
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

/**
 * Ask again, free, for every answer this ledger shows as paid for and not
 * received, and record the ones that come: a fact beside the payment, which
 * moves nothing. The payment server does the same by itself.
 */
async function fetchLostAnswers(): Promise<void> {
  for (const payment of ledger.all()) {
    if (payment.state !== 'completed' || payment.delivered || payment.request.resource === undefined) continue;
    const again = await redeliver(payment.request.resource, { network: TESTNET.id, asset: TESTNET.token.address, httpTimeoutMs: HTTP_TIMEOUT_MS, reference: payment.id, context: payment.providerContext });
    if (again.outcome !== 'answer') continue;
    let body: Buffer;
    try {
      body = Buffer.from(await again.response.arrayBuffer());
    } catch {
      continue; // cut short on the way: it is asked for again in a later life
    }
    ledger.recordDelivery(payment.id, { bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), complete: true });
  }
}

// What a process does first, every time it starts.
await engine.recover();
await fetchLostAnswers();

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
  // Recovery has just run, so the ledger says of every earlier attempt what the chain says.
  const result = await engine.payIntent({ agentId: 'bench', asset: 'USDC', resource: needed('--url'), amount, destination: payTo, intentId: needed('--intent') }, policy);
  // A payment that completed just now with its answer lost on the way is asked for at once.
  await fetchLostAnswers();
  const payment = result.payment!;
  // Which attempt the payment described is: the failed ones before it, plus one.
  const attempts = intentStatus(ledger.all(), result.intentId!).payments.filter((made: Payment) => made.state !== 'rejected');
  const attempt = result.attempt ?? attempts.findIndex((made: Payment) => made.id === payment.id) + 1;
  const said: string[] = [payment.state];
  if (attempt > 1) said.push(`attempt ${attempt}`);
  if (result.outcome !== 'paid') said.push('nothing sent: the ledger already had this payment');
  say(`result ${said.join(', ')}`);
}
ledger.close();
