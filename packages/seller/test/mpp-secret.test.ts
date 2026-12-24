/**
 * The one secret that binds MPP challenges (docs/seller.md section 11): made
 * by the proxy at its first start, read at every later one, never printed,
 * and never replaced.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { challengeSecret, MPP_SECRET_FILE, SecretRefused } from '../src/mpp-secret.ts';

const folder = () => mkdtempSync(join(tmpdir(), 'anchor-mpp-secret-'));

test('the first start makes the secret: 32 random bytes, as hex, in a file of its own', () => {
  const path = join(folder(), MPP_SECRET_FILE);
  const made = challengeSecret(path);
  assert.equal(made.created, true);
  assert.equal(made.secret.length, 32);
  assert.match(readFileSync(path, 'utf8'), /^[0-9a-f]{64}\n$/);
  assert.equal(readFileSync(path, 'utf8').trim(), made.secret.toString('hex'));
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('two secrets are never the same', () => {
  const a = challengeSecret(join(folder(), MPP_SECRET_FILE));
  const b = challengeSecret(join(folder(), MPP_SECRET_FILE));
  assert.notEqual(a.secret.toString('hex'), b.secret.toString('hex'));
});

test('a later start reads the same secret and writes nothing', () => {
  const path = join(folder(), MPP_SECRET_FILE);
  const first = challengeSecret(path);
  const before = statSync(path).mtimeMs;
  const second = challengeSecret(path);
  assert.equal(second.created, false);
  assert.deepEqual(second.secret, first.secret);
  assert.equal(statSync(path).mtimeMs, before);
});

test('a file that is there is never replaced, even when it cannot be used', () => {
  for (const content of ['', 'short', 'g'.repeat(64), `${'ab'.repeat(32)}\n${'cd'.repeat(32)}\n`, `${'AB'.repeat(31)}\n`]) {
    const path = join(folder(), MPP_SECRET_FILE);
    writeFileSync(path, content);
    assert.throws(() => challengeSecret(path), SecretRefused, JSON.stringify(content));
    assert.equal(readFileSync(path, 'utf8'), content);
  }
});

test('a refusal never quotes what the file holds', () => {
  const path = join(folder(), MPP_SECRET_FILE);
  const almost = 'ab'.repeat(31);
  writeFileSync(path, almost);
  try {
    challengeSecret(path);
    assert.fail('it should have been refused');
  } catch (error) {
    assert.ok(error instanceof SecretRefused);
    assert.ok(!error.message.includes(almost));
    assert.ok(!error.message.includes('abab'));
  }
});

test('a folder that is not there is a refusal, not a crash', () => {
  assert.throws(() => challengeSecret(join(folder(), 'no-such-folder', MPP_SECRET_FILE)), SecretRefused);
});

test('a secret written in upper case, or without the last newline, is read', () => {
  const path = join(folder(), MPP_SECRET_FILE);
  writeFileSync(path, 'AB'.repeat(32));
  assert.equal(challengeSecret(path).secret.toString('hex'), 'ab'.repeat(32));
});
