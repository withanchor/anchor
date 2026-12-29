/**
 * How long the buyer waits for a paid answer.
 *
 * An authorisation can be used until its `validBefore`, and a seller may
 * settle it at any moment before that. A buyer that stops waiting sooner can
 * be charged for an answer it is no longer there to receive. So, unless a
 * caller gives its own limit, the paid request waits until the authorisation
 * it carries has expired: as long as what was signed can be used, and no
 * longer. Reading the price is a different wait, and keeps its own limit.
 *
 * The seller here is a small local server that states its terms and then
 * never answers a paid request. Faked: the chain (see fakes.ts). No network
 * is touched and nothing settles.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy, type QuotedPaymentRequest } from '@withanchor/core';
import { DEFAULT_HTTP_TIMEOUT_MS, DEFAULT_MAX_VALIDITY_SECONDS, X402Adapter, type X402Options } from '../src/index.ts';
import { FakeChain, NETWORK, USDC } from './fakes.ts';

const PRICE = '10000';
const buyer = privateKeyToAccount(generatePrivateKey());
const payTo = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const chain = new FakeChain();

/** What the seller states for a path, and how it behaves. */
interface Terms {
  /** The seller's own limit on the authorisation's validity, when it states one. */
  maxTimeoutSeconds?: number;
  /** Hold the unpaid answer, the one that states the price, this long. */
  priceDelayMs?: number;
  /** Answer a paid request after this long, with a settlement. Default: never answer. */
  answerAfterMs?: number;
}
const routes: Record<string, Terms> = {
  '/never': {},
  '/short': { maxTimeoutSeconds: 2 },
  '/slow-price': { priceDelayMs: 1500 },
  '/late': { answerAfterMs: 1200 },
};
/** When each paid request arrived, by path, in milliseconds. */
const paidAt = new Map<string, number>();

let server: Server;
let origin: string;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://seller').pathname;
    const terms = routes[path];
    if (!terms) return void res.writeHead(404).end();
    if (req.headers['payment-signature'] === undefined) {
      const required = {
        x402Version: 2,
        resource: { url: origin + path, description: 'A report', mimeType: 'application/json' },
        accepts: [
          {
            scheme: 'exact',
            network: NETWORK,
            asset: USDC,
            amount: PRICE,
            payTo,
            ...(terms.maxTimeoutSeconds === undefined ? {} : { maxTimeoutSeconds: terms.maxTimeoutSeconds }),
            extra: { name: 'USDC', version: '2' },
          },
        ],
      };
      const state = () => res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') }).end();
      return void (terms.priceDelayMs ? setTimeout(state, terms.priceDelayMs) : state());
    }
    paidAt.set(path, Date.now());
    if (terms.answerAfterMs !== undefined) {
      const settled = { success: true, transaction: `0x${'ab'.repeat(32)}`, network: NETWORK };
      setTimeout(() => res.writeHead(200, { 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(settled)).toString('base64') }).end('{"report":42}'), terms.answerAfterMs);
    }
    // Otherwise: paid, and never answered. The connection is left open until the buyer gives up.
  });
  server.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

const rule = () =>
  signPolicy(
    {
      id: 'pol_wait',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [payTo],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

const request = (path: string): QuotedPaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: origin + path, maxAmount: '20000' });

/** An engine whose own limit is far away, so the adapter's wait is the one that ends a call. */
function setup(options: Partial<X402Options> = {}) {
  const adapter = new X402Adapter({ signer: buyer, chain, network: NETWORK, asset: USDC, ...options });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'x402-wait-')), 'wait.ledger.jsonl'));
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 12_000 });
  return { adapter, ledger, engine };
}

/** Pay, and say how long the call took and how long after the intent was written it ended. */
async function timed(engine: Engine, path: string) {
  const started = Date.now();
  const result = await engine.payUpTo(request(path), rule());
  const ended = Date.now();
  const payment = result.payment!;
  return { payment, reason: result.reason, tookMs: ended - started, sinceIntentMs: ended - Date.parse(payment.history.find((entry) => entry.to === 'submitting')!.at) };
}

test('with no limit given, a paid request is waited for until its authorisation expires', async () => {
  // Signed for 3 seconds. The seller never answers. The buyer's wait must end
  // when those 3 seconds do: not at the 30 seconds an HTTP call is given
  // otherwise, and not at the engine's limit, which is 12 seconds here.
  const { engine } = setup({ maxValiditySeconds: 3 });
  const { payment, reason, sinceIntentMs } = await timed(engine, '/never');
  assert.equal(payment.state, 'unknown', 'a paid request with no answer is unknown, as before');
  assert.ok(sinceIntentMs >= 1900, `the buyer stopped waiting ${sinceIntentMs} ms after the intent, while the authorisation could still be used`);
  assert.ok(sinceIntentMs < 6000, `the buyer was still waiting ${sinceIntentMs} ms after the intent, for an authorisation that expired at 3000`);
  assert.doesNotMatch(reason ?? '', /no answer after 12000 ms/, 'the engine\'s own limit ended the call, not the adapter\'s wait');
});

test('a seller that states a shorter validity is waited for that long', async () => {
  // The adapter would sign for 60 seconds; the seller's 402 caps it at 2, so
  // the authorisation is signed for 2 and the wait is 2.
  const { engine } = setup();
  const { payment, sinceIntentMs } = await timed(engine, '/short');
  assert.equal(payment.state, 'unknown');
  assert.ok(sinceIntentMs >= 1000 && sinceIntentMs < 6000, `the buyer waited ${sinceIntentMs} ms for an authorisation signed for 2000`);
});

test('an answer that comes inside the validity is taken, however long an HTTP call is given otherwise', async () => {
  const { engine } = setup({ maxValiditySeconds: 4 });
  const { payment, tookMs } = await timed(engine, '/late');
  assert.equal(payment.state, 'submitted', 'the seller answered with a settlement before the authorisation expired');
  assert.ok(tookMs < 4000, `a seller that answers in 1.2 seconds was waited for ${tookMs} ms`);
});

test('a limit the caller gives is still the limit, for the paid request too', async () => {
  const { engine } = setup({ httpTimeoutMs: 300 });
  const { payment, tookMs } = await timed(engine, '/never');
  assert.equal(payment.state, 'unknown');
  assert.ok(tookMs < 3000, `the caller gave 300 ms and the call took ${tookMs}`);
});

test('reading the price keeps its own limit: a short validity does not cut it', async () => {
  // The price takes 1.5 seconds to come and the authorisation is signed for
  // 1. If the validity were the limit of every request, the price would
  // never be read. It is read, the payment is sent, and the paid request is
  // then given a short last wait, since the seller can still refuse it.
  const { engine } = setup({ maxValiditySeconds: 1 });
  paidAt.delete('/slow-price');
  const { payment, tookMs } = await timed(engine, '/slow-price');
  assert.ok(paidAt.has('/slow-price'), 'the price was read and the paid request was sent');
  assert.equal(payment.state, 'unknown');
  // Far below the 30 seconds a request is given otherwise, with room for a machine that is slow today.
  assert.ok(tookMs < 12_000, `the call took ${tookMs} ms`);
});

test('the limits, as numbers: the price is given 30 seconds, and a payment is signed for 60', () => {
  assert.equal(DEFAULT_HTTP_TIMEOUT_MS, 30_000);
  assert.equal(DEFAULT_MAX_VALIDITY_SECONDS, 60);
});
