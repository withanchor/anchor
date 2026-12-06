/**
 * The hard caps when one wallet pays on several networks with real funds.
 *
 * Each network has a ledger of its own, and the total is still one total:
 * what the other ledgers hold counts against it. Otherwise choosing another
 * network would start the total again from zero.
 *
 * The networks here are made up, and the provider is the mock.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Engine, Ledger, LedgerNetworkMismatch, MockProvider, signPolicy, type EngineOptions, type Network, type Payment, type PaymentRequest, type Policy, type State } from '../src/index.ts';

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };
const OTHER_MAINNET: Network = { id: 'test:real-too', realFunds: true };
const SERVICE = '0xServiceWallet';

const developer = generateKeyPairSync('ed25519');
const newPath = () => join(mkdtempSync(join(tmpdir(), 'caps-across-')), 'test.ledger.jsonl');

/** A rule far looser than the caps: 50 USDC per payment, 1000 in total. */
const generous = (over: Partial<Policy> = {}) =>
  signPolicy(
    {
      id: 'pol_generous',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000000',
      maxTotal: '1000000000',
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

/** Put a payment into a ledger by hand, in the state named. */
function record(ledger: Ledger, amount: string, state: State, asset = 'USDC'): Payment {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'someone-else', destination: SERVICE, amount, asset });
  if (state === 'created') return ledger.get(id)!;
  if (state === 'rejected') return ledger.transition(id, 'rejected', 'reported', { note: 'no' });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_earlier', policyVersion: 1 });
  if (state === 'authorized') return ledger.get(id)!;
  ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });
  if (state === 'submitting') return ledger.get(id)!;
  if (state === 'failed') return ledger.transition(id, 'failed', 'verified');
  if (state === 'unknown') return ledger.transition(id, 'unknown', 'reported');
  return ledger.transition(id, 'completed', 'reported', { providerRef: 'ref' });
}

// ---------- the engine ----------

test('what other ledgers hold counts against the same total', async () => {
  const other = new Ledger(newPath(), OTHER_MAINNET);
  for (let i = 0; i < 19; i++) record(other, '100000', 'completed'); // 1.90 on the other network
  const { engine, provider, ledger } = setup(MAINNET, { countedElsewhere: () => other.all() });

  // 0.10 fits and reaches 2.00 exactly, across the two.
  const fits = await engine.pay(request('100000'), generous());
  assert.equal(fits.payment.state, 'completed');

  // Nothing more does, of any size, though this ledger alone holds 0.10.
  for (const amount of ['100000', '1']) {
    const over = await engine.pay(request(amount), generous());
    assert.equal(over.payment.state, 'rejected');
    assert.match(over.reason!, /would pass the hard cap of 2 USDC in total on test:real \(2 USDC already counted, 1\.9 USDC of it in other ledgers\)/);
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
  assert.equal((await engine.pay(request('100000'), generous())).payment.state, 'completed');

  // A payment lands on the other network while this engine is running.
  for (let i = 0; i < 19; i++) record(other, '100000', 'completed');
  const over = await engine.pay(request('1'), generous());
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /hard cap of 2 USDC in total/);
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
  // Not counted: confirmed failed, rejected, and another asset.
  for (let i = 0; i < 30; i++) record(other, '100000', 'failed');
  for (let i = 0; i < 30; i++) record(other, '100000', 'rejected');
  record(other, '900000000', 'completed', 'DAI');

  const { engine } = setup(MAINNET, { countedElsewhere: () => other.all() });
  assert.equal((await engine.pay(request('100000'), generous())).payment.state, 'completed');
  const over = await engine.pay(request('1'), generous());
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /2 USDC already counted, 1\.9 USDC of it in other ledgers/);
  other.close();
});

test('a total that cannot be counted is not taken to be zero: the payment is rejected and nothing is sent', async () => {
  const { engine, provider, ledger } = setup(MAINNET, {
    countedElsewhere: () => {
      throw new Error('ledger somewhere.jsonl could not be read');
    },
  });
  const refused = await engine.pay(request('1'), generous());
  assert.equal(refused.payment.state, 'rejected');
  assert.match(refused.reason!, /the hard cap total could not be counted, so nothing is paid on test:real: ledger somewhere\.jsonl could not be read/);
  assert.equal(refused.payment.submissions, 0);
  assert.equal(provider.submitCalls, 0);

  // The same for a price that came from a quote.
  provider.price = { amount: '1', destination: SERVICE };
  const quoted = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: 'thing', maxAmount: '10' }, generous());
  assert.equal(quoted.payment!.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
  assert.ok(ledger.all().every((p) => p.state === 'rejected'));
});

test('counting elsewhere can only tighten: it never lifts the per-payment cap or frees what this ledger has counted', async () => {
  // Nothing elsewhere: the caps are exactly what they were.
  const { engine, provider } = setup(MAINNET, { countedElsewhere: () => [] });
  assert.equal((await engine.pay(request('100001'), generous())).payment.state, 'rejected');
  for (let i = 0; i < 20; i++) assert.equal((await engine.pay(request('100000'), generous())).payment.state, 'completed');
  const over = await engine.pay(request('1'), generous());
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /would pass the hard cap of 2 USDC in total on test:real \(2 USDC already counted\)$/);
  assert.equal(provider.submitCalls, 20);

  // A payment with a negative or malformed amount in another ledger cannot give room back.
  const forged = (amount: string): Payment => ({
    id: randomUUID(),
    request: { idempotencyKey: 'k', agentId: 'a', destination: SERVICE, amount, asset: 'USDC' },
    state: 'completed',
    delivered: false,
    submissions: 1,
    history: [],
  });
  for (const amount of ['-2000000', '1e3', '', '0x10', '1.5']) {
    const world = setup(MAINNET, { countedElsewhere: () => [forged(amount)] });
    const refused = await world.engine.pay(request('1'), generous());
    assert.equal(refused.payment.state, 'rejected', JSON.stringify(amount));
    assert.match(refused.reason!, /could not be counted/, JSON.stringify(amount));
    assert.equal(world.provider.submitCalls, 0);
  }
});

test('on a network without real funds nothing is counted, here or elsewhere', async () => {
  for (const network of [TESTNET, undefined]) {
    let asked = 0;
    const { engine, provider } = setup(network, {
      countedElsewhere: () => {
        asked += 1;
        throw new Error('must not be asked');
      },
    });
    for (let i = 0; i < 3; i++) assert.equal((await engine.pay(request('5000000'), generous())).payment.state, 'completed');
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
  assert.equal((await engine.pay(request('100000'), generous())).payment.state, 'completed');
  assert.equal((await engine.pay(request('1'), generous())).payment.state, 'rejected');
  assert.equal(provider.submitCalls, 1);
  assert.equal(readFileSync(otherPath, 'utf8'), before, 'the other ledger was only read');
  other.close();
});
