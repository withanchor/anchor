/**
 * The transfer adapter, driven through the engine, against a facilitator's
 * own HTTP interface on localhost.
 *
 * Real in these tests: the adapter, the engine, the ledger, the signed rule,
 * the HTTP exchange with the facilitator, EIP-712 signing and the check of
 * that signature.
 *
 * Faked: the facilitator and the chain (see fakes.ts). No network is touched.
 * These tests say nothing about how PayAI, x402.org or Base Sepolia behave.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { DEFAULT_FACILITATOR_URL, defaultFacilitatorFor, FACILITATOR_URLS, facilitatorUrlProblem, fetchOnNewConnection, networkNamed, nonceFor, TransferAdapter, transferRecipient, transferResource, type TransferOptions, type TypedDataSigner } from '../src/index.ts';
import { Engine, Ledger, signPolicy, type Payment, type PaymentRequest, type Policy } from '@withanchor/core';
import { FakeChain, FakeFacilitator, IMPATIENT, NETWORK, PATIENT, startFacilitator, USDC, type FacilitatorServer } from './fakes.ts';

const AMOUNT = '10000'; // 0.01 USDC

const wallet = privateKeyToAccount(generatePrivateKey());
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let relay: FacilitatorServer;
let httpCalls = 0;
/**
 * Counts the requests, and sends each as the adapter does when it is given no `fetch`: on a connection of its own.
 * The global `fetch` keeps connections and uses them again, and one the facilitator is closing for being idle at
 * that moment loses the request: the facilitator never reads it, and the payment is `unknown` with nothing settled.
 */
const countingFetch: typeof fetch = (...args) => {
  httpCalls += 1;
  return fetchOnNewConnection(...args);
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  relay = await startFacilitator(facilitator);
});

after(() => relay.close());

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.refuseReason = 'insufficient_funds';
  facilitator.settleCalls = 0;
  facilitator.reportTransaction = undefined;
  facilitator.lastPayload = undefined;
  relay.requests.length = 0;
  relay.answer = undefined;
  relay.at = undefined;
  chain.transfers = 0;
  chain.logLookups = 0;
  chain.logLookupFails = false;
  chain.receiptLookups = 0;
  chain.balance = 10n ** 30n;
  chain.now = Math.floor(Date.now() / 1000);
  httpCalls = 0;
});

const policy = (over: Partial<Policy> = {}) =>
  signPolicy(
    {
      id: 'pol_transfer',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [recipient],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
      ...over,
    },
    developer.privateKey,
  );

const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: recipient,
  amount: AMOUNT,
  asset: 'USDC',
  resource: transferResource(),
  ...over,
});

/** Chain time, in seconds, at which the ledger recorded the intent to pay. */
const intentOf = (payment: Payment) => Math.floor(Date.parse(payment.history.find((e) => e.to === 'submitting')!.at) / 1000);
const MARGIN = 30; // the adapter's default expiry margin

function setup(path = join(mkdtempSync(join(tmpdir(), 'transfer-')), 'transfer.ledger.jsonl'), adapterOptions: Partial<TransferOptions> = {}) {
  const adapter = new TransferAdapter({ signer: wallet, chain, network: NETWORK, asset: USDC, facilitatorUrl: relay.url, fetch: countingFetch, ...PATIENT, ...adapterOptions });
  const ledger = new Ledger(path);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  return { adapter, ledger, engine, path };
}

// ---------------------------------------------------------------------------
// The five every adapter gets.
// ---------------------------------------------------------------------------

