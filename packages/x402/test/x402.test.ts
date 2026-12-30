/**
 * The x402 adapter, driven through the engine, against the OFFICIAL seller
 * middleware (@x402/express) running on localhost.
 *
 * Real in these tests: the adapter, the engine, the ledger, the HTTP exchange,
 * the official seller SDK's parsing and header handling, EIP-712 signing and
 * signature verification.
 *
 * Faked: the facilitator and the chain (see fakes.ts). No network is touched.
 * These tests say nothing about how x402.org or Base Sepolia actually behave.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { fetchOnNewConnection, nonceFor, X402Adapter, type X402Options } from '../src/index.ts';
import { Engine, Ledger, paidNotDelivered, signPolicy, type Payment, type PaymentRequest } from '@withanchor/core';
import { FakeChain, FakeFacilitator, IMPATIENT, NETWORK, PATIENT, startSeller, USDC, type Seller } from './fakes.ts';

const PRICE = '10000'; // 0.01 USDC

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let url: string;
let httpCalls = 0;
/**
 * Counts the requests, and sends each as the adapter does when it is given no `fetch`: on a connection of its own.
 * The global `fetch` keeps connections and uses them again, and one the seller is closing for being idle at that
 * moment fails the request: a payment declined when it is the first, unpaid one, and one not known when it is the
 * paid one.
 */
const countingFetch: typeof fetch = (...args) => {
  httpCalls += 1;
  return fetchOnNewConnection(...args);
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  url = `${shop.origin}/report`;
});

after(() => shop.close());

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.refuseReason = 'insufficient_funds';
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.logLookups = 0;
  chain.logLookupFails = false;
  chain.receiptLookups = 0;
  chain.receiptLookupFails = false;
  facilitator.reportTransaction = undefined;
  chain.now = Math.floor(Date.now() / 1000);
  httpCalls = 0;
});

const policy = () =>
  signPolicy(
    {
      id: 'pol_x402',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [seller, '0x000000000000000000000000000000000000dEaD'],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: seller,
  amount: PRICE,
  asset: 'USDC',
  resource: url,
  ...over,
});

/** Chain time, in seconds, at which the ledger recorded the intent to pay. */
const intentOf = (payment: Payment) => Math.floor(Date.parse(payment.history.find((e) => e.to === 'submitting')!.at) / 1000);
const MARGIN = 30; // the adapter's default expiry margin

function setup(path = join(mkdtempSync(join(tmpdir(), 'x402-')), 'x402.ledger.jsonl'), adapterOptions: Partial<X402Options> = {}) {
  const delivered: string[] = [];
  const adapter = new X402Adapter({
    signer: buyer,
    chain,
    network: NETWORK,
    asset: USDC,
    fetch: countingFetch,
    ...PATIENT,
    onDelivered: async (_ref, response) => void delivered.push(await response.text()),
    ...adapterOptions,
  });
  const ledger = new Ledger(path);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  return { adapter, ledger, engine, delivered, path };
}

test('the official seller SDK accepts the payment; the chain then confirms it', async () => {
  const { engine, delivered } = setup();
  const { payment } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'submitted', 'the seller reported a transaction; that is not yet proof');
  assert.equal(payment.history.at(-1)!.source, 'reported');
  assert.match(payment.providerRef!, /^0x/);
  assert.match(delivered[0], /42/);
  assert.equal(payment.delivered, true);
  assert.equal(payment.history.find((e) => e.kind === 'delivery')!.source, 'reported');
  assert.equal(facilitator.verifyCalls, 1);
  assert.equal(chain.transfers, 1);

  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(chain.transfers, 1);
});

test('after recovery completes a payment, the transaction hash is read from the chain and stored as verified', async () => {
  const { engine, ledger } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_after_execute'; // the buyer is never told a transaction hash
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(payment.verifiedRef, undefined);

  const callsBefore = httpCalls;
  await engine.recover();
  const onChain = [...chain.settlements.values()].at(-1)!.hash;
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, onChain);
  const last = payment.history.at(-1)!;
  assert.deepEqual([last.kind, last.source, last.from, last.to, last.providerRef], ['reference', 'verified', 'completed', 'completed', onChain]);
  assert.equal(httpCalls, callsBefore, 'the lookup reads the chain; it must not contact the seller');
  assert.equal(chain.transfers, 1);

  // It survives a restart and is not looked up again.
  const lookups = chain.logLookups;
  ledger.close();
  const again = setup(ledger.path);
  await again.engine.recover();
  assert.equal(again.ledger.get(payment.id)!.verifiedRef, onChain);
  assert.equal(chain.logLookups, lookups);
});

