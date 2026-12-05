/**
 * A ledger is bound to one network. These tests use made-up networks: the
 * core knows a network only as an identifier and a "real funds" flag.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Engine, Ledger, LedgerNetworkMismatch, MockProvider, signPolicy, type Network, type PaymentRequest } from '../src/index.ts';

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const OTHER_TESTNET: Network = { id: 'test:another', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };

const developer = generateKeyPairSync('ed25519');
const newPath = () => join(mkdtempSync(join(tmpdir(), 'network-')), 'test.ledger.jsonl');
const lines = (path: string) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: '0xServiceWallet',
  amount: '10000',
  asset: 'USDC',
  ...over,
});

const rule = () =>
  signPolicy(
    {
      id: 'pol_network',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '1000000',
      allowedDestinations: ['0xServiceWallet'],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

const engineOn = (ledger: Ledger, provider = new MockProvider()) =>
  new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30 });

/** A ledger as every ledger was before bindings existed: payments, and no word about a network. */
function legacyLedger(): { path: string; open: string } {
  const path = newPath();
  const ledger = new Ledger(path);
  const paid = randomUUID();
  ledger.create(paid, request());
  ledger.transition(paid, 'authorized', 'reported', { policyId: 'pol_network', policyVersion: 1 });
  ledger.transition(paid, 'submitting', 'reported', { provider: 'mock' });
  ledger.transition(paid, 'completed', 'reported', { providerRef: 'mock_done' });
  const open = randomUUID();
  ledger.create(open, request());
  ledger.transition(open, 'authorized', 'reported', { policyId: 'pol_network', policyVersion: 1 });
  ledger.transition(open, 'submitting', 'reported', { provider: 'mock' });
  ledger.close();
  return { path, open };
}

test('a new ledger opened with a network is bound to it, on disk, before any payment', () => {
  const path = newPath();
  const ledger = new Ledger(path, TESTNET);
  assert.deepEqual(ledger.network, TESTNET);
  ledger.close();

  const written = lines(path);
  assert.equal(written.length, 1);
  assert.deepEqual(written[0].ledger, { network: 'test:practice' });
  assert.equal(written[0].seq, 1);
  assert.equal('paymentId' in written[0], false, 'the binding names no payment');
});

test('a bound ledger opens again on its own network, and its payments are all there', async () => {
  const path = newPath();
  const first = new Ledger(path, TESTNET);
  const { payment } = await engineOn(first).pay(request(), rule());
  assert.equal(payment.state, 'completed');
  first.close();

  const again = new Ledger(path, TESTNET);
  assert.equal(again.all().length, 1);
  assert.equal(again.all()[0].state, 'completed');
  again.close();
  assert.equal(lines(path).filter((line) => 'ledger' in line).length, 1, 'it is bound once, not on every open');
});

test('a ledger created on one network refuses to open on the other', () => {
  for (const [made, other] of [
    [TESTNET, MAINNET],
    [MAINNET, TESTNET],
    [TESTNET, OTHER_TESTNET],
  ] as const) {
    const path = newPath();
    new Ledger(path, made).close();
    const before = readFileSync(path, 'utf8');
    assert.throws(() => new Ledger(path, other), LedgerNetworkMismatch, `${made.id} opened as ${other.id}`);
    assert.throws(() => new Ledger(path, other), new RegExp(`belongs to the network ${made.id}`));
    assert.equal(readFileSync(path, 'utf8'), before, 'the refusal wrote nothing');
  }
});

test('a bound ledger cannot be opened without saying which network', () => {
  // Otherwise the binding, and everything that hangs on it, could be dodged by leaving the network out.
  const path = newPath();
  new Ledger(path, MAINNET).close();
  assert.throws(() => new Ledger(path), LedgerNetworkMismatch);
  assert.throws(() => new Ledger(path), /must be opened with that network/);
});

test('a ledger opened without a network stays unbound, and nothing is written for it', () => {
  const path = newPath();
  const ledger = new Ledger(path);
  assert.equal(ledger.network, undefined);
  ledger.close();
  assert.equal(readFileSync(path, 'utf8'), '');

  const legacy = legacyLedger();
  const before = readFileSync(legacy.path, 'utf8');
  const reopened = new Ledger(legacy.path);
  assert.equal(reopened.all().length, 2);
  reopened.close();
  assert.equal(readFileSync(legacy.path, 'utf8'), before);
});

