import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  assertTransition,
  checkLedger,
  Engine,
  InvalidTransition,
  Ledger,
  MockProvider,
  paidNotDelivered,
  signPolicy,
  TERMINAL,
  TORN_SUFFIX,
  TRANSITIONS,
  type PaymentRequest,
  type Policy,
  type QuotedPaymentRequest,
  type RefundRecord,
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

test('a delivery fact can say what arrived: its size, its hash and whether it was all of it, and nothing else', async () => {
  const { engine, ledger, provider, path } = setup();
  const sha256 = 'ab'.repeat(32);
  // An adapter that hands over more than the three facts: none of the rest reaches the disk.
  provider.delivery = { bytes: 48211, sha256, complete: true, content: 'THE GOODS THEMSELVES' } as never;
  const { payment } = await engine.pay(request(), signed());

  assert.equal(payment.delivered, true);
  assert.deepEqual(payment.delivery, { bytes: 48211, sha256, complete: true });
  const fact = payment.history.find((e) => e.kind === 'delivery')!;
  assert.deepEqual(fact.delivery, { bytes: 48211, sha256, complete: true });
  assert.deepEqual([fact.source, fact.from, fact.to], ['reported', 'submitting', 'submitting'], 'still a reported fact that moves nothing');
  assert.equal(payment.submissions, 1);
  assert.ok(!readFileSync(path, 'utf8').includes('THE GOODS'), 'no content in the ledger');

  // It is read back from disk.
  ledger.close();
  const reopened = new Ledger(path);
  assert.deepEqual(reopened.get(payment.id)!.delivery, { bytes: 48211, sha256, complete: true });
  assert.equal(reopened.get(payment.id)!.state, 'completed');
  reopened.close();

  // A delivery that was cut short is still a delivery fact, and says so.
  const short = setup();
  short.provider.delivery = { bytes: 50000, sha256, complete: false };
  const cut = await short.engine.pay(request(), signed());
  assert.deepEqual(cut.payment.delivery, { bytes: 50000, sha256, complete: false });
  assert.equal(cut.payment.state, 'completed', 'what arrived says nothing about the money');
});

test('a delivery line written before the record existed still reads, and a record that is not one is refused', async () => {
  const { engine, ledger, provider, path } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  ledger.close();

  const forged = (over: object) => {
    const copy = join(mkdtempSync(join(tmpdir(), 'engine-')), 'forged.ledger.jsonl');
    const line = { seq: 99, at: '2026-12-03T00:00:00Z', paymentId: payment.id, from: 'unknown', to: 'unknown', source: 'reported', kind: 'delivery', ...over };
    writeFileSync(copy, readFileSync(path, 'utf8') + JSON.stringify(line) + '\n');
    return copy;
  };
  // The old, bare line.
  const old = new Ledger(forged({}));
  assert.deepEqual([old.get(payment.id)!.delivered, old.get(payment.id)!.delivery], [true, undefined]);
  old.close();

  const good = { bytes: 10, sha256: 'cd'.repeat(32), complete: true };
  const fine = new Ledger(forged({ delivery: good }));
  assert.deepEqual(fine.get(payment.id)!.delivery, good);
  fine.close();

  for (const bad of [{ ...good, bytes: -1 }, { ...good, bytes: 1.5 }, { ...good, bytes: '10' }, { ...good, sha256: 'xyz' }, { ...good, sha256: 'CD'.repeat(32) }, { ...good, complete: 'yes' }, 'all of it', null]) {
    assert.throws(() => new Ledger(forged({ delivery: bad })), /delivery record/, JSON.stringify(bad));
  }
  // Writing one is refused the same way, before anything reaches the disk.
  const open = setup();
  open.provider.fault = 'timeout_after_execute';
  const pending = await open.engine.pay(request(), signed());
  const before = readFileSync(open.path, 'utf8');
  assert.throws(() => open.ledger.recordDelivery(pending.payment.id, { bytes: -5, sha256: 'cd'.repeat(32), complete: true }), /delivery record/);
  assert.equal(readFileSync(open.path, 'utf8'), before);
  assert.equal(open.ledger.get(pending.payment.id)!.delivered, false);
});

test('a delivery that was cut short can be followed by the complete one, once; nothing else is recorded twice', async () => {
  const { engine, ledger, provider, path } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  const id = payment.id;
  const deliveries = () => ledger.get(id)!.history.filter((e) => e.kind === 'delivery');
  const part = { bytes: 100, sha256: 'ab'.repeat(32), complete: false };
  const whole = { bytes: 2048, sha256: 'cd'.repeat(32), complete: true };

  // The body stopped arriving part-way: recorded as what it was.
  ledger.recordDelivery(id, part);
  assert.deepEqual(ledger.get(id)!.delivery, part);
  // Another partial one adds nothing.
  ledger.recordDelivery(id, { ...part, bytes: 200 });
  ledger.recordDelivery(id);
  assert.equal(deliveries().length, 1);

  // The whole answer, fetched again: a second line, and the payment now holds the complete record.
  const state = ledger.get(id)!.state;
  ledger.recordDelivery(id, whole);
  assert.equal(deliveries().length, 2);
  assert.deepEqual(ledger.get(id)!.delivery, whole);
  assert.deepEqual([deliveries()[1]!.source, deliveries()[1]!.from, deliveries()[1]!.to], ['reported', state, state], 'a fact: the payment does not move');
  assert.equal(ledger.get(id)!.submissions, 1, 'and it is not a second submission (I3)');

  // Once complete, nothing more is written: not the same again, not another complete one, not a partial one.
  ledger.recordDelivery(id, whole);
  ledger.recordDelivery(id, { ...whole, sha256: 'ef'.repeat(32) });
  ledger.recordDelivery(id, part);
  assert.equal(deliveries().length, 2);
  assert.deepEqual(ledger.get(id)!.delivery, whole);

  // The file reads back the same, and the checker finds nothing wrong with it.
  ledger.close();
  const reopened = new Ledger(path);
  assert.deepEqual(reopened.get(id)!.delivery, whole);
  assert.equal(reopened.get(id)!.delivered, true);
  reopened.close();
  assert.deepEqual(checkLedger(path).findings, []);

  // A delivery recorded with no measure, as by an adapter that measures nothing, is left as it is.
  const bare = setup();
  bare.provider.fault = 'timeout_after_execute';
  const other = await bare.engine.pay(request(), signed());
  bare.ledger.recordDelivery(other.payment.id);
  bare.ledger.recordDelivery(other.payment.id, whole);
  assert.equal(bare.ledger.get(other.payment.id)!.history.filter((e) => e.kind === 'delivery').length, 1);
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
  const { engine, ledger, path } = setup();
  const { payment } = await engine.pay(request(), signed());
  // The writer is gone: a ledger has one at a time.
  ledger.close();
  appendFileSync(path, '{"seq":99,"paymentId":"' + payment.id + '","from":"comple');
  const reopened = new Ledger(path);
  assert.equal(reopened.get(payment.id)!.state, 'completed');
});