test('success: one request to the facilitator, with no seller and no resource; the chain then confirms it', async () => {
  const { engine } = setup();
  const { payment } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'submitted', 'the facilitator reported a transaction; that is not yet proof');
  assert.equal(payment.history.at(-1)!.source, 'reported');
  assert.match(payment.providerRef!, /^0x[0-9a-f]{64}$/);
  assert.equal(payment.provider, 'x402-transfer');
  assert.equal(chain.transfers, 1);

  // One request, to /settle, and nothing else: no price asked, no /verify, no second call.
  assert.deepEqual(relay.requests.map((r) => `${r.method} ${r.path}`), ['POST /settle']);
  assert.equal(httpCalls, 1);
  const body = relay.requests[0]!.body;
  assert.equal(body.x402Version, 2);
  assert.equal(body.paymentPayload.x402Version, 2);
  assert.ok(!('resource' in body.paymentPayload), 'no resource is named');
  assert.deepEqual(body.paymentRequirements, {
    scheme: 'exact',
    network: NETWORK,
    asset: USDC,
    amount: AMOUNT,
    payTo: recipient,
    maxTimeoutSeconds: 60,
    extra: { name: 'USDC', version: '2' },
  });
  assert.deepEqual(body.paymentPayload.accepted, body.paymentRequirements);
  // Every signed value comes from the payment's reference and its intent time.
  const signed = body.paymentPayload.payload.authorization;
  assert.equal(signed.from, wallet.address);
  assert.equal(signed.to, recipient);
  assert.equal(signed.value, AMOUNT);
  assert.equal(signed.nonce, nonceFor(payment.id));
  assert.equal(Number(signed.validAfter), intentOf(payment) - 600);
  assert.equal(Number(signed.validBefore), intentOf(payment) + 60);
  assert.deepEqual(payment.providerContext, { maxValiditySeconds: 60, payer: wallet.address });

  // Nothing is delivered by a transfer, and nothing says it was.
  assert.equal(payment.delivered, false);
  assert.equal(payment.history.find((e) => e.kind === 'delivery'), undefined);

  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.find((e) => e.to === 'completed')!.source, 'verified');
  assert.equal(payment.verifiedRef, payment.providerRef, 'the reported hash, confirmed from the chain');
  assert.equal(chain.transfers, 1);
  assert.equal(httpCalls, 1, 'recovery reads the chain; it asks the facilitator nothing');
});

test('facilitator times out AFTER executing: unknown, then completed from the chain, sent once', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_after_execute';
  const { payment, reason } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.match(reason!, /outcome unknown/);
  assert.equal(payment.verifiedRef, undefined);

  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.find((e) => e.to === 'completed')!.source, 'verified');
  assert.equal(payment.verifiedRef, [...chain.settlements.values()].at(-1)!.hash, 'found in the token contract\'s own logs');
  assert.equal(httpCalls, 1, 'recovery must not contact the facilitator');
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
});

test('facilitator times out BEFORE executing: stays unknown until the expiry, then failed', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  facilitator.mode = 'hang_before_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'a timeout with no transaction is not a failure while it could still be submitted');

  chain.now = intentOf(payment) + 60 + MARGIN; // the last moment it is still an open question, in chain time
  await engine.recover();
  assert.equal(payment.state, 'unknown');

  chain.now += 1;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(payment.history.at(-1)!.note, 'authorisation expired without being used');
  assert.equal(chain.transfers, 0);
  assert.equal(httpCalls, 1, 'nothing was sent again');
  assert.equal(relay.requests.length, 1);
});

test('duplicate request: the same key sends nothing again, and two calls at once for one transfer make one payment', async () => {
  const { engine, ledger } = setup();
  const req = request();
  await engine.pay(req, policy());
  const again = await engine.pay(req, policy());
  assert.equal(again.replayed, true);
  assert.equal(relay.requests.length, 1);
  assert.equal(chain.transfers, 1);

  // As `send` asks: by intent. Two calls at the same moment, one payment (I7).
  const ask = { agentId: 'agent_1', asset: 'USDC', resource: transferResource('order-7'), amount: AMOUNT, destination: recipient };
  const [one, two] = await Promise.all([engine.payIntent(ask, policy()), engine.payIntent(ask, policy())]);
  assert.deepEqual([one.outcome, two.outcome].sort(), ['in-progress', 'paid']);
  assert.equal(one.payment!.id, two.payment!.id);
  assert.equal(relay.requests.length, 2);
  assert.equal(chain.transfers, 2);

  // While that one is open, a third call sends nothing either.
  const third = await engine.payIntent(ask, policy());
  assert.equal(third.outcome, 'in-progress');
  assert.equal(relay.requests.length, 2);
  assert.equal(ledger.all().filter((p) => p.request.resource === 'transfer:order-7').length, 1);
});

