/**
 * The counting behind the live benchmark. These tests are offline: they
 * hand the counting made-up chain logs. The live run itself (bench/live.ts)
 * has no automated test; it needs a network, a funded test wallet and a
 * real facilitator.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Totals } from '../benchmark.ts';
import { anchorOnChain, naiveOnChain, type ChainTransfer, type ChainUse } from '../live-count.ts';
import { renderLive, type LiveResults } from '../live-page.ts';
import { LIVE_FAULTS, schedule } from '../schedule.ts';

const transfer = (transaction: string, block: number): ChainTransfer => ({ transaction, block: BigInt(block), to: '0xseller', value: 10000n });
const use = (nonce: string, transaction: string): ChainUse => ({ nonce, transaction });

test('a live schedule holds only the faults that can be made against a real facilitator', () => {
  const faults = schedule('1', 30, LIVE_FAULTS);
  assert.equal(faults.length, 30);
  assert.deepEqual([...new Set(faults)].sort(), [...LIVE_FAULTS].sort());
  for (const fault of LIVE_FAULTS) assert.equal(faults.filter((f) => f === fault).length, 6);
  assert.ok(!(LIVE_FAULTS as readonly string[]).includes('settle-200-no-transfer'));
  assert.ok(!(LIVE_FAULTS as readonly string[]).includes('response-lost'));
  assert.deepEqual(schedule('1', 30, LIVE_FAULTS), faults, 'the same seed gives the same schedule');
});

test('Anchor, live: a payment is paid if its nonce was used, and any other transfer in its phase is an extra', () => {
  const nonces = ['0xn1', '0xn2', '0xn3'];
  const uses = [use('0xn1', '0xt1'), use('0xn3', '0xt3'), use('0xother', '0xt9')];
  const transfers = [transfer('0xt1', 11), transfer('0xt3', 14), transfer('0xt9', 15), transfer('0xlater', 40)];

  const counted = anchorOnChain(nonces.map((nonce) => [nonce]), { after: 10n, upTo: 20n }, transfers, uses);
  assert.deepEqual(counted.perPayment, [1, 0, 1]);
  assert.equal(counted.extra, 1, 'the transfer in the phase that no payment of Anchor accounts for');
  assert.deepEqual([...counted.transactions].sort(), ['0xt1', '0xt3']);
});

test('Anchor, live: a nonce used after the phase ended still counts for its payment', () => {
  const counted = anchorOnChain([['0xn1']], { after: 10n, upTo: 20n }, [transfer('0xt1', 33)], [use('0xn1', '0xt1')]);
  assert.deepEqual(counted.perPayment, [1]);
  assert.equal(counted.extra, 0);
});

test('naive payer, live: transfers are put down to the payment in whose block window they landed', () => {
  // The phase starts after block 100. Three payments, ending at blocks 110, 120 and 130.
  const boundaries = [100n, 110n, 120n, 130n];
  const transfers = [
    transfer('0xa', 100), //  the phase had not begun: not counted
    transfer('0xb', 105), //  payment 0
    transfer('0xc', 110), //  payment 0: a boundary block belongs to the payment that ended there
    transfer('0xd', 111), //  payment 1
    transfer('0xmine', 125), // Anchor's, by its nonce: left out
    transfer('0xe', 140), //  after the last window
  ];
  const counted = naiveOnChain(boundaries, transfers, new Set(['0xmine']));
  assert.deepEqual(counted.perPayment, [2, 1, 0]);
  assert.equal(counted.late, 1);
});

test('Anchor, live: an intended payment counts every attempt\'s nonce, so a retry after a failure is one payment and two would be a duplicate', () => {
  // Payment 0: one attempt, paid. Payment 1: the first attempt expired unused, the second was paid. Payment 2: two attempts, both paid.
  const attempts = [['0xn1'], ['0xn2a', '0xn2b'], ['0xn3a', '0xn3b']];
  const uses = [use('0xn1', '0xt1'), use('0xn2b', '0xt2'), use('0xn3a', '0xt3a'), use('0xn3b', '0xt3b')];
  const transfers = [transfer('0xt1', 11), transfer('0xt2', 30), transfer('0xt3a', 12), transfer('0xt3b', 31), transfer('0xstray', 32)];
  const counted = anchorOnChain(attempts, { after: 10n, upTo: 40n }, transfers, uses);
  assert.deepEqual(counted.perPayment, [1, 1, 2]);
  assert.equal(counted.extra, 1);
  assert.equal(counted.transactions.size, 4);
});

/** A run's results, made up: what the page is written from. */
function made(over: { anchorDelivered?: number; naiveDelivered?: number; naiveDeliveredAfterPayingTwice?: number } = {}): LiveResults {
  const totals = (delivered: number, duplicates: number): Totals => ({
    paymentsIntended: 30,
    transfersOnChain: 30 + duplicates,
    duplicates,
    paidNotRecorded: 0,
    unknownsResolved: 20,
    unknownsLeft: 0,
    recordedPaidNothingOnChain: 0,
    intentsCompleted: 28,
    delivered,
  });
  const cost = { transfers: 6, duplicates: 0, paidNotRecorded: 0, recordedPaidNothingOnChain: 0, completed: 6, delivered: 5, landed: 6 };
  return {
    date: '2026-12-08',
    network: 'Base Sepolia',
    facilitator: 'x402.org',
    seed: '1',
    payments: 30,
    asks: 3,
    payers: { anchor: totals(over.anchorDelivered ?? 20, 0), naive: totals(over.naiveDelivered ?? 25, 9) },
    byFault: LIVE_FAULTS.map((fault) => ({ fault, payments: 6, anchor: cost, naive: { ...cost, completed: 4, delivered: 6 } })),
    anchorMadeAgain: { intents: 5, payments: 6 },
    naiveDeliveredAfterPayingTwice: over.naiveDeliveredAfterPayingTwice ?? 7,
    checks: {
      faultsThatDidNotLand: { anchor: 0, naive: 0 },
      transfersNoPaymentAccountsFor: { anchor: 0, naive: 0 },
      transfersToAnotherAddressOrOfAnotherAmount: 0,
      walletSpentWhatTheTransfersAddUpTo: true,
      anchorCompletedPaymentsWhoseRecordedHashIsOnChain: '28 of 28',
    },
    notInTheSchedule: { facilitatorCallsWithNoAnswer: { anchor: 0, naive: 0 }, facilitatorCallsAnsweredWithAFailure: { anchor: 0, naive: 0 } },
    schedule: schedule('1', 30, LIVE_FAULTS),
  };
}

