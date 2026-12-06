/**
 * The naive payer. A BASELINE FOR COMPARISON ONLY: do not use it to pay for
 * anything. It is here to be measured against Anchor, it is run only by the
 * benchmark, and no package exports it.
 *
 * It does what a simple x402 client loop does. It asks the seller what it
 * wants, has the official x402 client sign a payment, sends it, and reads
 * the answer. When that does not end in an answer (a timeout, a dropped
 * connection, an error from the seller) it starts again from the top. The
 * official client makes a new random nonce for every payment it signs, so
 * every attempt is a payment the token contract has never seen.
 *
 * It keeps no record. When its process dies and is started again, it knows
 * nothing of what it did before and pays as if for the first time.
 *
 *   node bench/naive.ts --url <paid URL> [--pause-at before-send]
 *
 * The wallet is EVM_PRIVATE_KEY, a TEST wallet. It pays on Base Sepolia or
 * on the benchmark's fake of it and on nothing else: that is the only
 * network the client below is given, and this file refuses to start beside
 * a wallet for real funds.
 *
 * What it prints is described in supervisor.ts.
 */
import { writeSync } from 'node:fs';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';

const TEST_NETWORK = 'eip155:84532'; // Base Sepolia. Not a setting.
const ATTEMPTS = 3;
const HTTP_TIMEOUT_MS = Number(process.env.BENCH_HTTP_TIMEOUT_MS ?? 5000);

if (process.env.EVM_PRIVATE_KEY_MAINNET !== undefined) throw new Error('the naive payer does not run beside a wallet for real funds');
const key = process.env.EVM_PRIVATE_KEY as `0x${string}` | undefined;
if (!key) throw new Error('Set EVM_PRIVATE_KEY (a TEST wallet only)');

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const url = option('--url');
if (!url) throw new Error('--url is needed: the paid URL');
const pauseAt = option('--pause-at');

const say = (line: string) => void writeSync(1, `${line}\n`);
/** Say where this process is and wait there, for ever, to be killed. */
const pause = (point: string): never => {
  say(`at ${point}`);
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
};

const client = new x402HTTPClient(new x402Client().register(TEST_NETWORK, new ExactEvmScheme(privateKeyToAccount(key))));

// This file ends by running out of work and never calls process.exit: on
// Windows, exiting straight after a fetch has been seen to abort Node.
let why = 'no attempt was made';
let paidWith: string | undefined;
for (let attempt = 1; attempt <= ATTEMPTS && paidWith === undefined; attempt += 1) {
  let sent = false;
  let answered = false;
  try {
    const asked = await fetch(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    void asked.body?.cancel().catch(() => {});
    if (asked.status !== 402) throw new Error(`the seller did not ask for payment (HTTP ${asked.status})`);
    const required = client.getPaymentRequiredResponse((name) => asked.headers.get(name));
    // A new nonce every time: the client draws it at random.
    const payment = await client.createPaymentPayload(required);
    if (pauseAt === 'before-send') pause('before-send');

    sent = true;
    const paid = await fetch(url, { headers: client.encodePaymentSignatureHeader(payment), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    answered = true;
    if (!paid.ok) throw new Error(`the seller answered HTTP ${paid.status}`);
    await paid.arrayBuffer();
    const settled = client.getPaymentSettleResponse((name) => paid.headers.get(name));
    paidWith = settled.transaction;
  } catch (error) {
    // No answer, or not the one hoped for. It does not ask what happened to
    // the payment it sent. It goes round again.
    why = error instanceof Error ? error.message : String(error);
    // For the benchmark's count only: a payment went out and no answer came back.
    if (sent && !answered) say('unanswered');
  }
}
say(paidWith !== undefined ? `result paid ${paidWith}` : `result failed after ${ATTEMPTS} attempts: ${why.replace(/\s+/g, ' ').slice(0, 200)}`);
