/**
 * A payer that sends a transfer, as the tests run it: one process, one
 * transfer, and a place to be killed at every point on the way.
 *
 * It does what a process using the engine does. It opens its ledger, asks
 * the chain about every payment a former life left open, and then sends the
 * transfer it was given with `Engine.payIntent`: while an attempt is open, or
 * once one completed, it sends nothing; after one the chain has shown failed,
 * it makes a new payment for the same intent, up to three in all.
 *
 *   node bench/transfer.ts --ledger <file> --facilitator <address> --to <address> --amount <units>
 *                          --intent <intent id> --budget <units> [--pause-at <point>]
 *   node bench/transfer.ts --ledger <file> --facilitator <address> --recover [--intent <intent id> --pause-at <point>]
 *
 * The points it can be told to stop at, and what is true at each:
 *
 *   wrote-created      the payment is on disk as `created`; the rule has not been asked
 *   wrote-authorized   the rule allowed it; the intent to send is not on disk
 *   wrote-submitting   the intent to send is on disk; nothing is signed
 *   signed             the authorisation is signed; nothing has left this machine
 *   answered           the facilitator's answer has arrived whole; none of it is on disk
 *   wrote-submitted    what the facilitator reported is on disk
 *   wrote-unknown      a later life has written that it does not know; the chain has not been asked
 *   recovery           the chain is being asked about this intent's open payment
 *
 * The points between `signed` and `answered` are the facilitator's, and the
 * test kills this process from there (see `FacilitatorServer.at`).
 *
 * The wallet is EVM_PRIVATE_KEY, a TEST wallet, and the chain is read at
 * RPC_URL. It sends on Base Sepolia or on the tests' fake of it and on
 * nothing else, and refuses to start beside a wallet for real funds.
 *
 * What it prints is described in supervisor.ts. One more line:
 *
 *   violation <words>  it did something recovery must never do. A test that
 *                      sees this line fails.
 */
import { generateKeyPairSync } from 'node:crypto';
import { writeSync } from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { Engine, intentStatus, Ledger, signPolicy, TERMINAL, type Payment } from '@withanchor/core';
import { chainReaderFor, networkNamed, nonceFor, TransferAdapter, transferResource, type ChainReader, type TypedDataSigner } from '@withanchor/x402';
import { moveClockAhead } from './clock.ts';

const TESTNET = networkNamed('base-sepolia'); // Not a setting.
const HTTP_TIMEOUT_MS = Number(process.env.BENCH_HTTP_TIMEOUT_MS ?? 5000);

if (process.env.EVM_PRIVATE_KEY_MAINNET !== undefined) throw new Error('the tests do not run beside a wallet for real funds');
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
const isMine = (payment: Payment) => intentId !== undefined && payment.request.intentId === intentId;

// A place to stop just after each ledger write for this intent: the write is
// on disk, and nothing that follows it has happened.
if (pauseAt?.startsWith('wrote-')) {
  const state = pauseAt.slice('wrote-'.length);
  const create = ledger.create.bind(ledger);
  const transition = ledger.transition.bind(ledger);
  ledger.create = (...given) => {
    const payment = create(...given);
    return state === 'created' && isMine(payment) ? pause(pauseAt) : payment;
  };
  ledger.transition = (...given) => {
    const payment = transition(...given);
    return payment.state === state && isMine(payment) ? pause(pauseAt) : payment;
  };
}

// For "killed during recovery": stop at the moment the chain is asked about
// this intent's open payment, which is after recovery has written down that
// it does not know the outcome and before it has an answer.
const reader = chainReaderFor(TESTNET, process.env.RPC_URL ?? TESTNET.rpcUrl);
const mine = intentId === undefined ? undefined : intentStatus(ledger.all(), intentId).open?.id;
const chain: ChainReader = {
  ...reader,
  authorizationUsed: (token, authorizer, nonce) =>
    pauseAt === 'recovery' && mine !== undefined && nonce === nonceFor(mine) ? pause('recovery') : reader.authorizationUsed(token, authorizer, nonce),
};

const account = privateKeyToAccount(key);
const signer: TypedDataSigner = {
  address: account.address,
  signTypedData: async (data) => {
    const signature = await account.signTypedData(data);
    return pauseAt === 'signed' ? pause('signed') : signature;
  },
};

// Recovery reads the chain and contacts nobody. A request made while it runs
// is said out loud, so that the test fails, and is not made.
let recovering = false;
const guardedFetch: typeof fetch = async (input, init) => {
  if (recovering) {
    say('violation recovery made an HTTP request');
    throw new Error('recovery sends nothing');
  }
  const response = await fetch(input, init);
  if (pauseAt !== 'answered') return response;
  await response.clone().arrayBuffer(); // The whole answer is here.
  return pause('answered');
};

const developer = generateKeyPairSync('ed25519');
const engine = new Engine({
  ledger,
  provider: new TransferAdapter({
    signer,
    chain,
    network: TESTNET.id,
    asset: TESTNET.token.address,
    facilitatorUrl: needed('--facilitator'),
    fetch: guardedFetch,
    httpTimeoutMs: HTTP_TIMEOUT_MS,
  }),
  developerPublicKey: developer.publicKey,
  submitTimeoutMs: 4 * HTTP_TIMEOUT_MS,
});

// What a process does first, every time it starts.
recovering = true;
await engine.recover();
recovering = false;

// This file ends by running out of work and never calls process.exit: on
// Windows, exiting straight after a fetch has been seen to abort Node.
if (args.includes('--recover')) {
  say(`result recovered, ${ledger.all().filter((payment) => !TERMINAL.has(payment.state)).length} still open`);
} else {
  const to = needed('--to');
  const amount = needed('--amount');
  const policy = signPolicy(
    {
      id: 'pol_bench',
      version: 1,
      agentId: 'bench',
      asset: 'USDC',
      maxPerPayment: amount,
      maxTotal: needed('--budget'),
      allowedDestinations: [to],
      notBefore: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    developer.privateKey,
  );
  // Recovery has just run, so the ledger says of every earlier attempt what the chain says.
  const result = await engine.payIntent({ agentId: 'bench', asset: 'USDC', resource: transferResource(), amount, destination: to, intentId: needed('--intent') }, policy);
  const payment = result.payment!;
  // Which attempt the payment described is: the failed ones before it, plus one.
  const attempts = intentStatus(ledger.all(), result.intentId!).payments.filter((made: Payment) => made.state !== 'rejected' && made.state !== 'created' && made.state !== 'authorized');
  const attempt = result.attempt ?? attempts.findIndex((made: Payment) => made.id === payment.id) + 1;
  const said: string[] = [payment.state];
  if (attempt > 1) said.push(`attempt ${attempt}`);
  if (result.outcome !== 'paid') said.push('nothing sent: the ledger already had this payment');
  say(`result ${said.join(', ')}`);
}
ledger.close();
