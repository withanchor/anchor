/**
 * A paid endpoint on localhost, built with the official x402 seller SDK and
 * settling through the public x402.org test facilitator on Base Sepolia.
 *
 * First run against the real facilitator on 2026-12-05 (see NOTES.md). The
 * same middleware is exercised in packages/x402/test/x402.test.ts with a fake
 * facilitator; this file only swaps in the real one.
 *
 * Run:  npm run seller      (needs PAY_TO in .env)
 */
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware } from '@x402/express';
import express from 'express';

const NETWORK = 'eip155:84532'; // Base Sepolia
const payTo = process.env.PAY_TO;
if (!payTo) throw new Error('Set PAY_TO in .env to the address that should receive the test USDC');
const port = Number(process.env.SELLER_PORT ?? 4021);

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
    },
    resourceServer,
  ),
);
app.get('/report', (_req, res) => res.json({ report: 'paid content', at: new Date().toISOString() }));
app.listen(port, () => console.log(`seller: http://localhost:${port}/report costs 0.01 test USDC, paid to ${payTo}`));
