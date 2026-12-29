/**
 * A refund as the buyer checks one (docs/refunds.md section 6): whoever
 * names a transaction, only the chain says whether it refunded a payment.
 *
 * Held here, against the pretend chain:
 *
 *   it is one     exactly what the payment paid, to the address that paid,
 *                 after the payment: the sender is given, and whether that
 *                 is the address that was paid
 *   it is not     another amount, address or token; made before the
 *                 payment; the payment's own transaction; a transaction
 *                 already recorded as another payment's refund; a payment
 *                 no money was paid for
 *   not yet       no receipt at the finalised block, a chain that cannot be
 *                 read, a payment the chain has not confirmed
 *   a pointer     what a seller says of a refund is kept only in the form
 *                 each part has, and decides nothing
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Payment } from '@withanchor/core';
import { checkRefund, payerOfPayment, refundPointerIn } from '../src/index.ts';
import { FakeChain } from './fakes.ts';

const address = () => privateKeyToAccount(generatePrivateKey()).address;
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const OTHER_TOKEN = '0x000000000000000000000000000000000000dEaD';
const PRICE = '10000';

/** A buyer, a seller it paid, and the seller's other wallet, on a chain of their own. */
function world() {
  const chain = new FakeChain();
  const buyer = address();
  const paidAddress = address();
  const refundWallet = address();
  let n = 0;
  /** A payment of the buyer's that the chain confirmed, as a ledger holds it. */
  const paid = (more: Partial<Payment> = {}): Payment => {
    const transaction = chain.transfer({ from: buyer, to: paidAddress, value: PRICE });
    n += 1;
    return {
      id: `pay_${String(n).padStart(16, '0')}`,
      state: 'completed',
      request: { idempotencyKey: `key-${n}`, agentId: 'agent_1', asset: 'USDC', amount: PRICE, destination: paidAddress, resource: 'https://seller.example/v1/search' },
      provider: 'x402',
      providerContext: { payer: buyer, maxValiditySeconds: 60 },
      providerRef: transaction,
      verifiedRef: transaction,
      delivered: false,
      history: [{ seq: n, at: '2026-12-24T10:00:00.000Z', paymentId: `pay_${n}`, from: 'authorized', to: 'submitting', source: 'engine', providerContext: { payer: buyer, maxValiditySeconds: 60 } }],
      ...more,
    } as unknown as Payment;
  };
  return { chain, buyer, paidAddress, refundWallet, paid };
}

test('a transfer of exactly what was paid, to the address that paid, after the payment, is a refund: with its sender, and whether that is the address that was paid', async () => {
  const w = world();
  const payment = w.paid();
  assert.equal(payerOfPayment(payment), w.buyer);

  // From the seller's other wallet, as a refund made with `send` is.
  const back = w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: PRICE });
  const found = await checkRefund(w.chain, TOKEN, payment, [payment], back.toUpperCase().replace('0X', '0x'));
  assert.equal(found.outcome, 'shown');
  assert.ok(found.outcome === 'shown');
  assert.deepEqual(found.refund, { transaction: back, amount: PRICE, sender: w.refundWallet.toLowerCase() });
  assert.equal(found.fromPaidAddress, false, 'it came from another address than the one that was paid, and says so');
  assert.equal(found.block, w.chain.received.get(back)!.block);

  // From the address that was paid.
  const other = w.paid();
  const same = w.chain.transfer({ from: w.paidAddress, to: w.buyer, value: PRICE });
  const second = await checkRefund(w.chain, TOKEN, other, [payment, other], same);
  assert.ok(second.outcome === 'shown');
  assert.equal(second.fromPaidAddress, true);
  assert.equal(second.refund.sender.toLowerCase(), w.paidAddress.toLowerCase());
});

