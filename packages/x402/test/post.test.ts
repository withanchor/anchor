/**
 * Paying for a POST with the x402 adapter, through the engine, against the
 * OFFICIAL seller middleware (@x402/express) on localhost.
 *
 * The unpaid question and the paid request are the same request: the same
 * method, the same body, the same content type. A POST is not sent on to
 * wherever a redirect points. And a payment for a POST is held to everything
 * a payment for a GET is: the five cases every adapter gets are here again.
 *
 * Real in these tests: the adapter, the engine, the ledger, the HTTP
 * exchange, the official seller SDK, EIP-712 signing and verification.
 * Faked: the facilitator and the chain (see fakes.ts). No network is touched.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, intentIdFor, Ledger, signPolicy, type IntentPaymentRequest, type Payment, type SubmitRequest } from '@withanchor/core';
import { askSaleStatus, fetchOnNewConnection, nonceFor, paymentIdentifierFor, quote, redeliver, X402Adapter, type TypedDataSigner, type X402Options } from '../src/index.ts';
import { FakeChain, FakeFacilitator, IMPATIENT, NETWORK, PATIENT, startSeller, USDC, type Seller } from './fakes.ts';

const PRICE = '10000'; // 0.01 USDC

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const QUESTION = bytes('{"query":"the weather in Addis Ababa"}');
const OTHER_QUESTION = bytes('{"query":"the weather in Bahir Dar"}');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let bare: Server;
let bareOrigin: string;
let url: string;
let signatures = 0;
/** Every request the adapter sent, as it handed it to `fetch`. */
let sent: Array<{ url: string; method: string; body?: Uint8Array; contentType?: string; redirect?: string; paid: boolean }> = [];
/** Every body that reached the seller's paid handler: only a request the seller took payment for gets there. */
let served: Array<{ body: string; contentType?: string }> = [];

const watchingFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  sent.push({
    url: String(input),
    method: init?.method ?? 'GET',
    ...(init?.body === undefined || init.body === null ? {} : { body: init.body as Uint8Array }),
    ...(headers.has('content-type') ? { contentType: headers.get('content-type')! } : {}),
    ...(init?.redirect === undefined ? {} : { redirect: init.redirect }),
    paid: headers.has('PAYMENT-SIGNATURE'),
  });
  // Sent as the adapter sends by default, on a connection of its own: a kept one that the seller is closing for being idle fails the request.
  return fetchOnNewConnection(input, init);
};

const signer: TypedDataSigner = {
  address: buyer.address,
  signTypedData: (args) => {
    signatures += 1;
    return buyer.signTypedData(args);
  },
};

const bazaar = (input: unknown) => ({
  bazaar: {
    info: { input, output: { type: 'json', example: { results: [] } } },
    schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { input: { type: 'object' } } },
  },
});

const echo = (res: Parameters<NonNullable<Parameters<typeof startSeller>[1][number]['respond']>>[0], received?: { body: Buffer; contentType?: string }) => {
  served.push({ body: received!.body.toString('utf8'), ...(received!.contentType === undefined ? {} : { contentType: received!.contentType }) });
  res.json({ answer: `you asked ${received!.body.length} bytes` });
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/ask', method: 'POST', price: '$0.01', payTo: seller, body: {}, respond: echo },
    { path: '/declares-post', method: 'POST', price: '$0.01', payTo: seller, body: {}, respond: echo, extensions: bazaar({ type: 'http', method: 'POST', bodyType: 'json', body: { query: 'what to ask' } }) },
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
  ]);
  url = `${shop.origin}/ask`;

  // A seller that is not the official package: it sends a POST somewhere else, or says a POST route is called with GET.
  const header = async (path: string, extensions?: unknown) => {
    const probe = await fetch(`${shop.origin}${path}`, { method: 'POST' });
    const required = JSON.parse(Buffer.from(probe.headers.get('PAYMENT-REQUIRED')!, 'base64').toString('utf8'));
    return Buffer.from(JSON.stringify(extensions === undefined ? required : { ...required, extensions })).toString('base64');
  };
  const asks = await header('/ask');
  const declaresGet = await header('/ask', bazaar({ type: 'http', method: 'GET', queryParams: { q: 'what to ask' } }));
  bare = createServer((req, res) => {
    const paid = typeof req.headers['payment-signature'] === 'string';
    req.resume();
    switch (req.url) {
      case '/moved': // before anything is paid
        return void res.writeHead(307, { location: url }).end();
      case '/moved-once-paid': // asks for payment itself, and sends the paid request on
        return paid ? void res.writeHead(307, { location: url }).end() : void res.writeHead(402, { 'PAYMENT-REQUIRED': asks }).end('{}');
      case '/moved-get':
        return void res.writeHead(307, { location: `${shop.origin}/report` }).end();
      case '/declares-get':
        return void res.writeHead(402, { 'PAYMENT-REQUIRED': declaresGet }).end('{}');
      default:
        return void res.writeHead(404).end();
    }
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
  sent = [];
  served = [];
});

