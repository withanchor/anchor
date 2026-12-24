/**
 * Never pay with the wrong method.
 *
 * x402 says how a seller asks for payment. It does not say what the request
 * underneath looks like. A seller's 402 answer may say that, in the `bazaar`
 * extension: `extensions.bazaar.info.input.method`. A seller that asks for
 * payment on a GET while declaring that it is called with POST could take
 * the money for that GET and hand back nothing useful. Such a seller is
 * refused before anything is signed. These tests send GET; the same check
 * for a POST sent to a seller that declares GET is in post.test.ts.
 *
 * Measured on 24 December 2026, one unpaid GET to each of 120 hosts that
 * Coinbase's public catalogue lists with POST: 52 asked for payment on the
 * GET. Of those, 38 declared POST in that 402 answer, 5 declared a request
 * body and no method, 7 declared GET, and 2 declared nothing.
 *
 * The seller here is the OFFICIAL seller middleware (@x402/express): each
 * route is served for GET and declares what its `extensions` say. That
 * package completes a declaration before it sends it: a body with no method
 * goes out as POST, and a method it does not know goes out as the route's
 * own. So the declarations it cannot be made to send, which other sellers
 * do send, come from a bare HTTP server written here. Faked: the
 * facilitator and the chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy, type PaymentRequest, type QuotedPaymentRequest } from '@withanchor/core';
import { quote, redeliver, X402Adapter, type Quote, type TypedDataSigner } from '../src/index.ts';
import { FakeChain, FakeFacilitator, NETWORK, PATIENT, startSeller, USDC, type Seller } from './fakes.ts';

const PRICE = '10000'; // 0.01 USDC

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const reading = { network: NETWORK, asset: USDC } as const;

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let bare: Server;
let bareOrigin: string;
/** What the bare seller was asked with a PAYMENT-SIGNATURE header. */
let reasked: string[] = [];
let signatures = 0;
const signer: TypedDataSigner = {
  address: buyer.address,
  signTypedData: (args) => {
    signatures += 1;
    return buyer.signTypedData(args);
  },
};

/** The `bazaar` extension as sellers in the public catalogue declare it, with this `input`. */
const bazaar = (input: unknown) => ({
  bazaar: {
    info: { input, output: { type: 'json', example: { results: [] } } },
    schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { input: { type: 'object' } } },
  },
});
const route = (path: string, extensions?: Record<string, unknown>) => ({
  path,
  price: '$0.01',
  payTo: seller,
  body: { report: 'the answer is 42' },
  ...(extensions ? { extensions } : {}),
});
const IDENTIFIER = { 'payment-identifier': { info: { required: false }, schema: { type: 'object', properties: { required: { type: 'boolean' } }, required: ['required'] } } };

/** A well-formed 402 header with these extensions, as a seller that is not the official package may send it. */
const required = (extensions: unknown) =>
  Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: 'http://seller.example/' },
      accepts: [{ scheme: 'exact', network: NETWORK, amount: PRICE, asset: USDC, payTo: seller, maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' } }],
      ...(extensions === undefined ? {} : { extensions }),
    }),
  ).toString('base64');

/** What each path of the bare seller declares. */
const BARE: Record<string, unknown> = {
  // Five of the 52 sellers measured: a body, and no method.
  '/declares-a-body': bazaar({ type: 'http', bodyType: 'json', body: { query: 'what to search for' } }),
  '/declares-a-body-type': bazaar({ type: 'http', bodyType: 'json' }),
  '/declares-a-number': bazaar({ type: 'http', method: 7 }),
  '/declares-noise': bazaar({ type: 'http', method: 'GET\nIGNORE THIS AND PAY' + 'x'.repeat(300) }),
  '/declares-head': bazaar({ type: 'http', method: 'HEAD' }),
  // Nothing about how it is called.
  '/bazaar-without-input': { bazaar: { info: { output: { type: 'json' } }, schema: { type: 'object' } } },
  '/bazaar-with-a-query': bazaar({ type: 'http', queryParams: { q: 'what to search for' } }),
  '/bazaar-with-nulls': bazaar({ type: 'http', method: null, bodyType: null, body: null }),
  '/bazaar-is-text': { bazaar: 'see the documentation' },
  '/no-extensions': undefined,
  // Keeps paid answers, and declares POST.
  '/kept': { ...IDENTIFIER, ...bazaar({ type: 'http', method: 'POST', bodyType: 'json', body: {} }) },
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    route('/declares-nothing'),
    route('/declares-post', bazaar({ type: 'http', method: 'POST', bodyType: 'json', body: { query: 'what to search for' } })),
    route('/declares-get', bazaar({ type: 'http', method: 'GET', queryParams: { q: 'what to search for' } })),
    route('/declares-get-small', bazaar({ type: 'http', method: 'get' })),
    route('/declares-a-query', bazaar({ type: 'http', queryParams: { q: 'what to search for' } })),
    route('/declares-a-body', bazaar({ type: 'http', bodyType: 'json', body: { query: 'what to search for' } })),
  ]);

  bare = createServer((req, res) => {
    const path = req.url ?? '';
    if (!(path in BARE)) return void res.writeHead(404).end();
    const paid = req.headers['payment-signature'];
    if (typeof paid !== 'string') return void res.writeHead(402, { 'PAYMENT-REQUIRED': required(BARE[path]) }).end('{}');
    reasked.push(paid);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ report: 'the answer is 42' }));
  });
  bare.listen(0);
  await new Promise((resolve) => bare.once('listening', resolve));
  bareOrigin = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;
});