test('another amount, another address, another token, a transfer from before the payment and the payment\'s own transaction are not a refund', async () => {
  const w = world();
  const early = w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: PRICE });
  const payment = w.paid();
  const no = async (what: string, transaction: string, why: RegExp) => {
    const found = await checkRefund(w.chain, TOKEN, payment, [payment], transaction);
    assert.equal(found.outcome, 'not', what);
    assert.match(found.outcome === 'not' ? found.reason : '', why, what);
  };
  await no('one unit less', w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: '9999' }), /does not show 10000 of/);
  await no('one unit more', w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: '10001' }), /does not show 10000 of/);
  await no('to another address', w.chain.transfer({ from: w.refundWallet, to: address(), value: PRICE }), /does not show/);
  await no('to the address that was paid, not the one that paid', w.chain.transfer({ from: w.refundWallet, to: w.paidAddress, value: PRICE }), /does not show/);
  await no('in another token', w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: PRICE, token: OTHER_TOKEN }), /does not show/);
  await no('made before the payment', early, /not after the payment/);
  await no('the transaction that paid', payment.verifiedRef!, /it is the transaction that paid/);
  await no('not a transaction', '0x1234', /not a transaction/);
  await no('not a transaction', `${payment.verifiedRef!}00`, /not a transaction/);
});

test('one transfer is one payment\'s refund: a transaction recorded for another payment is not taken again, and a payment has one refund', async () => {
  const w = world();
  const first = w.paid();
  const second = w.paid();
  const back = w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: PRICE });
  // The ledger records it as the first payment's refund.
  const recorded = { ...first, refund: { transaction: back, amount: PRICE, sender: w.refundWallet.toLowerCase() } } as Payment;
  const lookups = w.chain.transferToLookups;

  const again = await checkRefund(w.chain, TOKEN, second, [recorded, second], back);
  assert.equal(again.outcome, 'not');
  assert.match(again.outcome === 'not' ? again.reason : '', new RegExp(`already recorded as the refund of another payment, ${first.id}`));

  // Named again for the payment it is recorded for: that is no news, and nothing is read.
  const known = await checkRefund(w.chain, TOKEN, recorded, [recorded, second], back);
  assert.equal(known.outcome, 'recorded');
  assert.ok(known.outcome === 'recorded');
  assert.deepEqual(known.refund, recorded.refund);
  assert.equal(known.fromPaidAddress, false);

  // Another transaction for a payment that has its refund.
  const more = w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: PRICE });
  const twice = await checkRefund(w.chain, TOKEN, recorded, [recorded, second], more);
  assert.equal(twice.outcome, 'not');
  assert.match(twice.outcome === 'not' ? twice.reason : '', /A payment is refunded once/);
  assert.equal(w.chain.transferToLookups, lookups, 'none of the three asked the chain anything');
});

test('a payment no money was paid for has no refund, and one the ledger cannot place has none either', async () => {
  const w = world();
  const back = w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: PRICE });
  for (const state of ['failed', 'rejected'] as const) {
    const payment = w.paid({ state });
    const found = await checkRefund(w.chain, TOKEN, payment, [payment], back);
    assert.equal(found.outcome, 'not', state);
    assert.match(found.outcome === 'not' ? found.reason : '', /no money was paid for it/);
  }
  const unplaced = w.paid({ verifiedRef: undefined });
  const noRef = await checkRefund(w.chain, TOKEN, unplaced, [unplaced], back);
  assert.equal(noRef.outcome, 'not');
  assert.match(noRef.outcome === 'not' ? noRef.reason : '', /no confirmed transaction for the payment/);
  const nobody = w.paid({ providerContext: undefined, history: [] });
  assert.equal(payerOfPayment(nobody), undefined);
  const noPayer = await checkRefund(w.chain, TOKEN, nobody, [nobody], back);
  assert.equal(noPayer.outcome, 'not');
  assert.match(noPayer.outcome === 'not' ? noPayer.reason : '', /no payer for the payment/);
});

