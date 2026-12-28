/**
 * A rule's total when one wallet pays on several networks with real funds.
 *
 * Each network has a ledger of its own, and a rule still has one total: what
 * the other ledgers hold under its id counts against it. Otherwise choosing
 * another network would start the total again from zero.
 *
 * The networks here are made up, and the provider is the mock.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { Engine, evaluate, Ledger, LedgerNetworkMismatch, MockProvider, signApproval, signPolicy, type EngineOptions, type Network, type Payment, type PaymentRequest, type Policy, type State } from '../src/index.ts';

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };
const OTHER_MAINNET: Network = { id: 'test:real-too', realFunds: true };
const SERVICE = '0xServiceWallet';

const developer = generateKeyPairSync('ed25519');
const newPath = () => join(mkdtempSync(join(tmpdir(), 'total-across-')), 'test.ledger.jsonl');

const TOTAL = 'amount would exceed the total budget';

/** 0.10 USDC a payment and 2.00 in all. `record` below writes its payments under the same id. */
const rule = (over: Partial<Policy> = {}) =>
  signPolicy(
    {
      id: 'pol_one',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '100000',
      maxTotal: '2000000',
      allowedDestinations: [SERVICE],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
      ...over,
    },
    developer.privateKey,
  );

const request = (amount: string, over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: SERVICE,
  amount,
  asset: 'USDC',
  ...over,
});

function setup(network: Network | undefined, more: Partial<EngineOptions> = {}) {
  const ledger = new Ledger(newPath(), network);
  const provider = new MockProvider();
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30, ...more });
  return { ledger, provider, engine };
}

/** Put a payment under the rule into a ledger by hand, in the state named. */
function record(ledger: Ledger, amount: string, state: State, policyId = 'pol_one'): Payment {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'someone-else', destination: SERVICE, amount, asset: 'USDC' });
  if (state === 'created') return ledger.get(id)!;
  if (state === 'rejected') return ledger.transition(id, 'rejected', 'reported', { note: 'no' });
  ledger.transition(id, 'authorized', 'reported', { policyId, policyVersion: 1 });
  if (state === 'authorized') return ledger.get(id)!;
  ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });
  if (state === 'submitting') return ledger.get(id)!;
  if (state === 'failed') return ledger.transition(id, 'failed', 'verified');
  if (state === 'unknown') return ledger.transition(id, 'unknown', 'reported');
  return ledger.transition(id, 'completed', 'reported', { providerRef: 'ref' });
}

// ---------- the engine ----------

test('what other ledgers hold under the rule counts against its total', async () => {
  const other = new Ledger(newPath(), OTHER_MAINNET);
  for (let i = 0; i < 19; i++) record(other, '100000', 'completed'); // 1.90 on the other network
  const { engine, provider, ledger } = setup(MAINNET, { countedElsewhere: () => other.all() });

  // 0.10 fits and reaches 2.00 exactly, across the two.
  const fits = await engine.pay(request('100000'), rule());
  assert.equal(fits.payment.state, 'completed');

  // Nothing more does, of any size, though this ledger alone holds 0.10.
  for (const amount of ['100000', '1']) {
    const over = await engine.pay(request(amount), rule());
    assert.equal(over.payment.state, 'rejected');
    assert.equal(over.reason, TOTAL);
    assert.equal(over.payment.history.at(-1)!.note, over.reason, 'the reason is in the ledger');
  }
  assert.equal(provider.submitCalls, 1);
  assert.equal(ledger.all().filter((p) => p.state === 'completed').length, 1);
  other.close();
});

test('the other ledgers are counted afresh for every payment, not once at the start', async () => {
  const other = new Ledger(newPath(), OTHER_MAINNET);
  let asked = 0;
  const { engine, provider } = setup(MAINNET, {
    countedElsewhere: () => {
      asked += 1;
      return other.all();
    },
  });
  assert.equal((await engine.pay(request('100000'), rule())).payment.state, 'completed');

  // A payment lands on the other network while this engine is running.
  for (let i = 0; i < 19; i++) record(other, '100000', 'completed');
  const over = await engine.pay(request('1'), rule());
  assert.equal(over.payment.state, 'rejected');
  assert.equal(over.reason, TOTAL);
  assert.equal(asked, 2);
  assert.equal(provider.submitCalls, 1);
  other.close();
});