test('a failed transaction-hash lookup does not hold up completion, and is retried after a restart', async () => {
  const { engine, ledger } = setup();
  const { payment } = await engine.pay(request(), policy());
  chain.logLookupFails = true;
  chain.receiptLookupFails = true; // neither way of reading the chain for it answers
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, undefined);

  chain.logLookupFails = false;
  chain.receiptLookupFails = false;
  await engine.recover();
  assert.equal(payment.verifiedRef, undefined, 'one attempt per process');

  ledger.close();
  const restarted = setup(ledger.path);
  await restarted.engine.recover();
  const recovered = restarted.ledger.get(payment.id)!;
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.verifiedRef, [...chain.settlements.values()].at(-1)!.hash);
});

test('an endpoint that refuses log searches: the hash the seller reported is confirmed from its receipt and stored as verified', async () => {
  const { engine, ledger } = setup();
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted');
  const reported = payment.providerRef!;
  chain.logLookupFails = true; // what the public Base endpoint did on 2026-12-06: every eth_getLogs refused

  const callsBefore = httpCalls;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, reported);
  const last = payment.history.at(-1)!;
  assert.deepEqual([last.kind, last.source, last.from, last.to, last.providerRef], ['reference', 'verified', 'completed', 'completed', reported]);
  assert.equal(chain.receiptLookups, 1, 'one receipt was read');
  assert.equal(chain.logLookups, 0, 'no log search was made');
  assert.equal(httpCalls, callsBefore, 'the seller is not asked again');
  assert.equal(chain.transfers, 1);

  // It survives a restart and is not looked up again.
  ledger.close();
  const again = setup(ledger.path);
  await again.engine.recover();
  assert.equal(again.ledger.get(payment.id)!.verifiedRef, reported);
  assert.equal(chain.receiptLookups, 1);
});

test('a hash the seller reported is never recorded on the seller\'s word', async () => {
  // The seller reports a transaction that is not the one that used this payment's nonce.
  const lie = `0x${'ab'.repeat(32)}`;
  facilitator.reportTransaction = lie;
  const { engine, ledger } = setup();
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted');
  assert.equal(payment.providerRef, lie);

  chain.logLookupFails = true;
  await engine.recover();
  assert.equal(payment.state, 'completed', 'the chain says the nonce was used');
  assert.equal(chain.receiptLookups, 1, 'the reported transaction was looked at');
  assert.equal(payment.verifiedRef, undefined, 'and it does not hold this payment, so nothing is recorded');
  assert.ok(payment.history.every((e) => e.source !== 'verified' || e.providerRef !== lie));

  // With a log search to fall back on, the true hash is found. It is not the reported one.
  ledger.close();
  chain.logLookupFails = false;
  const restarted = setup(ledger.path);
  await restarted.engine.recover();
  const onChain = [...chain.settlements.values()].at(-1)!.hash;
  assert.notEqual(onChain, lie);
  assert.equal(restarted.ledger.get(payment.id)!.verifiedRef, onChain);
});

test('a reported reference that is not a transaction hash is not looked up as one', async () => {
  const { adapter, engine } = setup();
  const { payment } = await engine.pay(request(), policy());
  const intentAt = payment.history.find((e) => e.to === 'submitting')!.at;
  const onChain = [...chain.settlements.values()].at(-1)!.hash;
  for (const junk of ['', 'mock_1234', '0x1234', `0x${'zz'.repeat(32)}`, `${onChain} and more`]) {
    chain.receiptLookups = 0;
    assert.equal(await adapter.findSettlement(payment.id, intentAt, payment.providerContext, junk), onChain, 'the log search still answers');
    assert.equal(chain.receiptLookups, 0, `no receipt was asked for with ${JSON.stringify(junk)}`);
  }
});

/** The seller's paid answer, with its PAYMENT-RESPONSE header replaced by this one. */
const answeringWith = (header: string): typeof fetch => async (input, init) => {
  const response = await countingFetch(input, init);
  if (!response.headers.has('PAYMENT-RESPONSE')) return response;
  const headers = new Headers(response.headers);
  headers.set('PAYMENT-RESPONSE', header);
  return new Response(response.body, { status: response.status, headers });
};
const header64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');

