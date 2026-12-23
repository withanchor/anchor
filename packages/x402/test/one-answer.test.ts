/**
 * The two adapters give one answer about any payment.
 *
 * An engine asks its one adapter about every open payment in its ledger,
 * whichever adapter made it. A ledger can hold purchases and transfers: a
 * payment server that starts after a `send` asks the x402 adapter about a
 * transfer, and a `send` asks the transfer adapter about a purchase. If the
 * two ever judged a payment differently, one of them could call `failed` a
 * payment the other knows can still move money, and a retry would pay twice.
 *
 * So this file holds them to one answer: about the nonce, the wallet, the
 * expiry, the status and the settlement, for payments either of them made,
 * left in every state recovery can find them in, at every chain time that
 * matters.
 *
 * Faked: the seller's facilitator, the transfer's facilitator and the chain.
 * No network is touched.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Eip3009Adapter, nonceFor, TransferAdapter, transferResource, X402Adapter } from '../src/index.ts';
import { Engine, Ledger, signPolicy, type Payment, type PaymentRequest, type ProviderAdapter } from '@withanchor/core';
import { FakeChain, FakeFacilitator, IMPATIENT, NETWORK, startFacilitator, startSeller, USDC, type FacilitatorServer, type Mode, type Seller } from './fakes.ts';

const AMOUNT = '10000';
const MARGIN = 30;

const wallet = privateKeyToAccount(generatePrivateKey());
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let relay: FacilitatorServer;

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [{ path: '/report', price: '$0.01', payTo: recipient, body: { report: 'paid' } }]);
  relay = await startFacilitator(facilitator);
});

after(() => {
  shop.close();
  relay.close();
});

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.reportTransaction = undefined;
  chain.now = Math.floor(Date.now() / 1000);
});

const policy = () =>
  signPolicy(
    { id: 'pol_both', version: 1, agentId: 'agent_1', asset: 'USDC', maxPerPayment: '50000', maxTotal: '10000000', allowedDestinations: [recipient], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' },
    developer.privateKey,
  );

/** A fetch that fails the test: recovery reads the chain and contacts nobody. */
const nobody: typeof fetch = () => assert.fail('recovery made an HTTP request');

const purchases = (doFetch: typeof fetch = fetch) => new X402Adapter({ signer: wallet, chain, network: NETWORK, asset: USDC, fetch: doFetch, ...IMPATIENT });
const transfers = (doFetch: typeof fetch = fetch) => new TransferAdapter({ signer: wallet, chain, network: NETWORK, asset: USDC, facilitatorUrl: relay.url, fetch: doFetch, ...IMPATIENT });

const newLedger = () => join(mkdtempSync(join(tmpdir(), 'one-answer-')), 'both.ledger.jsonl');
const engineOn = (ledger: Ledger, provider: ProviderAdapter) => new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 5000 });
const intentAtOf = (payment: Payment) => payment.history.find((e) => e.to === 'submitting')!.at;
const intentOf = (payment: Payment) => Math.floor(Date.parse(intentAtOf(payment)) / 1000);
const reportedOf = (payment: Payment) => payment.history.filter((e) => e.source === 'reported' && e.providerRef !== undefined).at(-1)?.providerRef;

type Maker = 'purchase' | 'transfer';
const MAKERS: readonly Maker[] = ['purchase', 'transfer'];

/** One payment by one of the adapters, with the facilitator in the given mode. */
async function make(ledger: Ledger, maker: Maker, mode: Mode, lie?: string): Promise<Payment> {
  facilitator.mode = mode;
  facilitator.reportTransaction = lie;
  const request: PaymentRequest = {
    idempotencyKey: randomUUID(),
    agentId: 'agent_1',
    destination: recipient,
    amount: AMOUNT,
    asset: 'USDC',
    resource: maker === 'purchase' ? `${shop.origin}/report` : transferResource(),
  };
  const { payment } = await engineOn(ledger, maker === 'purchase' ? purchases() : transfers()).pay(request, policy());
  facilitator.mode = 'ok';
  facilitator.reportTransaction = undefined;
  return payment;
}

