/**
 * The counting of the live run with kills (bench/live-kills-count.ts): what
 * is called paid, lost, phantom, duplicate and delivered, and the plan of
 * who is killed when. The run itself is live and is not made here.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { killPlan, sellerCount, sellerKills, verdictsOf } from '../live-kills-count.ts';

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

test('a seller kill is counted by what it left: a sale claimed and not seen, or one still settling', () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 12, 0, seconds)).toISOString();
  const lines = [
    { to: 'opened', at: at(0) },
    // Purchase 1: killed between `claimed` and `seen`. Started again, the seller reads for itself on the re-ask and sends the kept answer.
    { saleId: 'a', to: 'received', at: at(1) },
    { saleId: 'a', to: 'settling', at: at(2) },
    { saleId: 'a', to: 'claimed', transaction: '0xAA', at: at(3) },
    { saleId: 'a', to: 'claimed', kind: 'seen', at: at(15) },
    { saleId: 'a', to: 'claimed', kind: 'delivered', at: at(16) },
    // Purchase 2: killed while the facilitator was being asked. Only the finalised read decides it.
    { saleId: 'b', to: 'received', at: at(20) },
    { saleId: 'b', to: 'settling', at: at(21) },
    // Purchase 3: killed after the answer had gone out. Nothing was left.
    { saleId: 'c', to: 'received', at: at(30) },
    { saleId: 'c', to: 'settling', at: at(31) },
    { saleId: 'c', to: 'claimed', transaction: '0xCC', at: at(32) },
    { saleId: 'c', to: 'claimed', kind: 'seen', at: at(33) },
    { saleId: 'c', to: 'claimed', kind: 'delivered', at: at(33) },
    // Purchase 4: killed between `claimed` and `seen`, and nobody asked again until the finalised read had been made.
    { saleId: 'd', to: 'received', at: at(40) },
    { saleId: 'd', to: 'settling', at: at(41) },
    { saleId: 'd', to: 'claimed', transaction: '0xDD', at: at(42) },
    { saleId: 'a', to: 'confirmed', transaction: '0xAA', finalised: true, at: at(1200) },
    { saleId: 'b', to: 'confirmed', transaction: '0xBB', finalised: true, at: at(1210) },
    { saleId: 'b', to: 'confirmed', kind: 'delivered', at: at(1215) },
    { saleId: 'd', to: 'confirmed', transaction: '0xDD', finalised: true, at: at(1220) },
    { saleId: 'd', to: 'confirmed', kind: 'redelivered', at: at(1230) },
  ];
  const kills = sellerKills(lines, [
    { n: 1, at: at(4) },
    { n: 2, at: at(22) },
    { n: 3, at: at(34) },
    { n: 4, at: at(43) },
  ]);
  assert.deepEqual(kills, [
    { n: 1, left: 'claimed', readAgain: true, contentAfterMs: 12_000, beforeFinalisedRead: true },
    { n: 2, left: 'settling', readAgain: false, contentAfterMs: 1_193_000, beforeFinalisedRead: false },
    { n: 3, readAgain: false },
    { n: 4, left: 'claimed', readAgain: false, contentAfterMs: 1_187_000, beforeFinalisedRead: false },
  ]);
  // A sale an earlier kill left is not put down to a later one, though it is still open then.
  assert.equal(kills.filter((kill) => kill.left === 'settling').length, 1);
});

test('a kill that left a sale with no answer sent yet says so, and claims nothing', () => {
  const kills = sellerKills(
    [
      { saleId: 'a', to: 'received', at: '2026-12-25T12:00:01.000Z' },
      { saleId: 'a', to: 'claimed', transaction: '0xAA', at: '2026-12-25T12:00:02.000Z' },
    ],
    [{ n: 1, at: '2026-12-25T12:00:02.000Z' }],
  );
  assert.deepEqual(kills, [{ n: 1, left: 'claimed', readAgain: false }]);
});