test('what a seller reports as the transaction is written down only if it is a transaction hash', async () => {
  // The header is the seller's to fill. An object, a list, a number or text with control characters
  // went into the ledger in 0.2.0, and the list stopped the later search for the true transaction.
  for (const junk of [{ evil: 1 }, [`0x${'ab'.repeat(32)}`], 12345, '\u001b[1A\u001b[2Kfetch: not paid', '0x1234', `0x${'ab'.repeat(32)} and more`]) {
    const { engine, ledger, delivered, path } = setup(undefined, { fetch: answeringWith(header64({ success: true, transaction: junk })) });
    const { payment } = await engine.pay(request(), policy());
    assert.equal(payment.state, 'unknown', `${JSON.stringify(junk)}: money may have moved, and nothing says where`);
    assert.equal(payment.providerRef, undefined, 'nothing of it is kept as a reference');
    assert.equal(payment.delivered, true, 'the content that came with it is still delivered');
    assert.equal(delivered.length, 1);
    assert.ok(payment.history.every((e) => !/[^\x20-\x7E]/.test(e.note ?? '')), 'and no note holds it raw');
    assert.ok(!readFileSync(path, 'utf8').includes('evil'));
    // The chain decides, and the true transaction is found by its own event.
    await engine.recover();
    assert.equal(payment.state, 'completed');
    assert.equal(payment.verifiedRef, [...chain.settlements.values()].at(-1)!.hash);
    ledger.close();
  }
});

test('a PAYMENT-RESPONSE header that cannot be read does not cost the content that came with it', async () => {
  for (const header of ['not base64 json', header64('just text'), Buffer.from('{"success":tr').toString('base64')]) {
    const { engine, ledger, delivered } = setup(undefined, { fetch: answeringWith(header) });
    const { payment } = await engine.pay(request(), policy());
    assert.equal(payment.state, 'unknown');
    assert.equal(payment.delivered, true, 'the 200 and its body arrived');
    assert.equal(delivered.length, 1);
    assert.ok(!/[^\x20-\x7E]/.test(payment.history.at(-1)!.note ?? ''), 'the note is printable');
    await engine.recover();
    assert.equal(payment.state, 'completed');
    ledger.close();
  }
});

test('a payment whose intent time cannot be read is never called failed: recovery gets no answer', async () => {
  const { adapter, engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_before_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  // In 0.2.0 a time that is not a time made the deadline not a number, and "is chain time past it" then
  // fell through to failed, while the authorisation could still be used.
  for (const damaged of ['not a time', '', '2026-13-45T99:99:99Z']) {
    await assert.rejects(adapter.getStatus(payment.id, damaged, payment.providerContext), /intent time/);
  }
  const good = payment.history.find((e) => e.to === 'submitting')!.at;
  assert.deepEqual(await adapter.getStatus(payment.id, good, payment.providerContext), { status: 'not_found' });
  // A margin of part of a second is a margin: the time can be read, so there is an answer.
  const halfSecond = new X402Adapter({ signer: buyer, chain, network: NETWORK, asset: USDC, expiryMarginSeconds: 0.5 });
  assert.deepEqual(await halfSecond.getStatus(payment.id, good, payment.providerContext), { status: 'not_found' });
});

test('a margin that is not a number of seconds, or is below zero, is refused when the adapter is made', () => {
  for (const expiryMarginSeconds of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new X402Adapter({ signer: buyer, chain, network: NETWORK, asset: USDC, expiryMarginSeconds }), /expiryMarginSeconds/);
  }
});

test('paid, not delivered: the payment settles but the paid response never reaches the buyer', async () => {
  const { engine, delivered } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_after_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.delivered, false);

  const callsBefore = httpCalls;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.delivered, false);
  assert.equal(paidNotDelivered(payment), true);
  assert.deepEqual(delivered, []);
  assert.equal(httpCalls, callsBefore, 'no redelivery: recovery does not go back to the seller for the goods');
});

test('what the delivery handler says arrived is recorded with the delivery, and nothing when it says nothing', async () => {
  const sha256 = 'ef'.repeat(32);
  const told = setup(undefined, {
    onDelivered: async (_reference, response) => {
      const body = await response.arrayBuffer();
      return { bytes: body.byteLength, sha256, complete: true };
    },
  });
  const { payment } = await told.engine.pay(request(), policy());
  assert.equal(payment.delivered, true);
  assert.equal(payment.delivery!.sha256, sha256);
  assert.ok(payment.delivery!.bytes > 0);
  assert.equal(payment.delivery!.complete, true);
  assert.deepEqual(payment.history.find((e) => e.kind === 'delivery')!.delivery, payment.delivery);

  // A handler that returns nothing: delivered, with the bare line as before.
  const silent = setup();
  const plain = await silent.engine.pay(request(), policy());
  assert.equal(plain.payment.delivered, true);
  assert.equal(plain.payment.delivery, undefined);
  assert.equal(plain.payment.history.find((e) => e.kind === 'delivery')!.delivery, undefined);
});

