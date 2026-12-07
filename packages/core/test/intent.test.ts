/**
 * One purchase, many attempts: `Engine.payIntent` and `intent.ts`.
 *
 * A payment is one attempt. An intent is the purchase the attempts are for.
 * While an attempt may still move money, nothing more is sent for the
 * intent; once one is proven not to have, the next call is the retry, up to
 * three; and every answer says whether asking again is safe.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  askAgain,
  checkLedger,
  DERIVED_INTENT,
  Engine,
  intentIdFor,
  intentStatus,
  Ledger,
  MAX_ATTEMPTS,
  MockProvider,
  signPolicy,
  type IntentPaymentRequest,
  type Payment,
  type PaymentRequest,
  type Policy,
  type SubmitRequest,
  type SubmitResult,
} from '../src/index.ts';

const developer = generateKeyPairSync('ed25519');
const SERVICE = '0xServiceWallet';
const URL_A = 'https://seller.example/report';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const NET = { id: 'test:one', realFunds: false };

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_intents',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '2000000',
  maxTotal: '50000000',
  allowedDestinations: [SERVICE],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  ...over,
});
const signed = (over: Partial<Policy> = {}) => signPolicy(policy(over), developer.privateKey);
const fresh = () => join(mkdtempSync(join(tmpdir(), 'intent-')), 'test.ledger.jsonl');

/** A mock that can be told to answer `accepted` (submitted, final result pending) instead of `completed`. */
class Provider extends MockProvider {
  acceptOnly = false;
  override async submit(request: SubmitRequest): Promise<SubmitResult> {
    if (!this.acceptOnly || this.fault !== 'none') return super.submit(request);
    this.submitCalls += 1;
    this.executions.set(request.reference, 1);
    return { outcome: 'accepted', providerRef: `mock_${request.reference.slice(0, 8)}` };
  }
}

function setup(path = fresh(), provider = new Provider()) {
  const ledger = new Ledger(path, NET);
  provider.price = { amount: '1000000', destination: SERVICE };
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30, now: () => new Date('2026-12-03T00:00:00Z') });
  return { ledger, provider, engine, path };
}

const quoted = (over: Partial<IntentPaymentRequest> = {}): IntentPaymentRequest =>
  ({ agentId: 'agent_1', asset: 'USDC', resource: URL_A, maxAmount: '1000000', ...over }) as IntentPaymentRequest;

// ---------- intent ids ----------

test('intent: a derived id is made from what is bought, and the same purchase always gets the same one', () => {
  const parts = { destination: SERVICE, resource: URL_A, method: 'GET' as const, bodySha256: EMPTY_SHA256, amount: '1000000', asset: 'USDC' };
  const id = intentIdFor(parts);
  assert.match(id, /^derived:[0-9a-f]{64}$/);
  assert.ok(id.startsWith(DERIVED_INTENT));
  assert.equal(intentIdFor({ ...parts }), id);
  // The resource is compared as a URL, not as text.
  assert.equal(intentIdFor({ ...parts, resource: 'HTTPS://Seller.example:443/report' }), id);
  for (const change of [{ destination: '0xOther' }, { resource: `${URL_A}?b=2` }, { bodySha256: 'ab'.repeat(32) }, { amount: '1000001' }, { asset: 'EURC' }]) {
    assert.notEqual(intentIdFor({ ...parts, ...change }), id, JSON.stringify(change));
  }
});

test('intent: a caller-given id must be plain, and cannot pass for a derived one or for a later attempt', async () => {
  const { engine, provider } = setup();
  for (const intentId of ['', 'has space', 'derived:abc', 'order#2', 'x'.repeat(101), 'é']) {
    await assert.rejects(engine.payIntent(quoted({ intentId }), signed()), /intent/i, JSON.stringify(intentId));
  }
  assert.equal(provider.quoteCalls, 0);
  assert.equal(provider.submitCalls, 0);
});

// ---------- 3: an open attempt sends nothing ----------

