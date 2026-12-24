/**
 * The values of a payment that recovery must be able to work out again from
 * the ledger alone: the nonce and the two times.
 *
 * The fixture is one payment made on Tempo's test network on 2026-12-24,
 * transaction 0xb660bb1e9f069242d5195b08d572a8361fe82f1f4c09e20a9d83c9ad5c7332eb.
 * What is pinned here is what that transaction carries on the chain.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { CLOCK_SKEW_SECONDS, DEFAULT_VALIDITY_SECONDS, MAX_NONCE, MAX_VALIDITY_SECONDS, tempoNonceFor, windowFor } from '../src/index.ts';

const ON_CHAIN = {
  reference: 'piece0-dd56b8bf7ec45a88',
  intentAt: '2026-12-24T19:30:18.000Z',
  nonce: 0x1884817d8eef51n,
  validBefore: 0x6b2d7306,
  validAfter: 0x6b2d7072,
};

test('the nonce of the payment on record comes out the same, for ever', () => {
  assert.equal(tempoNonceFor(ON_CHAIN.reference), ON_CHAIN.nonce);
});

test('the nonce is the first 53 bits of sha256("anchor/mpp/v1/" + reference)', () => {
  for (const reference of ['a', 'pay_01', randomUUID(), 'x'.repeat(200)]) {
    const digest = createHash('sha256').update(`anchor/mpp/v1/${reference}`).digest();
    // Worked out another way: the first seven bytes, less the last three bits.
    let expected = 0n;
    for (const byte of digest.subarray(0, 7)) expected = (expected << 8n) | BigInt(byte);
    expected >>= 3n;
    assert.equal(tempoNonceFor(reference), expected, reference);
  }
});

test('a nonce is always a whole number a seller can hold exactly', () => {
  assert.equal(MAX_NONCE, 2n ** 53n - 1n);
  assert.equal(MAX_NONCE, BigInt(Number.MAX_SAFE_INTEGER));
  let largest = 0n;
  for (let i = 0; i < 20_000; i++) {
    const nonce = tempoNonceFor(`reference-${i}`);
    assert.ok(nonce >= 0n && nonce <= MAX_NONCE, `reference-${i} gives ${nonce}`);
    if (nonce > largest) largest = nonce;
  }
  // The whole range is used: among 20,000 one lies in the top thousandth.
  assert.ok(largest > (MAX_NONCE / 1000n) * 999n, `the largest was ${largest}`);
});

test('one reference, one nonce; another reference, another nonce', () => {
  assert.equal(tempoNonceFor('same'), tempoNonceFor('same'));
  assert.notEqual(tempoNonceFor('same'), tempoNonceFor('same '));
  assert.throws(() => tempoNonceFor(''), /reference/);
  assert.throws(() => tempoNonceFor(7 as unknown as string), /reference/);
});

test('the times of the payment on record come out the same', () => {
  assert.deepEqual(windowFor(ON_CHAIN.intentAt, DEFAULT_VALIDITY_SECONDS), { validAfter: ON_CHAIN.validAfter, validBefore: ON_CHAIN.validBefore });
});

test('valid from the clock allowance before the intent, until the validity after it', () => {
  const intent = Date.parse('2027-01-02T03:04:05.678Z');
  const at = Math.floor(intent / 1000);
  assert.equal(CLOCK_SKEW_SECONDS, 600);
  assert.equal(DEFAULT_VALIDITY_SECONDS, 60);
  assert.deepEqual(windowFor(new Date(intent).toISOString(), 60), { validAfter: at - 600, validBefore: at + 60 });
  assert.deepEqual(windowFor(new Date(intent).toISOString(), 25), { validAfter: at - 600, validBefore: at + 25 });
});

test('a challenge that ends sooner ends the payment sooner, and never later', () => {
  const iso = '2027-01-02T03:04:05.000Z';
  const at = Date.parse(iso) / 1000;
  assert.equal(windowFor(iso, 60, at + 30).validBefore, at + 30);
  assert.equal(windowFor(iso, 60, at + 60).validBefore, at + 60);
  assert.equal(windowFor(iso, 60, at + 3600).validBefore, at + 60);
  // The start never moves: recovery matches on it without knowing the challenge.
  assert.equal(windowFor(iso, 60, at + 30).validAfter, at - 600);
});

test('a validity the chain would refuse, or no time at all, is refused here', () => {
  const iso = '2027-01-02T03:04:05.000Z';
  const at = Date.parse(iso) / 1000;
  // Tempo includes an expiring transaction only within 300 seconds of its deadline.
  assert.ok(MAX_VALIDITY_SECONDS < 300);
  assert.throws(() => windowFor(iso, MAX_VALIDITY_SECONDS + 1), /validity/);
  assert.throws(() => windowFor(iso, 0), /validity/);
  assert.throws(() => windowFor(iso, 1.5), /validity/);
  assert.throws(() => windowFor('yesterday', 60), /intent/);
  assert.throws(() => windowFor(iso, 60, at), /expire/);
  assert.throws(() => windowFor(iso, 60, at - 5), /expire/);
  assert.throws(() => windowFor(iso, 60, Number.NaN), /expire/);
  assert.doesNotThrow(() => windowFor(iso, MAX_VALIDITY_SECONDS));
});
