/**
 * What holds on a network with real funds: the signed rule's own limits, to
 * the unit, and the list of assets paid there. Nothing else limits an
 * amount.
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
import * as core from '../src/index.ts';
import {
  checkRealFunds,
  Engine,
  Ledger,
  MockProvider,
  REAL_FUNDS_ASSETS,
  signPolicy,
  type EngineOptions,
  type Network,
  type PaymentRequest,
  type Policy,
} from '../src/index.ts';

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };
const SERVICE = '0xServiceWallet';
const PER_PAYMENT = 'amount is above the per-payment limit';
const TOTAL = 'amount would exceed the total budget';

const developer = generateKeyPairSync('ed25519');
const newPath = () => join(mkdtempSync(join(tmpdir(), 'real-funds-')), 'test.ledger.jsonl');

/** 0.10 USDC a payment and 2.00 in all, unless a test says otherwise. */
const rule = (over: Partial<Policy> = {}) =>
  signPolicy(
    {
      id: 'pol_rule',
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
/** 50 USDC a payment, 1000 in all: what no version before 0.2.0 would have paid. */
const large = (over: Partial<Policy> = {}) => rule({ id: 'pol_large', maxPerPayment: '50000000', maxTotal: '1000000000', ...over });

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
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 5000, ...more });
  return { ledger, provider, engine };
}

test('on mainnet, a rule is paid up to its own limits, however large, and not a unit above', async () => {
  const { engine, provider, ledger } = setup(MAINNET);
  const over = await engine.pay(request('50000001'), large());
  assert.equal(over.payment.state, 'rejected');
  assert.equal(over.reason, PER_PAYMENT);
  assert.equal(over.payment.submissions, 0);
  assert.equal(over.payment.history.at(-1)!.note, over.reason, 'the reason is in the ledger');
  assert.equal(provider.submitCalls, 0, 'the provider was never asked to pay');

  for (let i = 0; i < 20; i++) assert.equal((await engine.pay(request('50000000'), large())).payment.state, 'completed', `payment ${i + 1}`);
  for (const amount of ['50000000', '1']) assert.equal((await engine.pay(request(amount), large())).reason, TOTAL);
  assert.equal(provider.submitCalls, 20);
  assert.equal(ledger.all().length, 23);
});

test('on mainnet, the total counts every payment that may have moved money, under every version of the rule', async () => {
  const { engine, provider, ledger } = setup(MAINNET);
  for (let i = 0; i < 19; i++) await engine.pay(request('100000'), rule());

  // One more whose outcome is unknown: the provider executed it and never answered.
  provider.fault = 'timeout_after_execute';
  const slow = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30 });
  assert.equal((await slow.pay(request('60000'), rule())).payment.state, 'unknown');
  provider.fault = 'none';

  // 1.96 may have gone. A later version of the rule goes on from there.
  assert.equal((await engine.pay(request('50000'), rule({ version: 2 }))).reason, TOTAL);
  assert.equal((await engine.pay(request('40000'), rule({ version: 2 }))).payment.state, 'completed');
  const spent = ledger.all().filter((p) => p.state === 'completed' || p.state === 'unknown').reduce((sum, p) => sum + BigInt(p.request.amount), 0n);
  assert.equal(spent, 2000000n);
});

test('two rules have two totals: nothing limits what they allow together', async () => {
  const { engine, provider } = setup(MAINNET);
  for (const id of ['pol_rule', 'pol_another']) {
    for (let i = 0; i < 20; i++) assert.equal((await engine.pay(request('100000'), rule({ id }))).payment.state, 'completed');
    assert.equal((await engine.pay(request('1'), rule({ id }))).reason, TOTAL);
  }
  assert.equal(provider.submitCalls, 40);
});

