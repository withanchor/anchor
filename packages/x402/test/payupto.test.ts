/**
 * Paying up to a caller's maximum, through the engine and the x402 adapter,
 * against the OFFICIAL seller middleware on localhost. The engine asks the
 * price first and writes the intent only if the caller's maximum and the
 * signed rule both allow it.
 *
 * Faked: the facilitator and the chain (see fakes.ts). No network is touched.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy, type Policy, type QuotedPaymentRequest } from '@withanchor/core';
import { fetchOnNewConnection, X402Adapter, type TypedDataSigner, type X402Options } from '../src/index.ts';
import { FakeChain, FakeFacilitator, IMPATIENT, NETWORK, PATIENT, startSeller, USDC, type Seller } from './fakes.ts';

const PRICE = '10000'; // 0.01 USDC, what /report costs
const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let url: string;
let signatures = 0;
let httpCalls = 0;

/** The buyer's real signer, counted. */
const signer: TypedDataSigner = {
  address: buyer.address,
  signTypedData: (args) => {
    signatures += 1;
    return buyer.signTypedData(args);
  },
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/report-dearer', price: '$0.02', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
  ]);
  url = `${shop.origin}/report`;
});

after(() => shop.close());

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.now = Math.floor(Date.now() / 1000);
  signatures = 0;
  httpCalls = 0;
});

const rule = (over: Partial<Policy> = {}) =>
  signPolicy(
    {
      id: 'pol_quoted',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
      ...over,
    },
    developer.privateKey,
  );

const request = (over: Partial<QuotedPaymentRequest> = {}): QuotedPaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  asset: 'USDC',
  resource: url,
  maxAmount: '20000',
  ...over,
});

function setup(adapterOptions: Partial<X402Options> = {}) {
  const delivered: string[] = [];
  const adapter = new X402Adapter({
    signer,
    chain,
    network: NETWORK,
    asset: USDC,
    // Sent as the adapter sends by default, on a connection of its own: a kept one that the seller is closing for being idle fails the request.
    fetch: (...args) => {
      httpCalls += 1;
      return fetchOnNewConnection(...args);
    },
    ...PATIENT,
    onDelivered: async (_ref, response) => void delivered.push(await response.text()),
    ...adapterOptions,
  });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'x402-')), 'quoted.ledger.jsonl'));
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  return { adapter, ledger, engine, delivered };
}

const nothingSigned = () => {
  assert.equal(signatures, 0, 'the signer was called');
  assert.equal(facilitator.verifyCalls, 0, 'the facilitator was asked to verify');
  assert.equal(facilitator.settleCalls, 0, 'the facilitator was asked to settle');
  assert.equal(chain.transfers, 0);
};

test('price within the maximum and the rule: the payment completes, and the ledger amount is the quoted amount', async () => {
  const { engine, delivered } = setup();
  const { payment } = await engine.payUpTo(request(), rule());
  assert.equal(payment!.state, 'submitted');
  assert.equal(payment!.request.amount, PRICE, 'the amount on record is what the seller quoted, not the maximum');
  assert.equal(payment!.request.destination, seller);
  assert.equal(payment!.request.maxAmount, '20000');
  assert.match(delivered[0], /42/);
  assert.equal(facilitator.lastPayload!.payload.authorization.value, PRICE, 'and it is the amount that was signed');

  await engine.recover();
  assert.equal(payment!.state, 'completed');
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
});

test('price above the maximum: rejected, signer not called, facilitator not called', async () => {
  const { engine } = setup();
  const { payment, reason } = await engine.payUpTo(request({ maxAmount: '9999' }), rule());
  assert.equal(payment!.state, 'rejected');
  assert.match(reason!, /price 10000 is above the caller's maximum of 9999/);
  assert.equal(httpCalls, 1, 'the seller was asked its price once, and not again');
  nothingSigned();
});

test('recipient not in the rule: rejected, nothing signed', async () => {
  const { engine } = setup();
  const { payment, reason } = await engine.payUpTo(request({ resource: `${shop.origin}/pays-a-stranger` }), rule());
  assert.equal(payment!.state, 'rejected');
  assert.match(reason!, /not on the allowed list/);
  assert.equal(payment!.request.destination, stranger);
  nothingSigned();
});

test("caller's maximum above the rule's per-payment limit: the rule wins", async () => {
  const { engine } = setup();
  const { payment, reason } = await engine.payUpTo(request({ maxAmount: '1000000' }), rule({ maxPerPayment: '9999' }));
  assert.equal(payment!.state, 'rejected');
  assert.match(reason!, /per-payment limit/);
  nothingSigned();
});

test('seller changes the price between quote and payment: declined, nothing signed', async () => {
  // The first request (the quote) sees 0.01. Every later one sees 0.02.
  let calls = 0;
  const { engine } = setup({
    fetch: (_input, init) => fetchOnNewConnection((calls += 1) === 1 ? url : `${shop.origin}/report-dearer`, init),
  });
  const { payment, reason } = await engine.payUpTo(request(), rule());
  assert.equal(payment!.state, 'failed', 'a certain "no money moved", not an unknown');
  assert.match(reason!, /seller asks for 20000, but 10000 was authorised/);
  assert.equal(payment!.request.amount, PRICE);
  assert.equal(calls, 2);
  nothingSigned();
});

test('seller changes the recipient between quote and payment: declined, nothing signed', async () => {
  let calls = 0;
  const { engine } = setup({
    fetch: (_input, init) => fetchOnNewConnection((calls += 1) === 1 ? url : `${shop.origin}/pays-a-stranger`, init),
  });
  const { payment, reason } = await engine.payUpTo(request(), rule());
  assert.equal(payment!.state, 'failed');
  assert.match(reason!, /authorised/);
  nothingSigned();
});

test('the total budget still counts a payment whose outcome is unknown', async () => {
  const { engine } = setup(IMPATIENT);
  const tight = () => rule({ maxTotal: PRICE }); // room for exactly one
  facilitator.mode = 'hang_before_execute';
  const first = await engine.payUpTo(request(), tight());
  assert.equal(first.payment!.state, 'unknown');
  assert.equal(signatures, 1);

  facilitator.mode = 'ok';
  const second = await engine.payUpTo(request(), tight());
  assert.equal(second.payment!.state, 'rejected');
  assert.match(second.reason!, /budget/);
  assert.equal(signatures, 1, 'nothing more was signed');
  assert.equal(chain.transfers, 0);
});

test('the same idempotency key twice: one payment', async () => {
  const { engine, ledger } = setup();
  const req = request();
  const first = await engine.payUpTo(req, rule());
  const again = await engine.payUpTo(req, rule());
  assert.equal(again.replayed, true);
  assert.equal(again.payment!.id, first.payment!.id);
  assert.equal(ledger.all().length, 1);
  assert.equal(signatures, 1);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
});

test('a URL that cannot be priced: no payment, nothing written, nothing signed', async () => {
  const { engine, ledger } = setup();
  const result = await engine.payUpTo(request({ resource: `${shop.origin}/no-such-page` }), rule());
  assert.equal(result.payment, undefined);
  assert.match(result.reason!, /did not ask for payment \(HTTP 404\)/);
  assert.deepEqual(ledger.all(), []);
  nothingSigned();
});
