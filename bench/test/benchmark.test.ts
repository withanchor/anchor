/**
 * The benchmark runner: both payers through one seeded fault schedule.
 *
 * Real in these tests: each payer is a separate process and every kill is a
 * real kill; the payers talk HTTP to the official seller middleware on
 * localhost; Anchor's payer writes a real ledger file and reads the chain
 * over JSON-RPC.
 *
 * Faked: the facilitator and the chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { render, runBenchmark, writeResults, type Results } from '../benchmark.ts';
import { FAULTS, schedule } from '../schedule.ts';

test('the same seed gives the same schedule, and another seed gives another', () => {
  assert.deepEqual(schedule('7', 200), schedule('7', 200));
  assert.notDeepEqual(schedule('7', 200), schedule('8', 200));
  assert.equal(schedule('7', 200).length, 200);
});

test('a schedule holds every fault, as evenly as the count allows', () => {
  for (const count of [7, 30, 200]) {
    const faults = schedule('1', count);
    const tally = new Map<string, number>();
    for (const fault of faults) tally.set(fault, (tally.get(fault) ?? 0) + 1);
    assert.deepEqual([...tally.keys()].sort(), [...FAULTS].sort(), `${count} payments meet every fault`);
    const counts = [...tally.values()];
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `${count} payments are spread evenly`);
  }
  // The six faults the benchmark is about, and payments that meet none.
  assert.deepEqual(
    [...FAULTS],
    ['none', 'kill-before-send', 'kill-after-send', 'seller-dies-after-settlement', 'settle-200-no-transfer', 'response-lost', 'restart-during-recovery'],
  );
});

// One payment for each fault and one that meets none, twice over with the same
// seed. The second run uses another number of lanes, so the payments fall in
// another order and side by side with other neighbours.
let first: Results;
let second: Results;
before(async () => {
  [first, second] = await Promise.all([runBenchmark({ seed: '42', payments: 7, lanes: 2 }), runBenchmark({ seed: '42', payments: 7, lanes: 3 })]);
});

test('the same seed gives the same table', () => {
  assert.deepEqual(second, first);
  assert.equal(render(second), render(first));
  assert.deepEqual(first.schedule, schedule('42', 7));
});

test('Anchor shows no duplicate and nothing paid but not recorded', () => {
  const anchor = first.payers.anchor;
  assert.equal(anchor.paymentsIntended, 7);
  assert.equal(anchor.duplicates, 0);
  assert.equal(anchor.paidNotRecorded, 0);
  assert.equal(anchor.recordedPaidNothingOnChain, 0);
  // Five of the seven faults leave a payment whose outcome the payer could
  // not know when it happened. Each was settled by asking the chain.
  assert.equal(anchor.unknownsResolved, 5);
  assert.equal(anchor.unknownsLeft, 0);
  // The payment killed before it was sent and the one the facilitator did
  // not broadcast moved no money, and the ledger says so. Each was made
  // again once the chain had shown that, so all seven were paid, once.
  assert.equal(anchor.transfersOnChain, 7);
  assert.equal(anchor.intentsCompleted, 7);
  // What was paid for arrived for the payment that met no fault and for the
  // two made again. The other four were paid for and never answered.
  assert.equal(anchor.delivered, 3);
  assert.deepEqual(first.anchorMadeAgain, { intents: 2, payments: 2 });
});

test('Anchor completes as many intended payments as the naive payer or more, with no duplicate', () => {
  const { anchor, naive } = first.payers;
  assert.ok(anchor.intentsCompleted >= naive.intentsCompleted, `Anchor completed ${anchor.intentsCompleted}, the naive payer ${naive.intentsCompleted}`);
  assert.equal(anchor.duplicates, 0);
  assert.equal(anchor.intentsCompleted, anchor.paymentsIntended, 'every intended payment was paid exactly once');
});

test('the naive payer shows duplicates and payments it paid and did not record', () => {
  const naive = first.payers.naive;
  assert.equal(naive.paymentsIntended, 7);
  assert.ok(naive.duplicates > 0);
  assert.ok(naive.paidNotRecorded > 0);
  // Exactly: a second transfer after each of the three faults that lose the
  // answer while the seller stays up, and one payment given up on after it
  // had settled.
  assert.equal(naive.duplicates, 3);
  assert.equal(naive.paidNotRecorded, 1);
  assert.equal(naive.transfersOnChain, 9);
  assert.equal(naive.recordedPaidNothingOnChain, 1);
  assert.equal(naive.unknownsResolved, 0);
  assert.equal(naive.unknownsLeft, 5);
  // Paid exactly once: no fault, killed before sending, and the seller that died.
  assert.equal(naive.intentsCompleted, 3);
  // It got what it was after every time but when the seller died. Three of those it paid for twice, and one not at all.
  assert.equal(naive.delivered, 6);
});

test('each fault costs each payer what the table says, payment by payment', () => {
  const row = (payer: 'anchor' | 'naive', fault: string) => {
    const { transfers, duplicates, paidNotRecorded, completed, delivered } = first.byFault.find((entry) => entry.fault === fault)![payer];
    return [transfers, duplicates, paidNotRecorded, completed, delivered];
  };
  // For each payer: transfers, duplicates, paid and not recorded, completed (paid exactly once), delivered.
  for (const [fault, anchor, naive] of [
    ['none', [1, 0, 0, 1, 1], [1, 0, 0, 1, 1]],
    ['kill-before-send', [1, 0, 0, 1, 1], [1, 0, 0, 1, 1]],
    ['kill-after-send', [1, 0, 0, 1, 0], [2, 1, 0, 0, 1]],
    ['seller-dies-after-settlement', [1, 0, 0, 1, 0], [1, 0, 1, 1, 0]],
    ['settle-200-no-transfer', [1, 0, 0, 1, 1], [0, 0, 0, 0, 1]],
    ['response-lost', [1, 0, 0, 1, 0], [2, 1, 0, 0, 1]],
    ['restart-during-recovery', [1, 0, 0, 1, 0], [2, 1, 0, 0, 1]],
  ] as const) {
    assert.deepEqual(row('anchor', fault), anchor, `Anchor, ${fault}`);
    assert.deepEqual(row('naive', fault), naive, `naive payer, ${fault}`);
  }
});

test('the results are written as a table and as JSON, and hold nothing that changes from run to run', () => {
  const folder = mkdtempSync(join(tmpdir(), 'bench-results-'));
  const again = mkdtempSync(join(tmpdir(), 'bench-results-'));
  writeResults(folder, first);
  writeResults(again, second);

  const table = readFileSync(join(folder, 'results.md'), 'utf8');
  assert.match(table, /\| Payer \| Payments intended \| Transfers on chain \| Duplicates \| Paid but not recorded \| Unknowns resolved \| Unknowns left \| Intents completed \| Delivered \|/);
  assert.match(table, /\| Anchor \| 7 \| 7 \| 0 \| 0 \| 5 \| 0 \| 7 \| 3 \|/);
  assert.match(table, /\| Naive payer \| 7 \| 9 \| 3 \| 1 \| 0 \| 5 \| 3 \| 6 \|/);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'results.json'), 'utf8')), first);

  for (const name of ['results.md', 'results.json']) {
    assert.equal(readFileSync(join(again, name), 'utf8'), readFileSync(join(folder, name), 'utf8'), `${name} is the same for the same seed`);
  }
  // No wallet, no transaction, no date: nothing a second run would change.
  assert.doesNotMatch(table + JSON.stringify(first), /0x[0-9a-fA-F]{8}|\d{4}-\d{2}-\d{2}T/);
});