test('restart mid-transfer: recovered from the ledger and the chain, with no HTTP call', async () => {
  const first = setup();
  const id = randomUUID();
  first.ledger.create(id, request());
  first.ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_transfer', policyVersion: 1 });
  first.ledger.transition(id, 'submitting', 'reported', { provider: 'x402-transfer', providerContext: { maxValiditySeconds: 60, payer: wallet.address } });
  first.ledger.close(); // the process dies with the request in flight
  chain.used.add(`${wallet.address.toLowerCase()}:${nonceFor(id)}`); // ...and the transfer was made

  const second = setup(first.path);
  await second.engine.recover();
  assert.equal(second.ledger.get(id)!.state, 'completed');
  assert.equal(httpCalls, 0);
  assert.equal(relay.requests.length, 0);
});

test('crash switch (test only): intent on disk, nothing signed or sent; recovery waits out the expiry, then failed', async () => {
  const first = setup();
  class Crash extends Error {}
  let signatures = 0;
  const counting: TypedDataSigner = { address: wallet.address, signTypedData: (args) => ((signatures += 1), wallet.signTypedData(args)) };
  const engine = new Engine({
    ledger: first.ledger,
    provider: new TransferAdapter({ signer: counting, chain, network: NETWORK, asset: USDC, facilitatorUrl: relay.url, fetch: countingFetch }),
    developerPublicKey: developer.publicKey,
    testCrashAfterIntent: () => {
      throw new Crash();
    },
  });
  const req = request();
  await assert.rejects(engine.pay(req, policy()), Crash);
  assert.equal(signatures, 0, 'the process died before the signer was asked');
  assert.equal(httpCalls, 0);
  first.ledger.close();

  const second = setup(first.path);
  const payment = second.ledger.findByKey(req.idempotencyKey)!;
  assert.equal(payment.state, 'submitting');
  assert.deepEqual(payment.providerContext, { maxValiditySeconds: 60, payer: wallet.address });

  await second.engine.recover();
  assert.equal(payment.state, 'unknown');
  chain.now = intentOf(payment) + 60 + MARGIN + 1;
  await second.engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(httpCalls, 0);
  assert.equal(chain.transfers, 0);
});

// ---------------------------------------------------------------------------
// The signed rule decides, as for a purchase.
// ---------------------------------------------------------------------------

test('the rule refuses a recipient it does not list, an amount over its limit, and is refused itself once expired', async () => {
  const { engine } = setup();
  const ask = (over: { destination?: string; amount?: string } = {}) => ({ agentId: 'agent_1', asset: 'USDC', resource: transferResource(), amount: AMOUNT, destination: recipient, ...over });

  const unlisted = await engine.payIntent(ask({ destination: stranger }), policy());
  assert.equal(unlisted.payment!.state, 'rejected');
  assert.match(unlisted.reason!, /destination/i);

  const tooMuch = await engine.payIntent(ask({ amount: '50001' }), policy());
  assert.equal(tooMuch.payment!.state, 'rejected');
  assert.match(tooMuch.reason!, /per-payment limit/);

  const overTotal = await engine.payIntent(ask(), policy({ id: 'pol_small', maxTotal: '9999' }));
  assert.equal(overTotal.payment!.state, 'rejected');

  const expired = await engine.payIntent(ask(), policy({ id: 'pol_old', expiresAt: '2026-06-01T00:00:00Z' }));
  assert.equal(expired.payment!.state, 'rejected');
  assert.match(expired.reason!, /expired/i);

  assert.equal(relay.requests.length, 0, 'nothing was signed or sent for any of them');
  assert.equal(httpCalls, 0);
  assert.equal(chain.transfers, 0);
});

// ---------------------------------------------------------------------------
// Before anything is signed: a certain "no money moved".
// ---------------------------------------------------------------------------

