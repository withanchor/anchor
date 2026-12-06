/**
 * The counting behind the live benchmark. These tests are offline: they
 * hand the counting made-up chain logs. The live run itself (bench/live.ts)
 * has no automated test; it needs a network, a funded test wallet and a
 * real facilitator.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchorOnChain, naiveOnChain, type ChainTransfer, type ChainUse } from '../live-count.ts';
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

  const counted = anchorOnChain(nonces, { after: 10n, upTo: 20n }, transfers, uses);
  assert.deepEqual(counted.perPayment, [1, 0, 1]);
  assert.equal(counted.extra, 1, 'the transfer in the phase that no payment of Anchor accounts for');
  assert.deepEqual([...counted.transactions].sort(), ['0xt1', '0xt3']);
});

test('Anchor, live: a nonce used after the phase ended still counts for its payment', () => {
  const counted = anchorOnChain(['0xn1'], { after: 10n, upTo: 20n }, [transfer('0xt1', 33)], [use('0xn1', '0xt1')]);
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