/** Every line of the file parses, and the file ends with a line ending. */
const wellFormed = (path: string) => {
  const text = readFileSync(path, 'utf8');
  assert.ok(text.endsWith('\n'), 'the file does not end with a line ending');
  for (const line of text.split('\n').filter(Boolean)) JSON.parse(line);
};

/** What was taken out of a ledger and kept beside it: one record for each unfinished line. */
const keptAside = (path: string): Array<{ at: string; offset: number; bytes: number; text: string }> =>
  existsSync(path + TORN_SUFFIX)
    ? readFileSync(path + TORN_SUFFIX, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

test('ledger: a line left unfinished by a crash is moved aside when the ledger is next opened for writing, and what is written next is not lost', async () => {
  const first = setup();
  const { payment } = await first.engine.pay(request(), signed());
  first.ledger.close();
  const whole = readFileSync(first.path, 'utf8');
  const torn = '{"seq":99,"at":"2026-12-03T00:00:00Z","paymentId":"' + payment.id + '","from":"comple';
  appendFileSync(first.path, torn); // the writer died here

  // Someone who only reads it changes nothing, and sees what the whole lines say.
  assert.deepEqual(Ledger.read(first.path, { id: 'test:practice', realFunds: false }).map((p) => p.state), ['completed']);
  assert.equal(readFileSync(first.path, 'utf8'), whole + torn);
  assert.equal(existsSync(first.path + TORN_SUFFIX), false, 'a reader moves nothing');

  // The writer starts again. The unfinished line never was an event. It is
  // out of the ledger before anything is written after it, and kept beside
  // the ledger, as it was, for whoever wants to know what it said.
  const second = setup(first.path);
  assert.equal(readFileSync(first.path, 'utf8'), whole);
  const aside = keptAside(first.path);
  assert.equal(aside.length, 1);
  assert.equal(aside[0]!.text, torn);
  assert.equal(aside[0]!.offset, Buffer.byteLength(whole), 'where in the ledger it was');
  assert.equal(aside[0]!.bytes, Buffer.byteLength(torn));
  assert.ok(!Number.isNaN(Date.parse(aside[0]!.at)));
  assert.equal(second.ledger.get(payment.id)!.state, 'completed');
  const next = await second.engine.pay(request(), signed());
  assert.equal(next.payment.state, 'completed');
  second.ledger.close();
  wellFormed(first.path);

  // And a third start finds both payments as they were left.
  const third = new Ledger(first.path);
  assert.deepEqual(third.all().map((p) => [p.state, p.submissions]), [['completed', 1], ['completed', 1]]);
  assert.equal(third.get(next.payment.id)!.history.length, next.payment.history.length);
  third.close();
  assert.equal(keptAside(first.path).length, 1, 'starting again with nothing unfinished keeps nothing more');

  // A second crash, later: its line is kept after the first one's, not in place of it.
  const tornAgain = '{"seq":100,"at":"2026-12-04';
  appendFileSync(first.path, tornAgain);
  new Ledger(first.path).close();
  assert.deepEqual(keptAside(first.path).map((kept) => kept.text), [torn, tornAgain]);
  wellFormed(first.path);
});

test('ledger: an unfinished line is moved aside at every point it can be cut, and the first event written after it survives', () => {
  const event = { seq: 3, at: '2026-12-03T00:00:00Z', paymentId: 'p1', from: 'created', to: 'authorized', source: 'reported' };
  const line = JSON.stringify(event);
  // The last cut is the whole line without its line ending: see the next test.
  for (let cut = 1; cut <= line.length; cut++) {
    const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'cut.ledger.jsonl');
    const ledger = new Ledger(path);
    ledger.create('p1', request());
    ledger.close();
    const whole = readFileSync(path, 'utf8');
    appendFileSync(path, line.slice(0, cut));

    const again = new Ledger(path);
    assert.equal(readFileSync(path, 'utf8'), whole, `cut at ${cut}`);
    assert.deepEqual(keptAside(path).map((kept) => kept.text), [line.slice(0, cut)], `cut at ${cut}`);
    assert.equal(again.get('p1')!.state, 'created', `cut at ${cut}: the unfinished event did not happen`);
    again.transition('p1', 'authorized', 'reported', { policyId: 'pol', policyVersion: 1 });
    again.close();

    const after = new Ledger(path);
    assert.equal(after.get('p1')!.state, 'authorized', `cut at ${cut}: the event written after the unfinished line was lost`);
    after.close();
    wellFormed(path);
  }
});