test('on mainnet, the total survives a restart: it is counted from the ledger', async () => {
  const path = newPath();
  const first = new Ledger(path, MAINNET);
  const engine = new Engine({ ledger: first, provider: new MockProvider(), developerPublicKey: developer.publicKey, submitTimeoutMs: 5000 });
  for (let i = 0; i < 20; i++) await engine.pay(request('100000'), rule());
  first.close();

  const again = new Ledger(path, MAINNET);
  const provider = new MockProvider();
  const restarted = new Engine({ ledger: again, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 5000 });
  assert.equal((await restarted.pay(request('10000'), rule({ version: 2 }))).reason, TOTAL);
  assert.equal(provider.submitCalls, 0);
});

test('on mainnet, two payments at once cannot pass the total together', async () => {
  const { engine, provider } = setup(MAINNET);
  for (let i = 0; i < 19; i++) await engine.pay(request('100000'), rule());
  const [a, b] = await Promise.all([engine.pay(request('100000'), rule()), engine.pay(request('100000'), rule())]);
  assert.deepEqual([a.payment.state, b.payment.state].sort(), ['completed', 'rejected']);
  assert.equal(provider.submitCalls, 20);
});

test('on mainnet, the rule holds for a price that came from a quote, whatever the caller would pay', async () => {
  const { engine, provider } = setup(MAINNET);
  const upTo = (maxAmount: string) => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: 'thing', maxAmount });
  provider.price = { amount: '250000', destination: SERVICE }; // 0.25
  const over = await engine.payUpTo(upTo('999999999999'), rule());
  assert.equal(over.payment!.state, 'rejected');
  assert.equal(over.reason, PER_PAYMENT);
  assert.equal(provider.submitCalls, 0);

  provider.price = { amount: '50000', destination: SERVICE };
  assert.equal((await engine.payUpTo(upTo('50000000'), rule())).payment!.state, 'completed');
});

test('on mainnet, the rule says who is paid and how much', async () => {
  const { engine } = setup(MAINNET);
  const strict = rule({ maxPerPayment: '20000', maxTotal: '30000' });
  assert.equal((await engine.pay(request('50000'), strict)).reason, PER_PAYMENT);
  assert.equal((await engine.pay(request('20000'), strict)).payment.state, 'completed');
  assert.equal((await engine.pay(request('20000'), strict)).reason, TOTAL);
  assert.match((await engine.pay(request('1', { destination: '0xSomeoneElse' }), strict)).reason!, /not on the allowed list/);
});

test('on mainnet, an asset that is not on the list is refused outright, and only there', async () => {
  // A limit in smallest units means nothing for an asset whose decimals are not known here.
  assert.deepEqual(REAL_FUNDS_ASSETS, ['USDC']);
  for (const asset of ['OUSD', 'DAI', 'constructor', 'toString', '__proto__', 'usdc', 'USDC ']) {
    const { engine, provider } = setup(MAINNET);
    const refused = await engine.pay(request('1', { asset }), rule({ asset }));
    assert.equal(refused.payment.state, 'rejected', asset);
    assert.equal(refused.reason, `${asset} is not an asset Anchor pays in where funds are real, so nothing is paid in it on test:real`);
    assert.equal(provider.submitCalls, 0);
  }
  assert.equal(checkRealFunds(MAINNET, '').allowed, false);
  assert.deepEqual(checkRealFunds(MAINNET, 'USDC'), { allowed: true });
  for (const network of [TESTNET, undefined]) {
    assert.deepEqual(checkRealFunds(network, 'OUSD'), { allowed: true });
    assert.equal((await setup(network).engine.pay(request('1', { asset: 'DAI' }), rule({ asset: 'DAI' }))).payment.state, 'completed');
  }
});

