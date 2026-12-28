/**
 * What the payment server says is left of a rule where funds are real: one
 * rule id has one total over the ledgers of every network, so what another
 * network's ledger holds is taken off here too. And when that ledger cannot
 * be counted, no figure is said that could be too high.
 *
 * Real: the payment service, the engine, the x402 adapter and the ledgers,
 * in a temporary folder. Faked: the chain, a seller written by hand on
 * localhost, and the signer, which has no key and hands back bytes that are
 * nobody's signature. No network is touched and nothing real is paid.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Ledger, signPolicy, type Policy } from '@withanchor/core';
import { networkNamed, type X402Network } from '@withanchor/x402';
import { FakeChain } from '@withanchor/x402/testing';
import { ConfigError, countedOnOtherNetworks, heldElsewhere, ledgerNameFor, LedgerNotAsRecorded, loadRule, PaymentService, registerAtStart, spentUnder, type Alert, type Alerts } from '../src/index.ts';

const BASE = networkNamed('base-mainnet');
const POLYGON = networkNamed('polygon');
const SEPOLIA = networkNamed('base-sepolia');
const wallet = '0x1111111111111111111111111111111111111111' as const;
const seller = '0x2222222222222222222222222222222222222222' as const;
const developer = generateKeyPairSync('ed25519');

/** Asks 0.01 for anything, on the network the path names, and lets go of the connection when it is paid: the outcome is then not known. */
const shop = createServer((req, res) => {
  if (req.headers['payment-signature'] !== undefined || req.headers['x-payment'] !== undefined) return void req.socket.destroy();
  const network = networkNamed((req.url ?? '').split('/')[1]!);
  const offer = { scheme: 'exact', network: network.id, amount: '10000', asset: network.token.address, payTo: seller, maxTimeoutSeconds: 300, extra: { name: network.token.eip712Name, version: network.token.eip712Version } };
  res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [offer] })).toString('base64') }).end('{}');
});
let origin: string;
before(async () => {
  await new Promise<void>((resolve) => void shop.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
after(() => {
  shop.closeAllConnections();
  shop.close();
});

const RULE: Policy = {
  id: 'pol_agent',
  version: 1,
  agentId: 'agent',
  asset: 'USDC',
  maxPerPayment: '20000',
  maxTotal: '100000',
  allowedDestinations: [seller],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2100-01-01T00:00:00Z',
};

/** Put a finished payment into a ledger by hand. */
function recordPaid(ledger: Ledger, amount: string, policyId = RULE.id): void {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent', destination: seller, amount, asset: 'USDC' });
  ledger.transition(id, 'authorized', 'reported', { policyId, policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  ledger.transition(id, 'completed', 'reported', { providerRef: '0xearlier' });
}

/** A payment service on one network, with another network's ledger beside its own. */
function world(network: X402Network, countedElsewhere?: (home: string) => ReturnType<typeof countedOnOtherNetworks>) {
  const home = mkdtempSync(join(tmpdir(), 'rule-total-'));
  const other = new Ledger(join(home, ledgerNameFor(POLYGON)), POLYGON);
  const ledger = new Ledger(join(home, network.realFunds ? ledgerNameFor(network) : 'test.ledger.jsonl'), network);
  const sent: Alert[] = [];
  const logged: string[] = [];
  const alerts: Alerts = { send: (alert) => void sent.push(alert), deliver: async () => ({ delivered: true }), flush: async () => {}, destination: 'hooks.example.com' };
  const chain = new FakeChain();
  chain.balance = 5_000_000n;
  chain.now = Math.floor(Date.now() / 1000);
  const service = new PaymentService({
    signer: { address: wallet, signTypedData: async () => `0x${'11'.repeat(65)}` },
    chain,
    ledger,
    developerPublicKey: developer.publicKey,
    signedPolicy: signPolicy(RULE, developer.privateKey),
    network: network.id,
    asset: network.token.address,
    assetLabel: 'USDC',
    decimals: 6,
    httpTimeoutMs: 10_000,
    submitTimeoutMs: 20_000,
    recoverEveryMs: 0,
    responsesDir: join(home, 'responses'),
    log: (line) => logged.push(line),
    alerts,
    countedElsewhere: countedElsewhere?.(home) ?? countedOnOtherNetworks(network, home),
  });
  const pay = () => service.pay(`${origin}/${network.name}/report`, '0.01', { intentId: `purchase-${randomUUID()}` });
  const budget = () => sent.filter((alert) => alert.event === 'budget.threshold').map((alert) => alert.text);
  return { home, other, ledger, service, pay, budget, logged };
}

test('what is left of the rule takes off what another network with real funds has spent under its id', async () => {
  const w = world(BASE);
  recordPaid(w.ledger, '35000');
  recordPaid(w.other, '60000');
  recordPaid(w.other, '900000', 'pol_other'); // another rule's: not this one's to count
  const refused = await w.pay();
  assert.equal(refused.state, 'rejected');
  assert.equal(refused.reason, 'amount would exceed the total budget');
  assert.match(w.service.needsPerson(refused)!.sentence, /^The rule has 0\.005 USDC left of its total, too little for a payment of 0\.01 USDC, so a person has to sign a rule with a new total at a terminal/);

  // Nothing left at all is said as that, though this ledger alone would have room.
  recordPaid(w.other, '5000');
  assert.match(w.service.needsPerson(await w.pay())!.sentence, /^The rule's total is used up, /);
});

test('an alert for a share of the total counts the other networks too', async () => {
  const w = world(BASE);
  recordPaid(w.other, '45000');
  const paid = await w.pay();
  assert.equal(paid.state, 'unknown', JSON.stringify(paid));
  assert.deepEqual(w.budget(), ['spending under rule pol_agent has reached 50% of its total: 0.055 of 0.1 USDC, 0.045 left']);
});

test('when the other ledger can no longer be counted, no figure is said and no share is told', async () => {
  // Counted for the engine, and gone when the sentence is made: the narrowest moment there is.
  let reads = 0;
  const once = (home: string) => () => {
    reads += 1;
    if (reads > 1) throw new Error('the other ledger is gone');
    return countedOnOtherNetworks(BASE, home)();
  };
  const w = world(BASE, once);
  recordPaid(w.ledger, '35000');
  recordPaid(w.other, '60000');
  const refused = await w.pay();
  assert.equal(refused.reason, 'amount would exceed the total budget');
  const { sentence } = w.service.needsPerson(refused)!;
  assert.match(sentence, /^The rule has too little left of its total for a payment of 0\.01 USDC, so a person has to sign a rule with a new total at a terminal/);
  assert.doesNotMatch(sentence, /0\.065|0\.005/);
  assert.ok(w.logged.some((line) => line.includes('what is left of its total is not known') && line.includes('the other ledger is gone')), w.logged.join('\n'));

  reads = 0;
  const a = world(BASE, once);
  recordPaid(a.ledger, '45000');
  assert.equal((await a.pay()).state, 'unknown');
  assert.deepEqual(a.budget(), [], 'a share worked out from this ledger alone could be too low');
});

test('an amount that is no whole number is not counted as room: it is an error, and only for its own rule', () => {
  const w = world(BASE);
  recordPaid(w.ledger, '35000');
  recordPaid(w.other, '-90000');
  assert.throws(() => spentUnder(w.other.all(), RULE.id), /not a whole number of smallest units/);
  assert.equal(spentUnder(w.other.all(), 'pol_other'), 0n);
  assert.equal(spentUnder(w.ledger.all(), RULE.id), 35_000n);
});

test('on a test network nothing of another ledger is counted or asked for', async () => {
  const w = world(SEPOLIA, () => () => assert.fail('another ledger was asked for'));
  recordPaid(w.ledger, '95000');
  assert.match(w.service.needsPerson(await w.pay())!.sentence, /^The rule has 0\.005 USDC left of its total/);
});

test('what a command counts elsewhere: every other ledger as recorded, or an error and no figure', () => {
  const w = world(BASE);
  recordPaid(w.ledger, '35000');
  recordPaid(w.other, '60000');
  assert.deepEqual(heldElsewhere(BASE, w.ledger.path).map((payment) => payment.request.amount), ['60000']);
  assert.deepEqual(heldElsewhere(SEPOLIA, w.ledger.path), []);

  // Damaged: an error. Registered and gone, or cut short: an error too, and not an empty ledger.
  const path = w.other.path;
  const whole = readFileSync(path, 'utf8');
  registerAtStart(BASE, w.home);
  w.other.close();
  writeFileSync(path, `${whole}${'#'.repeat(40)}\n${'#'.repeat(40)}\n`);
  assert.throws(() => heldElsewhere(BASE, w.ledger.path));
  writeFileSync(path, whole.slice(0, whole.length / 2));
  assert.throws(() => heldElsewhere(BASE, w.ledger.path), LedgerNotAsRecorded);
  rmSync(path);
  assert.throws(() => heldElsewhere(BASE, w.ledger.path), LedgerNotAsRecorded);
});

test('a rule for a token that is not paid with real funds is not loaded where funds are real, and is on a test network', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rule-asset-'));
  const policyPath = join(dir, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(signPolicy({ ...RULE, asset: 'OUSD' }, developer.privateKey)));
  const ledger = new Ledger(join(dir, 'test.ledger.jsonl'));
  try {
    // A made-up network: every listed one with real funds pays in USDC.
    const load = (realFunds: boolean) => loadRule({ policyPath, publicKey: developer.publicKey, ledger, network: { id: 'test:real', name: 'made-up', realFunds, token: { label: 'OUSD' } } });
    assert.throws(() => load(true), (error) => error instanceof ConfigError && error.message === 'OUSD is not an asset Anchor pays in where funds are real, so nothing is paid in it on test:real');
    assert.equal(load(false).policy.asset, 'OUSD');
  } finally {
    ledger.close();
  }
});