test('ledger: a last line with no line ending is not an event, even when all of it is there', () => {
  // A line and its ending are written together, and `append` returns only
  // after both are flushed. A line with no ending is one whose writer never
  // got that far, so nothing it guards had started. It is moved aside like
  // any other, and what is written next starts a line of its own.
  const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'no-ending.ledger.jsonl');
  const ledger = new Ledger(path);
  ledger.create('p1', request());
  ledger.transition('p1', 'authorized', 'reported', { policyId: 'pol', policyVersion: 1 });
  ledger.transition('p1', 'submitting', 'reported', { provider: 'mock' });
  ledger.close();
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  writeFileSync(path, lines.join('\n')); // the submitting line is whole, and has no ending

  const again = new Ledger(path);
  assert.equal(again.get('p1')!.state, 'authorized');
  assert.equal(again.get('p1')!.submissions, 0, 'it was never submitted: the provider is called only after that line and its ending are on disk');
  assert.deepEqual(keptAside(path).map((kept) => kept.text), [lines.at(-1)]);
  assert.equal(readFileSync(path, 'utf8'), lines.slice(0, -1).join('\n') + '\n');
  again.transition('p1', 'submitting', 'reported', { provider: 'mock' });
  again.close();
  wellFormed(path);

  const after = new Ledger(path);
  assert.equal(after.get('p1')!.state, 'submitting');
  assert.equal(after.get('p1')!.submissions, 1, 'once, not twice (I3)');
  after.close();
});

test('ledger: moving an unfinished line aside cannot hide a payment that was sent', async () => {
  // A payment the provider was called for has its `submitting` line whole on
  // disk (I4). Whatever is unfinished after it, that line stays, and the
  // payment is still one that recovery must ask about.
  const first = setup();
  first.provider.fault = 'timeout_after_execute';
  const { payment } = await first.engine.pay(request(), signed());
  assert.equal(payment.state, 'unknown');
  assert.equal(first.provider.submitCalls, 1);
  first.ledger.close();
  const text = readFileSync(first.path, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  const submitting = lines.findIndex((line) => JSON.parse(line).to === 'submitting');
  assert.ok(submitting >= 0);

  // Every way the file can end after that line was written: nothing more, part of the next line, all of it without its ending.
  const upTo = lines.slice(0, submitting + 1).join('\n') + '\n';
  const next = lines[submitting + 1]!;
  for (const tail of ['', next.slice(0, 1), next.slice(0, Math.floor(next.length / 2)), next]) {
    const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'sent.ledger.jsonl');
    writeFileSync(path, upTo + tail);
    const ledger = new Ledger(path);
    const found = ledger.get(payment.id)!;
    assert.equal(found.state, 'submitting', `tail of ${tail.length} characters`);
    assert.equal(found.submissions, 1);
    assert.equal(readFileSync(path, 'utf8'), upTo);
    ledger.close();
  }
});

test('ledger: a line that cannot be read, and is not an unfinished last line, stops the ledger from opening', () => {
  const build = () => {
    const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'damaged.ledger.jsonl');
    const ledger = new Ledger(path);
    for (const id of ['p1', 'p2']) {
      ledger.create(id, request());
      ledger.transition(id, 'authorized', 'reported', { policyId: 'pol', policyVersion: 1 });
      ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });
      ledger.transition(id, 'completed', 'verified', { providerRef: '0xref' });
    }
    ledger.close();
    return { path, lines: readFileSync(path, 'utf8').split('\n').filter(Boolean) };
  };
  const refused = (path: string, why: string) => {
    const before = readFileSync(path, 'utf8');
    assert.throws(() => new Ledger(path), /cannot be read/, `opened for writing: ${why}`);
    assert.throws(() => Ledger.read(path, { id: 'test:practice', realFunds: false }), /cannot be read/, `read: ${why}`);
    assert.equal(readFileSync(path, 'utf8'), before, `the refusal changed the file: ${why}`);
    assert.equal(existsSync(path + TORN_SUFFIX), false, `the refusal moved something aside: ${why}`);
  };

  // In the middle: the three lines that took the last payment from recorded to completed.
  // Passed over, they would leave a paid payment looking as if it had never been authorised.
  const middle = build();
  writeFileSync(middle.path, [...middle.lines.slice(0, 5), '#', '#', '#'].join('\n') + '\n');
  refused(middle.path, 'three damaged lines');
  for (const index of [0, 1, 4]) {
    const one = build();
    writeFileSync(one.path, one.lines.map((line, i) => (i === index ? line.slice(0, 20) : line)).join('\n') + '\n');
    refused(one.path, `line ${index + 1} cut short`);
  }

  // At the end, with its line ending: a crash cannot leave that, since a line and its ending are written together.
  const last = build();
  writeFileSync(last.path, [...last.lines.slice(0, -1), last.lines.at(-1)!.slice(0, 20)].join('\n') + '\n');
  refused(last.path, 'a last line that is ended and cannot be read');

  // What the old way of starting again left behind: an unfinished line with the next event written onto the end of it.
  const merged = build();
  writeFileSync(merged.path, [...merged.lines.slice(0, -1), '{"seq":8,"at":"2026' + merged.lines.at(-1)!].join('\n') + '\n');
  refused(merged.path, 'two lines run together');
});

test('ledger: an open that is refused removes nothing, even with an unfinished line at the end', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'bound.ledger.jsonl');
  const ledger = new Ledger(path, { id: 'test:one', realFunds: false });
  ledger.create('p1', request());
  ledger.close();
  appendFileSync(path, '{"seq":3,"at":"2026');
  const before = readFileSync(path, 'utf8');
  assert.throws(() => new Ledger(path, { id: 'test:two', realFunds: false }), /belongs to the network test:one/);
  assert.throws(() => new Ledger(path), /must be opened with that network/);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(existsSync(path + TORN_SUFFIX), false);
});