test('intent (3): while an attempt may still move money, a new call for the intent sends nothing and returns that attempt', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_after_execute';
  const first = await engine.payIntent(quoted({ intentId: 'order-1' }), signed());
  assert.equal(first.outcome, 'paid');
  assert.equal(first.payment!.state, 'unknown');
  assert.equal(first.askAgain, 'check-status');

  provider.fault = 'none';
  const quotesBefore = provider.quoteCalls;
  const again = await engine.payIntent(quoted({ intentId: 'order-1' }), signed());
  assert.equal(again.outcome, 'in-progress');
  assert.equal(again.payment!.id, first.payment!.id);
  assert.equal(again.payment!.state, 'unknown');
  assert.equal(again.askAgain, 'check-status');
  assert.equal(provider.submitCalls, 1, 'nothing was sent');
  assert.equal(provider.quoteCalls, quotesBefore, 'an explicit intent with an open attempt does not even ask the price');
});

test('intent (3): the same holds for a submitted attempt, and for a derived intent', async () => {
  const { engine, provider, ledger } = setup();
  provider.acceptOnly = true;
  const first = await engine.payIntent(quoted(), signed());
  assert.equal(first.outcome, 'paid');
  assert.equal(first.derived, true);
  assert.equal(first.payment!.state, 'submitted');
  assert.equal(first.askAgain, 'check-status');

  const again = await engine.payIntent(quoted(), signed());
  assert.equal(again.outcome, 'in-progress');
  assert.equal(again.intentId, first.intentId);
  assert.equal(again.payment!.id, first.payment!.id);
  assert.equal(provider.submitCalls, 1);
  assert.equal(ledger.all().length, 1);
});

test('intent (3): after a restart, an attempt left open still blocks, and one a dead process left before sending does not', async () => {
  const path = fresh();
  {
    const { engine, provider, ledger } = setup(path);
    provider.fault = 'timeout_before_execute';
    await engine.payIntent(quoted({ intentId: 'order-2' }), signed());
    // A process that died between recording a payment and sending it: created, nothing sent (I4).
    ledger.create('stale', { idempotencyKey: 'order-3', agentId: 'agent_1', destination: SERVICE, amount: '1000000', asset: 'USDC', resource: URL_A, intentId: 'order-3' });
    ledger.close();
  }
  const { engine, provider } = setup(path);
  const blocked = await engine.payIntent(quoted({ intentId: 'order-2' }), signed());
  assert.equal(blocked.outcome, 'in-progress');
  assert.equal(blocked.payment!.state, 'unknown');
  assert.equal(provider.submitCalls, 0);

  const notBlocked = await engine.payIntent(quoted({ intentId: 'order-3' }), signed());
  assert.equal(notBlocked.outcome, 'paid');
  assert.equal(notBlocked.attempt, 1, 'a payment that was never sent is not an attempt');
  assert.equal(notBlocked.payment!.state, 'completed');
});

// ---------- 4: completed ----------

test('intent (4): a completed derived intent may be bought again; a completed explicit intent returns what it paid and pays nothing', async () => {
  const { engine, provider } = setup();
  const one = await engine.payIntent(quoted(), signed());
  const two = await engine.payIntent(quoted(), signed());
  assert.equal(one.outcome, 'paid');
  assert.equal(two.outcome, 'paid');
  assert.equal(two.intentId, one.intentId);
  assert.notEqual(two.payment!.id, one.payment!.id);
  assert.equal(two.attempt, 1, 'a new purchase starts at attempt 1');
  assert.equal(two.askAgain, 'done');
  assert.equal(provider.submitCalls, 2, 'buying the same thing twice on purpose is allowed');

  const first = await engine.payIntent(quoted({ intentId: 'order-4' }), signed());
  const quotesBefore = provider.quoteCalls;
  const replay = await engine.payIntent(quoted({ intentId: 'order-4' }), signed());
  assert.equal(replay.outcome, 'already-paid');
  assert.equal(replay.payment!.id, first.payment!.id);
  assert.equal(replay.askAgain, 'done');
  assert.equal(provider.submitCalls, 3);
  assert.equal(provider.quoteCalls, quotesBefore, 'the seller is not asked anything');
});