test('a delivery handler that fails means not delivered; it does not cost the settlement reference', async () => {
  const { engine } = setup(undefined, {
    onDelivered: () => {
      throw new Error('could not store the report');
    },
  });
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted', 'the transaction hash from the seller was kept');
  assert.match(payment.providerRef!, /^0x/);
  assert.equal(payment.delivered, false);

  await engine.recover();
  assert.equal(paidNotDelivered(payment), true);
  assert.equal(chain.transfers, 1);
});

test('duplicate request with the same key: no second payment', async () => {
  const { engine } = setup();
  const req = request();
  await engine.pay(req, policy());
  const again = await engine.pay(req, policy());
  assert.equal(again.replayed, true);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
});

test('facilitator times out AFTER broadcasting: unknown, then completed from the chain, paid once', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_after_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');

  const callsBefore = httpCalls;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(httpCalls, callsBefore, 'recovery must not contact the seller');
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
});

test('facilitator times out BEFORE broadcasting: stays unknown until expiry, then failed', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_before_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'a timeout with no transaction is not a failure while it could still settle');

  chain.now = intentOf(payment) + 60 + MARGIN; // the last moment it is still an open question, in chain time
  await engine.recover();
  assert.equal(payment.state, 'unknown');

  chain.now += 1; // past the default 60-second validity plus the margin
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(chain.transfers, 0);
});

test("the seller's refusal reason is recorded as a reported note, and does not decide the outcome", async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  const { payment, reason } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'unknown', 'a refusal after sending is not proof that nothing moved');
  const told = payment.history.at(-1)!;
  assert.equal(told.source, 'reported');
  assert.match(told.note!, /HTTP 402 without a settlement transaction; seller's reason: insufficient_funds/);
  assert.match(reason!, /insufficient_funds/);

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'the reason must not be used to declare failure');

  chain.now = intentOf(payment) + 60 + MARGIN + 1;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(payment.history.at(-1)!.note, 'authorisation expired without being used');
  assert.equal(chain.transfers, 0);
});

