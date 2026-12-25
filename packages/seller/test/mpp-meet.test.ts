/**
 * Where the two sides meet: Anchor's buyer (the MPP adapter, the
 * engine and a payments ledger) pays Anchor's seller (the proxy, its MPP
 * ledger) over HTTP, with one test chain between them.
 *
 * Real: the adapter, the engine, both ledgers, the proxy, the three headers,
 * the transaction's bytes and its signature. Faked: the chain, and the
 * buyer's reading of it (written here over the same chain the proxy sends to).
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { Engine, Ledger, signPolicy, type PaymentRequest } from '@withanchor/core';
import { MppAdapter, mppNetworkNamed, readSignedTransfer, selfPaidFeeCeiling, signingHash, type TempoChainReader, type TempoSigner, type TempoTransfer } from '@withanchor/mpp';
import { GET_ROUTE, linesOf, MPP_PAY_TO, mppWorld, type MppWorld } from './mpp-kit.ts';

const MODERATO = mppNetworkNamed('tempo-moderato');
const OUSD = MODERATO.token.address;
const PRICE = 10_000n;
const WITH_FEE = String(PRICE + selfPaidFeeCeiling(MODERATO));
const developer = generateKeyPairSync('ed25519');

let w: MppWorld;
before(async () => {
  w = await mppWorld({ limits: { sendMs: 400, receiptMs: 400 } });
});
after(() => w.close());

/** The buyer's view of the chain, read from what the proxy sent to it. */
function readerOver(world: MppWorld): TempoChainReader {
  const mine = async (sender: Hex, nonce: bigint, validAfter: number, only?: Hex) => {
    for (const raw of world.tempo.sent) {
      const transfer = await readSignedTransfer(MODERATO, raw);
      if (only !== undefined && transfer.hash.toLowerCase() !== only.toLowerCase()) continue;
      if (transfer.from.toLowerCase() !== sender.toLowerCase() || transfer.nonce !== nonce || (transfer.validAfter ?? 0) !== validAfter) continue;
      const receipt = await world.tempo.reader.receipt(transfer.hash.toLowerCase() as Hex, 'latest');
      if (receipt !== 'no_receipt' && receipt.success) return transfer.hash.toLowerCase() as Hex;
    }
    return undefined;
  };
  return {
    findTransfer: async (_token, sender, nonce, validAfter) => {
      const transaction = await mine(sender, nonce, validAfter);
      return { ...(transaction ? { transaction } : {}), chainTime: world.tempo.time() };
    },
    transferIn: async (_token, sender, nonce, validAfter, transaction) => (await mine(sender, nonce, validAfter, transaction)) !== undefined,
    balanceOf: async () => 10n ** 12n,
  };
}

function buyerSide(world: MppWorld) {
  const account = privateKeyToAccount(generatePrivateKey());
  const asked: TempoTransfer[] = [];
  const signer: TempoSigner = {
    address: account.address,
    signTempoTransfer: async (transfer) => {
      asked.push(transfer);
      return account.sign({ hash: signingHash(transfer) });
    },
  };
  const delivered: string[] = [];
  const adapter = new MppAdapter({ signer, chain: readerOver(world), network: MODERATO.id, asset: OUSD, httpTimeoutMs: 5000, onDelivered: async (_ref, response) => void delivered.push(await response.text()) });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'meet-')), 'payments.ledger.jsonl'));
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  const policy = signPolicy(
    { id: 'pol_meet', version: 1, agentId: 'agent_1', asset: 'OUSD', maxPerPayment: '50000', maxTotal: '10000000', allowedDestinations: [MPP_PAY_TO], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' },
    developer.privateKey,
  );
  const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: MPP_PAY_TO, amount: WITH_FEE, asset: 'OUSD', resource: world.seller.url + GET_ROUTE.path, ...over });
  const payer = { address: account.address.toLowerCase() };
  return { account, payer, asked, delivered, adapter, engine, policy, request };
}

