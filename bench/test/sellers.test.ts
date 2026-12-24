/**
 * The benchmark of sellers: the official seller middleware and Anchor's
 * seller through one seeded schedule of faults, and the buyer benchmark
 * run again with Anchor's seller in every lane.
 *
 * Real in these tests: each seller of the seller benchmark is a process of
 * its own and its death is a real kill; the buyer talks HTTP to it;
 * Anchor's seller writes a real sales ledger and real kept answers into a
 * folder under the temporary directory, and reads the chain over JSON-RPC
 * with the reader it uses for a real one.
 *
 * Faked: the facilitator and the chain. No network is touched, and no
 * state folder of a real installation is looked at: a seller is handed the
 * path of its ledger and works none out from the environment.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { renderWithAnchorSeller, runBenchmark, writeResults, type Results } from '../benchmark.ts';
import { spread } from '../schedule.ts';
import { renderSellers, runSellerBenchmark, SELLER_FAULTS, sellerTotals, writeSellerResults, type SellerResults } from '../sellers.ts';

test('the columns are counted from the transfers, what the buyer received and what the API made', () => {
  const totals = sellerTotals([
    { fault: 'none', transfers: 1, received: [1], apiCalls: 1 }, // paid and delivered
    { fault: 'response-lost', transfers: 1, received: [], apiCalls: 1 }, // paid, never delivered
    { fault: 'settle-200-no-transfer', transfers: 0, received: [3], apiCalls: 1 }, // delivered, not paid
    { fault: 'settle-200-no-transfer', transfers: 0, received: [], apiCalls: 1 }, // the API worked for nothing
    { fault: 'buyer-re-asks', transfers: 1, received: [5, 5, 5], apiCalls: 1 }, // the same answer three times
    { fault: 'buyer-re-asks', transfers: 1, received: [6, 7], apiCalls: 2 }, // two answers for one payment
  ]);
  assert.deepEqual(totals, { purchases: 6, paid: 4, delivered: 4, paidNeverDelivered: 1, deliveredWithoutPayment: 1, deliveredTwice: 1, sameAnswerAgain: 1, apiCalledNotPaid: 2, apiCalls: 7 });
});

test('a schedule of purchases holds every fault, as evenly as the count allows, and the same seed gives it again', () => {
  assert.deepEqual([...SELLER_FAULTS], ['none', 'seller-dies-after-settlement', 'response-lost', 'buyer-re-asks', 'settle-200-no-transfer']);
  const faults = spread('1', 200, SELLER_FAULTS);
  assert.deepEqual(faults, spread('1', 200, SELLER_FAULTS));
  assert.notDeepEqual(faults, spread('2', 200, SELLER_FAULTS));
  for (const fault of SELLER_FAULTS) assert.equal(faults.filter((met) => met === fault).length, 40, fault);
});

/** A test that runs the sellers again by itself. */
const REAL_RUN = { timeout: 240_000 } as const;

// One purchase for each fault, twice over with the same seed.
let first: SellerResults;
let second: SellerResults;
before(async () => {
  [first, second] = await Promise.all([runSellerBenchmark({ seed: '42', purchases: 5 }), runSellerBenchmark({ seed: '42', purchases: 5 })]);
});

test('the same seed gives the same table of sellers', () => {
  assert.deepEqual(second, first);
  assert.equal(renderSellers(second), renderSellers(first));
  assert.deepEqual(first.schedule, spread('42', 5, SELLER_FAULTS));
});

test("each fault costs each seller what the table says, purchase by purchase", () => {
  const row = (seller: 'anchor' | 'official', fault: string) => {
    const t = first.byFault.find((entry) => entry.fault === fault)![seller];
    return [t.paid, t.delivered, t.paidNeverDelivered, t.deliveredWithoutPayment, t.deliveredTwice, t.sameAnswerAgain, t.apiCalledNotPaid, t.apiCalls];
  };
  // For each seller: paid, delivered, paid and never delivered, delivered and not paid, delivered twice, the same answer again, API answered and nobody paid, answers the API made.
  for (const [fault, official, anchor] of [
    ['none', [1, 1, 0, 0, 0, 0, 0, 1], [1, 1, 0, 0, 0, 0, 0, 1]],
    // The money moved and the official middleware has nothing to answer the buyer's next ask from. Anchor's seller has the answer it kept.
    ['seller-dies-after-settlement', [1, 0, 1, 0, 0, 0, 0, 1], [1, 1, 0, 0, 0, 0, 0, 1]],
    ['response-lost', [1, 0, 1, 0, 0, 0, 0, 1], [1, 1, 0, 0, 0, 0, 0, 1]],
    // A buyer that has its answer and asks again gets nothing more from the official middleware, and the same answer from Anchor's seller.
    ['buyer-re-asks', [1, 1, 0, 0, 0, 0, 0, 1], [1, 1, 0, 0, 0, 1, 0, 1]],
    // The official middleware takes the facilitator's word. Anchor's seller reads the chain and withholds the answer the API had already made.
    ['settle-200-no-transfer', [0, 1, 0, 1, 0, 0, 1, 1], [0, 0, 0, 0, 0, 0, 1, 1]],
  ] as const) {
    assert.deepEqual(row('official', fault), official, `official middleware, ${fault}`);
    assert.deepEqual(row('anchor', fault), anchor, `Anchor's seller, ${fault}`);
  }
});