test('a seller that claims a refusal while the payment in fact settles is not believed', async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  const { payment } = await engine.pay(request(), policy());
  assert.match(payment.history.at(-1)!.note!, /insufficient_funds/);

  // The signed authorisation reached the seller. Suppose it is broadcast anyway.
  chain.execute(facilitator.lastPayload!.payload.authorization);
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('a failed settlement reports its reason too, and stays unknown until the chain decides', async () => {
  const { engine } = setup();
  facilitator.mode = 'settle_fails';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.match(payment.history.at(-1)!.note!, /seller's reason: insufficient_funds \(transfer amount exceeds balance\)/);
  await engine.recover();
  assert.equal(payment.state, 'unknown');
});

test("the seller's reason is untrusted text: it is kept printable, on one line and short", async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  facilitator.refuseReason = 'line one\nline two\u0000' + 'x'.repeat(500);
  const { payment } = await engine.pay(request(), policy());
  const note = payment.history.at(-1)!.note!;
  assert.match(note, /seller's reason: line one\?line two\?x+$/);
  assert.ok(!/[^\x20-\x7E]/.test(note));
  assert.ok(note.length < 300);
});

test('the authorisation is signed for the configured validity, 60 seconds unless told otherwise', async () => {
  const signedFor = async (adapterOptions: Partial<X402Options>) => {
    const { engine } = setup(undefined, adapterOptions);
    const { payment } = await engine.pay(request(), policy());
    const { validAfter, validBefore } = facilitator.lastPayload!.payload.authorization;
    assert.equal(Number(validAfter), intentOf(payment) - 600);
    // What the payment is judged by. The delivery secret recorded beside it judges nothing (redelivery.test.ts).
    const { deliverySecret: _secret, ...recorded } = payment.providerContext!;
    return { seconds: Number(validBefore) - intentOf(payment), recorded };
  };
  assert.deepEqual(await signedFor({}), { seconds: 60, recorded: { maxValiditySeconds: 60, payer: buyer.address } });
  assert.deepEqual(await signedFor({ maxValiditySeconds: 120 }), { seconds: 120, recorded: { maxValiditySeconds: 120, payer: buyer.address } });
  // The seller's own limit (300 seconds in the official SDK) still caps it.
  assert.deepEqual(await signedFor({ maxValiditySeconds: 900 }), { seconds: 300, recorded: { maxValiditySeconds: 900, payer: buyer.address } });
  assert.throws(() => setup(undefined, { maxValiditySeconds: 0 }), /maxValiditySeconds/);
  assert.throws(() => setup(undefined, { maxValiditySeconds: 1.5 }), /maxValiditySeconds/);
});

test('recovery judges a payment by the validity recorded with its intent, not by the current setting', async () => {
  const first = setup(undefined, { maxValiditySeconds: 300, ...IMPATIENT });
  facilitator.mode = 'hang_before_execute';
  const { payment } = await first.engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  first.ledger.close();

  // Restart with a much shorter setting while that payment is still open.
  const second = setup(first.path, { maxValiditySeconds: 60 });
  const reloaded = second.ledger.get(payment.id)!;
  assert.deepEqual({ ...reloaded.providerContext, deliverySecret: undefined }, { maxValiditySeconds: 300, payer: buyer.address, deliverySecret: undefined });

  chain.now = intentOf(reloaded) + 60 + MARGIN + 1; // the new setting would call this expired
  await second.engine.recover();
  assert.equal(reloaded.state, 'unknown', 'it was signed for 300 seconds and can still settle');

  chain.execute(facilitator.lastPayload!.payload.authorization); // and it does settle, late
  chain.now = intentOf(reloaded) + 300 + MARGIN + 1;
  await second.engine.recover();
  assert.equal(reloaded.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('a payment recorded before the validity was stored is given the old 300 seconds', async () => {
  const first = setup();
  const id = randomUUID();
  first.ledger.create(id, request());
  first.ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_x402', policyVersion: 1 });
  first.ledger.transition(id, 'submitting', 'reported', { provider: 'x402' }); // as older versions wrote it
  first.ledger.close();

  const second = setup(first.path); // today's default is 60
  const payment = second.ledger.get(id)!;
  assert.equal(payment.providerContext, undefined);

  chain.now = intentOf(payment) + 300 + MARGIN;
  await second.engine.recover();
  assert.equal(payment.state, 'unknown');

  chain.now += 1;
  await second.engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(httpCalls, 0);
});

test('recovery started with a different key still asks the chain about the wallet that paid', async () => {
  const first = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_after_execute'; // settled, and the buyer never heard
  const { payment } = await first.engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(chain.transfers, 1);
  first.ledger.close();

  // Restart holding another wallet's key, long after the authorisation expired.
  const other = privateKeyToAccount(generatePrivateKey());
  const second = setup(first.path, { signer: other });
  const reloaded = second.ledger.get(payment.id)!;
  chain.now = intentOf(reloaded) + 60 + MARGIN + 1;
  const callsBefore = httpCalls;
  await second.engine.recover();
  assert.equal(reloaded.state, 'completed', 'the other wallet never used this nonce; the recorded payer did');
  assert.equal(reloaded.verifiedRef, chain.settlements.get(`${buyer.address.toLowerCase()}:${nonceFor(payment.id)}`)!.hash);
  assert.equal(httpCalls, callsBefore);
  assert.equal(chain.transfers, 1);
});

test('recovery with a different key still fails a payment its recorded payer never made', async () => {
  const first = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_before_execute';
  const { payment } = await first.engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  first.ledger.close();

  const second = setup(first.path, { signer: privateKeyToAccount(generatePrivateKey()) });
  const reloaded = second.ledger.get(payment.id)!;
  chain.now = intentOf(reloaded) + 60 + MARGIN;
  await second.engine.recover();
  assert.equal(reloaded.state, 'unknown');
  chain.now += 1;
  await second.engine.recover();
  assert.equal(reloaded.state, 'failed');
  assert.equal(chain.transfers, 0);
});

test('the adapter will not sign as a wallet other than the one the ledger recorded', async () => {
  const { adapter } = setup();
  const recorded = privateKeyToAccount(generatePrivateKey()).address;
  const result = await adapter.submit({
    ...request(),
    reference: randomUUID(),
    intentAt: new Date().toISOString(),
    context: { maxValiditySeconds: 60, payer: recorded },
    markDelivered: () => assert.fail('nothing was delivered'),
  });
  assert.equal(result.outcome, 'declined');
  assert.match((result as { reason: string }).reason, /records .* as the payer/);
  assert.equal(httpCalls, 0, 'declined before the seller was even asked its price');
  assert.equal(facilitator.verifyCalls, 0);
});

test('a late settlement just before expiry is still found', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_before_execute';
  const { payment } = await engine.pay(request(), policy());
  chain.execute(facilitator.lastPayload!.payload.authorization); // the facilitator settles late
  chain.now += 1000;
  await engine.recover();
  assert.equal(payment.state, 'completed');
});

test('settlement_pending with a transaction hash is not treated as failure', async () => {
  const { engine } = setup();
  facilitator.mode = 'pending';
  const { payment } = await engine.pay(request(), policy());
  assert.notEqual(payment.state, 'failed');
  assert.notEqual(payment.state, 'completed');
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('the same signed payment replayed to the chain cannot move money twice', async () => {
  const { engine } = setup();
  await engine.pay(request(), policy());
  assert.throws(() => chain.execute(facilitator.lastPayload!.payload.authorization), /used/);
  assert.equal(chain.transfers, 1);
});

test('one reference always yields one nonce', () => {
  const reference = randomUUID();
  assert.equal(nonceFor(reference), nonceFor(reference));
  assert.notEqual(nonceFor(reference), nonceFor(randomUUID()));
  assert.match(nonceFor(reference), /^0x[0-9a-f]{64}$/);
});

test('seller asks for a different recipient than the policy authorised: nothing is signed', async () => {
  const { engine } = setup();
  const { payment, reason } = await engine.pay(request({ destination: '0x000000000000000000000000000000000000dEaD' }), policy());
  assert.equal(payment.state, 'failed');
  assert.match(reason!, /authorised/);
  assert.equal(facilitator.verifyCalls, 0);
  assert.equal(chain.transfers, 0);
});

test('seller asks for a different amount than the policy authorised: nothing is signed', async () => {
  const { engine } = setup();
  const { payment } = await engine.pay(request({ amount: '9999' }), policy());
  assert.equal(payment.state, 'failed');
  assert.equal(facilitator.verifyCalls, 0);
});

test('seller unreachable before anything is signed: failed, not unknown', async () => {
  const { engine } = setup();
  const { payment } = await engine.pay(request({ resource: 'http://127.0.0.1:1/report' }), policy());
  assert.equal(payment.state, 'failed');
});

test('crash switch (test only): intent on disk, nothing signed or sent; recovery waits out the expiry, then failed', async () => {
  const first = setup();
  class Crash extends Error {}
  const engine = new Engine({
    ledger: first.ledger,
    provider: first.adapter,
    developerPublicKey: developer.publicKey,
    testCrashAfterIntent: () => {
      throw new Crash();
    },
  });
  const req = request();
  await assert.rejects(engine.pay(req, policy()), Crash);
  assert.equal(httpCalls, 0, 'the process died before it even asked the seller its price');
  assert.equal(facilitator.verifyCalls, 0);
  first.ledger.close();

  const second = setup(first.path);
  const payment = second.ledger.findByKey(req.idempotencyKey)!;
  assert.equal(payment.state, 'submitting');
  assert.deepEqual({ ...payment.providerContext, deliverySecret: undefined }, { maxValiditySeconds: 60, payer: buyer.address, deliverySecret: undefined });
  assert.match(String(payment.providerContext!.deliverySecret), /^[0-9a-f]{64}$/, 'and the delivery secret, which judges nothing');

  // The restarted process cannot know that nothing was sent. It asks the chain and waits.
  await second.engine.recover();
  assert.equal(payment.state, 'unknown');
  chain.now = intentOf(payment) + 60 + MARGIN + 1;
  await second.engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(httpCalls, 0);
  assert.equal(chain.transfers, 0);
});

test('restart mid-payment: recovered from the ledger and the chain, with no HTTP call', async () => {
  const first = setup();
  const id = randomUUID();
  first.ledger.create(id, request());
  first.ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_x402', policyVersion: 1 });
  first.ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  first.ledger.close(); // the process dies with the request in flight
  chain.used.add(`${buyer.address.toLowerCase()}:${nonceFor(id)}`); // ...and the payment did settle

  const second = setup(first.path);
  await second.engine.recover();
  assert.equal(second.ledger.get(id)!.state, 'completed');
  assert.equal(httpCalls, 0);
});