const rule = () =>
  signPolicy(
    { id: 'pol_post', version: 1, agentId: 'agent_1', asset: 'USDC', maxPerPayment: '50000', maxTotal: '10000000', allowedDestinations: [seller], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' },
    developer.privateKey,
  );

function setup(path = join(mkdtempSync(join(tmpdir(), 'x402-post-')), 'x402.ledger.jsonl'), adapterOptions: Partial<X402Options> = {}) {
  const delivered: string[] = [];
  const adapter = new X402Adapter({ signer, chain, network: NETWORK, asset: USDC, fetch: watchingFetch, ...PATIENT, onDelivered: async (_ref, response) => void delivered.push(await response.text()), ...adapterOptions });
  const ledger = new Ledger(path);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  return { adapter, ledger, engine, delivered, path };
}

const post = (over: Record<string, unknown> = {}): IntentPaymentRequest =>
  ({ agentId: 'agent_1', asset: 'USDC', resource: url, maxAmount: PRICE, method: 'POST', body: QUESTION, ...over }) as unknown as IntentPaymentRequest;
const intentOf = (payment: Payment) => Math.floor(Date.parse(payment.history.find((e) => e.to === 'submitting')!.at) / 1000);
const MARGIN = 30;
const text = (body: Uint8Array | undefined) => (body === undefined ? undefined : Buffer.from(body).toString('utf8'));

// ---------------------------------------------------------------------------
// The five every adapter gets, for a POST.
// ---------------------------------------------------------------------------

test('post, success: the question and the paid request are the same POST with the same body, and the official seller takes the payment', async () => {
  const { engine, delivered, path } = setup();
  const result = await engine.payIntent(post(), rule());
  assert.equal(result.outcome, 'paid');
  assert.equal(result.payment!.state, 'submitted');
  await engine.recover();
  assert.equal(result.payment!.state, 'completed');
  assert.equal(result.payment!.history.at(-1)!.source, 'verified');
  assert.equal(chain.transfers, 1);

  // Asked once for the engine's price, once before signing, then paid: three requests, and every one the same POST.
  assert.equal(sent.length, 3);
  for (const request of sent) {
    assert.equal(request.url, url);
    assert.equal(request.method, 'POST');
    assert.equal(text(request.body), '{"query":"the weather in Addis Ababa"}');
    assert.equal(request.contentType, 'application/json');
    assert.equal(request.redirect, 'manual');
  }
  assert.deepEqual(sent.map((request) => request.paid), [false, false, true], 'only the last carries a payment');
  // The seller's handler saw the body once: when it was paid for.
  assert.deepEqual(served, [{ body: '{"query":"the weather in Addis Ababa"}', contentType: 'application/json' }]);
  assert.deepEqual(delivered, ['{"answer":"you asked 38 bytes"}']);
  assert.equal(result.payment!.delivered, true);

  const recorded = result.payment!.request as unknown as { method?: string; bodySha256?: string };
  assert.equal(recorded.method, 'POST');
  assert.equal(recorded.bodySha256, sha256(QUESTION));
  assert.ok(!readFileSync(path, 'utf8').includes('Addis Ababa'), 'the body is not in the ledger');
});

test('post, duplicate request: the same POST twice at the same moment is one payment', async () => {
  const { engine, ledger } = setup();
  const [a, b] = await Promise.all([engine.payIntent(post(), rule()), engine.payIntent(post(), rule())]);
  assert.deepEqual([a.outcome, b.outcome].sort(), ['in-progress', 'paid']);
  assert.equal(a.intentId, b.intentId);
  assert.equal(ledger.all().length, 1);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
  assert.equal(served.length, 1);

  // And again while it is still open: nothing is asked of the seller at all.
  const before = sent.length;
  const again = await engine.payIntent(post(), rule());
  assert.equal(again.outcome, 'in-progress');
  assert.equal(sent.length, before + 1, 'only the price is asked: a derived purchase is not known until then');
  assert.equal(sent.at(-1)!.paid, false);
  assert.equal(chain.transfers, 1);
});

test('post, facilitator times out AFTER broadcasting: unknown, then completed from the chain, paid once', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_after_execute';
  const { payment } = await engine.payIntent(post(), rule());
  assert.equal(payment!.state, 'unknown');

  const callsBefore = sent.length;
  await engine.recover();
  assert.equal(payment!.state, 'completed');
  assert.equal(payment!.history.at(-1)!.source, 'verified');
  assert.equal(sent.length, callsBefore, 'recovery must not contact the seller: it has no body to send, and needs none');
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
});

