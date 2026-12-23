/**
 * Hard spending caps on a network with real funds: 0.10 USDC per payment and
 * 2.00 USDC in total, whatever the signed rule says.
 *
 * The networks here are made up, and the provider is the mock: the core knows
 * a network only as an identifier and a "real funds" flag.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  Engine,
  HARD_CAPS,
  Ledger,
  MockProvider,
  signPolicy,
  type EngineOptions,
  type Network,
  type PaymentRequest,
  type Policy,
} from '../src/index.ts';

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };
const SERVICE = '0xServiceWallet';

const developer = generateKeyPairSync('ed25519');
const newPath = () => join(mkdtempSync(join(tmpdir(), 'caps-')), 'test.ledger.jsonl');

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

test('the caps are 0.10 USDC per payment and 2.00 USDC in total, in smallest units', () => {
  assert.deepEqual(HARD_CAPS, { USDC: { decimals: 6, maxPerPayment: '100000', maxTotal: '2000000' } });
});

test('on mainnet, a payment above 0.10 is rejected even when the rule allows it', async () => {
  const { engine, provider, ledger } = setup(MAINNET);

  const over = await engine.pay(request('100001'), generous());
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /above the hard cap of 0\.1 USDC per payment on test:real/);
  assert.equal(provider.submitCalls, 0, 'the provider was never asked to pay');
  assert.equal(over.payment.submissions, 0);
  assert.equal(over.payment.history.at(-1)!.note, over.reason, 'the reason is in the ledger');

  const far = await engine.pay(request('50000000'), generous());
  assert.equal(far.payment.state, 'rejected');
  assert.match(far.reason!, /hard cap/);

  // Exactly 0.10 is within the cap.
  const at = await engine.pay(request('100000'), generous());
  assert.equal(at.payment.state, 'completed');
  assert.equal(provider.submitCalls, 1);
  assert.equal(ledger.all().length, 3);
});

test('on mainnet, the payment that would pass 2.00 in total is rejected', async () => {
  const { engine, provider } = setup(MAINNET);
  // Twenty payments of 0.10 reach 2.00 exactly.
  for (let i = 0; i < 20; i++) {
    const paid = await engine.pay(request('100000'), generous());
    assert.equal(paid.payment.state, 'completed', `payment ${i + 1}`);
  }
  assert.equal(provider.submitCalls, 20);

  // The twenty-first, of any size, would pass it.
  for (const amount of ['100000', '1']) {
    const over = await engine.pay(request(amount), generous());
    assert.equal(over.payment.state, 'rejected');
    assert.match(over.reason!, /would pass the hard cap of 2 USDC in total on test:real/);
  }
  assert.equal(provider.submitCalls, 20);
});

test('on mainnet, the total counts every payment that may have moved money, under any rule', async () => {
  const { engine, provider, ledger } = setup(MAINNET);
  // 1.90 spent under one rule.
  for (let i = 0; i < 19; i++) await engine.pay(request('100000'), generous());

  // One more whose outcome is unknown: the provider executed it and never answered.
  provider.fault = 'timeout_after_execute';
  const unknown = await engine.pay(request('60000'), generous());
  assert.equal(unknown.payment.state, 'unknown');
  provider.fault = 'none';

  // 1.96 may have gone. Another rule, with its own untouched budget, cannot spend past 2.00.
  const otherRule = generous({ id: 'pol_another', agentId: 'agent_2' });
  const over = await engine.pay(request('50000', { agentId: 'agent_2' }), otherRule);
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /would pass the hard cap of 2 USDC in total/);

  // 0.04 still fits, and reaches 2.00 exactly.
  const fits = await engine.pay(request('40000', { agentId: 'agent_2' }), otherRule);
  assert.equal(fits.payment.state, 'completed');

  // A payment that is confirmed failed gives its amount back; a rejected one never counted.
  const spent = ledger.all().filter((p) => p.state === 'completed' || p.state === 'unknown').reduce((sum, p) => sum + BigInt(p.request.amount), 0n);
  assert.equal(spent, 2000000n);
});

test('on mainnet, the total survives a restart: it is counted from the ledger', async () => {
  const path = newPath();
  const first = new Ledger(path, MAINNET);
  const engine = new Engine({ ledger: first, provider: new MockProvider(), developerPublicKey: developer.publicKey, submitTimeoutMs: 30 });
  for (let i = 0; i < 20; i++) await engine.pay(request('100000'), generous());
  first.close();

  const again = new Ledger(path, MAINNET);
  const provider = new MockProvider();
  const restarted = new Engine({ ledger: again, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30 });
  const over = await restarted.pay(request('10000'), generous({ version: 2 }));
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /hard cap of 2 USDC in total/);
  assert.equal(provider.submitCalls, 0);
});

test('on mainnet, two payments at once cannot pass the total together', async () => {
  const { engine, provider } = setup(MAINNET);
  for (let i = 0; i < 19; i++) await engine.pay(request('100000'), generous());
  const [a, b] = await Promise.all([engine.pay(request('100000'), generous()), engine.pay(request('100000'), generous())]);
  assert.deepEqual([a.payment.state, b.payment.state].sort(), ['completed', 'rejected']);
  assert.equal(provider.submitCalls, 20);
});

test('on mainnet, the caps hold for a price that came from a quote', async () => {
  const { engine, provider } = setup(MAINNET);
  provider.price = { amount: '250000', destination: SERVICE }; // 0.25
  const over = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: 'thing', maxAmount: '50000000' }, generous());
  assert.equal(over.payment!.state, 'rejected');
  assert.match(over.reason!, /above the hard cap of 0\.1 USDC per payment/);
  assert.equal(provider.submitCalls, 0);

  provider.price = { amount: '50000', destination: SERVICE };
  const within = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: 'thing', maxAmount: '50000000' }, generous());
  assert.equal(within.payment!.state, 'completed');
});

test('on mainnet, an asset with no cap set is refused outright', async () => {
  // A cap in smallest units means nothing for an asset whose decimals are not known here.
  const { engine, provider } = setup(MAINNET);
  const result = await engine.pay(request('1', { asset: 'DAI' }), generous({ asset: 'DAI' }));
  assert.equal(result.payment.state, 'rejected');
  assert.match(result.reason!, /no hard cap is set for the asset DAI/);
  assert.equal(provider.submitCalls, 0);
  for (const asset of ['constructor', 'toString', '__proto__', 'usdc']) {
    const odd = await engine.pay(request('1', { asset }), generous({ asset }));
    assert.equal(odd.payment.state, 'rejected', asset);
    assert.match(odd.reason!, /no hard cap is set/, asset);
  }
});

test('on mainnet, the rule still applies below the caps', async () => {
  const { engine } = setup(MAINNET);
  const strict = generous({ maxPerPayment: '20000', maxTotal: '30000' });
  assert.match((await engine.pay(request('50000'), strict)).reason!, /above the per-payment limit/);
  assert.equal((await engine.pay(request('20000'), strict)).payment.state, 'completed');
  assert.match((await engine.pay(request('20000'), strict)).reason!, /exceed the total budget/);
  assert.match((await engine.pay(request('20000', { destination: '0xSomeoneElse' }), strict)).reason!, /not on the allowed list/);
});

test('on testnet, the caps do not apply', async () => {
  for (const network of [TESTNET, undefined]) {
    const { engine, provider } = setup(network);
    // 5 USDC in one payment, and 30 USDC in total.
    for (let i = 0; i < 6; i++) {
      const paid = await engine.pay(request('5000000'), generous());
      assert.equal(paid.payment.state, 'completed', `${network?.id ?? 'no network'}, payment ${i + 1}`);
    }
    assert.equal(provider.submitCalls, 6);
    // And an asset the caps do not know is the rule's business alone.
    assert.equal((await engine.pay(request('5000000', { asset: 'DAI' }), generous({ id: 'pol_dai', asset: 'DAI' }))).payment.state, 'completed');
  }
});

test('no setting or environment variable changes the caps', async () => {
  // Frozen: code that holds them cannot edit them.
  const caps = HARD_CAPS as Record<string, { maxPerPayment: string; maxTotal: string; decimals: number }>;
  assert.throws(() => (caps.USDC.maxPerPayment = '999999999'), TypeError);
  assert.throws(() => (caps.USDC.maxTotal = '999999999'), TypeError);
  assert.throws(() => (caps.USDC = { decimals: 6, maxPerPayment: '999999999', maxTotal: '999999999' }), TypeError);
  assert.throws(() => (caps.DAI = { decimals: 18, maxPerPayment: '999999999', maxTotal: '999999999' }), TypeError);
  assert.throws(() => delete caps.USDC, TypeError);

  // Nothing in the environment is read. Every plausible name, set to "off" and to a large number.
  const names = [
    'ANCHOR_MAX_PER_PAYMENT', 'ANCHOR_MAX_TOTAL', 'ANCHOR_HARD_CAPS', 'ANCHOR_DISABLE_CAPS', 'ANCHOR_NO_CAPS', 'ANCHOR_CAPS',
    'HARD_CAPS', 'HARD_CAP_PER_PAYMENT', 'HARD_CAP_TOTAL', 'MAX_PER_PAYMENT', 'MAX_TOTAL', 'DISABLE_HARD_CAPS', 'MAINNET_CAPS', 'REAL_FUNDS',
    'ANCHOR_REAL_FUNDS', 'ANCHOR_TESTNET', 'NODE_ENV',
  ];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const value of ['off', 'false', '0', '999999999', 'test']) {
      for (const name of names) process.env[name] = value;
      const { engine, provider } = setup(MAINNET);
      assert.equal((await engine.pay(request('100001'), generous())).payment.state, 'rejected', `with the environment set to ${value}`);
      assert.equal(provider.submitCalls, 0);
    }
  } finally {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }

  // No engine option reaches them either: these are not options, and are ignored if passed.
  const smuggled = { hardCaps: false, caps: { USDC: { maxPerPayment: '999999999', maxTotal: '999999999' } }, maxPerPayment: '999999999', maxTotal: '999999999', realFunds: false, network: TESTNET };
  const { engine, provider, ledger } = setup(MAINNET, smuggled as unknown as Partial<EngineOptions>);
  assert.deepEqual(engine.network, MAINNET, 'the network is the ledger\'s, not an option');
  assert.equal((await engine.pay(request('100001'), generous())).payment.state, 'rejected');

  // Nor does anything in a rule, however it is written: larger limits, or fields a rule does not have.
  const loud = signPolicy(
    { ...generous().policy, version: 2, maxPerPayment: '999999999999', maxTotal: '999999999999', hardCaps: 'off', maxPerPaymentOnMainnet: '999999999', realFunds: false } as unknown as Policy,
    developer.privateKey,
  );
  const refused = await engine.pay(request('100001'), loud);
  assert.equal(refused.payment.state, 'rejected');
  assert.match(refused.reason!, /hard cap/);

  // Nor the request: a caller's maximum is a ceiling of its own, not a lift.
  provider.price = { amount: '150000', destination: SERVICE };
  const quoted = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: 'thing', maxAmount: '999999999999' }, loud);
  assert.equal(quoted.payment!.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
  assert.ok(ledger.all().every((p) => p.state === 'rejected'));
});

test('the core reads nothing from the environment at all', () => {
  const dir = join(import.meta.dirname, '..', 'src');
  const files = [...readdirSync(dir), ...readdirSync(join(dir, 'adapters')).map((name) => join('adapters', name))].filter((name) => name.endsWith('.ts'));
  assert.ok(files.length >= 9);
  for (const name of files) {
    assert.ok(!/process\s*\.\s*env|process\s*\[|argv/.test(readFileSync(join(dir, name), 'utf8')), `${name} reads the environment or the command line`);
  }
});

test('on mainnet, a refund that was recorded gives nothing back to the hard caps', async () => {
  const { engine, provider, ledger } = setup(MAINNET);
  const paid: string[] = [];
  for (let i = 0; i < 20; i++) {
    const { payment } = await engine.pay(request('100000'), generous());
    assert.equal(payment.state, 'completed', `payment ${i + 1}`);
    paid.push(payment.id);
  }
  // All 2.00 came back, and the ledger says so.
  for (const [i, id] of paid.entries()) {
    ledger.recordRefund(id, { transaction: `0x${i.toString(16).padStart(64, '0')}`, amount: '100000', sender: SERVICE });
  }
  assert.equal(ledger.all().filter((payment) => payment.refund !== undefined).length, 20);
  for (const amount of ['100000', '1']) {
    const over = await engine.pay(request(amount), generous());
    assert.equal(over.payment.state, 'rejected', 'a seller cannot make room under the caps by sending money back');
    assert.match(over.reason!, /would pass the hard cap of 2 USDC in total on test:real/);
  }
  assert.equal(provider.submitCalls, 20);
});
