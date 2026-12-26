/**
 * The alert for a wallet that has fallen below its refill level.
 *
 * What these tests hold it to: one alert when the level is crossed, none for
 * the payments after it, and one again only after the wallet has been back
 * at or above the level; no balance read that a payment did not already
 * make; and a balance that could not be read is never taken for an empty
 * wallet.
 *
 * Real: the payment service, the engine, the ledger, the x402 adapter, the
 * official seller middleware on localhost and the separate signer. Faked:
 * the facilitator and the chain, whose one balance a test sets by hand. The
 * alerts are collected in a list. No network is touched.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy, type Policy } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, NETWORK, startSeller, USDC, type Seller } from '@withanchor/x402/testing';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { ConfigError, loadConfig, PaymentService, REFILL_PAYMENTS, refillLevel, signerLink, type Alert, type Alerts, type PaymentServiceOptions } from '../src/index.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let report: string;
const listeners: Listening[] = [];

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  report = `${shop.origin}/report`;
});

after(() => {
  shop.close();
  for (const listening of listeners) listening.close();
});

beforeEach(() => {
  facilitator.mode = 'ok';
  chain.balanceRead = 'ok';
  chain.balanceReads = 0;
  chain.now = Math.floor(Date.now() / 1000);
});

/** The rule of these tests: 0.02 USDC a payment, so the level when none is set is five of those, 0.1 USDC. */
const RULE: Policy = {
  id: 'pol_agent',
  version: 1,
  agentId: 'agent',
  asset: 'USDC',
  maxPerPayment: '20000',
  maxTotal: '10000000',
  allowedDestinations: [seller],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2100-01-01T00:00:00Z',
};

/** A payment service with a signer of its own, and every alert it sends in a list. */
async function world(over: Omit<Partial<PaymentServiceOptions>, 'alerts'> & { alerts?: Alerts | null } = {}) {
  const sent: Alert[] = [];
  const alerts: Alerts = { send: (alert) => void sent.push(alert), deliver: async () => ({ delivered: true }), flush: async () => {}, destination: 'hooks.example.com' };
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'mcp-low-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const running = await listen(new Signer({ address: buyer.address, signTypedData: (args) => buyer.signTypedData(args), pinned: developer.publicKey, realFunds: false, journal }), { port: 0 });
  listeners.push(running);
  const signedPolicy = signPolicy(RULE, developer.privateKey);
  const link = signerLink({ url: running.url, network: networkNamed('base-sepolia'), signedPolicy, publicKey: developer.publicKey });
  const { alerts: given, ...rest } = over;
  const service = new PaymentService({
    signer: link.signer,
    signerReady: link.ready,
    chain,
    ledger: new Ledger(join(mkdtempSync(join(tmpdir(), 'mcp-low-')), 'mcp.ledger.jsonl')),
    developerPublicKey: developer.publicKey,
    signedPolicy,
    network: NETWORK,
    asset: USDC,
    assetLabel: 'USDC',
    decimals: 6,
    httpTimeoutMs: 500,
    submitTimeoutMs: 1000,
    recoverEveryMs: 0,
    responsesDir: join(mkdtempSync(join(tmpdir(), 'mcp-low-kept-')), 'responses'),
    log: () => {},
    ...(given === null ? {} : { alerts: given ?? alerts }),
    ...rest,
  });
  /** Pay for the report once, as a purchase of its own, with the wallet holding `held` when the payment looks. */
  let purchase = 0;
  const pay = async (held: bigint) => {
    chain.balance = held;
    const answer = await service.pay(report, '0.01', { intentId: `purchase-${++purchase}` });
    // Paid is paid, whether or not the chain's confirmation was in before the answer.
    return answer.state === 'submitted' || answer.state === 'completed' ? 'paid' : answer.state;
  };
  const low = () => sent.filter((alert) => alert.event === 'wallet.low');
  return { service, sent, low, pay };
}