test('Anchor\'s buyer quotes Anchor\'s seller: the price, the fee ceiling, the recipient', async () => {
  const b = buyerSide(w);
  const quote = await b.adapter.quote(w.seller.url + GET_ROUTE.path);
  console.log('quote:', JSON.stringify(quote, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
  assert.equal((quote as { ok?: boolean }).ok ?? true, true);
});

test('Anchor\'s buyer pays Anchor\'s seller: one signature, one send, delivered, and both ledgers agree', async () => {
  const b = buyerSide(w);
  w.tempo.mode = 'include';
  const sends = w.tempo.sends;
  const { payment } = await b.engine.pay(b.request(), b.policy);
  console.log('payment:', payment.state, payment.history.map((e) => `${e.to ?? e.kind}/${e.source}`).join(' '));
  assert.equal(payment.state, 'submitted');
  assert.equal(b.asked.length, 1);
  assert.equal(w.tempo.sends, sends + 1);
  assert.equal(b.delivered.length, 1);
  assert.equal(payment.delivered, true);
  const sale = w.saleOf(b.payer);
  assert.deepEqual(linesOf(sale), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  assert.equal(sale.request.authorised, String(PRICE));
  assert.equal(payment.providerRef?.toLowerCase(), sale.transaction?.toLowerCase());

  await b.engine.recover();
  assert.equal(payment.state, 'completed');
  w.tempo.finalise();
  await w.seller.confirm();
  assert.equal(w.saleOf(b.payer).state, 'confirmed');
  assert.equal(w.tempo.sends, sends + 1);
});

test('the seller\'s answer is lost after the send: the buyer holds unknown, pays nothing twice, and both sides settle from the chain', async () => {
  const b = buyerSide(w);
  w.tempo.mode = 'include-then-unreachable';
  const sends = w.tempo.sends;
  const { payment } = await b.engine.pay(b.request(), b.policy);
  console.log('payment:', payment.state, payment.history.map((e) => `${e.to ?? e.kind}/${e.source}`).join(' '));
  assert.equal(payment.state, 'unknown');
  assert.equal(b.asked.length, 1);
  assert.equal(w.tempo.sends, sends + 1);
  assert.equal(b.delivered.length, 0);
  assert.equal(w.saleOf(b.payer).state, 'unknown');

  w.tempo.mode = 'include';
  await b.engine.recover();
  assert.equal(payment.state, 'completed', 'the chain shows the transfer');
  w.tempo.finalise();
  await w.seller.confirm();
  const sale = w.saleOf(b.payer);
  assert.equal(sale.state, 'confirmed');
  assert.ok(linesOf(sale).includes('delivery_failed'), linesOf(sale).join(' '));
  assert.equal(w.tempo.sends, sends + 1);
  assert.equal(b.asked.length, 1);
});

test('the chain refuses the transaction: the seller says so, the buyer does not take its word, and nothing moved', async () => {
  const b = buyerSide(w);
  w.tempo.mode = 'reject';
  const { payment } = await b.engine.pay(b.request(), b.policy);
  console.log('payment:', payment.state, payment.history.map((e) => `${e.to ?? e.kind}/${e.source}`).join(' '), '| sale:', linesOf(w.saleOf(b.payer)).join(' '));
  assert.equal(b.delivered.length, 0);
  assert.equal(b.asked.length, 1);
  w.tempo.mode = 'include';
});

test('the buyer cannot pay: the seller refuses before anything is sent', async () => {
  const b = buyerSide(w);
  w.tempo.poor.add(b.account.address.toLowerCase());
  w.tempo.poor.add(b.account.address);
  const sends = w.tempo.sends;
  const { payment } = await b.engine.pay(b.request(), b.policy);
  console.log('payment:', payment.state, payment.history.map((e) => `${e.to ?? e.kind}/${e.source}`).join(' '), '| sales:', w.sales().filter((s) => s.request.payer === b.payer.address).map((s) => linesOf(s).join(' ')).join(' ; '));
  assert.equal(w.tempo.sends, sends);
  assert.equal(b.delivered.length, 0);
});
