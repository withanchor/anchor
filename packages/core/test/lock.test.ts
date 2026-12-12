/**
 * One writer per ledger.
 *
 * A ledger opened for writing takes a lock file beside it and holds it until
 * it is closed. A second writer does not open. Readers take no lock.
 *
 * A lock left behind by a process that is gone is taken over only where no
 * real funds are involved, and only when it is certain the process is gone.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Ledger, LedgerLocked, LedgerNetworkMismatch, LOCK_SUFFIX, type PaymentRequest } from '../src/index.ts';

const TEST = { id: 'test:one', realFunds: false };
const REAL = { id: 'test:real', realFunds: true };
const INDEX = pathToFileURL(join(import.meta.dirname, '..', 'src', 'index.ts')).href;

const fresh = (name = 'lock.ledger.jsonl') => join(mkdtempSync(join(tmpdir(), 'lock-')), name);

const request = (): PaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: '0xServiceWallet', amount: '1000000', asset: 'USDC' });

/** The id of a process that has ended. */
function deadPid(): number {
  const ended = spawnSync(process.execPath, ['-e', '']);
  assert.equal(ended.status, 0);
  return ended.pid;
}

/** A lock as a writer leaves it, for the process `pid`. */
function leaveLock(path: string, over: Record<string, unknown> = {}): string {
  const text = `${JSON.stringify({ pid: deadPid(), started: '2026-12-01T00:00:00.000Z', taken: '2026-12-01T00:00:01.000Z', host: hostname(), platform: process.platform, ...over })}\n`;
  writeFileSync(path + LOCK_SUFFIX, text);
  return text;
}

function locked(open: () => Ledger): LedgerLocked {
  try {
    open().close();
  } catch (error) {
    assert.ok(error instanceof LedgerLocked, `expected LedgerLocked, got ${String(error)}`);
    return error;
  }
  return assert.fail('the ledger opened, and it should have been refused');
}

test('lock: a second writer on the same file is refused, and the first goes on', () => {
  const path = fresh();
  const first = new Ledger(path, TEST);
  first.create('p1', request());

  const refused = locked(() => new Ledger(path, TEST));
  assert.equal(refused.path, path);
  assert.equal(refused.holder.pid, process.pid);
  assert.equal(refused.running, true);
  assert.match(refused.message, /another writer/);
  assert.match(refused.message, new RegExp(`process ${process.pid}\\b`));

  first.create('p2', request());
  assert.equal(first.all().length, 2);
  first.close();
  assert.equal(Ledger.read(path, TEST).length, 2, 'nothing the refused writer did reached the file');
});

test('lock: the lock goes when the writer closes, and the next writer opens', () => {
  const path = fresh();
  const first = new Ledger(path, TEST);
  assert.equal(existsSync(path + LOCK_SUFFIX), true);
  first.close();
  assert.equal(existsSync(path + LOCK_SUFFIX), false);
  const second = new Ledger(path, TEST);
  second.create('p1', request());
  second.close();
  assert.equal(existsSync(path + LOCK_SUFFIX), false);
});

test('lock: closing twice is harmless, and never removes the next writer\'s lock', () => {
  const path = fresh();
  const first = new Ledger(path, TEST);
  first.close();
  const second = new Ledger(path, TEST);
  first.close();
  assert.equal(existsSync(path + LOCK_SUFFIX), true, 'the lock is the second writer\'s now');
  locked(() => new Ledger(path, TEST));
  second.close();
});

test('lock: a reader opens while a writer holds the lock, and takes none', () => {
  const path = fresh();
  const writer = new Ledger(path, TEST);
  writer.create('p1', request());
  assert.equal(Ledger.read(path, TEST).length, 1);
  assert.equal(new Ledger(path, TEST, 'read').all().length, 1);
  writer.close();
  // A reader of a file nobody is writing leaves no lock behind.
  assert.equal(Ledger.read(path, TEST).length, 1);
  assert.equal(existsSync(path + LOCK_SUFFIX), false);
});