// ---------- 5: proven failed, retry up to three ----------

test('intent (5): after a failed attempt the next call is the retry, up to three attempts, then nothing more is sent', async () => {
  const { engine, provider, ledger } = setup();
  provider.fault = 'decline';
  const results = [];
  for (let call = 0; call < MAX_ATTEMPTS; call += 1) results.push(await engine.payIntent(quoted({ intentId: 'order-5' }), signed()));
  assert.deepEqual(results.map((r) => [r.outcome, r.attempt, r.payment!.state, r.askAgain]), [
    ['paid', 1, 'failed', 'safe'],
    ['paid', 2, 'failed', 'safe'],
    ['paid', 3, 'failed', 'safe'],
  ]);
  const ids = new Set(results.map((r) => r.payment!.id));
  assert.equal(ids.size, 3, 'each attempt is a payment of its own');
  assert.deepEqual(ledger.all().map((p) => p.request.idempotencyKey), ['order-5', 'order-5#2', 'order-5#3']);
  assert.ok(ledger.all().every((p) => p.request.intentId === 'order-5'));

  provider.fault = 'none';
  const used = await engine.payIntent(quoted({ intentId: 'order-5' }), signed());
  assert.equal(used.outcome, 'attempts-used');
  assert.equal(used.payment!.id, results[2]!.payment!.id);
  assert.equal(used.askAgain, 'safe');
  assert.equal(provider.submitCalls, 3, 'the fourth call sent nothing');
});

test('intent (5): a failure proven by the provider after an unknown outcome also opens the retry', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_before_execute';
  const lost = await engine.payIntent(quoted({ intentId: 'order-6' }), signed());
  assert.equal(lost.payment!.state, 'unknown');
  provider.fault = 'none';
  assert.equal((await engine.payIntent(quoted({ intentId: 'order-6' }), signed())).outcome, 'in-progress');

  await engine.recover(); // the mock's status is authoritative: never received, so failed, verified
  assert.equal(lost.payment!.state, 'failed');
  const retry = await engine.payIntent(quoted({ intentId: 'order-6' }), signed());
  assert.equal(retry.outcome, 'paid');
  assert.equal(retry.attempt, 2);
  assert.equal(retry.payment!.state, 'completed');
  assert.equal(provider.executions.size, 1, 'money moved once');
});

test('intent (5): a rejected payment is not an attempt, and a retry ends with the first one that completes', async () => {
  const { engine, provider } = setup();
  const refused = await engine.payIntent(quoted({ intentId: 'order-7', maxAmount: '10' }), signed());
  assert.equal(refused.outcome, 'paid');
  assert.equal(refused.payment!.state, 'rejected');
  assert.equal(refused.askAgain, 'safe');
  provider.fault = 'decline';
  const failed = await engine.payIntent(quoted({ intentId: 'order-7' }), signed());
  assert.equal(failed.attempt, 1);
  provider.fault = 'none';
  const paid = await engine.payIntent(quoted({ intentId: 'order-7' }), signed());
  assert.equal(paid.attempt, 2);
  assert.equal(paid.payment!.state, 'completed');
  assert.equal((await engine.payIntent(quoted({ intentId: 'order-7' }), signed())).outcome, 'already-paid');
});

test('intent (5): maxAttempts 1 turns the retry off', async () => {
  const { engine, provider } = setup();
  provider.fault = 'decline';
  await engine.payIntent(quoted({ intentId: 'order-8', maxAttempts: 1 }), signed());
  const next = await engine.payIntent(quoted({ intentId: 'order-8', maxAttempts: 1 }), signed());
  assert.equal(next.outcome, 'attempts-used');
  assert.equal(provider.submitCalls, 1);
});

