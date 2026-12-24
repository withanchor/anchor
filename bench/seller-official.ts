/**
 * The official x402 seller middleware, as the benchmark of sellers runs it:
 * one process, set up the way the Quick Start in the README of
 * `@x402/express` sets it up, with nothing of Anchor's in it. A BASELINE
 * FOR COMPARISON ONLY: it is run only by the benchmark, against the
 * benchmark's fake facilitator on this machine.
 *
 * The paid route passes the request on to the API the benchmark runs, so
 * that both sellers stand in front of the same API and every answer can be
 * counted where it was made.
 *
 *   node bench/seller-official.ts --facilitator <url> --upstream <url> --pay-to <address> [--port <n>]
 *
 * It holds no wallet and no key. It prints `listening <origin>` once it
 * takes requests, and never ends by itself: the benchmark kills it.
 */
import { writeSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import express from 'express';

const TEST_NETWORK = 'eip155:84532'; // Base Sepolia. Not a setting.
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/;

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const needed = (name: string) => {
  const value = option(name);
  if (value === undefined) throw new Error(`${name} is needed`);
  return value;
};
const facilitator = needed('--facilitator');
const upstream = needed('--upstream');
if (!LOCAL.test(facilitator) || !LOCAL.test(upstream)) throw new Error("this seller runs only against the benchmark's fake facilitator and API on this machine");

// From here to `app.listen`, the README's Quick Start, for one network and one route.
const app = express();

const facilitatorClient = new HTTPFacilitatorClient({ url: facilitator });
const resourceServer = new x402ResourceServer(facilitatorClient).register(TEST_NETWORK, new ExactEvmScheme());

app.use(
  paymentMiddleware(
    {
      'GET /report': {
        accepts: [{ scheme: 'exact', price: '$0.01', network: TEST_NETWORK, payTo: needed('--pay-to') }],
        description: 'A paid report',
      },
    },
    resourceServer,
  ),
);

app.get('/report', async (req, res) => {
  try {
    const answer = await fetch(upstream + req.originalUrl);
    res.status(answer.status).json(await answer.json());
  } catch {
    res.status(502).json({ error: 'the API could not be reached' });
  }
});

const server = app.listen(Number(option('--port') ?? 0), '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
// The middleware sets itself up on its first request. That request is made here, unpaid, so that no purchase pays for the start.
await fetch(`${origin}/report`).then((response) => response.arrayBuffer());
writeSync(1, `listening ${origin}\n`);
