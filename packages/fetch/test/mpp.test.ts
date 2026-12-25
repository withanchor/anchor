/**
 * The fetch wrapper on a Tempo network: the same call, paid over MPP.
 *
 * Real in these tests: the wrapper, the payment service, the engine, the
 * ledger, the MPP adapter and the separate signer, which holds the test
 * wallet and checks the rule.
 *
 * Faked: the seller and the chain (the MPP package's test fakes). No network
 * is touched, and nothing here says how Tempo or a real seller behaves.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy, type Policy } from '@withanchor/core';
import { signingHash, type TempoTransfer } from '@withanchor/mpp';
import { FakeTempo, MODERATO, startMppSeller, type MppSeller } from '@withanchor/mpp/testing';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { ConfigError, openAnchor, PaymentError, type Anchor } from '../src/index.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeTempo;
let shop: MppSeller;
const signed: TempoTransfer[] = [];
const listeners: Listening[] = [];
const opened: Anchor[] = [];

before(async () => {
  chain = await new FakeTempo().start();
  shop = await startMppSeller(chain, [
    { path: '/report', amount: '10000', recipient: seller, body: { report: 'the answer is 42' } },
    { path: '/pays-a-stranger', amount: '10000', recipient: stranger, body: {} },
    { path: '/ask', method: 'POST', amount: '10000', recipient: seller, body: { answered: true } },
    { path: '/buyer-pays-fee', amount: '10000', recipient: seller, body: { report: 'the answer is 42' }, feePayer: false },
  ]);
});

after(async () => {
  for (const anchor of opened) await anchor.close();
  for (const listening of listeners) listening.close();
  shop.close();
  chain.close();
});

beforeEach(() => {
  shop.mode = 'ok';
  chain.now = Math.floor(Date.now() / 1000);
  chain.included.length = 0;
  signed.length = 0;
});

async function world(rule: Partial<Policy> = {}, settings: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fetch-mpp-'));
  mkdirSync(join(dir, '.anchor'));
  const policy: Policy = {
    id: 'pol_script',
    version: 1,
    agentId: 'script',
    asset: 'OUSD',
    maxPerPayment: '20000', // 0.02
    maxTotal: '1000000',
    allowedDestinations: [seller],
    notBefore: '2026-01-01T00:00:00Z',
    expiresAt: '2100-01-01T00:00:00Z',
    ...rule,
  };
  writeFileSync(join(dir, '.anchor', 'policy.json'), JSON.stringify(signPolicy(policy, developer.privateKey)));
  writeFileSync(join(dir, '.anchor', 'public-key.pem'), developer.publicKey.export({ type: 'spki', format: 'pem' }));
  const ledgerPath = join(dir, 'anchor.ledger.jsonl');
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'fetch-mpp-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = await listen(
    new Signer({
      address: buyer.address,
      signTypedData: () => assert.fail('an x402 authorisation was asked for'),
      signTempoTransfer: (transfer) => {
        signed.push(transfer);
        return buyer.sign({ hash: signingHash(transfer) });
      },
      pinned: developer.publicKey,
      realFunds: false,
      journal,
    }),
    { port: 0 },
  );
  listeners.push(signer);
  const env = {
    ANCHOR_NETWORK: 'tempo-moderato',
    POLICY_FILE: join(dir, '.anchor', 'policy.json'),
    POLICY_PUBLIC_KEY_FILE: join(dir, '.anchor', 'public-key.pem'),
    LEDGER_PATH: ledgerPath,
    ANCHOR_SIGNER_URL: signer.url,
    // The fake chain's own endpoint: on Tempo the wrapper reads the chain as the payment server does.
    RPC_URL: chain.url,
    ...settings,
  };
  const open = async () => {
    const anchor = await openAnchor({ env, httpTimeoutMs: 2000, submitTimeoutMs: 1500 });
    opened.push(anchor);
    return anchor;
  };
  return { env, ledgerPath, open, payments: () => Ledger.read(ledgerPath, MODERATO) };
}

test('a URL that charges over MPP is paid for once, and what it bought comes back as a response', async () => {
  const w = await world();
  const anchor = await w.open();
  const response = await anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.02', intentId: 'order-1' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { report: 'the answer is 42' });
  assert.equal(response.payment!.asset, 'OUSD');
  assert.equal(response.payment!.price, '0.01');
  assert.equal(response.payment!.payTo, seller);
  assert.equal(signed.length, 1);
  assert.equal(chain.included.length, 1);
  assert.equal(chain.included[0]!.receiver, seller.toLowerCase());

  // The same purchase again: what was bought, from disk, and nothing paid.
  const again = await anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.02', intentId: 'order-1' });
  assert.deepEqual(await again.json(), { report: 'the answer is 42' });
  assert.equal(signed.length, 1);
  assert.equal(chain.included.length, 1);

  // Closing looks at the chain once more: the seller's word becomes the chain's.
  await anchor.close();
  assert.equal(anchor.state(response.payment!.reference), 'completed');
  assert.equal(w.payments()[0]!.provider, 'mpp');
  assert.equal(w.payments()[0]!.verifiedRef, chain.included[0]!.hash);
});

test('a POST is paid for with its body', async () => {
  const anchor = await (await world()).open();
  const response = await anchor.fetch(`${shop.origin}/ask`, { maxAmount: '0.02', method: 'POST', body: JSON.stringify({ query: 'weather' }) });
  assert.deepEqual(await response.json(), { answered: true });
  assert.equal(shop.lastBody!.toString('utf8'), '{"query":"weather"}');
  assert.equal(chain.included.length, 1);
});

test('a seller that does not pay the fee: the maximum is for the price and the most the fee can cost, and that is what is recorded', async () => {
  const w = await world();
  const anchor = await w.open();
  const url = `${shop.origin}/buyer-pays-fee`;
  // 0.01 covers the seller's price and not the fee the wallet would pay with it.
  await assert.rejects(anchor.fetch(url, { maxAmount: '0.01' }), (error: unknown) => {
    assert.ok(error instanceof PaymentError);
    assert.equal(error.state, 'rejected');
    assert.equal(error.paid, false);
    assert.match(error.message, /0\.010576 OUSD/);
    return true;
  });
  assert.equal(signed.length, 0);

  const response = await anchor.fetch(url, { maxAmount: '0.010576' });
  assert.deepEqual(await response.json(), { report: 'the answer is 42' });
  assert.equal(response.payment!.price, '0.010576');
  assert.equal(signed.length, 1);
  assert.equal(signed[0]!.form, 'self-paid');
  assert.equal(chain.included[0]!.transfer.value, 10000n);
  assert.equal(chain.included[0]!.feePayer, undefined);
  await anchor.close();
  assert.equal(w.payments().at(-1)!.state, 'completed');
  assert.equal(w.payments().at(-1)!.request.amount, '10576');
});

test('the rule refuses a recipient it does not name: nothing is signed, and the error says nothing was paid', async () => {
  const anchor = await (await world()).open();
  await assert.rejects(anchor.fetch(`${shop.origin}/pays-a-stranger`, { maxAmount: '1' }), (error: unknown) => {
    assert.ok(error instanceof PaymentError);
    assert.equal(error.state, 'rejected');
    assert.equal(error.paid, false);
    return true;
  });
  assert.equal(signed.length, 0);
  assert.equal(chain.included.length, 0);
});

test('an answer lost after the seller broadcast: the error says it may have been paid, and the same purchase is not paid twice', async () => {
  const w = await world();
  const anchor = await w.open();
  shop.mode = 'drop_after_broadcast';
  let reference = '';
  await assert.rejects(anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.02', intentId: 'order-1' }), (error: unknown) => {
    assert.ok(error instanceof PaymentError);
    assert.equal(error.paid, true);
    reference = error.reference!;
    return true;
  });
  shop.mode = 'ok';
  await assert.rejects(anchor.fetch(`${shop.origin}/report`, { maxAmount: '0.02', intentId: 'order-1' }), PaymentError);
  assert.equal(signed.length, 1);
  assert.equal(chain.included.length, 1);
  await anchor.close();
  assert.equal(anchor.state(reference), 'completed');
});

test('a rule for another asset does not open the wrapper on Tempo', async () => {
  const w = await world({ asset: 'USDC' });
  await assert.rejects(w.open(), (error: unknown) => error instanceof ConfigError && /the rule is for the asset USDC, but tempo-moderato is paid in OUSD/.test(error.message));
});