test('one alert when a payment takes the wallet below the level, and none for the payments after it', async () => {
  const w = await world();
  // 0.105 before, about 0.095 after a payment of 0.01: the level, 0.1, is crossed.
  assert.equal(await w.pay(105_000n), 'paid');
  assert.equal(w.low().length, 1);
  const [alert] = w.low();
  assert.equal(
    alert!.text,
    `the wallet ${buyer.address} holds about 0.095 USDC after a payment of 0.01 USDC, less than the 0.1 USDC it is to be refilled at. ` +
      'Payments go on until it holds less than a price. Where to send more, and what it holds now: npx @withanchor/cli wallet',
  );
  assert.deepEqual(alert!.details, { wallet: { address: buyer.address, holds: '0.095', holds_units: '95000', estimated: true, refill_below: '0.1', refill_below_units: '100000', asset: 'USDC' } });

  // Every payment after it finds the wallet below the level already. Nobody is told again.
  assert.equal(await w.pay(95_000n), 'paid');
  assert.equal(await w.pay(85_000n), 'paid');
  assert.equal(await w.pay(75_000n), 'paid');
  assert.equal(w.low().length, 1, 'one alert for the crossing, not one for each payment after it');
});

test('it is told again only after the wallet has been back at or above the level', async () => {
  const w = await world();
  assert.equal(await w.pay(105_000n), 'paid');
  assert.equal(await w.pay(95_000n), 'paid');
  assert.equal(w.low().length, 1);

  // Refilled. A payment that leaves it above the level tells nobody.
  assert.equal(await w.pay(5_000_000n), 'paid');
  assert.equal(w.low().length, 1);

  // Holding exactly the level is not below it; the payment that then takes it under is the second crossing.
  assert.equal(await w.pay(100_000n), 'paid');
  assert.equal(w.low().length, 2);
  assert.match(w.low()[1]!.text, /holds about 0\.09 USDC after a payment of 0\.01 USDC/);
  assert.equal(await w.pay(90_000n), 'paid');
  assert.equal(w.low().length, 2);
});

test('money that left another way is seen at the next payment, and said as read, not as worked out', async () => {
  const w = await world();
  assert.equal(await w.pay(5_000_000n), 'paid');
  assert.equal(w.low().length, 0);
  // Something else took the wallet down to 0.06 since: the balance this payment reads is below the level.
  assert.equal(await w.pay(60_000n), 'paid');
  assert.equal(w.low().length, 1);
  assert.match(w.low()[0]!.text, new RegExp(`^the wallet ${buyer.address} holds 0\\.06 USDC, less than the 0\\.1 USDC it is to be refilled at\\.`));
  assert.equal((w.low()[0]!.details!.wallet as { estimated: boolean }).estimated, false);
});

test('a service that starts with the wallet already below the level tells nobody: a program that runs once for each payment does not repeat it', async () => {
  const w = await world();
  assert.equal(await w.pay(40_000n), 'paid');
  assert.equal(await w.pay(30_000n), 'paid');
  assert.equal(w.low().length, 0);
  // And one that starts above it and crosses in its first payment does.
  const fresh = await world();
  assert.equal(await fresh.pay(100_000n), 'paid');
  assert.equal(fresh.low().length, 1);
});

test('the level when none is set is five payments at the most the rule allows for one; a set level is used in its place', async () => {
  assert.equal(REFILL_PAYMENTS, 5n);
  assert.equal(refillLevel(RULE), 100_000n);
  assert.equal(refillLevel(RULE, '2500000'), 2_500_000n);
  assert.equal(refillLevel(undefined), undefined);
  assert.equal(refillLevel(undefined, '7'), 7n);

  // 1 USDC, set: 1.005 before and about 0.995 after is the crossing. The rule's own 0.1 is not.
  const w = await world({ refillBelow: '1000000' });
  assert.equal(await w.pay(1_005_000n), 'paid');
  assert.equal(w.low().length, 1);
  assert.match(w.low()[0]!.text, /holds about 0\.995 USDC after a payment of 0\.01 USDC, less than the 1 USDC it is to be refilled at/);

  // A level of nothing asks for no refill, ever.
  const never = await world({ refillBelow: '0' });
  assert.equal(await never.pay(15_000n), 'paid');
  assert.equal(await never.pay(10_000n), 'paid');
  assert.equal(never.low().length, 0);
});