test('intent (5): an attempt whose outcome is open counts against the rule, so the total holds across attempts', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_after_execute';
  const tight = signed({ maxTotal: '1500000' }); // room for one payment of 1.00
  const open = await engine.payIntent(quoted({ intentId: 'order-9' }), tight);
  assert.equal(open.payment!.state, 'unknown');
  provider.fault = 'none';
  assert.equal((await engine.payIntent(quoted({ intentId: 'order-9' }), tight)).outcome, 'in-progress');
  const other = await engine.payIntent(quoted({ intentId: 'order-10' }), tight);
  assert.equal(other.payment!.state, 'rejected');
  assert.match(other.reason!, /total/i);
  assert.equal(provider.submitCalls, 1);
});

// ---------- 6: whether asking again is safe ----------

test('intent (6): every state says whether asking again is safe', () => {
  const states: Array<[Payment['state'], string]> = [
    ['failed', 'safe'],
    ['rejected', 'safe'],
    ['created', 'safe'],
    ['authorized', 'safe'],
    ['submitting', 'check-status'],
    ['submitted', 'check-status'],
    ['unknown', 'check-status'],
    ['completed', 'done'],
  ];
  for (const [state, expected] of states) assert.equal(askAgain({ state } as Payment), expected, state);
});

test('intent (6): the status of an intent says what a call would do now, and reads only', () => {
  const ledger = new Ledger(fresh(), NET);
  const base: PaymentRequest = { idempotencyKey: 'k', agentId: 'agent_1', destination: SERVICE, amount: '1', asset: 'USDC', intentId: 'order-12' };
  assert.equal(intentStatus(ledger.all(), 'order-12').next, 'pay');
  ledger.create('a', { ...base, idempotencyKey: 'order-12' });
  ledger.transition('a', 'authorized', 'reported');
  ledger.transition('a', 'submitting', 'reported');
  ledger.transition('a', 'failed', 'reported');
  const one = intentStatus(ledger.all(), 'order-12');
  assert.deepEqual([one.next, one.failedInARow, one.open, one.derived], ['retry', 1, undefined, false]);
  ledger.create('b', { ...base, idempotencyKey: 'order-12#2' });
  ledger.transition('b', 'authorized', 'reported');
  ledger.transition('b', 'submitting', 'reported');
  const two = intentStatus(ledger.all(), 'order-12');
  assert.equal(two.next, 'in-progress');
  assert.equal(two.open?.id, 'b');
  assert.equal(two.payments.length, 2);
  ledger.transition('b', 'completed', 'reported');
  const done = intentStatus(ledger.all(), 'order-12');
  assert.deepEqual([done.next, done.completed?.id, done.failedInARow], ['already-paid', 'b', 0]);
  assert.equal(intentStatus(ledger.all(), 'other').payments.length, 0);
  ledger.close();
});

// ---------- two calls at the same moment ----------

test('intent: two pay calls for the same resource at the same moment produce one payment', async () => {
  for (const intentId of [undefined, 'order-13']) {
    const { engine, provider, ledger } = setup();
    const both = await Promise.all([engine.payIntent(quoted({ intentId }), signed()), engine.payIntent(quoted({ intentId }), signed())]);
    assert.deepEqual(both.map((r) => r.outcome).sort(), ['in-progress', 'paid'], String(intentId));
    assert.equal(provider.submitCalls, 1, String(intentId));
    assert.equal(ledger.all().length, 1);
    assert.equal(both[0]!.intentId, both[1]!.intentId);
  }
});