test('lock: an open that fails for another reason lets go of the lock', () => {
  const path = fresh();
  writeFileSync(path, 'this is not a ledger line\n{"seq":2}\n');
  assert.throws(() => new Ledger(path, TEST), /cannot be read/);
  assert.equal(existsSync(path + LOCK_SUFFIX), false);
});

test('lock: a ledger of another network is refused as that, and the lock is not touched', () => {
  const path = fresh();
  const writer = new Ledger(path, TEST);
  const before = readFileSync(path + LOCK_SUFFIX, 'utf8');
  assert.throws(() => new Ledger(path, { id: 'test:two', realFunds: false }), LedgerNetworkMismatch);
  assert.throws(() => new Ledger(path), LedgerNetworkMismatch);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), before);
  writer.close();
});

test('lock: on a test network, a lock left by a process that is gone is taken over', () => {
  const path = fresh();
  new Ledger(path, TEST).close();
  leaveLock(path);
  const ledger = new Ledger(path, TEST);
  ledger.create('p1', request());
  assert.equal(JSON.parse(readFileSync(path + LOCK_SUFFIX, 'utf8')).pid, process.pid);
  ledger.close();
  assert.equal(existsSync(path + LOCK_SUFFIX), false);
});

test('lock: the same holds for a ledger that names no network, and for a file that is not there yet', () => {
  const unbound = fresh();
  leaveLock(unbound);
  new Ledger(unbound).close();
  const notYet = fresh();
  leaveLock(notYet);
  new Ledger(notYet, TEST).close();
});

test('lock: where funds are real, a lock left behind is reported and never removed', () => {
  const path = fresh('real.ledger.jsonl');
  new Ledger(path, REAL).close();
  const left = leaveLock(path);

  const refused = locked(() => new Ledger(path, REAL));
  assert.equal(refused.running, false);
  assert.match(refused.message, /not running/);
  assert.match(refused.message, /remove the file yourself/);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left);

  // Nor by a writer that names another network, or none: those are refused for what they are.
  assert.throws(() => new Ledger(path, TEST), LedgerNetworkMismatch);
  assert.throws(() => new Ledger(path), LedgerNetworkMismatch);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left);
});

test('lock: a real-funds ledger that is not there yet has its lock left alone too', () => {
  const path = fresh('real.ledger.jsonl');
  const left = leaveLock(path);
  locked(() => new Ledger(path, REAL));
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left);
  assert.equal(existsSync(path), false, 'nothing was made');
});

test('lock: a lock that cannot be judged is never taken over', () => {
  const cases: Array<[string, Record<string, unknown> | string]> = [
    ['another machine', { host: `${hostname()}-elsewhere` }],
    ['another operating system', { platform: process.platform === 'win32' ? 'linux' : 'win32' }],
    ['no machine named', { host: undefined }],
    ['no process named', { pid: undefined }],
    ['a process that is running', { pid: process.pid }],
    ['a process id that is not one', { pid: -1 }],
    ['an empty file', ''],
    ['not JSON', 'pid 12\n'],
  ];
  for (const [why, lock] of cases) {
    const path = fresh();
    new Ledger(path, TEST).close();
    const left = typeof lock === 'string' ? (writeFileSync(path + LOCK_SUFFIX, lock), lock) : leaveLock(path, lock);
    locked(() => new Ledger(path, TEST));
    assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left, why);
  }
});

