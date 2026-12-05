import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  assertTransition,
  Engine,
  InvalidTransition,
  Ledger,
  MockProvider,
  paidNotDelivered,
  signPolicy,
  TERMINAL,
  TRANSITIONS,
  type PaymentRequest,
  type Policy,
  type State,
} from '../src/index.ts';

const developer = generateKeyPairSync('ed25519');
const attacker = generateKeyPairSync('ed25519');
const SERVICE = '0xServiceWallet';

const basePolicy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_research_agent',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '2000000', // 2.00 USDC
  maxTotal: '5000000', //      5.00 USDC
  allowedDestinations: [SERVICE],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  ...over,
});

const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: SERVICE,
  amount: '1000000',
  asset: 'USDC',
  ...over,
});

function setup(path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'test.ledger.jsonl')) {
  const ledger = new Ledger(path);
  const provider = new MockProvider();
  const engine = new Engine({
    ledger,
    provider,
    developerPublicKey: developer.publicKey,
    submitTimeoutMs: 30,
    now: () => new Date('2026-12-03T00:00:00Z'),
  });
  return { ledger, provider, engine, path };
}

const signed = (over: Partial<Policy> = {}) => signPolicy(basePolicy(over), developer.privateKey);

// ---------- state machine ----------

test('I1: only listed transitions are allowed', () => {
  const states = Object.keys(TRANSITIONS) as State[];
  for (const from of states) {
    for (const to of states) {
      const listed = TRANSITIONS[from].includes(to);
      const attempt = () => assertTransition('p', from, to, 'verified');
      if (listed) assert.doesNotThrow(attempt, `${from} -> ${to}`);
      else assert.throws(attempt, InvalidTransition, `${from} -> ${to}`);
    }
  }
});

test('I2: terminal states have no exits', () => {
  for (const state of TERMINAL) assert.deepEqual(TRANSITIONS[state], []);
});

test('I3: nothing leads back into submitting', () => {
  for (const [from, targets] of Object.entries(TRANSITIONS)) {
    if (from !== 'authorized') assert.ok(!targets.includes('submitting'), `${from} must not reach submitting`);
  }
});

test('I5: unknown is resolved only by a verified event', () => {
  assert.throws(() => assertTransition('p', 'unknown', 'completed', 'reported'), InvalidTransition);
  assert.throws(() => assertTransition('p', 'unknown', 'failed', 'reported'), InvalidTransition);
  assert.doesNotThrow(() => assertTransition('p', 'unknown', 'completed', 'verified'));
});

// ---------- happy path and idempotency ----------

test('a permitted payment completes and moves money once', async () => {
  const { engine, provider } = setup();
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'completed');
  assert.equal(provider.executions.get(payment.id), 1);
  assert.deepEqual(
    payment.history.filter((e) => !e.kind).map((e) => e.to),
    ['created', 'authorized', 'submitting', 'completed'],
  );
  assert.equal(payment.delivered, true);
  assert.equal(paidNotDelivered(payment), false);
});

// ---------- delivery, tracked apart from payment ----------

test('delivery is a reported fact of its own, recorded when the goods arrive', async () => {
  const { engine, ledger, path } = setup();
  const { payment } = await engine.pay(request(), signed());
  const fact = payment.history.find((e) => e.kind === 'delivery')!;
  assert.deepEqual([fact.source, fact.from, fact.to], ['reported', 'submitting', 'submitting'], 'it arrived while the call was open');
  assert.equal(payment.submissions, 1, 'a delivery fact is not a second submission (I3)');

  ledger.recordDelivery(payment.id); // recording it again changes nothing
  assert.equal(payment.history.filter((e) => e.kind === 'delivery').length, 1);

  ledger.close();
  const reopened = new Ledger(path);
  assert.equal(reopened.get(payment.id)!.delivered, true);
  assert.equal(reopened.get(payment.id)!.state, 'completed');
});

test('paid, not delivered: the money moved, the answer never arrived, and nothing is sent again', async () => {
  const { engine, ledger, provider, path } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.delivered, false);
  assert.equal(paidNotDelivered(payment), false, 'not known to be paid yet');

  provider.fault = 'none';
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.delivered, false);
  assert.equal(paidNotDelivered(payment), true);
  assert.equal(provider.submitCalls, 1, 'no redelivery: recovery must not call the provider to fetch the goods');

  await engine.recover();
  assert.equal(provider.submitCalls, 1);
  ledger.close();
  assert.equal(paidNotDelivered(new Ledger(path).get(payment.id)!), true, 'it survives a restart');
});

