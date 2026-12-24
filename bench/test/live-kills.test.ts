/**
 * The counting of the live run with kills (bench/live-kills-count.ts): what
 * is called paid, lost, phantom, duplicate and delivered, and the plan of
 * who is killed when. The run itself is live and is not made here.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { killPlan, sellerCount, verdictsOf } from '../live-kills-count.ts';

test('a purchase is paid when the chain shows its transfer, whatever any process said', () => {
  const verdicts = verdictsOf(
    [
      { onChain: 1, states: ['completed'], delivered: true }, //             the ordinary one
      { onChain: 1, states: ['failed', 'completed'], delivered: true }, //   a first attempt that moved nothing, then one that paid
      { onChain: 0, states: ['failed', 'failed', 'failed'], delivered: false }, // never paid, and never delivered
    ],
    0,
  );
  assert.deepEqual(verdicts, { purchases: 3, paid: 2, notPaid: 1, duplicates: 0, lost: 0, phantom: 0, unresolved: 0, delivered: 2, paidNotDelivered: 0, deliveredNotPaid: 0, extraTransfers: 0 });
});

test('every way a purchase can go wrong has its own count', () => {
  const verdicts = verdictsOf(
    [
      { onChain: 2, states: ['completed', 'completed'], delivered: true }, // paid twice
      { onChain: 1, states: ['failed'], delivered: false }, //               the money moved and the ledger says it did not
      { onChain: 0, states: ['completed'], delivered: false }, //            the ledger says paid and the chain shows nothing
      { onChain: 1, states: ['unknown'], delivered: false }, //              still open when the run ended
      { onChain: 1, states: ['completed'], delivered: false }, //            paid, and the content never came
      { onChain: 0, states: ['failed'], delivered: true }, //                the content came for nothing
    ],
    1,
  );
  assert.equal(verdicts.duplicates, 1);
  assert.equal(verdicts.lost, 2, 'the one marked failed, and the one still unknown');
  assert.equal(verdicts.phantom, 1);
  assert.equal(verdicts.unresolved, 1);
  assert.equal(verdicts.paidNotDelivered, 3);
  assert.equal(verdicts.deliveredNotPaid, 1);
  assert.equal(verdicts.extraTransfers, 1);
  assert.equal(verdicts.paid + verdicts.notPaid, verdicts.purchases);
});

test("the seller's ledger is counted by sale, and a delivery is held to a transfer the chain shows", () => {
  const count = sellerCount(
    [
      { to: 'opened' }, // the ledger's own first line names no sale
      { saleId: 'a', to: 'received' },
      { saleId: 'a', to: 'claimed', transaction: '0xAA' },
      { saleId: 'a', to: 'claimed', kind: 'delivered' },
      { saleId: 'a', to: 'confirmed', transaction: '0xAA', finalised: true },
      { saleId: 'b', to: 'received' },
      { saleId: 'b', to: 'cancelled' },
      { saleId: 'c', to: 'claimed', transaction: '0xCC' },
      { saleId: 'c', to: 'claimed', kind: 'delivery_failed' },
      { saleId: 'c', to: 'claimed', kind: 'redelivered' },
      { saleId: 'd', to: 'claimed', transaction: '0xDD' },
      { saleId: 'd', to: 'claimed', kind: 'delivered' },
    ],
    new Set(['0xaa', '0xcc']),
  );
  assert.equal(count.sales, 4);
  assert.deepEqual(count.byState, { confirmed: 1, cancelled: 1, claimed: 2 });
  assert.equal(count.confirmed, 1);
  assert.equal(count.delivered, 2);
  assert.equal(count.redelivered, 1);
  assert.equal(count.deliveredNotOnChain, 1, 'sale d was delivered for a transaction the chain does not show');
  assert.deepEqual(count.transactions, ['0xaa', '0xcc', '0xdd']);
});

test('the kills are half buyers and half sellers, and a seed gives the same plan again', () => {
  const plan = killPlan(30, 4000, 7);
  assert.equal(plan.length, 30);
  assert.equal(plan.filter((each) => each.victim === 'buyer').length, 15);
  assert.equal(plan.filter((each) => each.victim === 'seller').length, 15);
  assert.ok(plan.every((each) => Number.isInteger(each.delayMs) && each.delayMs >= 0 && each.delayMs <= 4000));
  assert.ok(new Set(plan.map((each) => each.delayMs)).size > 20, 'the moments differ');
  assert.deepEqual(killPlan(30, 4000, 7), plan);
  assert.notDeepEqual(killPlan(30, 4000, 8), plan);
});