test('nothing is read from the chain that a payment did not already read', async () => {
  const w = await world();
  const quiet = await world({ alerts: null });
  chain.balanceReads = 0;
  for (const held of [105_000n, 95_000n, 5_000_000n]) assert.equal(await w.pay(held), 'paid');
  const withAlerts = chain.balanceReads;
  chain.balanceReads = 0;
  for (const held of [105_000n, 95_000n, 5_000_000n]) assert.equal(await quiet.pay(held), 'paid');
  assert.equal(withAlerts, chain.balanceReads, 'the alert added a read of the balance');
  assert.equal(withAlerts, 3, 'one look at the balance for each payment, as before');
  assert.deepEqual(quiet.sent, []);
});

test('a balance that could not be read is not an empty wallet: the payment goes on and nobody is told', async () => {
  const w = await world();
  assert.equal(await w.pay(5_000_000n), 'paid');
  chain.balanceRead = 'fails';
  assert.equal(await w.pay(0n), 'paid');
  chain.balanceRead = 'hangs';
  assert.equal(await w.pay(0n), 'paid');
  assert.equal(w.low().length, 0);
  // What it last knew was above the level, so the next balance that is read below it is the crossing.
  chain.balanceRead = 'ok';
  assert.equal(await w.pay(50_000n), 'paid');
  assert.equal(w.low().length, 1);
});

test('a payment that moved nothing takes nothing off what the wallet holds; one whose money may have moved does', async () => {
  const w = await world();
  assert.equal(await w.pay(5_000_000n), 'paid');
  // A wallet that cannot cover the price is refused before anything is signed. It holds what was read, not that less a price.
  assert.equal(await w.pay(5_000n), 'failed');
  assert.equal(w.low().length, 1);
  assert.match(w.low()[0]!.text, /holds 0\.005 USDC, less than the 0\.1 USDC/);

  // The seller's side stops answering after the payment was handed over: the money may have moved, so it is counted as gone.
  const open = await world();
  facilitator.mode = 'refuse';
  assert.equal(await open.pay(105_000n), 'unknown');
  assert.equal(open.low().length, 1);
  assert.match(open.low()[0]!.text, /holds about 0\.095 USDC after a payment of 0\.01 USDC/);
});

test('an alert that cannot be sent stops no payment', async () => {
  const broken: Alerts = {
    send: () => {
      throw new Error('the webhook is on fire');
    },
    deliver: async () => ({ delivered: false }),
    flush: async () => {},
    destination: 'hooks.example.com',
  };
  const w = await world({ alerts: broken });
  assert.equal(await w.pay(105_000n), 'paid');
});

test('the settings take a level in whole tokens, and refuse one that is not an amount', () => {
  const settings = { ANCHOR_NETWORK: 'base-sepolia', POLICY_FILE: 'policy.signed.json', POLICY_PUBLIC_KEY_FILE: 'policy.pub.pem' };
  assert.equal(loadConfig(settings).refillBelow, undefined);
  assert.equal(loadConfig({ ...settings, ANCHOR_REFILL_BELOW: '' }).refillBelow, undefined);
  assert.equal(loadConfig({ ...settings, ANCHOR_REFILL_BELOW: '0.25' }).refillBelow, '250000');
  assert.equal(loadConfig({ ...settings, ANCHOR_REFILL_BELOW: '0' }).refillBelow, '0');
  assert.equal(loadConfig({ ...settings, ANCHOR_NETWORK: 'tempo-moderato', ANCHOR_REFILL_BELOW: '3' }).refillBelow, '3000000');
  for (const wrong of ['five', '-1', '0.0000001', '1e3', '$5']) {
    assert.throws(
      () => loadConfig({ ...settings, ANCHOR_REFILL_BELOW: wrong }),
      (error: Error) => error instanceof ConfigError && /^ANCHOR_REFILL_BELOW must be an amount in whole USDC, such as 0\.05: /.test(error.message),
      wrong,
    );
  }
});

test('both programs that pay hand the level in the settings to the payment service', () => {
  // The payment server and the fetch wrapper each build the service themselves. The wrapper's hand-over is run by the
  // command-line tests; the server's is one line, and this holds it there.
  const read = (...path: string[]) => readFileSync(join(import.meta.dirname, '..', '..', ...path), 'utf8');
  assert.match(read('mcp', 'src', 'serve.ts'), /refillBelow: config\.refillBelow/);
  assert.match(read('fetch', 'src', 'index.ts'), /refillBelow: config\.refillBelow/);
});