test('ledger: a file that grew between being read and having its unfinished line cut is not cut, because it has another writer', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'two-writers.ledger.jsonl');
  const ledger = new Ledger(path);
  ledger.create('p1', request());
  ledger.close();
  const unfinished = '{"seq":2,"at":"2026-12-06T00:00:00Z","paymentId":"p1","from":"cre';
  appendFileSync(path, unfinished);
  const read = readFileSync(path, 'utf8');
  // What another writer puts on the end of the file in the moment after this one has read it and before it cuts it.
  const theirs = 'ated","to":"authorized","source":"reported"}\n';

  // That moment cannot be hit from outside. The ledger opens the side file
  // between its read and its cut, so the other writer is made to write just
  // as that file is opened.
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const real = fs.openSync;
  let wrote = false;
  fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
    if (!wrote && String(args[0]) === path + TORN_SUFFIX) {
      wrote = true;
      appendFileSync(path, theirs);
    }
    return real(...args);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    assert.throws(() => new Ledger(path), /changed while it was being opened: it has another writer/);
  } finally {
    fs.openSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(wrote, true, 'the file never changed under the ledger: the test did not test anything');
  assert.equal(readFileSync(path, 'utf8'), read + theirs, 'bytes were cut from a file that has another writer');
  // The copy made before the cut stays in the side file. It is what this writer read, and it is harmless there.
  assert.deepEqual(keptAside(path).map((kept) => kept.text), [unfinished]);
});

/**
 * Run `body` with a disk that takes only the first half of the line that
 * records the intent, and says so only by the count it returns, as a write
 * may. With `thenFull`, every write after that fails: the disk is full.
 */
async function withShortWrite(thenFull: boolean, body: () => Promise<void>): Promise<void> {
  const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const real = fs.writeSync;
  let shortened = false;
  const short = (fd: number, data: string | Uint8Array, offset?: number, length?: number): number => {
    const all = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const from = typeof data === 'string' ? 0 : (offset ?? 0);
    const chunk = all.subarray(from, typeof data === 'string' || length === undefined ? all.length : from + length);
    if (shortened && thenFull) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    if (!shortened && chunk.includes('"to":"submitting"')) {
      shortened = true;
      return real(fd, chunk, 0, Math.floor(chunk.length / 2));
    }
    return real(fd, chunk, 0, chunk.length);
  };
  fs.writeSync = short as typeof fs.writeSync;
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    fs.writeSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(shortened, true, 'the short write never happened: the test did not test anything');
}

test('ledger: a line the disk took only part of is finished before the append returns', async () => {
  const { engine, ledger, provider, path } = setup();
  await withShortWrite(false, async () => {
    const { payment } = await engine.pay(request(), signed());
    assert.equal(payment.state, 'completed');
  });
  assert.equal(provider.submitCalls, 1);
  ledger.close();
  wellFormed(path);
  const again = new Ledger(path);
  assert.deepEqual(again.all().map((p) => [p.state, p.submissions]), [['completed', 1]]);
  again.close();
  assert.equal(existsSync(path + TORN_SUFFIX), false);
});

test('ledger: an append that cannot put its whole line on disk does not return, so the provider is never called (I4)', async () => {
  const { engine, ledger, provider, path } = setup();
  await withShortWrite(true, async () => {
    await assert.rejects(engine.pay(request({ idempotencyKey: 'k' }), signed()), /ENOSPC/);
    // Half an intent is on disk, and nothing was sent.
    assert.equal(provider.submitCalls, 0, 'the provider was called with the intent only partly on disk');
  });
  assert.ok(!readFileSync(path, 'utf8').endsWith('\n'));

  // This ledger object no longer knows what its file holds. It writes nothing more, even with the disk working again.
  const before = readFileSync(path, 'utf8');
  assert.throws(() => ledger.create('another', request()), /writes nothing more/);
  await assert.rejects(engine.pay(request(), signed()), /writes nothing more/);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(provider.submitCalls, 0);
  ledger.close();

  // Starting again: the half line is moved aside, and the payment is one that was never submitted.
  const again = new Ledger(path);
  const payment = again.findByKey('k')!;
  assert.equal(payment.state, 'authorized');
  assert.equal(payment.submissions, 0);
  assert.equal(keptAside(path).length, 1);
  assert.match(keptAside(path)[0]!.text, /^\{"seq":\d+,/, 'the half line, as it was');
  assert.throws(() => JSON.parse(keptAside(path)[0]!.text));
  again.close();
  wellFormed(path);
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

test('the reference lookup is handed what the provider reported, and nothing when it reported nothing', async () => {
  // The provider answered and gave its reference: reported.
  const answered = setup();
  const { payment } = await answered.engine.pay(request(), signed());
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'reported');
  await answered.engine.recover();
  assert.deepEqual(answered.provider.reportedSeen, [`mock_${payment.id.slice(0, 8)}`]);
  assert.equal(payment.verifiedRef, `mocktx_${payment.id.slice(0, 8)}`, 'what is recorded is the provider\'s answer, not the hint');

  // The provider never answered. Recovery completed the payment from a verified status.
  const silent = setup();
  silent.provider.fault = 'timeout_after_execute';
  const lost = await silent.engine.pay(request(), signed());
  silent.provider.fault = 'none';
  await silent.engine.recover();
  assert.equal(lost.payment.state, 'completed');
  assert.ok(lost.payment.providerRef, 'it has a reference, and that one is verified');
  assert.deepEqual(silent.provider.reportedSeen, [undefined], 'a verified reference is not handed back as something the provider reported');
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

// ---------- recovery in a process that stays up ----------

test('recovery leaves alone a payment whose provider call is still in flight in this process', async () => {
  const { engine, provider } = setup();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const inFlight = new Promise<void>((resolve) => (reached = resolve));
  const realSubmit = provider.submit.bind(provider);
  provider.submit = async (req) => {
    reached();
    await held;
    return realSubmit(req);
  };

  const paying = engine.pay(request(), signed());
  await inFlight;
  // A scheduled recovery fires while the provider has not answered yet. The
  // payment is `submitting` on disk, exactly as a crashed one would be, but
  // this process knows it is not a crash.
  const touched = await engine.recover();
  assert.deepEqual(touched, []);

  release();
  const { payment } = await paying;
  assert.equal(payment.state, 'completed');
  assert.deepEqual(
    payment.history.filter((e) => !e.kind).map((e) => e.to),
    ['created', 'authorized', 'submitting', 'completed'],
    'recovery did not mark it unknown, or failed, behind the back of the call',
  );
  assert.equal(provider.executions.get(payment.id), 1);

  // Once the call is over it is fair game again.
  await engine.recover();
  assert.equal(payment.state, 'completed');
});

test('recovery still picks up a payment left in submitting by a process that died', async () => {
  const first = setup();
  const req = request();
  class Crash extends Error {}
  const dying = new Engine({
    ledger: first.ledger,
    provider: first.provider,
    developerPublicKey: developer.publicKey,
    testCrashAfterIntent: () => {
      throw new Crash();
    },
  });
  await assert.rejects(dying.pay(req, signed()), Crash);
  // The same engine object, after its own call ended badly, does not treat the payment as in flight.
  await dying.recover();
  assert.equal(first.ledger.findByKey(req.idempotencyKey)!.state, 'failed');
});

test('two recoveries at once are one recovery', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_after_execute';
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'unknown');
  provider.fault = 'none';

  let statusCalls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const realStatus = provider.getStatus.bind(provider);
  provider.getStatus = async (...args) => {
    statusCalls += 1;
    await held;
    return realStatus(...args);
  };
  const a = engine.recover();
  const b = engine.recover(); // a timer firing while the first run is still asking
  release();
  await Promise.all([a, b]);
  assert.equal(statusCalls, 1);
  assert.equal(payment.state, 'completed');
  assert.deepEqual(
    payment.history.filter((e) => !e.kind).map((e) => e.to),
    ['created', 'authorized', 'submitting', 'unknown', 'completed'],
  );

  await engine.recover(); // and a later one runs normally
  assert.equal(statusCalls, 1, 'nothing left to ask about');
});

// ---------- pay up to a maximum: quote first, then decide ----------

const PRICE = { amount: '1000000', destination: SERVICE }; // what the mock says the resource costs

const quoted = (over: Partial<QuotedPaymentRequest> = {}): QuotedPaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  asset: 'USDC',
  resource: 'mock://report',
  maxAmount: '1500000',
  ...over,
});

