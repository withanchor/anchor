/**
 * The supervisor and the lock a killed payer leaves on its ledger.
 *
 * A payer killed on purpose leaves its ledger's lock behind. The ledger takes
 * such a lock over by itself when the system says no process has the id the
 * lock names. But an id is given out again once its process has ended, and on
 * Windows that is soon, often to the next payer started a moment later. The
 * ledger then sees the id running and refuses, which is right for it: it
 * cannot tell a new holder of the id from a live writer. These tests show that
 * refusal, with a running process standing in for whatever was given the id,
 * and that the supervisor, which saw its payer end, removes that lock itself.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOCK_SUFFIX, Ledger, type Network } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { clearLeftLock, runLife, type Target } from '../supervisor.ts';

const PAYER = fileURLToPath(new URL('./ledger-payer.ts', import.meta.url));
const TESTNET = networkNamed('base-sepolia');
/** Made up for the test: a network with real funds, and one other than the payer's. Nothing here touches a real one. */
const REAL: Network = { id: 'test:real', realFunds: true };
const OTHER: Network = { id: 'test:other', realFunds: false };

const fresh = () => join(mkdtempSync(join(tmpdir(), 'anchor-supervisor-')), 'payer.ledger.jsonl');

/** The id of a process that has ended. */
function deadPid(): number {
  const ended = spawnSync(process.execPath, ['-e', '']);
  assert.equal(ended.status, 0);
  return ended.pid;
}

/** A lock as a killed writer on this machine leaves it, naming the process `pid`. */
function leaveLock(path: string, pid: number, over: Record<string, unknown> = {}): string {
  const text = `${JSON.stringify({ pid, started: '2026-12-01T00:00:00.000Z', taken: '2026-12-01T00:00:01.000Z', host: hostname(), platform: process.platform, ...over })}\n`;
  writeFileSync(path + LOCK_SUFFIX, text);
  return text;
}

/** A ledger with one write in it, bound to `network`, and closed. */
function made(path: string, network: Network = TESTNET): void {
  new Ledger(path, network).close();
}

/** The payer's last word, from one life that ran to its end. */
async function said(lane: Target, path: string, watch = false): Promise<string> {
  const life = await runLife(lane, { script: PAYER, args: [path, 'close'], ledger: watch ? { path, network: TESTNET } : undefined });
  assert.equal(life.killed, false);
  return (life.lines.at(-1) ?? '').replace(/^result /, '');
}

test('supervisor: a lock whose id has been given to a running process stops the next life', async () => {
  // The cause of the flake: the killed payer's id now belongs to a running
  // process (here, this one), so the ledger cannot tell it is gone.
  const path = fresh();
  made(path);
  const left = leaveLock(path, process.pid);
  assert.equal(await said({}, path), 'refused LedgerLocked');
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left);
  // The same lock with an id no process has is taken over, as it should be.
  leaveLock(path, deadPid());
  assert.equal(await said({}, path), 'opened');
});

test('supervisor: the lock of a payer it killed is gone before the next life, and that life opens', async () => {
  const path = fresh();
  const lane: Target = {};
  const life = await runLife(lane, { script: PAYER, args: [path, 'wait'], ledger: { path, network: TESTNET } });
  assert.equal(life.killed, true);
  assert.equal(life.at, 'opened');
  assert.equal(existsSync(path + LOCK_SUFFIX), false, 'the killed payer\'s lock is removed by the supervisor');
  assert.equal(await said(lane, path, true), 'opened');
});

test('supervisor: the killed payer\'s lock is removed whether or not its id is running now', () => {
  // A running process stands in for the next holder of the killed payer's id.
  const path = fresh();
  made(path);
  leaveLock(path, process.pid);
  assert.equal(clearLeftLock(path, TESTNET, process.pid), true);
  assert.equal(existsSync(path + LOCK_SUFFIX), false);
  new Ledger(path, TESTNET).close();
});

test('supervisor: a lock that names any other process, or another machine, is left alone', () => {
  const path = fresh();
  made(path);
  const other = leaveLock(path, process.pid);
  assert.equal(clearLeftLock(path, TESTNET, deadPid()), false);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), other);

  const elsewhere = leaveLock(path, process.pid, { host: `not-${hostname()}` });
  assert.equal(clearLeftLock(path, TESTNET, process.pid), false);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), elsewhere);

  const unread = 'not a lock\n';
  writeFileSync(path + LOCK_SUFFIX, unread);
  assert.equal(clearLeftLock(path, TESTNET, process.pid), false);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), unread);
});

test('supervisor: where funds are real, or the ledger belongs to another network, the lock is never removed', () => {
  // A payer on a network with real funds: its lock stays, whoever left it.
  const real = fresh();
  made(real, REAL);
  const left = leaveLock(real, process.pid);
  assert.equal(clearLeftLock(real, REAL, process.pid), false);
  assert.equal(readFileSync(real + LOCK_SUFFIX, 'utf8'), left);
  // A ledger bound to another network than the payer's is not the payer's to judge.
  const other = fresh();
  made(other, OTHER);
  const there = leaveLock(other, process.pid);
  assert.equal(clearLeftLock(other, TESTNET, process.pid), false);
  assert.equal(readFileSync(other + LOCK_SUFFIX, 'utf8'), there);
});

test('supervisor: with no lock there, nothing is done', () => {
  const path = fresh();
  assert.equal(clearLeftLock(path, TESTNET, process.pid), false);
  made(path);
  assert.equal(clearLeftLock(path, TESTNET, process.pid), false);
});
