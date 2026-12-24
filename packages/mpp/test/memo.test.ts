/**
 * The attribution memo, by the layout in the Tempo charge specification.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, stringToHex } from 'viem';
import { attributionMemo, isAttributionMemoFor, isMemo } from '../src/index.ts';

const first = (text: string, bytes: number) => keccak256(stringToHex(text)).slice(2, 2 + bytes * 2);

test('the tag is the first four bytes of keccak256("mpp")', () => {
  assert.equal(first('mpp', 4), 'ef1ed712');
});

test('32 bytes: tag, version, ten bytes of the realm, ten zero bytes, seven bytes of the challenge id', () => {
  const memo = attributionMemo('api.example.com', 'kM9xPqWvT2nJrHsY4aDfEb');
  assert.ok(isMemo(memo));
  assert.equal(memo.length, 2 + 64);
  assert.equal(memo.slice(2, 10), 'ef1ed712');
  assert.equal(memo.slice(10, 12), '01');
  assert.equal(memo.slice(12, 32), first('api.example.com', 10));
  assert.equal(memo.slice(32, 52), '0'.repeat(20));
  assert.equal(memo.slice(52), first('kM9xPqWvT2nJrHsY4aDfEb', 7));
});

test('the memo of the payment on record: the realm\'s ten bytes are the ones on the chain', () => {
  // transferWithMemo in 0xb660bb1e…332eb carried 0xef1ed712018641d324c037d8e4d3df00000000000000000000695990273f8b63, for the realm "piece0.anchor.test".
  const onChain = '0xef1ed712018641d324c037d8e4d3df00000000000000000000695990273f8b63';
  assert.equal(attributionMemo('piece0.anchor.test', 'any').slice(0, 52), onChain.slice(0, 52));
});

test('a realm is hashed as its UTF-8 bytes', () => {
  assert.equal(attributionMemo('café.example', 'x').slice(12, 32), keccak256(new TextEncoder().encode('café.example')).slice(2, 22));
});

test('another realm or another challenge gives another memo', () => {
  const memo = attributionMemo('a.example', 'one');
  assert.notEqual(memo, attributionMemo('b.example', 'one'));
  assert.notEqual(memo, attributionMemo('a.example', 'two'));
  assert.equal(memo, attributionMemo('a.example', 'one'));
  assert.throws(() => attributionMemo('', 'one'), /realm/);
  assert.throws(() => attributionMemo('a.example', ''), /id/);
});

test('a seller recognises the memo of its challenge, whoever the client says it is', () => {
  const memo = attributionMemo('a.example', 'one');
  assert.ok(isAttributionMemoFor(memo, 'a.example', 'one'));
  assert.ok(isAttributionMemoFor(memo.toUpperCase().replace('0X', '0x'), 'a.example', 'one'));
  // Another client's ten bytes in the middle change nothing.
  const named = `${memo.slice(0, 32)}${first('some-client', 10)}${memo.slice(52)}`;
  assert.ok(isAttributionMemoFor(named, 'a.example', 'one'));
  assert.ok(!isAttributionMemoFor(memo, 'a.example', 'two'));
  assert.ok(!isAttributionMemoFor(memo, 'b.example', 'one'));
  assert.ok(!isAttributionMemoFor(`0xef1ed71202${memo.slice(12)}`, 'a.example', 'one'), 'another version');
  assert.ok(!isAttributionMemoFor(memo.slice(0, 64), 'a.example', 'one'), 'too short');
  assert.ok(!isAttributionMemoFor(undefined, 'a.example', 'one'));
  assert.ok(!isAttributionMemoFor(`0x${'00'.repeat(32)}`, 'a.example', 'one'));
});