test('a wallet that cannot cover the transfer is told so before anything is signed', async () => {
  const { engine } = setup();
  chain.balance = 9_999n;
  const { payment, reason } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'failed');
  assert.match(reason!, /holds 0\.009999 USDC on base-sepolia, less than the 0\.01 USDC to send\. Nothing was signed/);
  assert.equal(relay.requests.length, 0);
});

test('a signer that refuses or is not there: failed, and the facilitator hears nothing', async () => {
  const refusing: TypedDataSigner = { address: wallet.address, signTypedData: async () => Promise.reject(new Error('signer refused: this nonce has been signed before')) };
  const { engine } = setup(undefined, { signer: refusing });
  const { payment, reason } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'failed');
  assert.match(reason!, /could not sign the authorisation: signer refused/);
  assert.equal(relay.requests.length, 0);
  assert.equal(chain.transfers, 0);
});

test('the adapter sends transfers and nothing else, and never as another wallet than the ledger recorded', async () => {
  const { adapter, engine } = setup();
  // A purchase handed to it by mistake is not paid: it would send money and fetch nothing.
  const purchase = await engine.pay(request({ resource: 'https://example.com/report' }), policy());
  assert.equal(purchase.payment.state, 'failed');
  assert.match(purchase.reason!, /transfer/);

  const submit = (over: Partial<PaymentRequest>, context = adapter.recoveryContext()) =>
    adapter.submit({ ...request(over), reference: randomUUID(), intentAt: new Date().toISOString(), context, markDelivered: () => assert.fail('a transfer delivers nothing') });
  for (const bad of [{ resource: undefined }, { resource: 'transfers' }, { resource: 'transfer:' }, { destination: '0x1234' }, { amount: '0' }, { amount: '1.5' }]) {
    assert.equal((await submit(bad)).outcome, 'declined', JSON.stringify(bad));
  }
  const other = await submit({}, { maxValiditySeconds: 60, payer: stranger });
  assert.equal(other.outcome, 'declined');
  assert.match((other as { reason: string }).reason, /records .* as the payer/);
  assert.equal(relay.requests.length, 0);
  assert.equal(httpCalls, 0);
});

test('a transfer is recorded as "transfer", or "transfer:" and the label the caller gave', () => {
  assert.equal(transferResource(), 'transfer');
  assert.equal(transferResource('order-7'), 'transfer:order-7');
  assert.equal(transferResource('refund/2026/12#4'), 'transfer:refund/2026/12#4');
  for (const bad of ['', ' ', 'two words', 'line\nbreak', 'x'.repeat(101), 'café']) assert.throws(() => transferResource(bad), /label/);
});

// ---------------------------------------------------------------------------
// After the request was sent: only the chain decides.
// ---------------------------------------------------------------------------

test("the facilitator's refusal is recorded as what was said, and does not decide the outcome", async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  facilitator.refuseReason = 'batch_send_failed:stale_pending_nonce'; // what PayAI answered on 2026-12-12, with HTTP 200
  const { payment, reason } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'unknown', 'a refusal after sending is not proof that nothing moved');
  const told = payment.history.at(-1)!;
  assert.equal(told.source, 'reported');
  assert.match(told.note!, /facilitator answered HTTP 200 without a settlement transaction; facilitator's reason: batch_send_failed:stale_pending_nonce/);
  assert.match(reason!, /stale_pending_nonce/);

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'the reason must not be used to declare failure');
  assert.equal(relay.requests.length, 1, 'and it is not sent again, to this facilitator or another');

  chain.now = intentOf(payment) + 60 + MARGIN + 1;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(chain.transfers, 0);
});