test('lock: a process id from another machine or operating system says nothing here, so whether it runs cannot be told', () => {
  // This process's own id is certainly running here. Named by a lock from elsewhere, it is someone else's process.
  const elsewhere: Array<[string, Record<string, unknown>]> = [
    ['another machine', { pid: process.pid, host: `${hostname()}-elsewhere` }],
    ['another operating system', { pid: process.pid, platform: process.platform === 'win32' ? 'linux' : 'win32' }],
    ['another machine, with an id that is free here', { pid: deadPid(), host: `${hostname()}-elsewhere` }],
  ];
  for (const [why, over] of elsewhere) {
    for (const funds of [TEST, REAL]) {
      const path = fresh();
      const left = leaveLock(path, over);
      const refused = locked(() => new Ledger(path, funds));
      assert.equal(refused.running, undefined, `${why}, ${funds.id}`);
      assert.doesNotMatch(refused.message, /That process is not running|A process with that id is running/, `${why}, ${funds.id}`);
      assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left, `${why}, ${funds.id}: never taken over`);
    }
  }

  // The same id, named by a lock from this machine, is asked about here.
  const path = fresh();
  leaveLock(path, { pid: process.pid });
  assert.equal(locked(() => new Ledger(path, TEST)).running, true);
});

test('lock: a takeover that another writer has begun is left to it', () => {
  const path = fresh();
  new Ledger(path, TEST).close();
  const left = leaveLock(path);
  // What a writer holds for the moment it replaces a lock left behind.
  writeFileSync(`${path}${LOCK_SUFFIX}.takeover`, '');
  const refused = locked(() => new Ledger(path, TEST));
  assert.match(refused.message, /takeover/);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left);
});

const CHILD = `
  import { Ledger } from ${JSON.stringify(INDEX)};
  const [path, real, hold] = process.argv.slice(1);
  let ledger;
  try {
    ledger = new Ledger(path, { id: real === 'real' ? 'test:real' : 'test:one', realFunds: real === 'real' });
  } catch (error) {
    console.log('refused ' + error.constructor.name);
    process.exit(3);
  }
  console.log('opened');
  setTimeout(() => {}, Number(hold));
`;

function child(path: string, kind: 'test' | 'real', holdMs: number) {
  const running = spawn(process.execPath, ['--input-type=module', '-e', CHILD, path, kind, String(holdMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  running.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()));
  const opened = new Promise<boolean>((resolve) => {
    running.stdout.on('data', () => {
      if (said.includes('opened')) resolve(true);
      if (said.includes('refused')) resolve(false);
    });
    running.on('exit', () => resolve(said.includes('opened')));
  });
  const ended = new Promise<void>((resolve) => running.on('exit', () => resolve()));
  return { running, opened, ended, said: () => said };
}

test('lock: a writer in another process is refused while the first holds the ledger, and a killed writer\'s lock is taken over', async () => {
  const path = fresh();
  const first = child(path, 'test', 60_000);
  assert.equal(await first.opened, true);

  const refused = locked(() => new Ledger(path, TEST));
  assert.equal(refused.holder.pid, first.running.pid);
  assert.equal(refused.running, true);

  // Killed: it gets no chance to let go, and the lock stays.
  first.running.kill('SIGKILL');
  await first.ended;
  assert.equal(existsSync(path + LOCK_SUFFIX), true);

  const next = new Ledger(path, TEST);
  next.create('p1', request());
  next.close();
});

test('lock: where funds are real, a killed writer\'s lock stops the next one', async () => {
  const path = fresh('real.ledger.jsonl');
  const first = child(path, 'real', 60_000);
  assert.equal(await first.opened, true);
  first.running.kill('SIGKILL');
  await first.ended;
  const left = readFileSync(path + LOCK_SUFFIX, 'utf8');
  const refused = locked(() => new Ledger(path, REAL));
  assert.equal(refused.running, false);
  assert.equal(readFileSync(path + LOCK_SUFFIX, 'utf8'), left);
});

test('lock: of several writers that find the same lock left behind, one opens', async () => {
  const path = fresh();
  new Ledger(path, TEST).close();
  leaveLock(path);
  const racers = Array.from({ length: 6 }, () => child(path, 'test', 60_000));
  const opened = await Promise.all(racers.map((racer) => racer.opened));
  assert.equal(opened.filter(Boolean).length, 1, racers.map((racer) => racer.said().trim()).join(' | '));
  for (const racer of racers) racer.running.kill('SIGKILL');
  await Promise.all(racers.map((racer) => racer.ended));
});