function quotingSetup(price: { amount: string; destination: string } | undefined = PRICE) {
  const world = setup();
  world.provider.price = price;
  return world;
}

test('pay up to a maximum: a price within the maximum and the rule is paid', async () => {
  const { engine, provider } = quotingSetup();
  const result = await engine.payUpTo(quoted(), signed());
  assert.equal(result.payment!.state, 'completed');
  assert.equal(result.replayed, false);
  assert.equal(provider.quoteCalls, 1);
  assert.equal(provider.submitCalls, 1);
  assert.equal(provider.executions.get(result.payment!.id), 1);
});

test('pay up to a maximum: the ledger amount is the quoted amount, and the maximum is on record beside it', async () => {
  const { engine, ledger, path } = quotingSetup();
  const { payment } = await engine.payUpTo(quoted({ maxAmount: '1999999' }), signed());
  assert.equal(payment!.request.amount, PRICE.amount);
  assert.equal(payment!.request.destination, SERVICE);
  assert.equal(payment!.request.maxAmount, '1999999');
  ledger.close();
  const created = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]);
  assert.deepEqual([created.to, created.request.amount, created.request.maxAmount], ['created', '1000000', '1999999']);
});

test('pay up to a maximum: a price above the maximum is rejected and the provider is never asked to pay', async () => {
  const { engine, provider } = quotingSetup();
  const { payment, reason } = await engine.payUpTo(quoted({ maxAmount: '999999' }), signed());
  assert.equal(payment!.state, 'rejected');
  assert.match(reason!, /price 1000000 is above the caller's maximum of 999999/);
  assert.equal(payment!.history.at(-1)!.note, reason);
  assert.equal(payment!.submissions, 0, 'no intent was written');
  assert.equal(provider.submitCalls, 0);
  assert.equal(payment!.request.amount, '1000000', 'the refusal is recorded with the price that was refused');
});

test('pay up to a maximum: a price equal to the maximum is allowed', async () => {
  const { engine } = quotingSetup();
  const { payment } = await engine.payUpTo(quoted({ maxAmount: '1000000' }), signed());
  assert.equal(payment!.state, 'completed');
});

test('pay up to a maximum: a recipient the rule does not list is rejected, nothing sent', async () => {
  const { engine, provider } = quotingSetup({ amount: '1000000', destination: '0xSomeoneElse' });
  const { payment, reason } = await engine.payUpTo(quoted(), signed());
  assert.equal(payment!.state, 'rejected');
  assert.match(reason!, /not on the allowed list/);
  assert.equal(provider.submitCalls, 0);
});

test("pay up to a maximum: the caller's maximum cannot lift the rule's per-payment limit", async () => {
  const { engine, provider } = quotingSetup({ amount: '2000001', destination: SERVICE });
  const { payment, reason } = await engine.payUpTo(quoted({ maxAmount: '999999999' }), signed());
  assert.equal(payment!.state, 'rejected');
  assert.match(reason!, /per-payment limit/);
  assert.equal(provider.submitCalls, 0);
});

test('pay up to a maximum: an expired or forged rule still rejects', async () => {
  const { engine, provider } = quotingSetup();
  const expired = await engine.payUpTo(quoted(), signed({ expiresAt: '2026-06-01T00:00:00Z' }));
  assert.equal(expired.payment!.state, 'rejected');
  const forged = await engine.payUpTo(quoted(), signPolicy(basePolicy({ maxTotal: '999999999' }), attacker.privateKey));
  assert.equal(forged.payment!.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
});

test('pay up to a maximum: the total budget still counts unknown and in-flight payments', async () => {
  const { engine, provider } = quotingSetup();
  provider.capabilities = { idempotentSubmit: true, authoritativeStatus: false };
  const rule = () => signed({ maxTotal: '2000000' }); // room for two payments of 1.00

  // One whose outcome is unknown...
  provider.fault = 'timeout_before_execute';
  const first = await engine.payUpTo(quoted(), rule());
  assert.equal(first.payment!.state, 'unknown');

  // ...and one that is still in flight when the third is asked for.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  provider.fault = 'none';
  const realSubmit = provider.submit.bind(provider);
  let reachedProvider!: () => void;
  const inFlight = new Promise<void>((resolve) => (reachedProvider = resolve));
  provider.submit = async (req) => {
    reachedProvider();
    await held;
    return realSubmit(req);
  };
  const second = engine.payUpTo(quoted(), rule());
  await inFlight;
  const third = await engine.payUpTo(quoted(), rule());
  assert.equal(third.payment!.state, 'rejected');
  assert.match(third.reason!, /budget/);

  release();
  assert.equal((await second).payment!.state, 'completed');
  assert.equal(provider.executions.size, 1);
});

test('pay up to a maximum: two calls at once cannot both fit a budget with room for one', async () => {
  const { engine, provider } = quotingSetup();
  const rule = () => signed({ maxTotal: '1000000' });
  const [a, b] = await Promise.all([engine.payUpTo(quoted(), rule()), engine.payUpTo(quoted(), rule())]);
  assert.deepEqual([a.payment!.state, b.payment!.state].sort(), ['completed', 'rejected']);
  assert.equal(provider.executions.size, 1);
});

test('pay up to a maximum: the same idempotency key twice is one payment', async () => {
  const { engine, ledger, provider } = quotingSetup();
  const req = quoted();
  const first = await engine.payUpTo(req, signed());
  const second = await engine.payUpTo(req, signed());
  assert.equal(second.replayed, true);
  assert.equal(second.payment!.id, first.payment!.id);
  assert.equal(provider.submitCalls, 1);
  assert.equal(provider.quoteCalls, 1, 'a replay does not even ask the price');

  // The same key, twice at the same moment: both are quoted, one pays.
  const again = quoted();
  const [a, b] = await Promise.all([engine.payUpTo(again, signed()), engine.payUpTo(again, signed())]);
  assert.equal(a.payment!.id, b.payment!.id);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  assert.equal(provider.submitCalls, 2);
  assert.equal(ledger.all().length, 2);
  assert.equal(provider.duplicatePayments(), 0);
});

test('pay up to a maximum: no price means no payment and nothing in the ledger', async () => {
  const { engine, ledger, provider, path } = quotingSetup();
  provider.price = undefined;
  const none = await engine.payUpTo(quoted(), signed());
  assert.equal(none.payment, undefined);
  assert.match(none.reason!, /no price/);

  provider.price = PRICE;
  provider.quote = async () => {
    throw new Error('seller unreachable');
  };
  const threw = await engine.payUpTo(quoted(), signed());
  assert.equal(threw.payment, undefined);
  assert.match(threw.reason!, /seller unreachable/);

  provider.quote = () => new Promise(() => {}); // never answers; the engine's timeout is 30 ms here
  const slow = await engine.payUpTo(quoted(), signed());
  assert.equal(slow.payment, undefined);
  assert.match(slow.reason!, /no answer after 30 ms/);

  provider.quote = async () => ({ status: 'priced', amount: '1.5', destination: SERVICE });
  const malformed = await engine.payUpTo(quoted(), signed());
  assert.equal(malformed.payment, undefined);

  assert.equal(provider.submitCalls, 0);
  assert.deepEqual(ledger.all(), []);
  assert.equal(readFileSync(path, 'utf8'), '');
});

test('pay up to a maximum: a maximum that is not a whole number of smallest units is refused before the price is asked', async () => {
  const { engine, ledger, provider } = quotingSetup();
  for (const maxAmount of ['1.5', '-1', '', '1e6', ' 5']) {
    const result = await engine.payUpTo(quoted({ maxAmount }), signed());
    assert.equal(result.payment, undefined, maxAmount);
    assert.match(result.reason!, /maxAmount/, maxAmount);
  }
  assert.equal(provider.quoteCalls, 0);
  assert.deepEqual(ledger.all(), []);
});

test('pay up to a maximum: a provider that cannot quote is a programming error, not a payment', async () => {
  const { engine, ledger, provider } = quotingSetup();
  (provider as { quote?: unknown }).quote = undefined;
  await assert.rejects(engine.payUpTo(quoted(), signed()), /cannot quote/);
  assert.deepEqual(ledger.all(), []);
});

// ---------- a refund, recorded (docs/refunds.md, section 5) ----------

const REFUND: RefundRecord = { transaction: `0x${'cd'.repeat(32)}`, amount: '1000000', sender: '0xServiceWallet' };
/** For reading a test ledger that names no network: any network without real funds reads it. */
const PRACTICE = { id: 'test:practice', realFunds: false };
const lineCount = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean).length;

test('a refund is recorded as a verified fact on a completed payment, once, and moves nothing', async () => {
  const { engine, ledger, provider, path } = setup();
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'completed');
  assert.equal(payment.refund, undefined);
  const before = lineCount(path);

  // Only the three values are written, whatever else the object holds.
  const after = ledger.recordRefund(payment.id, { ...REFUND, note: 'what was bought' } as RefundRecord);
  assert.deepEqual(after.refund, REFUND);
  assert.deepEqual([after.state, after.submissions, after.delivered], ['completed', 1, true]);
  const last = after.history.at(-1)!;
  assert.deepEqual([last.kind, last.source, last.from, last.to], ['refund', 'verified', 'completed', 'completed']);
  assert.equal(lineCount(path), before + 1);
  const written = JSON.parse(readFileSync(path, 'utf8').trimEnd().split('\n').at(-1)!) as Record<string, unknown>;
  assert.deepEqual(written.refund, REFUND);
  assert.equal(JSON.stringify(written).includes('what was bought'), false);
  assert.equal(provider.submitCalls, 1, 'recording a refund sends nothing');

  // Once per payment: the same one again, or another, is refused and nothing is written.
  for (const again of [REFUND, { ...REFUND, transaction: `0x${'ef'.repeat(32)}` }, { ...REFUND, amount: '1' }]) {
    assert.throws(() => ledger.recordRefund(payment.id, again), /already has a refund/);
  }
  assert.equal(lineCount(path), before + 1);
  assert.deepEqual(ledger.get(payment.id)!.refund, REFUND);
  assert.deepEqual(checkLedger(path).findings, []);

  // And it is there, the same, each time the file is read.
  ledger.close();
  const text = readFileSync(path, 'utf8');
  const first = Ledger.read(path, PRACTICE);
  assert.deepEqual(first.find((p) => p.id === payment.id)!.refund, REFUND);
  for (let round = 0; round < 3; round += 1) {
    assert.deepEqual(Ledger.read(path, PRACTICE), first);
    const writer = new Ledger(path);
    assert.deepEqual(writer.all(), first);
    assert.throws(() => writer.recordRefund(payment.id, REFUND), /already has a refund/);
    writer.close();
  }
  assert.equal(readFileSync(path, 'utf8'), text, 'reading it and opening it wrote nothing');
});