test('a declined or rejected payment is neither paid nor delivered', async () => {
  const { engine, provider } = setup();
  provider.fault = 'decline';
  const declined = await engine.pay(request(), signed());
  assert.deepEqual([declined.payment.state, declined.payment.delivered, paidNotDelivered(declined.payment)], ['failed', false, false]);
  const rejected = await engine.pay(request({ destination: '0xElsewhere' }), signed());
  assert.deepEqual([rejected.payment.state, rejected.payment.delivered, paidNotDelivered(rejected.payment)], ['rejected', false, false]);
});

test('ledger: a delivery fact cannot move a payment and cannot claim to be verified', async () => {
  const { engine, ledger, provider, path } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'unknown');
  ledger.close();

  const forged = (over: object) => {
    const copy = join(mkdtempSync(join(tmpdir(), 'engine-')), 'forged.ledger.jsonl');
    const line = { seq: 99, at: '2026-12-03T00:00:00Z', paymentId: payment.id, from: 'unknown', to: 'unknown', source: 'reported', kind: 'delivery', ...over };
    writeFileSync(copy, readFileSync(path, 'utf8') + JSON.stringify(line) + '\n');
    return copy;
  };
  const honest = new Ledger(forged({}));
  assert.deepEqual([honest.get(payment.id)!.state, honest.get(payment.id)!.delivered], ['unknown', true], 'delivered, and still not known to be paid');
  honest.close();
  assert.throws(() => new Ledger(forged({ to: 'completed' })), /cannot move/, 'a delivery must never be read as proof of payment (I5)');
  assert.throws(() => new Ledger(forged({ source: 'verified' })), /reported by the SDK/);
});

test('I6: the same idempotency key never acts twice', async () => {
  const { engine, provider } = setup();
  const req = request();
  const first = await engine.pay(req, signed());
  const second = await engine.pay(req, signed());
  assert.equal(second.replayed, true);
  assert.equal(second.payment.id, first.payment.id);
  assert.equal(provider.submitCalls, 1);
});

// ---------- policy ----------

test('policy: rejects a policy signed by anyone but the developer', async () => {
  const { engine, provider } = setup();
  const forged = signPolicy(basePolicy({ maxTotal: '999999999' }), attacker.privateKey);
  const { payment, reason } = await engine.pay(request(), forged);
  assert.equal(payment.state, 'rejected');
  assert.match(reason!, /signature/);
  assert.equal(provider.submitCalls, 0);
});

test('policy: rejects a policy edited after signing', async () => {
  const { engine } = setup();
  const tampered = signed();
  tampered.policy.maxPerPayment = '999999999';
  const { payment } = await engine.pay(request({ amount: '50000000' }), tampered);
  assert.equal(payment.state, 'rejected');
});

test('policy: rejects an expired policy', async () => {
  const { engine } = setup();
  const { payment, reason } = await engine.pay(request(), signed({ expiresAt: '2026-06-01T00:00:00Z' }));
  assert.equal(payment.state, 'rejected');
  assert.match(reason!, /expired/);
});

test('policy: rejects a destination that is not on the list', async () => {
  const { engine, provider } = setup();
  const { payment } = await engine.pay(request({ destination: '0xAttacker' }), signed());
  assert.equal(payment.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
});

test('policy: rejects an amount above the per-payment limit', async () => {
  const { engine } = setup();
  const { payment } = await engine.pay(request({ amount: '2000001' }), signed());
  assert.equal(payment.state, 'rejected');
});

test('policy: enforces the total budget across payments', async () => {
  const { engine } = setup();
  for (let i = 0; i < 2; i++) assert.equal((await engine.pay(request({ amount: '2000000' }), signed())).payment.state, 'completed');
  assert.equal((await engine.pay(request({ amount: '1000000' }), signed())).payment.state, 'completed'); // 5.00 used
  const over = await engine.pay(request({ amount: '1' }), signed());
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /budget/);
});

test('policy: an older version cannot be replayed after a newer one was used', async () => {
  const { engine } = setup();
  await engine.pay(request(), signed({ version: 2, maxTotal: '1000000' }));
  const { payment, reason } = await engine.pay(request(), signed({ version: 1 }));
  assert.equal(payment.state, 'rejected');
  assert.match(reason!, /older/);
});

// ---------- uncertainty and recovery ----------

test('timeout AFTER the provider executed: unknown, then recovered as completed, paid once', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'unknown');

  provider.fault = 'none';
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(provider.submitCalls, 1, 'recovery must not submit again');
  assert.equal(provider.duplicatePayments(), 0);
});

test('timeout BEFORE the provider received it: recovered as failed when status is authoritative', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_before_execute';
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'unknown');
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(provider.executions.size, 0);
});