test('post, facilitator times out BEFORE broadcasting: unknown until expiry, then failed, and only then is the POST sent again', async () => {
  const { engine, ledger } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_before_execute';
  const first = await engine.payIntent(post(), rule());
  assert.equal(first.payment!.state, 'unknown');

  facilitator.mode = 'ok';
  await engine.recover();
  assert.equal(first.payment!.state, 'unknown', 'a timeout with no transaction is not a failure while it could still settle');
  const held = await engine.payIntent(post(), rule());
  assert.equal(held.outcome, 'in-progress', 'the same POST is not sent while the first may still move money');
  assert.equal(chain.transfers, 0);

  chain.now = intentOf(first.payment!) + 60 + MARGIN + 1;
  await engine.recover();
  assert.equal(first.payment!.state, 'failed');
  assert.equal(first.payment!.history.at(-1)!.source, 'verified');

  chain.now = Math.floor(Date.now() / 1000); // the chain's clock back with this machine's, for a payment made now
  const retry = await engine.payIntent(post(), rule());
  assert.equal(retry.outcome, 'paid');
  assert.equal(retry.attempt, 2);
  assert.notEqual(retry.payment!.id, first.payment!.id);
  assert.equal(chain.transfers, 1);
  assert.equal(ledger.all().length, 2);
  assert.equal(served.at(-1)!.body, '{"query":"the weather in Addis Ababa"}');
});

test('post, restart mid-payment: recovered from the ledger and the chain, with no HTTP call and no body', async () => {
  const first = setup();
  const id = randomUUID();
  const intentId = intentIdFor({ destination: seller, resource: url, method: 'POST', bodySha256: sha256(QUESTION), amount: PRICE, asset: 'USDC' });
  first.ledger.create(id, { idempotencyKey: intentId, agentId: 'agent_1', destination: seller, amount: PRICE, asset: 'USDC', resource: url, maxAmount: PRICE, intentId, method: 'POST', bodySha256: sha256(QUESTION) });
  first.ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_post', policyVersion: 1 });
  first.ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  first.ledger.close(); // the process dies with the request in flight
  chain.used.add(`${buyer.address.toLowerCase()}:${nonceFor(id)}`); // ...and the payment did settle

  const second = setup(first.path);
  await second.engine.recover();
  assert.equal(second.ledger.get(id)!.state, 'completed');
  assert.equal(sent.length, 0);
  assert.equal(signatures, 0);
  // The purchase is known again from the hash: the same POST now finds it paid for and... a derived purchase may be bought again, as a GET may.
  assert.equal((second.ledger.get(id)!.request as unknown as { bodySha256: string }).bodySha256, sha256(QUESTION));
});