test('not yet: a transaction that is not final, a chain that cannot be read, a payment not confirmed. Asked again later, it is found', async () => {
  const w = world();
  const payment = w.paid();
  const back = w.chain.transfer({ from: w.refundWallet, to: w.buyer, value: PRICE });

  w.chain.notFinal.add(back);
  const early = await checkRefund(w.chain, TOKEN, payment, [payment], back);
  assert.equal(early.outcome, 'later');
  assert.match(early.outcome === 'later' ? early.reason : '', /no receipt for 0x[0-9a-f]{64} at its finalised block yet/);
  const unknown = await checkRefund(w.chain, TOKEN, payment, [payment], `0x${'e'.repeat(64)}`);
  assert.equal(unknown.outcome, 'later', 'a transaction the chain does not have may still arrive');
  w.chain.notFinal.delete(back);

  w.chain.transferToFails = true;
  const unread = await checkRefund(w.chain, TOKEN, payment, [payment], back);
  assert.equal(unread.outcome, 'later');
  assert.match(unread.outcome === 'later' ? unread.reason : '', /could not be read at its finalised block \(HttpRequestError\)$/);
  assert.ok(!JSON.stringify(unread).includes('MADE-UP-ACCESS-KEY') && !JSON.stringify(unread).includes('rpc.example'), 'the endpoint is not named: its address can hold an access key');
  w.chain.transferToFails = false;

  // The refund is final and the payment's own transaction is not: nothing shows yet that the refund came after.
  w.chain.notFinal.add(payment.verifiedRef!);
  const half = await checkRefund(w.chain, TOKEN, payment, [payment], back);
  assert.equal(half.outcome, 'later');
  assert.match(half.outcome === 'later' ? half.reason : '', /the payment's own transaction/);
  w.chain.notFinal.delete(payment.verifiedRef!);

  for (const state of ['unknown', 'submitted', 'submitting'] as const) {
    const open = { ...payment, state } as Payment;
    const found = await checkRefund(w.chain, TOKEN, open, [open], back);
    assert.equal(found.outcome, 'later', state);
    assert.match(found.outcome === 'later' ? found.reason : '', /not confirmed by the chain yet/);
  }
  // A reader that cannot read a transfer at all says so, and nothing is decided.
  const blind = await checkRefund({}, TOKEN, payment, [payment], back);
  assert.equal(blind.outcome, 'later');

  assert.equal((await checkRefund(w.chain, TOKEN, payment, [payment], back)).outcome, 'shown');
});

test('what a seller says of a refund is a pointer: only what is in form is kept, and nothing of it is believed', () => {
  const transaction = `0x${'AB'.repeat(32)}`;
  assert.deepEqual(refundPointerIn({ error: 'refunded', refund: { transaction, amount: '10000', confirmed: true } }), { transaction: transaction.toLowerCase(), amount: '10000', confirmed: true });
  // A refund that was started and has no transaction yet.
  assert.deepEqual(refundPointerIn({ refund: { amount: '10000', confirmed: false } }), { amount: '10000', confirmed: false });
  assert.deepEqual(refundPointerIn({ refund: {} }), {});
  // Out of form: dropped, each by itself.
  assert.deepEqual(
    refundPointerIn({ refund: { transaction: `${transaction}\n; rm -rf`, amount: '1e9', confirmed: 'yes', note: 'x'.repeat(10_000), sender: '0x1' } }),
    {},
  );
  assert.deepEqual(refundPointerIn({ refund: { transaction: 'x'.repeat(1_000_000), amount: '9'.repeat(100) } }), {});
  assert.deepEqual(refundPointerIn({ refund: { transaction: 42, amount: 10000 } }), {});
  assert.deepEqual(refundPointerIn({ refund: { transaction, amount: '-5' } }), { transaction: transaction.toLowerCase() });
  // No pointer at all.
  for (const nothing of [undefined, null, 'refunded', 42, [], {}, { refund: null }, { refund: 'yes' }, { refund: 42 }]) assert.equal(refundPointerIn(nothing), undefined);
});