test('a facilitator that claims a refusal while the transfer is in fact made is not believed', async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');

  chain.execute(facilitator.lastPayload!.payload.authorization); // it holds the authorisation, and submits it anyway
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('an error status, an empty answer, or an answer that is not JSON: unknown, never a retry and never a failure', async () => {
  for (const answer of [
    { status: 403, body: JSON.stringify({ success: false, errorReason: 'free_tier_exhausted', transaction: '' }) },
    { status: 500, body: JSON.stringify({ title: 'Internal Server Error', status: 500 }) },
    { status: 502, body: '<html>bad gateway</html>' },
    { status: 200, body: '' },
    { status: 200, body: JSON.stringify({ success: true }) },
    { status: 200, body: JSON.stringify({ success: true, transaction: 42 }) },
    { status: 200, body: 'null' },
  ]) {
    relay.requests.length = 0;
    relay.answer = answer;
    const { engine } = setup();
    const { payment } = await engine.pay(request(), policy());
    assert.equal(payment.state, 'unknown', JSON.stringify(answer));
    assert.match(payment.history.at(-1)!.note!, new RegExp(`facilitator answered HTTP ${answer.status} without a settlement transaction`));
    await engine.recover();
    assert.equal(payment.state, 'unknown');
    assert.equal(relay.requests.length, 1, 'one request, whatever came back');
  }
  assert.equal(chain.transfers, 0);
});

test('a redirect is not followed: the signed authorisation goes to the address that was set and no other', async () => {
  const elsewhere = await startFacilitator(facilitator);
  try {
    relay.answer = { status: 308, body: '{}', headers: { location: `${elsewhere.url}/settle` } };
    const { engine } = setup();
    const { payment } = await engine.pay(request(), policy());
    assert.equal(payment.state, 'unknown');
    assert.match(payment.history.at(-1)!.note!, /HTTP 308/);
    assert.equal(elsewhere.requests.length, 0, 'nothing was sent on');
    assert.equal(chain.transfers, 0);
  } finally {
    elsewhere.close();
  }
});

test("the facilitator's reason is untrusted text: it is kept printable, on one line and short", async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  facilitator.refuseReason = 'line one\nline two\u0000' + 'x'.repeat(500);
  const { payment } = await engine.pay(request(), policy());
  const note = payment.history.at(-1)!.note!;
  assert.match(note, /facilitator's reason: line one\?line two\?x+$/);
  assert.ok(!/[^\x20-\x7E]/.test(note));
  assert.ok(note.length < 300);
});

test('settlement_pending with a transaction hash is not treated as failure', async () => {
  const { engine } = setup();
  facilitator.mode = 'pending';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted');
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(chain.transfers, 1);
  assert.equal(relay.requests.length, 1, 'the pending answer is not polled by sending the body again');
});

test("a hash the facilitator reported is never recorded on the facilitator's word", async () => {
  const lie = `0x${'ab'.repeat(32)}`;
  facilitator.reportTransaction = lie;
  const { engine } = setup();
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted');
  assert.equal(payment.providerRef, lie);

  await engine.recover();
  assert.equal(payment.state, 'completed', 'the chain says the nonce was used');
  const onChain = [...chain.settlements.values()].at(-1)!.hash;
  assert.notEqual(onChain, lie);
  assert.equal(payment.verifiedRef, onChain, 'the hash recorded as verified is the one the chain holds');
});

test('a facilitator that says it settled and did not is not believed: the chain says failed after the expiry', async () => {
  relay.answer = { status: 200, body: JSON.stringify({ success: true, transaction: `0x${'0'.repeat(64)}`, network: NETWORK }) };
  const { engine } = setup();
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted', 'what it said is written down as said');
  await engine.recover();
  assert.equal(payment.state, 'submitted', 'and is not believed: the nonce is unused');
  chain.now = intentOf(payment) + 60 + MARGIN + 1;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(chain.transfers, 0);
});

test('the same signed transfer replayed to the chain cannot move money twice', async () => {
  const { engine } = setup();
  await engine.pay(request(), policy());
  assert.throws(() => chain.execute(facilitator.lastPayload!.payload.authorization), /used/);
  assert.equal(chain.transfers, 1);
});

test('a retry after a proven failure is a new payment, with its own reference and nonce', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  const ask = { agentId: 'agent_1', asset: 'USDC', resource: transferResource('rent'), amount: AMOUNT, destination: recipient };
  facilitator.mode = 'hang_before_execute';
  const first = await engine.payIntent(ask, policy());
  assert.equal(first.payment!.state, 'unknown');

  facilitator.mode = 'ok';
  const early = await engine.payIntent(ask, policy());
  assert.equal(early.outcome, 'in-progress', 'while the first could still be submitted, nothing is sent');
  assert.equal(relay.requests.length, 1);

  chain.now = intentOf(first.payment!) + 60 + MARGIN + 1;
  await engine.recover();
  assert.equal(first.payment!.state, 'failed');
  // Chain time was moved on for the test; the retry is signed at the machine's own time, so bring the chain back.
  chain.now = Math.floor(Date.now() / 1000);
  const retry = await engine.payIntent(ask, policy());
  assert.equal(retry.outcome, 'paid');
  assert.equal(retry.attempt, 2);
  assert.notEqual(retry.payment!.id, first.payment!.id);
  assert.notEqual(relay.requests[1]!.body.paymentPayload.payload.authorization.nonce, relay.requests[0]!.body.paymentPayload.payload.authorization.nonce);
  assert.equal(chain.transfers, 1);
});