// ---------------------------------------------------------------------------
// Which purchase a request is.
// ---------------------------------------------------------------------------

test('post: the same URL with another body is another purchase, paid for on its own', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_after_execute';
  const first = await engine.payIntent(post(), rule());
  assert.equal(first.payment!.state, 'unknown');

  facilitator.mode = 'ok';
  const other = await engine.payIntent(post({ body: OTHER_QUESTION }), rule());
  assert.equal(other.outcome, 'paid', 'another body is not held back by the first');
  assert.notEqual(other.intentId, first.intentId);
  assert.equal(served.at(-1)!.body, '{"query":"the weather in Bahir Dar"}');
  assert.equal(chain.transfers, 2);
});

test('post: a body that is not text, and a content type of the caller\'s, arrive as they were given', async () => {
  const { engine } = setup();
  const raw = Uint8Array.from([0x00, 0xff, 0x0a, 0x0d, 0x80, 0x7f]);
  const result = await engine.payIntent(post({ body: raw, contentType: 'application/octet-stream' }), rule());
  assert.equal(result.outcome, 'paid');
  assert.deepEqual(Buffer.from(served[0]!.body, 'utf8'), Buffer.from(Buffer.from(raw).toString('utf8'), 'utf8'));
  assert.equal(served[0]!.contentType, 'application/octet-stream');
  assert.deepEqual([...sent.at(-1)!.body!], [...raw], 'the bytes handed to fetch are the bytes given');
});

test('post: a POST with no body is sent with none, and with no content type', async () => {
  const { engine } = setup();
  const result = await engine.payIntent(post({ body: undefined }), rule());
  assert.equal(result.outcome, 'paid');
  assert.equal(sent.at(-1)!.method, 'POST');
  assert.equal(sent.at(-1)!.body, undefined);
  assert.equal(sent.at(-1)!.contentType, undefined);
  assert.deepEqual(served, [{ body: '' }]);
});

test('post: a GET is asked and paid exactly as before', async () => {
  const { engine } = setup();
  const result = await engine.payIntent({ agentId: 'agent_1', asset: 'USDC', resource: `${shop.origin}/report`, maxAmount: PRICE }, rule());
  assert.equal(result.outcome, 'paid');
  for (const request of sent) {
    assert.deepEqual({ method: request.method, body: request.body, contentType: request.contentType, redirect: request.redirect }, { method: 'GET', body: undefined, contentType: undefined, redirect: undefined });
  }
  assert.equal((result.payment!.request as unknown as { method?: string }).method, undefined);
});

// ---------------------------------------------------------------------------
// The price of a request is asked with that request.
// ---------------------------------------------------------------------------

test('post: quote asks with the method and body it is given, and a route that prices only POST has no price for a GET', async () => {
  const reading = { network: NETWORK, asset: USDC, fetch: watchingFetch, ...PATIENT };
  const asked = await quote(url, reading, { method: 'POST', body: QUESTION, contentType: 'application/json' });
  assert.equal(asked.status, 'priced');
  assert.ok(asked.status === 'priced' && asked.amount === PRICE && asked.destination === seller);
  assert.deepEqual({ method: sent[0]!.method, body: text(sent[0]!.body), paid: sent[0]!.paid }, { method: 'POST', body: '{"query":"the weather in Addis Ababa"}', paid: false });

  const plain = await quote(url, reading);
  assert.equal(plain.status, 'unavailable');
  assert.ok(plain.status === 'unavailable' && plain.cause === 'not_payable');
  assert.equal(signatures, 0);
});

// ---------------------------------------------------------------------------
// What the seller declares, held against what is sent.
// ---------------------------------------------------------------------------