test('not_found stays unknown when the provider cannot vouch for its status query', async () => {
  const { engine, provider } = setup();
  provider.capabilities = { idempotentSubmit: true, authoritativeStatus: false };
  provider.fault = 'timeout_before_execute';
  const { payment } = await engine.pay(request(), signed());
  await engine.recover();
  assert.equal(payment.state, 'unknown');
});

test('an unknown payment still counts against the budget', async () => {
  const { engine, provider } = setup();
  provider.capabilities = { idempotentSubmit: true, authoritativeStatus: false };
  provider.fault = 'timeout_before_execute';
  await engine.pay(request({ amount: '2000000' }), signed({ maxTotal: '2000000' }));
  provider.fault = 'none';
  const next = await engine.pay(request({ amount: '1' }), signed({ maxTotal: '2000000' }));
  assert.equal(next.payment.state, 'rejected');
});

test('I4 + restart: a crash mid-submit is recovered from disk without a second payment', async () => {
  const first = setup();
  // Reproduce the on-disk state of a process that died while the provider call was in flight.
  const id = randomUUID();
  first.ledger.create(id, request());
  first.ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_research_agent', policyVersion: 1 });
  first.ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });
  first.ledger.close(); // process dies here
  first.provider.executions.set(id, 1); // ...but the provider did move the money

  // New process, same ledger file, same provider.
  const ledger = new Ledger(first.path);
  assert.equal(ledger.get(id)!.state, 'submitting');
  const engine = new Engine({ ledger, provider: first.provider, developerPublicKey: developer.publicKey });
  await engine.recover();

  assert.equal(ledger.get(id)!.state, 'completed');
  assert.equal(first.provider.submitCalls, 0, 'the restarted engine must not submit');
  assert.equal(first.provider.duplicatePayments(), 0);
});

test('crash switch (test only): the process can die with the intent on disk and nothing sent', async () => {
  const { engine: _unused, ledger, provider, path } = setup();
  class Crash extends Error {}
  const engine = new Engine({
    ledger,
    provider,
    developerPublicKey: developer.publicKey,
    testCrashAfterIntent: (payment) => {
      // What a dying process leaves behind: the intent, durable, and no provider call.
      const onDisk = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(onDisk.at(-1).to, 'submitting');
      assert.equal(onDisk.at(-1).paymentId, payment.id);
      assert.equal(provider.submitCalls, 0);
      throw new Crash();
    },
  });
  const req = request();
  await assert.rejects(engine.pay(req, signed()), Crash);
  assert.equal(provider.submitCalls, 0);
  ledger.close();

  // The restarted process finds the open intent and asks; it does not send.
  const reopened = new Ledger(path);
  const payment = reopened.findByKey(req.idempotencyKey)!;
  assert.equal(payment.state, 'submitting');
  const restarted = new Engine({ ledger: reopened, provider, developerPublicKey: developer.publicKey });
  await restarted.recover();
  assert.equal(payment.state, 'failed', 'the mock vouches that it never received this reference');
  assert.deepEqual(payment.history.map((e) => e.to), ['created', 'authorized', 'submitting', 'unknown', 'failed']);
  assert.equal(provider.submitCalls, 0);

  // I6 still holds: asking again with the same key does not start a second payment.
  const again = await restarted.pay(req, signed());
  assert.equal(again.replayed, true);
  assert.equal(provider.submitCalls, 0);
});