test('a refund is refused for a payment that did not complete, for one that is not there, and when its record is not one', async () => {
  const { engine, ledger, provider, path } = setup();
  const refused = (what: string, act: () => unknown, pattern: RegExp) => {
    const before = readFileSync(path, 'utf8');
    assert.throws(act, pattern, what);
    assert.equal(readFileSync(path, 'utf8'), before, `${what}: nothing written`);
  };
  refused('no such payment', () => ledger.recordRefund('nobody', REFUND), /no payment/);

  const rejected = await engine.pay(request({ destination: '0xElsewhere' }), signed());
  assert.equal(rejected.payment.state, 'rejected');
  refused('a payment that was never sent', () => ledger.recordRefund(rejected.payment.id, REFUND), /completed/);

  provider.fault = 'timeout_after_execute';
  const unknown = await engine.pay(request(), signed());
  provider.fault = 'none';
  assert.equal(unknown.payment.state, 'unknown');
  refused('a payment not known to have moved money', () => ledger.recordRefund(unknown.payment.id, REFUND), /completed/);
  assert.equal(unknown.payment.refund, undefined);

  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'completed');
  const bad: [string, unknown][] = [
    ['no amount', { transaction: REFUND.transaction, sender: REFUND.sender }],
    ['an amount of nothing', { ...REFUND, amount: '0' }],
    ['an amount that is not whole', { ...REFUND, amount: '1.5' }],
    ['an amount that is a number', { ...REFUND, amount: 1000000 }],
    ['an amount below zero', { ...REFUND, amount: '-1' }],
    ['an empty transaction', { ...REFUND, transaction: '' }],
    ['no transaction', { amount: REFUND.amount, sender: REFUND.sender }],
    ['a transaction far too long', { ...REFUND, transaction: 'x'.repeat(201) }],
    ['an empty sender', { ...REFUND, sender: '' }],
    ['no sender', { transaction: REFUND.transaction, amount: REFUND.amount }],
    ['a sender that is not text', { ...REFUND, sender: 7 }],
    ['nothing', undefined],
    ['text', 'refunded'],
  ];
  for (const [what, record] of bad) refused(what, () => ledger.recordRefund(payment.id, record as RefundRecord), /refund record/);
  refused('more than was paid', () => ledger.recordRefund(payment.id, { ...REFUND, amount: '1000001' }), /more than/);
  assert.equal(payment.refund, undefined);
  assert.deepEqual(ledger.recordRefund(payment.id, { ...REFUND, amount: '999999' }).refund, { ...REFUND, amount: '999999' }, 'less than was paid is a refund all the same');

  // The same for a line someone else wrote: the ledger will not open, and the check reports it.
  ledger.close();
  const forged = join(mkdtempSync(join(tmpdir(), 'engine-')), 'forged.ledger.jsonl');
  const line = { seq: 999, at: '2026-12-03T00:00:00Z', paymentId: unknown.payment.id, from: 'unknown', to: 'unknown', source: 'verified', kind: 'refund', refund: REFUND };
  writeFileSync(forged, readFileSync(path, 'utf8') + JSON.stringify(line) + '\n');
  assert.throws(() => new Ledger(forged), /only a completed payment/);
  assert.ok(checkLedger(forged).findings.some((finding) => finding.kind === 'illegal-event' && /only a completed payment/.test(finding.message)));
});