test('post: a seller that declares POST is paid with a POST, and one that declares GET is not', async () => {
  const { engine, ledger } = setup();
  const paid = await engine.payIntent(post({ resource: `${shop.origin}/declares-post` }), rule());
  assert.equal(paid.outcome, 'paid');
  assert.equal(paid.payment!.state, 'submitted');

  const before = signatures;
  const refused = await engine.payIntent(post({ resource: `${bareOrigin}/declares-get` }), rule());
  assert.equal(refused.outcome, 'no-price');
  assert.match(refused.reason!, /called with GET, and this request is a POST/);
  assert.match(refused.reason!, /could buy nothing/);
  assert.equal(signatures, before, 'nothing was signed');
  assert.equal(ledger.all().length, 1, 'and nothing recorded');

  const q = await quote(`${bareOrigin}/declares-get`, { network: NETWORK, asset: USDC, ...PATIENT }, { method: 'POST', body: QUESTION, contentType: 'application/json' });
  assert.ok(q.status === 'unavailable' && q.cause === 'unsupported' && q.method === 'GET');
});

// ---------------------------------------------------------------------------
// A redirect is not followed for a POST.
// ---------------------------------------------------------------------------

test('post: a redirect before payment is not followed: no price, nothing signed, and the body goes nowhere else', async () => {
  const { engine, ledger } = setup();
  const result = await engine.payIntent(post({ resource: `${bareOrigin}/moved` }), rule());
  assert.equal(result.outcome, 'no-price');
  assert.match(result.reason!, /HTTP 307/);
  assert.match(result.reason!, /redirect is not followed for a POST/);
  assert.equal(signatures, 0);
  assert.equal(ledger.all().length, 0);
  assert.deepEqual(sent.map((request) => request.url), [`${bareOrigin}/moved`], 'one request, to the URL that was asked for');
  assert.equal(served.length, 0);
});

test('post: a redirect of the paid request is not followed: the payment is unknown, never failed, and the chain decides', async () => {
  const { engine } = setup();
  const result = await engine.payIntent(post({ resource: `${bareOrigin}/moved-once-paid` }), rule());
  assert.equal(result.outcome, 'paid');
  // A signed payment left this machine. Where it went after that is not ours to say.
  assert.equal(result.payment!.state, 'unknown');
  assert.match(result.reason!, /HTTP 307/);
  assert.ok(sent.every((request) => request.url === `${bareOrigin}/moved-once-paid`), 'the signed payment and the body were sent to the URL that was paid for, and nowhere else');
  assert.equal(served.length, 0);
  assert.equal(chain.transfers, 0);

  await engine.recover();
  assert.equal(result.payment!.state, 'unknown');
  chain.now = intentOf(result.payment!) + 60 + MARGIN + 1;
  await engine.recover();
  assert.equal(result.payment!.state, 'failed');
  assert.equal(result.payment!.history.at(-1)!.source, 'verified');
});

test('post: a GET is still sent on by a redirect, as it was', async () => {
  const q = await quote(`${bareOrigin}/moved-get`, { network: NETWORK, asset: USDC, ...PATIENT });
  assert.equal(q.status, 'priced');
});

// ---------------------------------------------------------------------------
// What this adapter cannot send, it declines.
// ---------------------------------------------------------------------------

test('post: a method this adapter does not send is declined with nothing sent or signed', async () => {
  const { adapter } = setup();
  const put = { method: 'PUT', body: QUESTION, contentType: 'application/json' } as never;
  const q = await adapter.quote(url, put);
  assert.ok(q.status === 'unavailable' && q.cause === 'unsupported');
  const request = { idempotencyKey: 'k', agentId: 'agent_1', destination: seller, amount: PRICE, asset: 'USDC', resource: url, reference: randomUUID(), intentAt: new Date().toISOString(), context: adapter.recoveryContext(), call: put, markDelivered: () => {} } as SubmitRequest;
  const result = await adapter.submit(request);
  assert.equal(result.outcome, 'declined');
  assert.equal(sent.length, 0);
  assert.equal(signatures, 0);
});