test('crash switch (test only): a real process exit leaves a ledger that recovers', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'crash.ledger.jsonl');
  const core = pathToFileURL(join(import.meta.dirname, '..', 'src', 'index.ts')).href;
  const script = `
    import { generateKeyPairSync } from 'node:crypto';
    import { Engine, Ledger, MockProvider, signPolicy } from ${JSON.stringify(core)};
    const developer = generateKeyPairSync('ed25519');
    const provider = new MockProvider();
    const ledger = new Ledger(${JSON.stringify(path)});
    const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, testCrashAfterIntent: () => process.exit(86) });
    const policy = signPolicy({ id: 'p', version: 1, agentId: 'a', asset: 'USDC', maxPerPayment: '10', maxTotal: '10', allowedDestinations: ['d'],
      notBefore: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() }, developer.privateKey);
    await engine.pay({ idempotencyKey: 'k', agentId: 'a', destination: 'd', amount: '5', asset: 'USDC' }, policy);
    console.log('provider calls: ' + provider.submitCalls); // never reached
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 86, child.stderr);
  assert.equal(child.stdout, '', 'the process died before the provider was called');

  const ledger = new Ledger(path);
  const payment = ledger.findByKey('k')!;
  assert.equal(payment.state, 'submitting');
  assert.equal(payment.submissions, 1);
  ledger.close();
});

// ---------- ledger ----------

test('ledger: a torn final line from a crash mid-write is ignored', async () => {
  const { engine, path } = setup();
  const { payment } = await engine.pay(request(), signed());
  appendFileSync(path, '{"seq":99,"paymentId":"' + payment.id + '","from":"comple');
  const reopened = new Ledger(path);
  assert.equal(reopened.get(payment.id)!.state, 'completed');
});

test('ledger: refuses a log in which a payment was submitted twice', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'bad.ledger.jsonl');
  const base = { at: '2026-12-03T00:00:00Z', paymentId: 'p1', source: 'reported' };
  const lines = [
    { seq: 1, ...base, from: null, to: 'created', request: request() },
    { seq: 2, ...base, from: 'created', to: 'authorized' },
    { seq: 3, ...base, from: 'authorized', to: 'submitting' },
    { seq: 4, ...base, from: 'submitting', to: 'submitting' },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.throws(() => new Ledger(path));
});

test("the adapter's recovery context is on disk with the intent, and comes back unchanged after a restart", async () => {
  const first = setup();
  first.provider.context = { validForSeconds: 60 };
  first.provider.fault = 'timeout_after_execute';

  // What is on disk at the moment the provider is first called?
  let onDiskAtSubmit = '';
  const realSubmit = first.provider.submit.bind(first.provider);
  first.provider.submit = (req) => {
    onDiskAtSubmit = readFileSync(first.path, 'utf8');
    return realSubmit(req);
  };
  const { payment } = await first.engine.pay(request(), signed());
  const intentLine = onDiskAtSubmit.trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.to === 'submitting');
  assert.deepEqual(intentLine.providerContext, { validForSeconds: 60 }, 'I4: recorded before the provider hears anything');
  assert.deepEqual(first.provider.contextsSeen, [['submit', { validForSeconds: 60 }]]);
  first.ledger.close();

  // New process. The adapter's own setting has changed; the recorded one has not.
  first.provider.context = { validForSeconds: 5 };
  first.provider.fault = 'none';
  first.provider.contextsSeen.length = 0;
  const ledger = new Ledger(first.path);
  const engine = new Engine({ ledger, provider: first.provider, developerPublicKey: developer.publicKey });
  await engine.recover();
  assert.equal(ledger.get(payment.id)!.state, 'completed');
  assert.deepEqual(first.provider.contextsSeen, [
    ['getStatus', { validForSeconds: 60 }],
    ['findSettlement', { validForSeconds: 60 }],
  ]);
});

test('a reference is recorded as a verified fact on a final payment, without moving it', async () => {
  const { engine, ledger, provider, path } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  provider.fault = 'none';
  await engine.recover();

  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, `mocktx_${payment.id.slice(0, 8)}`);
  const last = payment.history.at(-1)!;
  assert.deepEqual([last.kind, last.source, last.from, last.to], ['reference', 'verified', 'completed', 'completed']);
  assert.equal(payment.submissions, 1);
  assert.equal(provider.submitCalls, 1, 'looking up a reference must not submit');

  ledger.close();
  const reopened = new Ledger(path);
  assert.equal(reopened.get(payment.id)!.state, 'completed');
  assert.equal(reopened.get(payment.id)!.verifiedRef, payment.verifiedRef);
});

test('a failed reference lookup leaves the payment completed', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  provider.fault = 'none';
  provider.settlementLookupFails = true;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, undefined);
});

test('ledger: a fact cannot move a payment, and a reference must be verified', async () => {
  const { engine, ledger, path } = setup();
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'completed');
  ledger.close();

  const forged = (over: object) => {
    const copy = join(mkdtempSync(join(tmpdir(), 'engine-')), 'forged.ledger.jsonl');
    const line = { seq: 99, at: '2026-12-03T00:00:00Z', paymentId: payment.id, from: 'completed', to: 'completed', source: 'verified', kind: 'reference', providerRef: 'x', ...over };
    writeFileSync(copy, readFileSync(path, 'utf8') + JSON.stringify(line) + '\n');
    return copy;
  };
  assert.doesNotThrow(() => new Ledger(forged({})).close());
  assert.throws(() => new Ledger(forged({ to: 'failed' })), /cannot move/);
  assert.throws(() => new Ledger(forged({ from: 'submitted', to: 'submitted' })), /cannot move/);
  assert.throws(() => new Ledger(forged({ source: 'reported' })), /must be verified/);
  assert.throws(() => new Ledger(forged({ kind: 'surprise' })), /unknown event kind/);
  assert.throws(() => new Ledger(forged({ paymentId: 'nobody' })), /unknown payment/);
});

test('ledger: a terminal payment cannot be moved', async () => {
  const { engine, ledger } = setup();
  const { payment } = await engine.pay(request(), signed());
  assert.throws(() => ledger.transition(payment.id, 'failed', 'verified'), InvalidTransition);
});