test('ledger: a refund line the ledger would not have written is refused, and the check says so too', async () => {
  const { engine, ledger, path } = setup();
  const { payment } = await engine.pay(request(), signed());
  assert.equal(payment.state, 'completed');
  ledger.close();

  const line = (over: object) => JSON.stringify({ seq: 99, at: '2026-12-03T00:00:00Z', paymentId: payment.id, from: 'completed', to: 'completed', source: 'verified', kind: 'refund', refund: REFUND, ...over });
  const forged = (...lines: string[]) => {
    const copy = join(mkdtempSync(join(tmpdir(), 'engine-')), 'forged.ledger.jsonl');
    writeFileSync(copy, readFileSync(path, 'utf8') + lines.map((each) => each + '\n').join(''));
    return copy;
  };
  const refusedBoth = (file: string, pattern: RegExp, what: string) => {
    assert.throws(() => new Ledger(file), pattern, what);
    assert.throws(() => Ledger.read(file, PRACTICE), pattern, what);
    assert.ok(checkLedger(file).findings.some((finding) => finding.kind === 'illegal-event' && pattern.test(finding.message)), `the check says the same: ${what}`);
  };
  const honest = new Ledger(forged(line({})));
  assert.deepEqual(honest.get(payment.id)!.refund, REFUND);
  assert.equal(honest.get(payment.id)!.state, 'completed');
  honest.close();
  assert.deepEqual(checkLedger(forged(line({}))).findings, []);

  refusedBoth(forged(line({ source: 'reported' })), /must be verified/, 'a refund on the seller\'s word');
  refusedBoth(forged(line({ to: 'failed' })), /cannot move/, 'a refund that undoes the payment (I2)');
  refusedBoth(forged(line({ from: 'submitted', to: 'submitted' })), /cannot move/, 'a refund from another state');
  refusedBoth(forged(line({ refund: undefined })), /refund record/, 'a refund that says nothing');
  refusedBoth(forged(line({ refund: { ...REFUND, amount: '0' } })), /refund record/, 'a refund of nothing');
  refusedBoth(forged(line({ refund: { ...REFUND, amount: '1000001' } })), /more than/, 'a refund of more than was paid');
  refusedBoth(forged(line({ refund: { ...REFUND, sender: '' } })), /refund record/, 'a refund from nobody');
  refusedBoth(forged(line({ paymentId: 'nobody' })), /unknown payment|has not created/, 'a refund of no payment');
  refusedBoth(forged(line({}), line({ seq: 100 })), /already has a refund/, 'the same refund twice');
  refusedBoth(forged(line({}), line({ seq: 100, refund: { ...REFUND, transaction: `0x${'ef'.repeat(32)}` } })), /already has a refund/, 'a second refund');
  // A refund record belongs on a refund line and on no other fact.
  refusedBoth(forged(line({ kind: 'reference', providerRef: 'x' })), /refund record belongs/, 'a reference that carries a refund');
  refusedBoth(forged(line({ kind: 'delivery', source: 'reported' })), /refund record belongs/, 'a delivery that carries a refund');
});

