/**
 * The chaos run for the MPP adapter: Anchor's payer through a seeded fault
 * schedule, over MPP.
 *
 * Real in these tests: the payer is a separate process and every kill is a
 * real kill; it talks HTTP to a seller on localhost, writes a real ledger
 * file and reads the chain over JSON-RPC.
 *
 * Faked: the seller and the chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { renderMppChaos, runMppChaos, type MppChaosResults } from '../mpp.ts';
import { FAULTS, schedule } from '../schedule.ts';

// Two payments for each fault and two that meet none.
let results: MppChaosResults;
before(async () => {
  results = await runMppChaos({ seed: '42', payments: 14, lanes: 2 });
});

test('over MPP, Anchor makes no duplicate transfer, whatever goes wrong', () => {
  assert.equal(results.duplicates, 0);
  assert.ok(results.entries.every((entry) => entry.transfers <= 1));
  assert.deepEqual(
    results.entries.map((entry) => entry.fault),
    schedule('42', 14),
  );
});

test('what the ledgers say is what the chain shows: nothing paid and not recorded, nothing recorded and not paid, nothing left open', () => {
  assert.equal(results.paidNotRecorded, 0);
  assert.equal(results.recordedNotPaid, 0);
  assert.equal(results.leftOpen, 0);
  assert.equal(results.onChain, results.entries.filter((entry) => entry.recordedPaid).length);
});

test('every fault was met, and each ended as it should', () => {
  const of = (fault: (typeof FAULTS)[number]) => results.byFault.find((row) => row.fault === fault)!;
  for (const fault of FAULTS) assert.equal(of(fault).payments, 2, fault);
  // Every intended payment is paid once in the end: at once, found on the
  // chain after its answer was lost, or made again after an attempt that
  // the chain showed had moved nothing.
  for (const fault of FAULTS) assert.deepEqual([of(fault).transfers, of(fault).recordedPaid], [2, 2], fault);
  // Killed with the intent on disk and nothing sent, and a seller that said
  // "paid" and moved nothing: the first attempt is proven failed from the
  // chain's own time, and only then is a second one made.
  assert.equal(of('kill-before-send').madeAgain, 2);
  assert.equal(of('settle-200-no-transfer').madeAgain, 2);
  for (const fault of ['none', 'kill-after-send', 'seller-dies-after-settlement', 'response-lost', 'restart-during-recovery'] as const) assert.equal(of(fault).madeAgain, 0, fault);
  // Every fault but "none" left the outcome unknown for a while.
  assert.ok(results.wereUnknown >= 10, `${results.wereUnknown} were unknown at some point`);
});

test('the results are written as text that names the world as faked', () => {
  const text = renderMppChaos(results);
  assert.match(text, /duplicate transfers\s+0\n/);
  assert.match(text, /fake Tempo chain/);
  assert.equal(renderMppChaos(results), text);
});