// ---------------------------------------------------------------------------
// Asking again for the answer to a POST.
// ---------------------------------------------------------------------------

test('post: asking again for a paid answer is the same POST with the same body, an empty payment and the identifier', async () => {
  // A seller that keeps paid answers, as an Anchor seller declares it, on a route called with POST.
  const required = Buffer.from(
    JSON.stringify({
      x402Version: 2,
      resource: { url: 'http://seller.example/ask' },
      accepts: [{ scheme: 'exact', network: NETWORK, amount: PRICE, asset: USDC, payTo: seller, maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' } }],
      extensions: {
        'payment-identifier': { info: { required: false }, schema: { type: 'object', properties: { required: { type: 'boolean' } }, required: ['required'] } },
        anchor: { info: { redelivery: { keptHours: 24 } } },
        ...bazaar({ type: 'http', method: 'POST', bodyType: 'json', body: {} }),
      },
    }),
  ).toString('base64');
  const arrived: Array<{ method: string; body: string; contentType?: string; payment?: any }> = [];
  const keeper = createServer((req, res) => {
    const pieces: Buffer[] = [];
    req.on('data', (piece) => pieces.push(piece));
    req.on('end', () => {
      const header = req.headers['payment-signature'];
      const payment = typeof header === 'string' ? JSON.parse(Buffer.from(header, 'base64').toString('utf8')) : undefined;
      arrived.push({ method: req.method!, body: Buffer.concat(pieces).toString('utf8'), ...(req.headers['content-type'] ? { contentType: req.headers['content-type'] } : {}), ...(payment ? { payment } : {}) });
      // Only a POST is priced here. Anything else is not a paid route at all.
      if (req.method !== 'POST') return void res.writeHead(404).end();
      if (!payment) return void res.writeHead(402, { 'PAYMENT-REQUIRED': required }).end('{}');
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"answer":"kept"}');
    });
  });
  keeper.listen(0);
  await new Promise((resolve) => keeper.once('listening', resolve));
  const kept = `http://127.0.0.1:${(keeper.address() as AddressInfo).port}/ask`;
  try {
    const reference = randomUUID();
    const context = { maxValiditySeconds: 60, payer: buyer.address, deliverySecret: 'ef'.repeat(32) };
    const call = { method: 'POST' as const, body: QUESTION, contentType: 'application/json' };
    const reading = { network: NETWORK, asset: USDC, ...PATIENT, reference, context };

    const again = await redeliver(kept, { ...reading, call });
    assert.equal(again.outcome, 'answer');
    assert.equal(again.outcome === 'answer' && (await again.response.text()), '{"answer":"kept"}');
    assert.equal(arrived.length, 2);
    for (const request of arrived) {
      assert.deepEqual({ method: request.method, body: request.body, contentType: request.contentType }, { method: 'POST', body: '{"query":"the weather in Addis Ababa"}', contentType: 'application/json' });
    }
    assert.equal(arrived[0]!.payment, undefined);
    assert.deepEqual(arrived[1]!.payment.payload, {}, 'what is sent pays nothing');
    assert.equal(arrived[1]!.payment.extensions['payment-identifier'].info.id, paymentIdentifierFor(reference, context.deliverySecret));

    // The sale's status is asked the same way.
    arrived.length = 0;
    const status = await askSaleStatus(kept, { ...reading, call });
    assert.equal(status.outcome, 'none');
    assert.deepEqual(arrived.map((request) => request.method), ['POST', 'POST']);
    assert.equal(arrived[1]!.payment.extensions.anchor.info.ask, 'status');

    // Without the body in hand the request cannot be made again: a GET reaches no paid route, and nothing more is sent.
    arrived.length = 0;
    const plain = await redeliver(kept, reading);
    assert.equal(plain.outcome, 'cannot');
    assert.deepEqual(arrived.map((request) => request.method), ['GET']);
    assert.equal(signatures, 0);
  } finally {
    keeper.closeAllConnections();
    keeper.close();
  }
});