test('an unbound ledger from before bindings opens on a test network, is bound to it, and still recovers', async () => {
  const legacy = legacyLedger();
  const before = lines(legacy.path).length;

  const ledger = new Ledger(legacy.path, TESTNET);
  assert.deepEqual(ledger.network, TESTNET);
  assert.equal(ledger.all().length, 2, 'every payment it held is still there');
  assert.equal(ledger.get(legacy.open)!.state, 'submitting');

  // Recovery of the payment a dead process left open works exactly as before.
  const provider = new MockProvider();
  provider.executions.set(legacy.open, 1); // the provider did execute it
  await engineOn(ledger, provider).recover();
  assert.equal(ledger.get(legacy.open)!.state, 'completed');
  assert.equal(provider.submitCalls, 0, 'recovery sent nothing');
  ledger.close();

  const after = lines(legacy.path);
  assert.deepEqual(after[before].ledger, { network: 'test:practice' }, 'the binding was appended after the old lines');
  assert.equal(after[before].seq, (after[before - 1].seq as number) + 1);

  // From now on it is that network's ledger and no other's.
  assert.throws(() => new Ledger(legacy.path, OTHER_TESTNET), LedgerNetworkMismatch);
  assert.throws(() => new Ledger(legacy.path, MAINNET), LedgerNetworkMismatch);
  assert.throws(() => new Ledger(legacy.path), LedgerNetworkMismatch);
  new Ledger(legacy.path, TESTNET).close();
});

test('an unbound ledger that holds payments never opens on a network with real funds', () => {
  const legacy = legacyLedger();
  const before = readFileSync(legacy.path, 'utf8');
  assert.throws(() => new Ledger(legacy.path, MAINNET), LedgerNetworkMismatch);
  assert.throws(() => new Ledger(legacy.path, MAINNET), /does not say which network/);
  assert.equal(readFileSync(legacy.path, 'utf8'), before, 'the refusal wrote nothing, so it was not adopted by mistake');
});

test('a file that does not exist yet is not created by a refused open', () => {
  const path = newPath();
  assert.throws(() => new Ledger(path, { id: 'has a space', realFunds: false }), /network id/);
  assert.throws(() => new Ledger(path, { id: 'test:x', realFunds: 'yes' } as unknown as Network), /realFunds/);
  assert.equal(existsSync(path), false);
});

test('a file that names two networks is refused whichever one is asked for', () => {
  const path = newPath();
  new Ledger(path, TESTNET).close();
  appendFileSync(path, JSON.stringify({ seq: 2, at: new Date().toISOString(), ledger: { network: MAINNET.id } }) + '\n');
  assert.throws(() => new Ledger(path, TESTNET), /bound to two networks/);
  assert.throws(() => new Ledger(path, MAINNET), /bound to two networks/);

  const nameless = newPath();
  writeFileSync(nameless, JSON.stringify({ seq: 1, at: new Date().toISOString(), ledger: {} }) + '\n');
  assert.throws(() => new Ledger(nameless, TESTNET), /names no network/);
});

test('sequence numbers carry on across the binding line', async () => {
  const path = newPath();
  const ledger = new Ledger(path, TESTNET);
  await engineOn(ledger).pay(request(), rule());
  ledger.close();
  const seqs = lines(path).map((line) => line.seq);
  assert.deepEqual(seqs, seqs.map((_, index) => index + 1));
});

test('the engine works on the network its ledger is bound to', () => {
  const ledger = new Ledger(newPath(), MAINNET);
  assert.deepEqual(engineOn(ledger).network, MAINNET);
  assert.equal(engineOn(new Ledger(newPath())).network, undefined);
});

test('a provider that states its network must agree with the ledger, and real funds need a bound ledger', () => {
  const on = (network: Network) => Object.assign(new MockProvider(), { network });

  // Same network: fine.
  assert.deepEqual(engineOn(new Ledger(newPath(), MAINNET), on(MAINNET)).network, MAINNET);
  assert.deepEqual(engineOn(new Ledger(newPath(), TESTNET), on(TESTNET)).network, TESTNET);

  // A ledger of another network.
  assert.throws(() => engineOn(new Ledger(newPath(), TESTNET), on(MAINNET)), /the ledger belongs to test:practice/);
  assert.throws(() => engineOn(new Ledger(newPath(), MAINNET), on(TESTNET)), /the ledger belongs to test:real/);
  // The same name with a different idea of whether the money is real.
  assert.throws(() => engineOn(new Ledger(newPath(), { id: 'test:real', realFunds: false }), on(MAINNET)), /the ledger belongs to/);

  // No binding at all: tolerated for test money, refused for real money.
  assert.deepEqual(engineOn(new Ledger(newPath()), on(TESTNET)).network, TESTNET);
  assert.throws(() => engineOn(new Ledger(newPath()), on(MAINNET)), /funds are real: its ledger must be opened with that network/);
});