test('elsewhere, as here, a payment counts while it may have moved money and not otherwise', async () => {
  const other = new Ledger(newPath(), OTHER_MAINNET);
  // Counted: 1.00 completed, 0.50 unknown, 0.40 still being submitted. 1.90 in all.
  for (let i = 0; i < 10; i++) record(other, '100000', 'completed');
  for (let i = 0; i < 5; i++) record(other, '100000', 'unknown');
  for (let i = 0; i < 4; i++) record(other, '100000', 'submitting');
  // Not counted: confirmed failed, rejected, and another rule.
  for (let i = 0; i < 30; i++) record(other, '100000', 'failed');
  for (let i = 0; i < 30; i++) record(other, '100000', 'rejected');
  record(other, '900000000', 'completed', 'pol_other');

  const { engine } = setup(MAINNET, { countedElsewhere: () => other.all() });
  assert.equal((await engine.pay(request('100000'), rule())).payment.state, 'completed');
  const over = await engine.pay(request('1'), rule());
  assert.equal(over.payment.state, 'rejected');
  assert.equal(over.reason, TOTAL);
  other.close();
});

test('a total that cannot be counted is not taken to be zero: the payment is rejected and nothing is sent', async () => {
  const { engine, provider, ledger } = setup(MAINNET, {
    countedElsewhere: () => {
      throw new Error('ledger somewhere.jsonl could not be read');
    },
  });
  const refused = await engine.pay(request('1'), rule());
  assert.equal(refused.payment.state, 'rejected');
  assert.match(refused.reason!, /^the rule's total could not be counted, so nothing is paid on test:real: ledger somewhere\.jsonl could not be read/);
  assert.equal(refused.payment.submissions, 0);
  assert.equal(provider.submitCalls, 0);

  // The same for a price that came from a quote.
  provider.price = { amount: '1', destination: SERVICE };
  const quoted = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: 'thing', maxAmount: '10' }, rule());
  assert.equal(quoted.payment!.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
  assert.ok(ledger.all().every((p) => p.state === 'rejected'));
});