test("Anchor's seller delivers every purchase that was paid for, none that was not, and none twice", () => {
  const { anchor, official } = first.sellers;
  assert.deepEqual([anchor.paid, anchor.delivered, anchor.paidNeverDelivered, anchor.deliveredWithoutPayment, anchor.deliveredTwice], [4, 4, 0, 0, 0]);
  assert.deepEqual([official.paid, official.delivered, official.paidNeverDelivered, official.deliveredWithoutPayment, official.deliveredTwice], [4, 3, 2, 1, 0]);
  // It stopped taking payments once, after the settlement the chain never showed, and was started again.
  assert.equal(first.anchorStops, 1);
});

test('how long the run has already waited changes nothing: a kept answer is as old as its sale, not as the run', REAL_RUN, async () => {
  // A full run waits an hour after every purchase that got no answer: days, by its end. Here the first purchase is made 30 hours in.
  const late = await runSellerBenchmark({ seed: '42', purchases: 5, aheadAtStart: 30 * 3600 });
  assert.deepEqual(late, first);
});

test('the table of sellers is written as Markdown and as JSON, and holds nothing that changes from run to run', () => {
  const folder = mkdtempSync(join(tmpdir(), 'bench-sellers-'));
  const again = mkdtempSync(join(tmpdir(), 'bench-sellers-'));
  writeSellerResults(folder, first);
  writeSellerResults(again, second);

  const table = readFileSync(join(folder, 'seller-results.md'), 'utf8');
  assert.match(table, /\| Seller \| Purchases \| Paid \| Delivered \| Paid but never delivered \| Delivered without payment \| Delivered twice for one payment \|/);
  assert.match(table, /\| Official middleware \| 5 \| 4 \| 3 \| 2 \| 1 \| 0 \|/);
  assert.match(table, /\| Anchor's seller \| 5 \| 4 \| 4 \| 0 \| 0 \| 0 \|/);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'seller-results.json'), 'utf8')), first);
  for (const name of ['seller-results.md', 'seller-results.json']) {
    assert.equal(readFileSync(join(again, name), 'utf8'), readFileSync(join(folder, name), 'utf8'), `${name} is the same for the same seed`);
  }
  // No wallet, no transaction, no port, no date: nothing a second run would change.
  assert.doesNotMatch(table + JSON.stringify(first), /0x[0-9a-fA-F]{8}|\d{4}-\d{2}-\d{2}T|127\.0\.0\.1:\d/);
});

// The buyer benchmark with Anchor's seller in every lane: one payment for
// each of its faults and one that meets none, twice over with the same
// seed and another number of lanes.
let both: Results;
let bothAgain: Results;
before(async () => {
  [both, bothAgain] = await Promise.all([runBenchmark({ seed: '42', payments: 7, lanes: 2, seller: 'anchor' }), runBenchmark({ seed: '42', payments: 7, lanes: 3, seller: 'anchor' })]);
});

test("with Anchor on both sides every intended payment is paid once and delivered, and nothing unpaid is delivered", () => {
  assert.deepEqual(bothAgain, both);
  assert.equal(both.seller, 'anchor');
  const anchor = both.payers.anchor;
  assert.equal(anchor.paymentsIntended, 7);
  assert.equal(anchor.transfersOnChain, 7);
  assert.equal(anchor.duplicates, 0);
  assert.equal(anchor.paidNotRecorded, 0);
  assert.equal(anchor.recordedPaidNothingOnChain, 0);
  assert.equal(anchor.unknownsLeft, 0);
  assert.equal(anchor.intentsCompleted, 7);
  // The four answers the official middleware never sends again (results.md) are sent again by this seller.
  assert.equal(anchor.delivered, 7);
  for (const fault of both.byFault) assert.deepEqual([fault.anchor.transfers, fault.anchor.duplicates, fault.anchor.completed, fault.anchor.delivered], [1, 0, 1, 1], fault.fault);

  const side = both.sellerSide!.anchor;
  // Seven sales delivered, each with its transfer on the chain, and the sale the facilitator lied about, which was not.
  assert.equal(side.delivered, 7);
  assert.equal(side.deliveredNotPaid, 0);
  assert.equal(side.unconfirmed, 1);
  assert.equal(side.sentAgain, 0, 'no answer was handed over twice');
});

test('a naive payer in front of the same seller still pays twice, and is delivered nothing it did not pay for', () => {
  const naive = both.payers.naive;
  assert.ok(naive.duplicates > 0, 'a payer that pays again is not stopped by the seller');
  assert.equal(both.sellerSide!.naive.deliveredNotPaid, 0);
  assert.ok(both.payers.anchor.intentsCompleted >= naive.intentsCompleted);
});

test("the page for Anchor's seller is written beside the other one, under its own name, and says whether the target was met", () => {
  const folder = mkdtempSync(join(tmpdir(), 'bench-both-'));
  writeResults(folder, both);
  const page = readFileSync(join(folder, 'results-anchor-seller.md'), 'utf8');
  assert.equal(page, renderWithAnchorSeller(bothAgain));
  assert.match(page, /\| Anchor \| 7 \| 7 \| 0 \| 0 \| \d+ \| 0 \| 7 \| 7 \|/);
  assert.match(page, /This run: delivered 7 of 7, 0 duplicates, 0 unpaid\ndeliveries\. The target was met\./);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'results-anchor-seller.json'), 'utf8')), both);
  assert.doesNotMatch(page + JSON.stringify(both), /0x[0-9a-fA-F]{8}|\d{4}-\d{2}-\d{2}T|127\.0\.0\.1:\d/);
  // The page of the official middleware's run is a page of that run only.
  assert.throws(() => renderWithAnchorSeller({ ...both, seller: undefined, sellerSide: undefined }), /not of a run with Anchor's seller/);
});