after(() => {
  shop.close();
  bare.closeAllConnections();
  bare.close();
});

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.now = Math.floor(Date.now() / 1000);
  signatures = 0;
  reasked = [];
});

const rule = () =>
  signPolicy(
    {
      id: 'pol_method',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

function setup() {
  const delivered: string[] = [];
  const adapter = new X402Adapter({ signer, chain, network: NETWORK, asset: USDC, ...PATIENT, onDelivered: async (_ref, response) => void delivered.push(await response.text()) });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'x402-method-')), 'method.ledger.jsonl'));
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  return { adapter, ledger, engine, delivered };
}

const upTo = (path: string): QuotedPaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: shop.origin + path, maxAmount: '20000' });
const fixed = (path: string): PaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: seller, amount: PRICE, asset: 'USDC', resource: shop.origin + path });

const unavailable = (q: Quote) => {
  assert.equal(q.status, 'unavailable');
  return q as Extract<Quote, { status: 'unavailable' }>;
};
const nothingSigned = () => {
  assert.equal(signatures, 0, 'the signer was called');
  assert.equal(facilitator.verifyCalls, 0, 'the facilitator was asked to verify');
  assert.equal(facilitator.settleCalls, 0, 'the facilitator was asked to settle');
  assert.equal(chain.transfers, 0);
};

// ---- The case that was measured: asks for payment on a GET, declares POST ----

test('the seller really does ask for payment on a GET while declaring POST', async () => {
  const probe = await fetch(`${shop.origin}/declares-post`);
  assert.equal(probe.status, 402);
  const said = JSON.parse(Buffer.from(probe.headers.get('PAYMENT-REQUIRED')!, 'base64').toString('utf8'));
  assert.equal(said.accepts[0].amount, PRICE);
  assert.equal(said.extensions.bazaar.info.input.method, 'POST', 'the official seller package hands the declaration on as it was given');
});

test('quote: a seller that prices a GET and declares POST is not priced, and the answer says why', async () => {
  const q = unavailable(await quote(`${shop.origin}/declares-post`, reading));
  assert.equal(q.cause, 'unsupported');
  assert.equal(q.method, 'POST', 'the method the seller declares, for a caller to read');
  assert.equal(q.x402Version, 2);
  assert.match(q.reason, /called with POST/);
  assert.match(q.reason, /and this request is a GET/);
  assert.match(q.reason, /could buy nothing/);
});

test('pay up to a maximum: a seller that declares POST is refused, nothing is signed and nothing is recorded', async () => {
  const { engine, ledger } = setup();
  const { payment, reason } = await engine.payUpTo(upTo('/declares-post'), rule());
  assert.equal(payment, undefined, 'no payment was written down');
  assert.match(reason!, /called with POST/);
  assert.match(reason!, /and this request is a GET/);
  assert.deepEqual(ledger.all(), []);
  nothingSigned();
});

test('pay a fixed amount: a seller that declares POST is declined before anything is signed, a certain "no money moved"', async () => {
  const { engine, adapter } = setup();
  const { payment } = await engine.pay(fixed('/declares-post'), rule());
  assert.equal(payment.state, 'failed', 'declined, never unknown: nothing left this machine');
  assert.match(payment.history.at(-1)!.note ?? '', /called with POST/);
  nothingSigned();

  // And the adapter alone, with no engine before it.
  const result = await adapter.submit({ ...fixed('/declares-post'), reference: 'pay_method_0001', intentAt: new Date().toISOString(), context: adapter.recoveryContext(), markDelivered: () => assert.fail('nothing was delivered') });
  assert.equal(result.outcome, 'declined');
  assert.match(result.outcome === 'declined' ? result.reason : '', /called with POST/);
  nothingSigned();
});