/** A payment as a process that died mid-call left it: `submitting`, and nothing known of what was sent. */
function interrupted(ledger: Ledger, maker: Maker, context?: { maxValiditySeconds: number; payer: string }): Payment {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent_1', destination: recipient, amount: AMOUNT, asset: 'USDC', resource: maker === 'purchase' ? `${shop.origin}/report` : transferResource() });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_both', policyVersion: 1 });
  return ledger.transition(id, 'submitting', 'reported', { provider: maker === 'purchase' ? 'x402' : 'x402-transfer', ...(context ? { providerContext: context } : {}) });
}

test('the code that judges a payment is one piece of code, not two copies', () => {
  for (const method of ['getStatus', 'findSettlement'] as const) {
    assert.equal(X402Adapter.prototype[method], Eip3009Adapter.prototype[method], `the x402 adapter has its own ${method}`);
    assert.equal(TransferAdapter.prototype[method], Eip3009Adapter.prototype[method], `the transfer adapter has its own ${method}`);
  }
  assert.equal(TransferAdapter.prototype.recoveryContext, Eip3009Adapter.prototype.recoveryContext, 'the transfer adapter has its own recoveryContext');
  // The pieces those are built from are the shared ones too.
  for (const adapter of [X402Adapter, TransferAdapter]) {
    for (const piece of ['payerOf', 'validityBound', 'authorise', 'shortOfFunds']) {
      assert.equal(Object.hasOwn(adapter.prototype, piece), false, `${adapter.name} overrides ${piece}`);
    }
  }
  const [x402, transfer] = [purchases(), transfers()];
  // What a payment is judged by is the same in both. A purchase records one thing more, which judges nothing:
  // the delivery secret its answer is asked for again with (redelivery.test.ts). A transfer delivers nothing.
  const { deliverySecret, ...judgedBy } = x402.recoveryContext();
  assert.deepEqual(judgedBy, transfer.recoveryContext());
  assert.match(String(deliverySecret), /^[0-9a-f]{64}$/);
  assert.equal(Eip3009Adapter.prototype.recoveryContext.call(x402).deliverySecret, undefined, 'the shared piece knows nothing of it');
  assert.deepEqual(x402.capabilities, transfer.capabilities);
  assert.deepEqual(x402.network, transfer.network);
  // What the ledger records of who sent a payment still tells them apart.
  assert.notEqual(x402.name, transfer.name);
});

test('asked about the same payment at the same moment, the two adapters say the same', async () => {
  const ledger = new Ledger(newLedger());
  const made: Array<{ what: string; payment: Payment }> = [];
  for (const maker of MAKERS) {
    made.push({ what: `${maker}, settled and never answered`, payment: await make(ledger, maker, 'hang_after_execute') });
    made.push({ what: `${maker}, never settled`, payment: await make(ledger, maker, 'hang_before_execute') });
    made.push({ what: `${maker}, settled and reported`, payment: await make(ledger, maker, 'ok') });
    made.push({ what: `${maker}, settled, with another transaction reported`, payment: await make(ledger, maker, 'ok', `0x${'ab'.repeat(32)}`) });
    made.push({ what: `${maker}, refused by the facilitator`, payment: await make(ledger, maker, 'settle_fails') });
    made.push({ what: `${maker}, interrupted`, payment: interrupted(ledger, maker, { maxValiditySeconds: 60, payer: wallet.address }) });
    made.push({ what: `${maker}, interrupted, signed for longer`, payment: interrupted(ledger, maker, { maxValiditySeconds: 300, payer: wallet.address }) });
    made.push({ what: `${maker}, interrupted, with nothing recorded (an old ledger)`, payment: interrupted(ledger, maker) });
    made.push({ what: `${maker}, interrupted, recorded for another wallet`, payment: interrupted(ledger, maker, { maxValiditySeconds: 60, payer: recipient }) });
  }
  ledger.close();

  const [x402, transfer] = [purchases(nobody), transfers(nobody)];
  const start = chain.now;
  const seen = new Set<string>();
  for (const { what, payment } of made) {
    const [intentAt, context] = [intentAtOf(payment), payment.providerContext];
    // Just after, at the last open moment and one second past it, for each validity a payment can have been signed with.
    for (const at of [start, ...[60, 300].flatMap((validity) => [intentOf(payment) + validity + MARGIN, intentOf(payment) + validity + MARGIN + 1])]) {
      chain.now = at;
      const [a, b] = [await x402.getStatus(payment.id, intentAt, context), await transfer.getStatus(payment.id, intentAt, context)];
      assert.deepEqual(a, b, `${what}, at ${at - intentOf(payment)} s after the intent`);
      seen.add(a.status);
    }
    const reported = reportedOf(payment);
    assert.equal(
      await x402.findSettlement(payment.id, intentAt, context, reported),
      await transfer.findSettlement(payment.id, intentAt, context, reported),
      `${what}: the settlement`,
    );
  }
  assert.deepEqual([...seen].sort(), ['completed', 'failed', 'not_found'], 'every answer there is was compared');
});