test('what is given for the other ledgers and is no list of payments refuses, where funds are real', async () => {
  const good = setup(OTHER_MAINNET);
  await good.engine.pay(request('1'), rule());
  const all = good.ledger.all();
  const given: Array<[string, unknown]> = [
    ['nothing', undefined], ['null', null], ['false', false], ['zero', 0], ['an empty text', ''], ['a text', 'none'], ['an object', {}], ['one payment', all[0]],
    ['a set', new Set(all)], ['an iterator', all.values()], ['a promise', Promise.resolve(all)], ['something shaped like a list', { length: 0 }],
    ['a list of nothing', [null]], ['a list with a hole', [undefined]],
  ];
  for (const [what, value] of given) {
    const { engine, provider, ledger } = setup(MAINNET, { countedElsewhere: () => value as Payment[] });
    const refused = await engine.pay(request('1'), rule());
    assert.equal(refused.payment.state, 'rejected', what);
    assert.match(refused.reason!, /^the rule's total could not be counted, so nothing is paid on test:real: /, what);
    assert.deepEqual(ledger.all().map((p) => p.history.map((event) => event.to)), [['created', 'rejected']], `${what}: it was never authorised`);
    assert.equal(provider.submitCalls, 0);
  }
  // An empty list is a list: nothing was paid elsewhere.
  assert.equal((await setup(MAINNET, { countedElsewhere: () => [] }).engine.pay(request('1'), rule())).payment.state, 'completed');
});

test('counting elsewhere can only tighten: it never lifts the most for one payment or frees what this ledger has counted', async () => {
  // Nothing elsewhere: the rule is exactly what it was.
  const { engine, provider } = setup(MAINNET, { countedElsewhere: () => [] });
  assert.equal((await engine.pay(request('100001'), rule())).payment.state, 'rejected');
  for (let i = 0; i < 20; i++) assert.equal((await engine.pay(request('100000'), rule())).payment.state, 'completed');
  const over = await engine.pay(request('1'), rule());
  assert.equal(over.payment.state, 'rejected');
  assert.equal(over.reason, TOTAL);
  assert.equal(provider.submitCalls, 20);

  // A payment with a negative or malformed amount in another ledger cannot give room back.
  const forged = (amount: string): Payment => ({
    id: randomUUID(),
    request: { idempotencyKey: 'k', agentId: 'a', destination: SERVICE, amount, asset: 'USDC' },
    state: 'completed',
    policyId: 'pol_one',
    policyVersion: 1,
    delivered: false,
    submissions: 1,
    history: [],
  });
  for (const amount of ['-2000000', '1e3', '', '0x10', '1.5']) {
    const world = setup(MAINNET, { countedElsewhere: () => [forged(amount)] });
    const refused = await world.engine.pay(request('1'), rule());
    assert.equal(refused.payment.state, 'rejected', JSON.stringify(amount));
    assert.match(refused.reason!, /could not be counted/, JSON.stringify(amount));
    assert.equal(world.provider.submitCalls, 0);
  }
});

// ---------- one id, one total ----------

/** 0.10 USDC a payment and 0.30 in all, under an id of its own. */
const small = (over: Partial<Policy> = {}) => rule({ id: 'pol_small', maxPerPayment: '100000', maxTotal: '300000', ...over });

test("one rule used on two networks has one total, over all its versions, and another rule has another", async () => {
  const there = setup(OTHER_MAINNET);
  const here = setup(MAINNET, { countedElsewhere: () => there.ledger.all() });
  for (let i = 0; i < 2; i++) assert.equal((await there.engine.pay(request('100000'), small())).payment.state, 'completed');

  // 0.20 is counted there. 0.10 more fits here and reaches the rule's 0.30 exactly.
  assert.equal((await here.engine.pay(request('100000'), small())).payment.state, 'completed');
  for (const version of [1, 2]) {
    const over = await here.engine.pay(request('1'), small({ version }));
    assert.equal(over.payment.state, 'rejected');
    assert.equal(over.reason, 'amount would exceed the total budget', `version ${version}`);
  }
  assert.equal(here.provider.submitCalls, 1);

  // Another rule has a total of its own: what the first one paid is not in it.
  assert.equal((await here.engine.pay(request('100000'), small({ id: 'pol_other' }))).payment.state, 'completed');
});

test("the rule's total counts elsewhere what it counts here: what may have moved money, under its own id", async () => {
  const other = new Ledger(newPath(), OTHER_MAINNET);
  for (const state of ['completed', 'unknown', 'failed', 'rejected'] as const) record(other, '100000', state);
  const { engine } = setup(MAINNET, { countedElsewhere: () => other.all() });
  // 0.20 of them counts.
  assert.equal((await engine.pay(request('100000'), small({ id: 'pol_one' }))).payment.state, 'completed');
  assert.equal((await engine.pay(request('1'), small({ id: 'pol_one' }))).reason, 'amount would exceed the total budget');
  other.close();
});

test("an amount that cannot be counted under the rule refuses the payment, in whatever asset it is", async () => {
  const paid = setup(OTHER_MAINNET);
  await paid.engine.pay(request('1'), small());
  const [payment] = paid.ledger.all();
  // The rule's count is by id, so an odd payment counts in whatever asset it is.
  for (const amount of ['-300000', '', '0x1', '1.5', '1e3', 5, null, undefined]) {
    const odd = { ...payment!, request: { ...payment!.request, asset: 'DAI', amount: amount as string } };
    const { engine, provider } = setup(MAINNET, { countedElsewhere: () => [odd] });
    const refused = await engine.pay(request('1'), small());
    assert.equal(refused.payment.state, 'rejected', JSON.stringify(amount));
    assert.equal(refused.reason, "the rule's total could not be counted: a payment under it has an amount that is not a whole number of smallest units");
    assert.equal(provider.submitCalls, 0);
    assert.equal(evaluate(small().policy, request('1'), [odd]).allowed, false);
    // Under another id it is not this rule's to count.
    assert.equal(evaluate(small({ id: 'pol_other' }).policy, request('1'), [odd]).allowed, true);
  }
});

test('an error while the rule is checked ends in "not paid", with nothing authorised', async () => {
  const paid = setup(OTHER_MAINNET);
  await paid.engine.pay(request('1'), small());
  const [payment] = paid.ledger.all();
  const trap = { ...payment!, get policyId(): string { throw new Error('the id is gone'); } };
  const attempts: Array<Partial<EngineOptions>> = [
    { countedElsewhere: () => [trap] },
    { countedElsewhere: () => [trap], exclusive: (section) => section() },
  ];
  for (const more of attempts) {
    const { engine, provider, ledger } = setup(MAINNET, more);
    const refused = await engine.pay(request('1'), small());
    assert.equal(refused.payment.state, 'rejected');
    assert.equal(refused.reason, "the rule's total could not be counted, so nothing is paid on test:real: the id is gone");
    assert.deepEqual(ledger.all().map((p) => p.history.map((event) => event.to)), [['created', 'rejected']], 'it was never authorised');
    assert.equal(provider.submitCalls, 0);
    // Nothing of it counts: the whole of the rule's total is still there to be paid.
    assert.equal(evaluate(small().policy, request('100000'), ledger.all()).allowed, true);
  }

  const stopped = (): Date => {
    throw new Error('the clock is gone');
  };
  // Without real funds it is as it was: the error is the caller's, and nothing was authorised or sent.
  for (const network of [TESTNET, undefined]) {
    const broken = setup(network, { now: stopped });
    await assert.rejects(broken.engine.pay(request('1'), small()), /the clock is gone/);
    assert.deepEqual(broken.ledger.all().map((p) => p.state), ['created']);
    assert.equal(broken.provider.submitCalls, 0);
  }
  const real = setup(MAINNET, { now: stopped });
  assert.equal((await real.engine.pay(request('1'), small())).reason, "the rule's total could not be counted, so nothing is paid on test:real: the clock is gone");
  assert.equal(real.provider.submitCalls, 0);
});

test('an approval used in another ledger is used here too, and that can only refuse more', async () => {
  const asks = small({ id: 'pol_asks', approveAbove: '0' });
  const approval = (network: Network, id: string) =>
    signApproval(
      { id, policyId: 'pol_asks', policyVersion: 1, network: network.id, resource: 'thing', destination: SERVICE, amount: '1000', asset: 'USDC', approvedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() },
      developer.privateKey,
    );
  const buy = (signed: ReturnType<typeof approval>) => request('1000', { resource: 'thing', approval: signed });
  const there = setup(OTHER_MAINNET);
  assert.equal((await there.engine.pay(buy(approval(OTHER_MAINNET, 'apr_one')), asks)).payment.state, 'completed');

  // An approval names its network, so the same file never fits here. One that does fit and has the id that was used is refused as used.
  const here = setup(MAINNET, { countedElsewhere: () => there.ledger.all() });
  const again = await here.engine.pay(buy(approval(MAINNET, 'apr_one')), asks);
  assert.equal(again.payment.state, 'rejected');
  assert.match(again.reason!, /already been used/);
  assert.equal(again.approvalNeeded, true);
  assert.equal(here.provider.submitCalls, 0);
  // Without the other ledger it would have been paid: counting it took something away and gave nothing.
  assert.equal((await setup(MAINNET).engine.pay(buy(approval(MAINNET, 'apr_one')), asks)).payment.state, 'completed');
  // And an approval nobody has used still pays.
  assert.equal((await here.engine.pay(buy(approval(MAINNET, 'apr_two')), asks)).payment.state, 'completed');
});

test('on a network without real funds no other ledger is counted', async () => {
  for (const network of [TESTNET, undefined]) {
    let asked = 0;
    const { engine, provider } = setup(network, {
      countedElsewhere: () => {
        asked += 1;
        throw new Error('must not be asked');
      },
    });
    for (let i = 0; i < 3; i++) assert.equal((await engine.pay(request('100000'), rule())).payment.state, 'completed');
    assert.equal(asked, 0);
    assert.equal(provider.submitCalls, 3);
  }
});

// ---------- reading another ledger ----------

test('a ledger can be read without being opened for writing', () => {
  const path = newPath();
  const ledger = new Ledger(path, OTHER_MAINNET);
  record(ledger, '100000', 'completed');
  record(ledger, '60000', 'unknown');
  record(ledger, '5', 'rejected');
  const before = readFileSync(path, 'utf8');

  const read = Ledger.read(path, OTHER_MAINNET);
  assert.deepEqual(read.map((p) => [p.request.amount, p.state]), [['100000', 'completed'], ['60000', 'unknown'], ['5', 'rejected']]);
  assert.equal(readFileSync(path, 'utf8'), before, 'reading wrote nothing');

  // What the owner writes afterwards is seen by the next read, and still nothing is written by reading.
  record(ledger, '7', 'completed');
  assert.equal(Ledger.read(path, OTHER_MAINNET).length, 4);
  ledger.close();
});

test('reading a ledger that is not there gives nothing and creates nothing', () => {
  const path = newPath();
  assert.deepEqual(Ledger.read(path, OTHER_MAINNET), []);
  assert.equal(existsSync(path), false);
});

test('reading does not bind a file, and refuses one that belongs to another network', () => {
  // An empty file stays empty: a read is not what binds it.
  const empty = newPath();
  writeFileSync(empty, '');
  assert.deepEqual(Ledger.read(empty, OTHER_MAINNET), []);
  assert.equal(readFileSync(empty, 'utf8'), '');

  // A file bound to another network is not this network's ledger.
  const foreign = newPath();
  const ledger = new Ledger(foreign, MAINNET);
  record(ledger, '100000', 'completed');
  ledger.close();
  assert.throws(() => Ledger.read(foreign, OTHER_MAINNET), LedgerNetworkMismatch);
  assert.throws(() => Ledger.read(foreign, TESTNET), LedgerNetworkMismatch);

  // Payments with no binding are from before bindings existed. They are not read as real funds.
  const legacy = newPath();
  const unbound = new Ledger(legacy);
  record(unbound, '100000', 'completed');
  unbound.close();
  assert.throws(() => Ledger.read(legacy, OTHER_MAINNET), LedgerNetworkMismatch);

  // A file that is not a ledger at all.
  const broken = newPath();
  writeFileSync(broken, '{"seq":1,"at":"2026-01-01T00:00:00Z","paymentId":"p","from":"created","to":"completed","source":"reported"}\n');
  assert.throws(() => Ledger.read(broken, OTHER_MAINNET));
});

test('the two together: an engine that reads the other ledger from disk before each payment', async () => {
  const otherPath = newPath();
  const other = new Ledger(otherPath, OTHER_MAINNET);
  for (let i = 0; i < 19; i++) record(other, '100000', 'completed');
  const before = readFileSync(otherPath, 'utf8');

  const { engine, provider } = setup(MAINNET, { countedElsewhere: () => Ledger.read(otherPath, OTHER_MAINNET) });
  assert.equal((await engine.pay(request('100000'), rule())).payment.state, 'completed');
  assert.equal((await engine.pay(request('1'), rule())).payment.state, 'rejected');
  assert.equal(provider.submitCalls, 1);
  assert.equal(readFileSync(otherPath, 'utf8'), before, 'the other ledger was only read');
  other.close();
});

// ---------- another ledger that is missing, unreadable, or being written ----------

/** What a ledger's payments add up to, counted the way a rule's total is. */
const counted = (payments: readonly Payment[]) =>
  payments.filter((p) => ['authorized', 'submitting', 'submitted', 'unknown', 'completed'].includes(p.state)).reduce((sum, p) => sum + BigInt(p.request.amount), 0n);

test('only a ledger that is not there holds nothing: one that cannot be examined is not taken to be missing', async () => {
  // Not there: nothing, as before.
  assert.deepEqual(Ledger.read(newPath(), OTHER_MAINNET), []);

  // A name the file system will not even look up. Asked whether it exists,
  // Node answers "no" for any path it cannot examine, and "no" must not be
  // read as "holds no payments".
  assert.throws(() => Ledger.read(`${newPath()}\0`, OTHER_MAINNET), /could not be read/);

  // Something is there and it is not a file.
  const folder = mkdtempSync(join(tmpdir(), 'total-across-'));
  assert.throws(() => Ledger.read(folder, OTHER_MAINNET), /could not be read/);

  // The engine, given such a ledger to count, pays nothing.
  for (const path of [folder, `${newPath()}\0`]) {
    const { engine, provider } = setup(MAINNET, { countedElsewhere: () => Ledger.read(path, OTHER_MAINNET) });
    const refused = await engine.pay(request('1'), rule());
    assert.equal(refused.payment.state, 'rejected');
    assert.match(refused.reason!, /^the rule's total could not be counted, so nothing is paid on test:real: /);
    assert.equal(provider.submitCalls, 0);
  }
});

test(
  'a ledger this process is not allowed to look at is not taken to be missing',
  { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs file permissions that bind this user' },
  () => {
    const folder = mkdtempSync(join(tmpdir(), 'total-across-'));
    const path = join(folder, 'test.ledger.jsonl');
    const ledger = new Ledger(path, OTHER_MAINNET);
    for (let i = 0; i < 20; i++) record(ledger, '100000', 'completed');
    ledger.close();
    chmodSync(folder, 0o000);
    try {
      assert.throws(() => Ledger.read(path, OTHER_MAINNET), /could not be read/);
    } finally {
      chmodSync(folder, 0o700);
    }
    assert.equal(counted(Ledger.read(path, OTHER_MAINNET)), 2_000_000n);
  },
);

test('a ledger with lines in the middle that cannot be read is not counted as if they were not there', async () => {
  const path = newPath();
  const ledger = new Ledger(path, OTHER_MAINNET);
  for (let i = 0; i < 19; i++) record(ledger, '100000', 'completed');
  const last = record(ledger, '100000', 'completed'); // 2.00 in all: nothing more fits
  record(ledger, '5', 'rejected');
  ledger.close();
  assert.equal(counted(Ledger.read(path, OTHER_MAINNET)), 2_000_000n);

  // Damage every line of the last paid payment after the one that created
  // it. Read leniently, that payment is still `created` and counts for
  // nothing, and 0.10 that was paid would fit again.
  const lines = readFileSync(path, 'utf8').split('\n');
  const damaged = lines.map((line) => (line.includes(last.id) && !line.includes('"to":"created"') ? '#'.repeat(line.length) : line));
  assert.equal(damaged.filter((line) => line.startsWith('#')).length, 3);
  writeFileSync(path, damaged.join('\n'));

  assert.throws(() => Ledger.read(path, OTHER_MAINNET), /cannot be read/);
  const { engine, provider } = setup(MAINNET, { countedElsewhere: () => Ledger.read(path, OTHER_MAINNET) });
  const refused = await engine.pay(request('100000'), rule());
  assert.equal(refused.payment.state, 'rejected');
  assert.match(refused.reason!, /^the rule's total could not be counted, so nothing is paid on test:real: /);
  assert.equal(provider.submitCalls, 0);

  // One damaged line is enough, wherever it is, unless it is the last.
  const whole = lines.filter((line) => line !== '');
  for (const index of [0, 1, 2, whole.length - 2]) {
    writeFileSync(path, whole.map((line, i) => (i === index ? line.slice(0, line.length / 2) : line)).join('\n') + '\n');
    assert.throws(() => Ledger.read(path, OTHER_MAINNET), `line ${index + 1} of ${whole.length}`);
  }
});

test('a ledger read while its writer is part-way through a line gives what it held before that line', () => {
  const path = newPath();
  const ledger = new Ledger(path, OTHER_MAINNET);
  record(ledger, '100000', 'completed');
  record(ledger, '60000', 'unknown');
  record(ledger, '40000', 'failed');
  record(ledger, '30000', 'completed');
  ledger.close();
  const whole = readFileSync(path, 'utf8');
  const lines = whole.split('\n').filter((line) => line !== '');
  assert.equal(lines.length, 1 + 4 + 4 + 4 + 4, 'a binding and four payments of four lines each');

  // What a reader may see is a prefix of the file: whole lines, and then
  // perhaps part of the next. Every such prefix reads as the whole lines in
  // it: never as less than they hold, and never as an error.
  const snapshot = join(mkdtempSync(join(tmpdir(), 'total-across-')), 'snapshot.ledger.jsonl');
  let offset = 0;
  let before = 0n;
  for (const [index, line] of lines.entries()) {
    for (const cut of [1, Math.floor(line.length / 2), line.length - 1]) {
      writeFileSync(snapshot, whole.slice(0, offset + cut));
      assert.equal(counted(Ledger.read(snapshot, OTHER_MAINNET)), before, `line ${index + 1} cut at ${cut} of ${line.length}`);
    }
    // With the line whole it is counted, whether or not its newline has landed yet.
    writeFileSync(snapshot, whole.slice(0, offset + line.length + 1));
    const after = counted(Ledger.read(snapshot, OTHER_MAINNET));
    writeFileSync(snapshot, whole.slice(0, offset + line.length));
    assert.equal(counted(Ledger.read(snapshot, OTHER_MAINNET)), after, `line ${index + 1} without its newline`);
    assert.ok(after >= before || lines[index]!.includes('"to":"failed"'), 'only a confirmed failure takes anything out of the count');
    offset += line.length + 1;
    before = after;
  }
  assert.equal(before, 190_000n, 'completed 0.10, unknown 0.06 and completed 0.03 count; failed does not');
});

test('a ledger read over and over while another process writes it is never misread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'total-across-'));
  const path = join(dir, 'busy.ledger.jsonl');
  const script = join(dir, 'writer.ts');
  const PAYMENTS = 120;
  writeFileSync(
    script,
    [
      `import { Ledger } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', 'index.ts')).href)};`,
      `import { randomUUID } from 'node:crypto';`,
      `const ledger = new Ledger(process.argv[2], { id: 'test:real-too', realFunds: true });`,
      `console.log('writing');`,
      `for (let i = 0; i < ${PAYMENTS}; i++) {`,
      `  const id = randomUUID();`,
      `  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'writer', destination: '0xServiceWallet', amount: '1000', asset: 'USDC' });`,
      `  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_writer', policyVersion: 1 });`,
      `  ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });`,
      `  ledger.transition(id, 'completed', 'reported', { providerRef: 'ref' });`,
      `}`,
      `ledger.close();`,
      '',
    ].join('\n'),
  );
  const child = spawn(process.execPath, [script, path], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  let running = true;
  const exited = new Promise<number | null>((resolve) =>
    child.on('close', (code) => {
      running = false;
      resolve(code);
    }),
  );
  await Promise.race([new Promise((resolve) => child.stdout.once('data', resolve)), exited]);

  let reads = 0;
  let seen = 0n;
  while (running) {
    // A payment is counted from `authorized` on and these never fail, so the count only grows.
    const now = counted(Ledger.read(path, OTHER_MAINNET));
    assert.ok(now >= seen, `the count went back from ${seen} to ${now}`);
    assert.ok(now <= BigInt(PAYMENTS) * 1000n);
    seen = now;
    reads += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(await exited, 0, stderr);
  assert.ok(reads > 10, `only ${reads} read(s) while it was being written`);
  assert.equal(counted(Ledger.read(path, OTHER_MAINNET)), BigInt(PAYMENTS) * 1000n);
});

// ---------- two engines that share a total, paying at the same moment ----------

/** Lets one section run at a time and refuses a second while the first is in it, as a lock between processes would. */
function oneAtATime() {
  let held = false;
  let refusals = 0;
  const exclusive = <T>(section: () => T): T => {
    if (held) {
      refusals += 1;
      throw new Error('another engine is counting the total');
    }
    held = true;
    try {
      return section();
    } finally {
      held = false;
    }
  };
  return { exclusive, refusals: () => refusals };
}

test('two engines on two networks paying at the same moment cannot pass the total together', async () => {
  // 1.90 already on this network. One more payment of 0.10 fits, on either network, and not on both.
  const pathA = newPath();
  const pathB = newPath();
  const ledgerA = new Ledger(pathA, MAINNET);
  for (let i = 0; i < 19; i++) record(ledgerA, '100000', 'completed');
  const ledgerB = new Ledger(pathB, OTHER_MAINNET);
  const lock = oneAtATime();

  const providerB = new MockProvider();
  const engineB = new Engine({
    ledger: ledgerB,
    provider: providerB,
    developerPublicKey: developer.publicKey,
    submitTimeoutMs: 30,
    countedElsewhere: () => Ledger.read(pathA, MAINNET),
    exclusive: lock.exclusive,
  });

  // The moment itself, made to happen every time: A has read B's ledger and
  // found it empty, and before A authorises its own payment, B pays.
  let other: Promise<{ payment: Payment; reason?: string }> | undefined;
  const providerA = new MockProvider();
  const engineA = new Engine({
    ledger: ledgerA,
    provider: providerA,
    developerPublicKey: developer.publicKey,
    submitTimeoutMs: 30,
    countedElsewhere: () => {
      const read = Ledger.read(pathB, OTHER_MAINNET);
      other ??= engineB.pay(request('100000'), rule());
      return read;
    },
    exclusive: lock.exclusive,
  });

  const a = await engineA.pay(request('100000'), rule());
  const b = await other!;
  const total = counted(Ledger.read(pathA, MAINNET)) + counted(Ledger.read(pathB, OTHER_MAINNET));
  assert.ok(total <= 2_000_000n, `both were paid: ${Number(total) / 1e6} USDC is counted, and the rule allows 2`);
  assert.deepEqual([a.payment.state, b.payment.state], ['completed', 'rejected']);
  assert.match(b.reason!, /^the rule's total could not be counted, so nothing is paid on test:real-too: another engine is counting the total/);
  assert.equal(providerA.submitCalls + providerB.submitCalls, 1);
  assert.equal(lock.refusals(), 1);

  // Afterwards B counts A's payment like any other, and is refused by the rule itself.
  const later = await engineB.pay(request('1'), rule());
  assert.equal(later.payment.state, 'rejected');
  assert.equal(later.reason, TOTAL);
  ledgerA.close();
  ledgerB.close();
});

test('the count and the authorisation are one step, taken alone', async () => {
  // While the section runs, the payment goes from recorded to authorised, or
  // stays recorded to be rejected: whoever counts next sees it either way.
  const states: Array<[string, string]> = [];
  let watched: Ledger;
  const watching = <T>(section: () => T): T => {
    const before = watched.all().at(-1)!.state;
    const result = section();
    states.push([before, watched.all().at(-1)!.state]);
    return result;
  };
  const paid = setup(MAINNET, { exclusive: watching, countedElsewhere: () => [] });
  watched = paid.ledger;
  assert.equal((await paid.engine.pay(request('100000'), rule())).payment.state, 'completed');
  assert.equal((await paid.engine.pay(request('100001'), rule())).payment.state, 'rejected');
  assert.equal((await paid.engine.pay(request('1', { destination: '0xSomeoneElse' }), rule())).payment.state, 'rejected');
  assert.deepEqual(states, [['created', 'authorized'], ['created', 'created'], ['created', 'created']]);

  // If it cannot be taken alone, nothing is counted and nothing is paid.
  let counts = 0;
  const busy = setup(MAINNET, {
    exclusive: () => {
      throw new Error('held by another server');
    },
    countedElsewhere: () => {
      counts += 1;
      return [];
    },
  });
  const refused = await busy.engine.pay(request('1'), rule());
  assert.equal(refused.payment.state, 'rejected');
  assert.match(refused.reason!, /^the rule's total could not be counted, so nothing is paid on test:real: held by another server/);
  assert.equal(counts, 0);
  assert.equal(busy.provider.submitCalls, 0);

  // Something that claims to have run the section and did not is no better.
  const idle = setup(MAINNET, { exclusive: (() => undefined) as EngineOptions['exclusive'] });
  const skipped = await idle.engine.pay(request('1'), rule());
  assert.equal(skipped.payment.state, 'rejected');
  assert.match(skipped.reason!, /could not be counted/);
  assert.equal(idle.provider.submitCalls, 0);

  // Without real funds there is no total, and nothing to take alone.
  for (const network of [TESTNET, undefined]) {
    const free = setup(network, {
      exclusive: () => {
        throw new Error('must not be asked');
      },
    });
    assert.equal((await free.engine.pay(request('100000'), rule())).payment.state, 'completed');
  }
});