test('a ledger written before a refund could be recorded opens and reads as it did, and is written on from there', () => {
  // As 0.2.0-beta.0 wrote it: one payment, completed, delivered, with its reference.
  const at = '2026-12-18T10:00:00.000Z';
  const id = 'pay_before_refunds';
  const lines = [
    { seq: 1, at, ledger: { network: 'test:one' } },
    { seq: 2, at, paymentId: id, from: null, to: 'created', source: 'reported', request: request({ idempotencyKey: 'k-old' }) },
    { seq: 3, at, paymentId: id, from: 'created', to: 'authorized', source: 'reported', policyId: 'pol_research_agent', policyVersion: 1 },
    { seq: 4, at, paymentId: id, from: 'authorized', to: 'submitting', source: 'reported', provider: 'mock' },
    { seq: 5, at, paymentId: id, from: 'submitting', to: 'submitted', source: 'reported', providerRef: 'ref-1' },
    { seq: 6, at, paymentId: id, from: 'submitted', to: 'completed', source: 'verified', providerRef: 'ref-1' },
    { seq: 7, at, paymentId: id, from: 'completed', to: 'completed', source: 'reported', kind: 'delivery', delivery: { bytes: 12, sha256: 'ab'.repeat(32), complete: true } },
    { seq: 8, at, paymentId: id, from: 'completed', to: 'completed', source: 'verified', kind: 'reference', providerRef: 'tx-1' },
  ];
  const path = join(mkdtempSync(join(tmpdir(), 'engine-')), 'old.ledger.jsonl');
  writeFileSync(path, lines.map((each) => JSON.stringify(each) + '\n').join(''));
  const before = readFileSync(path, 'utf8');
  const net = { id: 'test:one', realFunds: false };

  const old = Ledger.read(path, net).find((p) => p.id === id)!;
  assert.deepEqual([old.state, old.delivered, old.verifiedRef, old.refund], ['completed', true, 'tx-1', undefined]);
  assert.equal('refund' in old, false, 'a payment with no refund has no such field');
  assert.deepEqual(checkLedger(path, { network: net.id }).findings, []);
  assert.equal(readFileSync(path, 'utf8'), before);

  const ledger = new Ledger(path, net);
  ledger.recordRefund(id, REFUND);
  ledger.close();
  assert.ok(readFileSync(path, 'utf8').startsWith(before), 'nothing that was there was changed');
  assert.deepEqual(Ledger.read(path, net).find((p) => p.id === id)!.refund, REFUND);
  assert.deepEqual(checkLedger(path, { network: net.id }).findings, []);
});

test('a recorded refund gives nothing back to the rule\'s budget', async () => {
  const { engine, ledger, path } = setup();
  const paid: string[] = [];
  for (const amount of ['2000000', '2000000', '1000000']) {
    const { payment } = await engine.pay(request({ amount }), signed());
    assert.equal(payment.state, 'completed');
    paid.push(payment.id);
  }
  const over = await engine.pay(request({ amount: '1' }), signed());
  assert.match(over.reason!, /budget/, 'the 5.00 is spent');

  // Every payment is paid back in full, and the chain is taken to have shown it.
  for (const id of paid) ledger.recordRefund(id, { ...REFUND, transaction: `0x${id.replace(/[^0-9a-f]/g, '').padEnd(64, '0').slice(0, 64)}`, amount: ledger.get(id)!.request.amount });
  const still = await engine.pay(request({ amount: '1' }), signed());
  assert.equal(still.payment.state, 'rejected', 'money that came back is not room to spend again: the owner signed 5.00, not 5.00 at a time');
  assert.match(still.reason!, /budget/);

  // The same from the file, in a process that never saw the payments made.
  ledger.close();
  const reopened = new Ledger(path);
  const fresh = new Engine({ ledger: reopened, provider: new MockProvider(), developerPublicKey: developer.publicKey, submitTimeoutMs: 30, now: () => new Date('2026-12-03T00:00:00Z') });
  const again = await fresh.pay(request({ amount: '1' }), signed());
  assert.equal(again.payment.state, 'rejected');
  assert.match(again.reason!, /budget/);
  reopened.close();
});