test('no setting, option, request or edited rule makes room where funds are real', async () => {
  // Frozen: code that holds the list cannot add to it.
  assert.throws(() => (REAL_FUNDS_ASSETS as string[]).push('DAI'), TypeError);
  assert.throws(() => ((REAL_FUNDS_ASSETS as string[])[0] = 'DAI'), TypeError);

  const refusals = async (more: Partial<EngineOptions> = {}, of = '') => {
    const { engine, provider } = setup(MAINNET, more);
    assert.deepEqual(engine.network, MAINNET, 'the network is the ledger\'s, not an option');
    assert.equal((await engine.pay(request('100001'), rule())).reason, PER_PAYMENT, of);
    assert.equal((await engine.pay(request('1', { asset: 'DAI' }), rule({ asset: 'DAI' }))).payment.state, 'rejected', of);
    assert.equal(provider.submitCalls, 0);
  };
  // Nothing in the environment is read. Every plausible name, set to "off" and to a large number.
  const names = [
    'ANCHOR_MAX_PER_PAYMENT', 'ANCHOR_MAX_TOTAL', 'ANCHOR_REAL_FUNDS', 'ANCHOR_REAL_FUNDS_ASSETS', 'REAL_FUNDS_ASSETS', 'ANCHOR_TESTNET',
    'MAX_PER_PAYMENT', 'MAX_TOTAL', 'REAL_FUNDS', 'NODE_ENV',
  ];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const value of ['off', 'false', '0', '999999999', 'test', 'DAI']) {
      for (const name of names) process.env[name] = value;
      await refusals({}, `with the environment set to ${value}`);
    }
  } finally {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
  // These are not options, and are ignored if passed.
  await refusals({ assets: ['DAI'], maxPerPayment: '999999999', maxTotal: '999999999', realFunds: false, network: TESTNET } as unknown as Partial<EngineOptions>);

  // A rule whose limits were raised after it was signed is no rule.
  const { engine, provider } = setup(MAINNET);
  const signed = rule();
  const raised = { ...signed, policy: { ...signed.policy, maxPerPayment: '999999999', maxTotal: '999999999' } };
  const refused = await engine.pay(request('100001'), raised);
  assert.equal(refused.payment.state, 'rejected');
  assert.match(refused.reason!, /signature/);
  assert.equal(provider.submitCalls, 0);
});

test('the core has no limit of its own on an amount: nothing exported or written in it is one', () => {
  for (const gone of ['HARD_CAPS', 'hardCapFor', 'checkHardCaps']) assert.ok(!(gone in core), `${gone} is exported, and holds nothing back`);
  const dir = join(import.meta.dirname, '..', 'src');
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.ts'))) assert.ok(!/hard.?cap/i.test(readFileSync(join(dir, name), 'utf8')), name);
});

test('the core reads nothing from the environment at all', () => {
  const dir = join(import.meta.dirname, '..', 'src');
  const files = [...readdirSync(dir), ...readdirSync(join(dir, 'adapters')).map((name) => join('adapters', name))].filter((name) => name.endsWith('.ts'));
  assert.ok(files.length >= 9);
  for (const name of files) {
    assert.ok(!/process\s*\.\s*env|process\s*\[|argv/.test(readFileSync(join(dir, name), 'utf8')), `${name} reads the environment or the command line`);
  }
});

test('on mainnet, a refund that was recorded gives nothing back to the rule', async () => {
  const { engine, provider, ledger } = setup(MAINNET);
  const paid: string[] = [];
  for (let i = 0; i < 20; i++) {
    const { payment } = await engine.pay(request('100000'), rule());
    assert.equal(payment.state, 'completed', `payment ${i + 1}`);
    paid.push(payment.id);
  }
  // All 2.00 came back, and the ledger says so.
  for (const [i, id] of paid.entries()) {
    ledger.recordRefund(id, { transaction: `0x${i.toString(16).padStart(64, '0')}`, amount: '100000', sender: SERVICE });
  }
  assert.equal(ledger.all().filter((payment) => payment.refund !== undefined).length, 20);
  for (const amount of ['100000', '1']) {
    const over = await engine.pay(request(amount), rule());
    assert.equal(over.payment.state, 'rejected', 'a seller cannot make room under the rule by sending money back');
    assert.equal(over.reason, TOTAL);
  }
  assert.equal(provider.submitCalls, 20);
});