test('the live page has the completion columns: intents completed and delivered, for both payers and by fault', () => {
  const page = renderLive(made());
  assert.match(page, /\| Payer \| Payments intended \| Transfers on chain \| Duplicates \| Paid but not recorded \| Unknowns resolved \| Unknowns left \| Intents completed \| Delivered \|/);
  assert.match(page, /\| Anchor \| 30 \| 30 \| 0 \| 0 \| 20 \| 0 \| 28 \| 20 \|/);
  assert.match(page, /\| Naive payer \| 30 \| 39 \| 9 \| 0 \| 20 \| 0 \| 28 \| 25 \|/);
  assert.match(page, /\| Fault \| Payments \| Anchor: completed \| Anchor: delivered \| Naive: completed \| Naive: delivered \|/);
  assert.match(page, /\| `none` \| 6 \| 6 \| 5 \| 4 \| 6 \|/);
  // The asks: what Anchor's payer was asked again for, and what it made again.
  assert.match(page.replace(/\s+/g, ' '), /asked again, up to 3 times in all/);
  assert.match(page.replace(/\s+/g, ' '), /5 of Anchor's 30 intended payments were made again, in 6 new payments/);
});

test('when Anchor delivered less, the page says so and why: the naive payer got content by paying twice', () => {
  const lower = renderLive(made({ anchorDelivered: 20, naiveDelivered: 25, naiveDeliveredAfterPayingTwice: 7 })).replace(/\s+/g, ' ');
  assert.match(lower, /Anchor delivered less than the naive payer: 20 against 25/);
  assert.match(lower, /7 of the naive payer's 25 deliveries came after it had paid more than once/);
  const notLower = renderLive(made({ anchorDelivered: 26, naiveDelivered: 25 })).replace(/\s+/g, ' ');
  assert.doesNotMatch(notLower, /Anchor delivered less/);
});