test('intent: a second call that is slower to get its price, while the first one completes, still pays nothing', async () => {
  // A derived purchase that completed may be bought again on purpose. A call made at the same moment as the
  // one that paid is not that: it must not pay, however the price answers fall.
  const provider = new Provider();
  const { engine, ledger } = setup(fresh(), provider);
  const quote = provider.quote.bind(provider);
  let calls = 0;
  provider.quote = async (resource: string) => {
    const wait = calls++ === 0 ? 0 : 20;
    await new Promise((resolve) => setTimeout(resolve, wait));
    return quote(resource);
  };
  const [fast, slow] = await Promise.all([engine.payIntent(quoted(), signed()), engine.payIntent(quoted(), signed())]);
  assert.equal(fast.outcome, 'paid');
  assert.equal(fast.payment!.state, 'completed');
  assert.equal(slow.outcome, 'in-progress');
  assert.equal(slow.payment!.id, fast.payment!.id);
  assert.equal(provider.submitCalls, 1);
  assert.equal(ledger.all().length, 1);
  // Asked afterwards, on purpose, it is a new purchase.
  assert.equal((await engine.payIntent(quoted(), signed())).outcome, 'paid');
  assert.equal(provider.submitCalls, 2);
});

test('intent: ten calls at the same moment, with a fixed price, still make one payment', async () => {
  const { engine, provider, ledger } = setup();
  const fixed = { agentId: 'agent_1', asset: 'USDC', resource: URL_A, amount: '1000000', destination: SERVICE };
  const all = await Promise.all(Array.from({ length: 10 }, () => engine.payIntent(fixed, signed())));
  assert.equal(all.filter((r) => r.outcome === 'paid').length, 1);
  assert.equal(provider.submitCalls, 1);
  assert.equal(provider.quoteCalls, 0, 'a fixed price is not asked');
  assert.equal(ledger.all().length, 1);
});

test('intent: no price, no payment, nothing recorded', async () => {
  const { engine, provider, ledger } = setup();
  provider.price = undefined;
  const result = await engine.payIntent(quoted({ intentId: 'order-14' }), signed());
  assert.equal(result.outcome, 'no-price');
  assert.equal(result.payment, undefined);
  assert.equal(ledger.all().length, 0);
});

// ---------- I7 ----------

test('I7: the ledger refuses a second open attempt for one intent, on write, on read and in the check', () => {
  const path = fresh();
  const ledger = new Ledger(path, NET);
  const r = (key: string): PaymentRequest => ({ idempotencyKey: key, agentId: 'agent_1', destination: SERVICE, amount: '1', asset: 'USDC', intentId: 'order-15' });
  for (const id of ['a', 'b']) {
    ledger.create(id, r(id));
    ledger.transition(id, 'authorized', 'reported');
  }
  ledger.transition('a', 'submitting', 'reported');
  assert.throws(() => ledger.transition('b', 'submitting', 'reported'), /I7/);
  assert.equal(ledger.get('b')!.state, 'authorized', 'nothing was written');
  // Once the first is final, the second may go.
  ledger.transition('a', 'failed', 'reported');
  ledger.transition('b', 'submitting', 'reported');
  // A payment with no intent is never held back by another.
  ledger.create('c', { ...r('c'), intentId: undefined });
  ledger.create('d', { ...r('d'), intentId: undefined });
  for (const id of ['c', 'd']) {
    ledger.transition(id, 'authorized', 'reported');
    ledger.transition(id, 'submitting', 'reported');
  }
  ledger.close();
  assert.equal(Ledger.read(path, NET).length, 4);
  assert.deepEqual(checkLedger(path, { network: NET.id }).findings, []);

  // The same file with the first payment's failure taken out breaks I7.
  const broken = fresh();
  const lines = readLines(path).filter((line) => !(line.includes('"paymentId":"a"') && line.includes('"to":"failed"')));
  writeLines(broken, lines);
  assert.throws(() => Ledger.read(broken, NET), /I7/);
  const check = checkLedger(broken, { network: NET.id });
  assert.equal(check.findings.length, 1);
  assert.equal(check.findings[0]!.kind, 'illegal-event');
  assert.equal(check.findings[0]!.paymentId, 'b');
  assert.match(check.findings[0]!.message, /I7/);
});

const readLines = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean);
const writeLines = (path: string, lines: string[]) => writeFileSync(path, lines.map((line) => line + '\n').join(''));
