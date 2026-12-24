/**
 * A paid endpoint on localhost, built with the official x402 seller SDK and
 * settling through the public x402.org test facilitator on Base Sepolia.
 *
 * First run against the real facilitator on 2026-12-05 (see NOTES.md). The
 * same middleware is exercised in packages/x402/test/x402.test.ts with a fake
 * facilitator; this file only swaps in the real one.
 *
 * Run:  npm run seller
 *
 * It serves two GET routes and one POST route, `/ask`, which says how it is
 * called with the official `bazaar` helper of `@x402/extensions`.
 *
 * PAY_TO in .env is the address that receives the test USDC. Left out, it is
 * an address nobody holds the key to, which is the one the quickstart's rule
 * names.
 */
import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware } from '@x402/express';
import { declareDiscoveryExtension } from '@x402/extensions/bazaar';
import express from 'express';

const NETWORK = 'eip155:84532'; // Base Sepolia
/** Where the test USDC goes when PAY_TO is not set. Nobody holds the key to it. */
const DEFAULT_PAY_TO = '0x000000000000000000000000000000000000dEaD';
const DEFAULT_PORT = 4021;
const payTo = process.env.PAY_TO || DEFAULT_PAY_TO;
if (!/^0x[0-9a-fA-F]{40}$/.test(payTo)) throw new Error('PAY_TO in .env is not an address: 0x and 40 hex digits');
const port = Number(process.env.SELLER_PORT ?? DEFAULT_PORT);

// Print what the facilitator answers to every verify and settle call: when the
// call started, the HTTP status, how long it took, and the whole body. An HTTP
// 200 from /settle is not a settlement; only the body says whether one was
// made, so an outcome nobody expected can be read back from this log. What we
// SEND is never printed: it carries the buyer's signed authorisation.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const call = /\/(verify|settle)$/.exec(url)?.[1];
  if (!call) return realFetch(input, init);
  const started = Date.now();
  console.log(`facilitator: ${new Date(started).toISOString()} ${call} start`);
  try {
    const response = await realFetch(input, init);
    const body = await response
      .clone()
      .text()
      .then((text) => text.replace(/\s+/g, ' ').slice(0, 4000))
      .catch(() => '<body could not be read>');
    console.log(`facilitator: ${new Date().toISOString()} ${call} -> ${response.status} in ${Date.now() - started} ms ${body}`);
    // TEST ONLY, for the live benchmark's "seller dies after settlement": with
    // SELLER_HOLD_AFTER_SETTLE=1 the seller says the settle call has been
    // answered and then waits, for ever, to be killed. It never answers the buyer.
    if (call === 'settle' && process.env.SELLER_HOLD_AFTER_SETTLE === '1') {
      writeSync(1, `seller: holding after settle ${response.status}\n`);
      for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    return response;
  } catch (error) {
    console.log(`facilitator: ${new Date().toISOString()} ${call} error after ${Date.now() - started} ms: ${(error as Error).message}`);
    throw error;
  }
}) as typeof fetch;

const facilitator = new HTTPFacilitatorClient({ url: process.env.FACILITATOR_URL ?? 'https://x402.org/facilitator' });
const resourceServer = new x402ResourceServer(facilitator).register(NETWORK, new ExactEvmScheme());

const app = express();
app.use(
  paymentMiddleware(
    {
      'GET /report': {
        accepts: [{ scheme: 'exact', price: '$0.01', network: NETWORK, payTo }],
        description: 'A paid test report',
        mimeType: 'application/json',
      },
      // Five times the price, for showing a spending rule refuse something.
      'GET /premium': {
        accepts: [{ scheme: 'exact', price: '$0.05', network: NETWORK, payTo }],
        description: 'A dearer paid test report',
        mimeType: 'application/json',
      },
      // A route that exists only as a POST, declared as the official packages declare one.
      'POST /ask': {
        accepts: [{ scheme: 'exact', price: '$0.01', network: NETWORK, payTo }],
        description: 'A paid test answer to a question',
        mimeType: 'application/json',
        extensions: declareDiscoveryExtension({ method: 'POST', bodyType: 'json', input: { query: 'what to ask' }, inputSchema: { properties: { query: { type: 'string' } }, required: ['query'] } } as never),
      },
    },
    resourceServer,
  ),
);
app.get('/report', (_req, res) => res.json({ report: 'paid content', at: new Date().toISOString() }));
app.get('/premium', (_req, res) => res.json({ report: 'premium paid content', at: new Date().toISOString() }));
// The body as it arrived: its size and its hash are sent back, so that a buyer can see the seller was given what it sent.
app.post('/ask', express.raw({ type: () => true, limit: '64kb' }), (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  res.json({ answer: 'paid content for a POST', bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), at: new Date().toISOString() });
});
app.listen(port, () => {
  console.log(`seller: http://localhost:${port}/report costs 0.01 test USDC, paid to ${payTo}`);
  console.log(`seller: http://localhost:${port}/premium costs 0.05 test USDC, paid to ${payTo}`);
  console.log(`seller: POST http://localhost:${port}/ask costs 0.01 test USDC, paid to ${payTo}`);
});