test('a ledger with purchases and transfers ends the same, whichever adapter recovers it, and as the chain has it', async () => {
  const path = newLedger();
  const ledger = new Ledger(path);
  const made: Payment[] = [];
  for (const maker of MAKERS) {
    made.push(await make(ledger, maker, 'hang_after_execute'));
    made.push(await make(ledger, maker, 'hang_before_execute'));
    made.push(await make(ledger, maker, 'ok'));
    made.push(await make(ledger, maker, 'settle_fails'));
    made.push(interrupted(ledger, maker, { maxValiditySeconds: 60, payer: wallet.address }));
  }
  // One that settles late, after the process that sent it has gone: held by the facilitator, then submitted.
  const late = await make(ledger, 'transfer', 'hang_before_execute');
  const heldAuthorisation = facilitator.lastPayload!.payload.authorization;
  made.push(late);
  ledger.close();

  const transfersBefore = chain.transfers;
  const copies = { purchase: `${path}.as-payment-server`, transfer: `${path}.as-send` };
  copyFileSync(path, copies.purchase);
  copyFileSync(path, copies.transfer);

  const states = async (maker: Maker): Promise<Record<string, string>> => {
    const copy = new Ledger(copies[maker]);
    await engineOn(copy, maker === 'purchase' ? purchases(nobody) : transfers(nobody)).recover();
    const out = Object.fromEntries(made.map((payment) => [payment.id, copy.get(payment.id)!.state]));
    copy.close();
    return out;
  };
  const used = (payment: Payment) => chain.used.has(`${wallet.address.toLowerCase()}:${nonceFor(payment.id)}`);

  // While every authorisation could still be used.
  let [asServer, asSend] = [await states('purchase'), await states('transfer')];
  assert.deepEqual(asServer, asSend);
  for (const payment of made) assert.equal(asServer[payment.id], used(payment) ? 'completed' : 'unknown', 'only a used nonce is final before the expiry');

  // The held one is submitted late, inside its validity.
  chain.execute(heldAuthorisation);
  [asServer, asSend] = [await states('purchase'), await states('transfer')];
  assert.deepEqual(asServer, asSend);
  assert.equal(asServer[late.id], 'completed');

  // Past every expiry: each payment is what the chain says, to both.
  chain.now = Math.max(...made.map(intentOf)) + 60 + MARGIN + 1;
  [asServer, asSend] = [await states('purchase'), await states('transfer')];
  assert.deepEqual(asServer, asSend);
  for (const payment of made) assert.equal(asServer[payment.id], used(payment) ? 'completed' : 'failed');
  assert.equal(chain.transfers, transfersBefore + 1, 'recovery sent nothing: the one transfer since is the late one');
});

test('the adapter that did not make a payment decides its state and leaves its transaction hash to the one that did', async () => {
  const path = newLedger();
  const first = new Ledger(path);
  const transfer = await make(first, 'transfer', 'hang_after_execute');
  assert.equal(transfer.state, 'unknown');
  first.close();

  // A payment server starts: its x402 adapter is asked about the transfer.
  const second = new Ledger(path);
  await engineOn(second, purchases(nobody)).recover();
  assert.equal(second.get(transfer.id)!.state, 'completed');
  assert.equal(second.get(transfer.id)!.verifiedRef, undefined);
  second.close();

  // The next `send` starts: the transfer adapter finds the hash on the chain.
  const third = new Ledger(path);
  await engineOn(third, transfers(nobody)).recover();
  assert.equal(third.get(transfer.id)!.verifiedRef, chain.settlements.get(`${wallet.address.toLowerCase()}:${nonceFor(transfer.id)}`)!.hash);
  third.close();
});
