/**
 * Anchor's payer over MPP, as the chaos run starts it: one process, one
 * payment. It is `anchor.ts` with the MPP adapter in place of the x402 one,
 * and nothing else changed: it opens its ledger, asks the chain about every
 * payment a former life left open, and then pays for the intent it was
 * given with `Engine.payIntent`.
 *
 *   node bench/anchor-mpp.ts --ledger <file> --url <paid URL> --pay-to <address> --amount <units>
 *                            --intent <intent id> --budget <units> [--pause-at intent|recovery]
 *   node bench/anchor-mpp.ts --ledger <file> --recover
 *
 * The wallet is EVM_PRIVATE_KEY, a TEST wallet made for the run, and the
 * chain is read at RPC_URL, which must be the run's own fake of Tempo's
 * test network on this machine. It refuses any other endpoint, and refuses
 * to start beside a wallet for real funds.
 *
 * What it prints is described in supervisor.ts.
 */
import { generateKeyPairSync } from 'node:crypto';
import { writeSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { Engine, intentStatus, Ledger, signPolicy, TERMINAL, type Payment } from '@withanchor/core';
import { MppAdapter, mppNetworkNamed, signingHash, tempoChainReaderFor, tempoNonceFor, type TempoChainReader, type TempoSigner } from '@withanchor/mpp';
import { moveClockAhead } from './clock.ts';

const TESTNET = mppNetworkNamed('tempo-moderato'); // Not a setting.
const HTTP_TIMEOUT_MS = Number(process.env.BENCH_HTTP_TIMEOUT_MS ?? 5000);

if (process.env.EVM_PRIVATE_KEY_MAINNET !== undefined) throw new Error('the chaos run does not start beside a wallet for real funds');
const key = process.env.EVM_PRIVATE_KEY as `0x${string}` | undefined;
if (!key) throw new Error('Set EVM_PRIVATE_KEY (a TEST wallet only)');
const rpcUrl = process.env.RPC_URL ?? '';
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rpcUrl)) throw new Error("this payer pays on the chaos run's own fake chain on this machine, and on nothing else");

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
const reader = tempoChainReaderFor(TESTNET, rpcUrl);
const mine = intentId === undefined ? undefined : intentStatus(ledger.all(), intentId).open?.id;
const chain: TempoChainReader = {
  findTransfer: (token, sender, nonce, ...rest) => (pauseAt === 'recovery' && mine !== undefined && nonce === tempoNonceFor(mine) ? pause('recovery') : reader.findTransfer(token, sender, nonce, ...rest)),
  transferIn: (...lookup) => reader.transferIn(...lookup),
  // What "failed" rests on: the window's blocks, read whole.
  searchBlocks: (...lookup) => reader.searchBlocks(...lookup),
};

// The key stays in this process, as a test wallet's does: the signer here is the account itself.
const account = privateKeyToAccount(key);
const signer: TempoSigner = { address: account.address, signTempoTransfer: (transfer) => account.sign({ hash: signingHash(transfer) }) };

const developer = generateKeyPairSync('ed25519');
const engine = new Engine({
  ledger,
  provider: new MppAdapter({
    signer,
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
      id: 'pol_bench_mpp',
      version: 1,
      agentId: 'bench',
      asset: TESTNET.token.label,
      maxPerPayment: amount,
      maxTotal: needed('--budget'),
      allowedDestinations: [payTo],
      notBefore: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    developer.privateKey,
  );
  // Recovery has just run, so the ledger says of every earlier attempt what the chain says.
  const result = await engine.payIntent({ agentId: 'bench', asset: TESTNET.token.label, resource: needed('--url'), amount, destination: payTo, intentId: needed('--intent') }, policy);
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