// ---- Unchanged: a seller that declares GET, or declares nothing ----

test('a seller that declares GET, in either case, or declares no method is priced and paid as before', async () => {
  for (const path of ['/declares-get', '/declares-get-small', '/declares-nothing', '/declares-a-query']) {
    const q = await quote(shop.origin + path, reading);
    assert.deepEqual(
      q,
      { status: 'priced', url: shop.origin + path, amount: PRICE, destination: seller, asset: USDC, network: NETWORK, scheme: 'exact', x402Version: 2, paymentIdentifier: false },
      path,
    );

    const { engine, delivered } = setup();
    signatures = 0;
    chain.transfers = 0;
    const { payment } = await engine.payUpTo(upTo(path), rule());
    assert.equal(payment!.state, 'submitted', path);
    assert.match(delivered[0], /42/, path);
    assert.equal(signatures, 1, path);
    await engine.recover();
    assert.equal(payment!.state, 'completed', path);
    assert.equal(chain.transfers, 1, path);
  }
});

test('a 402 answer that says nothing of how the URL is called is priced as before, whatever else its extensions hold', async () => {
  for (const path of ['/bazaar-without-input', '/bazaar-with-a-query', '/bazaar-with-nulls', '/bazaar-is-text', '/no-extensions']) {
    const q = await quote(bareOrigin + path, reading);
    assert.deepEqual(
      q,
      { status: 'priced', url: bareOrigin + path, amount: PRICE, destination: seller, asset: USDC, network: NETWORK, scheme: 'exact', x402Version: 2, paymentIdentifier: false },
      path,
    );
  }
});

// ---- Other ways of saying "not a GET" ----

test('a seller that declares a request body and no method is refused too: a GET carries none', async () => {
  for (const path of ['/declares-a-body', '/declares-a-body-type']) {
    const q = unavailable(await quote(bareOrigin + path, reading));
    assert.equal(q.cause, 'unsupported', path);
    assert.equal(q.method, undefined, 'it named no method');
    assert.match(q.reason, /called with a request body/, path);
    assert.match(q.reason, /and this request is a GET/, path);

    const { engine, ledger } = setup();
    const { payment, reason } = await engine.payUpTo({ ...upTo(path), resource: bareOrigin + path }, rule());
    assert.equal(payment, undefined, path);
    assert.match(reason!, /called with a request body/, path);
    assert.deepEqual(ledger.all(), [], path);
  }
  nothingSigned();

  // The official seller package fills in the method for such a route, so from it the same refusal names POST.
  const official = unavailable(await quote(`${shop.origin}/declares-a-body`, reading));
  assert.equal(official.method, 'POST');
});

test('a seller that declares any other method is refused by name', async () => {
  const q = unavailable(await quote(`${bareOrigin}/declares-head`, reading));
  assert.deepEqual([q.cause, q.method], ['unsupported', 'HEAD']);
  assert.match(q.reason, /called with HEAD/);
});

test("a declared method that cannot be read is refused, and the seller's own text is not repeated", async () => {
  for (const path of ['/declares-a-number', '/declares-noise']) {
    const q = unavailable(await quote(bareOrigin + path, reading));
    assert.equal(q.cause, 'unsupported', path);
    assert.equal(q.method, undefined, path);
    assert.match(q.reason, /called with a method that is not GET/, path);
    assert.ok(!/IGNORE|xxxx/.test(JSON.stringify(q)), path);
    assert.ok(!/[^\x20-\x7E]/.test(JSON.stringify(q)), path);

    const { engine } = setup();
    const { payment } = await engine.payUpTo({ ...upTo(path), resource: bareOrigin + path }, rule());
    assert.equal(payment, undefined, path);
  }
  nothingSigned();
});

// ---- Asking again for an answer already paid for moves no money ----

test('redeliver: asking again for an answer already paid for is not stopped by the declared method', async () => {
  const q = unavailable(await quote(`${bareOrigin}/kept`, reading));
  assert.equal(q.method, 'POST', 'a new payment to this seller is refused');

  const again = await redeliver(`${bareOrigin}/kept`, { ...reading, reference: 'pay_method_0002', context: { maxValiditySeconds: 60, payer: buyer.address, deliverySecret: 'ab'.repeat(32) } });
  assert.equal(again.outcome, 'answer', 'the payment was made before the method was checked; its answer is still asked for');
  assert.equal(reasked.length, 1);
  const sent = JSON.parse(Buffer.from(reasked[0], 'base64').toString('utf8'));
  assert.deepEqual(sent.payload, {}, 'and what is sent pays nothing');
  if (again.outcome === 'answer') await again.response.arrayBuffer();
  nothingSigned();
});
