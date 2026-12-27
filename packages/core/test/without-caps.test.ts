/**
 * What holds where funds are real when the hard caps are not there.
 *
 * The caps refuse first, so a payment that a guard behind them should refuse
 * never reaches it in the other tests. This file loads the core with the
 * caps' numbers made too large to matter and with more assets on their list,
 * for this process only. What still refuses is the signed policy, its one
 * total over every ledger, and the list of assets paid where funds are real.
 *
 * The networks are made up and the provider is the mock.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { EngineOptions, Network, Payment, PaymentRequest, Policy } from '../src/index.ts';

let changed = 0;
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!/\/core\/(?:src|dist\/src)\/caps\.[jt]s$/.test(url)) return loaded;
    const text = String(typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source as Uint8Array));
    const entry = "USDC: Object.freeze({ decimals: 6, maxPerPayment: '100000', maxTotal: '2000000' })";
    assert.equal(text.split(entry).length, 2, 'the caps are written as this test expects');
    changed += 1;
    const wide = (asset: string) => `${asset}: Object.freeze({ decimals: 6, maxPerPayment: '${'9'.repeat(40)}', maxTotal: '${'9'.repeat(40)}' })`;
    return { ...loaded, source: text.replace(entry, ['USDC', 'OUSD', 'DAI'].map(wide).join(', ')) };
  },
});
const { checkRealFunds, Engine, Ledger, MockProvider, REAL_FUNDS_ASSETS, signPolicy } = await import('../src/index.ts');

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };
const OTHER_MAINNET: Network = { id: 'test:real-too', realFunds: true };
const SERVICE = '0xServiceWallet';
const developer = generateKeyPairSync('ed25519');
const newPath = () => join(mkdtempSync(join(tmpdir(), 'without-caps-')), 'test.ledger.jsonl');

/** 3.00 a payment and 5.00 in all: far above the caps, so only the rule can refuse. */
const rule = (over: Partial<Policy> = {}) =>
  signPolicy(
    { id: 'pol_one', version: 1, agentId: 'agent_1', asset: 'USDC', maxPerPayment: '3000000', maxTotal: '5000000', allowedDestinations: [SERVICE], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z', ...over },
    developer.privateKey,
  );
const request = (amount: string, over: Partial<PaymentRequest> = {}): PaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: SERVICE, amount, asset: 'USDC', ...over });

function setup(network: Network, more: Partial<EngineOptions> = {}) {
  const ledger = new Ledger(newPath(), network);
  const provider = new MockProvider();
  return { ledger, provider, engine: new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 5000, ...more }) };
}

test('without the caps, the rule is paid up to its own limits and not a unit above', async () => {
  const { engine, provider } = setup(MAINNET);
  assert.equal(changed, 1, 'the caps are out of the way in this process');
  assert.equal((await engine.pay(request('3000001'), rule())).reason, 'amount is above the per-payment limit');
  assert.equal((await engine.pay(request('3000000'), rule())).payment.state, 'completed');
  assert.equal((await engine.pay(request('2000001'), rule())).reason, 'amount would exceed the total budget');
  assert.equal((await engine.pay(request('2000000'), rule())).payment.state, 'completed');
  assert.equal((await engine.pay(request('1'), rule())).reason, 'amount would exceed the total budget');
  assert.equal(provider.submitCalls, 2);
});

test('without the caps, one rule has one total over two ledgers, and two rules have two', async () => {
  const there = setup(OTHER_MAINNET);
  const here = setup(MAINNET, { countedElsewhere: () => there.ledger.all() });
  assert.equal((await there.engine.pay(request('3000000'), rule())).payment.state, 'completed');
  assert.equal((await here.engine.pay(request('2000001'), rule())).reason, 'amount would exceed the total budget');
  // A later version of the same rule goes on from the same count.
  assert.equal((await here.engine.pay(request('2000001'), rule({ version: 2 }))).reason, 'amount would exceed the total budget');
  assert.equal((await here.engine.pay(request('2000000'), rule({ version: 2 }))).payment.state, 'completed');
  // Nothing counts the sum of two rules: each has the total it was signed with.
  assert.equal((await here.engine.pay(request('3000000'), rule({ id: 'pol_two' }))).payment.state, 'completed');
});

test('without the caps, an asset that is not on the list is refused where funds are real, and only there', async () => {
  assert.deepEqual(REAL_FUNDS_ASSETS, ['USDC']);
  assert.throws(() => (REAL_FUNDS_ASSETS as string[]).push('DAI'), TypeError);
  for (const asset of ['OUSD', 'DAI']) {
    const { engine, provider } = setup(MAINNET);
    const refused = await engine.pay(request('1', { asset }), rule({ asset }));
    assert.equal(refused.payment.state, 'rejected');
    assert.equal(refused.reason, `${asset} is not an asset Anchor pays in where funds are real, so nothing is paid in it on test:real`);
    assert.equal(provider.submitCalls, 0);
    assert.equal((await setup(TESTNET).engine.pay(request('1', { asset }), rule({ asset }))).payment.state, 'completed');
  }
  for (const asset of ['usdc', 'USDC ', '', 'toString', '__proto__', 'constructor']) assert.equal(checkRealFunds(MAINNET, asset).allowed, false, JSON.stringify(asset));
  assert.deepEqual(checkRealFunds(MAINNET, 'USDC'), { allowed: true });
  for (const network of [TESTNET, undefined]) assert.deepEqual(checkRealFunds(network, 'OUSD'), { allowed: true });
});

test('without the caps, a ledger that cannot be counted still stops every payment', async () => {
  const good = setup(OTHER_MAINNET);
  await good.engine.pay(request('1'), rule());
  const [paid] = good.ledger.all();
  const withAmount = (amount: unknown) => [{ ...paid!, request: { ...paid!.request, amount: amount as string } }];
  const broken: Array<() => readonly Payment[]> = [
    () => { throw new Error('the ledger is gone'); },
    () => undefined as unknown as Payment[],
    () => [null as unknown as Payment],
    ...['-5000000', '', '0x1', '1.5', '1e3', 5, null].map((amount) => () => withAmount(amount)),
  ];
  for (const [i, countedElsewhere] of broken.entries()) {
    const { engine, provider, ledger } = setup(MAINNET, { countedElsewhere });
    const refused = await engine.pay(request('1'), rule());
    assert.equal(refused.payment.state, 'rejected', `case ${i}`);
    assert.match(refused.reason!, /could not be (counted|checked), so nothing is paid on test:real: |could not be counted.*: a payment/, `case ${i}`);
    assert.equal(provider.submitCalls, 0);
    assert.ok(!ledger.all().some((payment) => payment.history.some((event) => event.to === 'authorized')), `case ${i}: nothing was authorised`);
  }
});
