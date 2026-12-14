/**
 * A sale's id is derived from its key, so the same authorisation always
 * lands on the same sale, across restarts (docs/seller.md, section 4).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { saleIdFor } from '../src/index.ts';

const KEY = 'eip155:84532|0x036cbd53842c5426634e7929541ec2318f3dcf7e|0x1111111111111111111111111111111111111111|0x' + '9a'.repeat(32);

test('saleIdFor is "sale_" and the first 32 hex digits of the SHA-256 of the key', () => {
  const expected = `sale_${createHash('sha256').update(KEY, 'utf8').digest('hex').slice(0, 32)}`;
  assert.equal(saleIdFor(KEY), expected);
  assert.match(saleIdFor(KEY), /^sale_[0-9a-f]{32}$/);
});

test('the same key gives the same id, and another key another id', () => {
  assert.equal(saleIdFor(KEY), saleIdFor(String(KEY)));
  assert.notEqual(saleIdFor(KEY), saleIdFor(KEY.replace(/a$/, 'b')));
});

test('an empty or non-string key is refused', () => {
  assert.throws(() => saleIdFor(''));
  assert.throws(() => saleIdFor(undefined as unknown as string));
});