// ---------------------------------------------------------------------------
// The validity, and the one setting.
// ---------------------------------------------------------------------------

test('the authorisation is signed for the configured validity, and recovery uses the validity recorded with the intent', async () => {
  const first = setup(undefined, { maxValiditySeconds: 300, ...IMPATIENT });
  facilitator.mode = 'hang_before_execute';
  const { payment } = await first.engine.pay(request(), policy());
  assert.equal(Number(relay.requests[0]!.body.paymentPayload.payload.authorization.validBefore), intentOf(payment) + 300);
  assert.equal(relay.requests[0]!.body.paymentRequirements.maxTimeoutSeconds, 300);
  first.ledger.close();

  const second = setup(first.path, { maxValiditySeconds: 60 });
  const reloaded = second.ledger.get(payment.id)!;
  chain.now = intentOf(reloaded) + 60 + MARGIN + 1; // the new setting would call this expired
  await second.engine.recover();
  assert.equal(reloaded.state, 'unknown', 'it was signed for 300 seconds and can still be submitted');
  chain.now = intentOf(reloaded) + 300 + MARGIN + 1;
  await second.engine.recover();
  assert.equal(reloaded.state, 'failed');

  assert.throws(() => setup(undefined, { maxValiditySeconds: 0 }), /maxValiditySeconds/);
});

test('the facilitator is one setting: by default the network\'s, and an address that cannot be used is refused without being quoted', () => {
  const built = (facilitatorUrl?: string) => new TransferAdapter({ signer: wallet, chain, network: NETWORK, asset: USDC, ...(facilitatorUrl === undefined ? {} : { facilitatorUrl }) }).facilitatorUrl;
  // The network decides the default, and nothing else does: x402.org on Base Sepolia, PayAI where funds are real.
  assert.equal(NETWORK, 'eip155:84532');
  assert.equal(built(), 'https://x402.org/facilitator');
  assert.equal(defaultFacilitatorFor(networkNamed('base-sepolia')), 'x402org');
  assert.equal(defaultFacilitatorFor(networkNamed('base-mainnet')), 'payai');
  assert.equal(FACILITATOR_URLS[defaultFacilitatorFor(networkNamed('base-mainnet'))], 'https://facilitator.payai.network');
  assert.deepEqual({ ...FACILITATOR_URLS }, {
    x402org: 'https://x402.org/facilitator',
    payai: 'https://facilitator.payai.network',
    coinbase: 'https://api.cdp.coinbase.com/platform/v2/x402',
  });
  // Every network with real funds keeps PayAI; x402.org's facilitator is for test networks only.
  for (const name of ['base-mainnet', 'arbitrum-one', 'optimism', 'avalanche', 'polygon', 'ethereum']) assert.equal(defaultFacilitatorFor(networkNamed(name)), 'payai', name);
  const onBase = new TransferAdapter({ signer: wallet, chain, network: networkNamed('base-mainnet').id, asset: networkNamed('base-mainnet').token.address });
  assert.equal(onBase.facilitatorUrl, 'https://facilitator.payai.network');
  assert.equal(DEFAULT_FACILITATOR_URL, 'https://facilitator.payai.network', 'the default where funds are real, as before');
  assert.equal(built('https://x402.org/facilitator'), 'https://x402.org/facilitator');
  assert.equal(built('https://x402.org/facilitator/'), 'https://x402.org/facilitator', 'a trailing slash is the same address');
  assert.equal(built('http://127.0.0.1:4022'), 'http://127.0.0.1:4022');
  assert.equal(built('http://localhost:4022/f'), 'http://localhost:4022/f');

  for (const bad of ['', 'facilitator.payai.network', 'ftp://example.com', 'http://example.com', 'https://user:secret-token@example.com', 'https://example.com/?key=secret-token', 'https://example.com/#secret-token']) {
    const problem = facilitatorUrlProblem(bad);
    assert.equal(typeof problem, 'string', bad);
    assert.ok(!problem!.includes('secret-token'), 'the value may hold a credential and is never quoted');
    assert.throws(() => built(bad), /facilitator/);
  }
  assert.equal(facilitatorUrlProblem('https://facilitator.payai.network'), undefined);
});

test('the adapter is for a listed network and its own token, like the x402 adapter', () => {
  assert.throws(() => new TransferAdapter({ signer: wallet, chain, network: 'eip155:999999', asset: USDC }), /not one this adapter pays on/);
  assert.throws(() => new TransferAdapter({ signer: wallet, chain, network: NETWORK, asset: '0x0000000000000000000000000000000000000001' }), /is not the USDC contract/);
  const adapter = new TransferAdapter({ signer: wallet, chain, network: NETWORK, asset: USDC });
  assert.equal(adapter.network.name, 'base-sepolia');
  assert.deepEqual(adapter.capabilities, { idempotentSubmit: true, authoritativeStatus: false });
  assert.equal((adapter as { quote?: unknown }).quote, undefined, 'the caller fixes the amount and the recipient: there is no price to ask');
});

test('a recipient is read as a person typed it: an address, and one whose checksum is wrong is taken for a slip', () => {
  const written = recipient; // With its checksum, as viem writes it.
  assert.deepEqual(transferRecipient(written), { address: written });
  // All small letters or all capitals carry no checksum: taken, and given back with one.
  assert.deepEqual(transferRecipient(written.toLowerCase()), { address: written });
  assert.deepEqual(transferRecipient(`0x${written.slice(2).toUpperCase()}`), { address: written });

  // One letter in the other case: the checksum no longer fits.
  const at = written.slice(2).search(/[a-fA-F]/) + 2;
  const flipped = written[at]! === written[at]!.toLowerCase() ? written[at]!.toUpperCase() : written[at]!.toLowerCase();
  const slipped = written.slice(0, at) + flipped + written.slice(at + 1);
  const mixed = (text: string) => text !== text.toLowerCase() && text !== text.toUpperCase();
  if (mixed(slipped.slice(2))) assert.match((transferRecipient(slipped) as { problem: string }).problem, /checksum/);

  for (const bad of ['', '0x', written.slice(0, -1), `${written}0`, written.slice(2), `0x${'g'.repeat(40)}`, 'vitalik.eth', ` ${written}`]) {
    assert.match((transferRecipient(bad) as { problem: string }).problem, /0x and 40/, bad);
  }
  assert.match((transferRecipient(42 as unknown as string) as { problem: string }).problem, /0x and 40/);
});

test('a transfer is not a request: one handed a method and a body is declined, with nothing signed or sent', async () => {
  const { engine } = setup();
  const result = await engine.payIntent(
    { agentId: 'agent_1', asset: 'USDC', resource: transferResource(), amount: AMOUNT, destination: recipient, intentId: 'transfer-with-a-body', method: 'POST', body: new TextEncoder().encode('{"note":"x"}') },
    policy(),
  );
  assert.equal(result.payment!.state, 'failed');
  assert.match(result.reason!, /no method and no body/);
  assert.equal(httpCalls, 0);
  assert.equal(chain.transfers, 0);
});
