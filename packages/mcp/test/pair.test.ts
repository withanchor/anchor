/**
 * A ledger that is one of two, and the programs that would open it alone.
 *
 * Real files throughout. The programs that refuse are tested where they
 * are: the server and the wrapper in serve-both.test.ts and
 * `packages/fetch`, `send` and `receipt` in `packages/cli`. Here: what the
 * files say, when they are written, and what stops at them.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger, LedgerLocked, LedgerNetworkMismatch, LOCK_SUFFIX } from '@withanchor/core';
import { mppNetworkNamed } from '@withanchor/mpp';
import { networkNamed } from '@withanchor/x402';
import { BothLedgers } from '../src/both.ts';
import { openAlone, PAIR_SUFFIX, PairedLedger } from '../src/index.ts';

const BASE = networkNamed('base-sepolia');
const TEMPO = mppNetworkNamed('tempo-moderato');

const folder = () => mkdtempSync(join(tmpdir(), 'pair-'));
const at = (dir: string, names: [string, string] = ['base.ledger.jsonl', 'tempo.ledger.jsonl']) => ({ x402: { path: join(dir, names[0]), network: BASE }, mpp: { path: join(dir, names[1]), network: TEMPO } });
const filesIn = (dir: string) => readdirSync(dir).sort();
const BOTH = ['base.ledger.jsonl', 'base.ledger.jsonl.pair', 'tempo.ledger.jsonl', 'tempo.ledger.jsonl.pair'];
/** A folder with two ledgers that were held together, and are not any more. */
function held(): { dir: string; files: ReturnType<typeof at> } {
  const dir = folder();
  const files = at(dir);
  BothLedgers.open(files).close();
  return { dir, files };
}
const refusal = (work: () => unknown): PairedLedger => {
  try {
    work();
  } catch (error) {
    assert.ok(error instanceof PairedLedger, `${(error as Error).stack}`);
    return error;
  }
  return assert.fail('it was opened');
};

test('two ledgers opened together have a file each that names the other, before anyone has the ledgers', () => {
  const dir = folder();
  const files = at(dir);
  const both = BothLedgers.open(files);
  // On disk while the ledgers are only just open, and nothing is in either.
  assert.deepEqual(filesIn(dir), [...BOTH, 'base.ledger.jsonl.lock', 'tempo.ledger.jsonl.lock'].sort());
  assert.equal(both.x402.ledger.all().length + both.mpp.ledger.all().length, 0);
  both.close();
  assert.deepEqual(filesIn(dir), BOTH);
  const said = (name: string) => JSON.parse(readFileSync(join(dir, name + PAIR_SUFFIX), 'utf8')) as Record<string, unknown>;
  assert.deepEqual({ ...said('base.ledger.jsonl'), about: '' }, { anchor_ledger_pair: 1, about: '', network: 'eip155:84532', other: { network: 'tempo:42431', ledger: 'tempo.ledger.jsonl' } });
  assert.deepEqual({ ...said('tempo.ledger.jsonl'), about: '' }, { anchor_ledger_pair: 1, about: '', network: 'tempo:42431', other: { network: 'eip155:84532', ledger: 'base.ledger.jsonl' } });
  assert.match(String(said('base.ledger.jsonl').about), /Do not remove it unless you mean to go back to one network/);
  // Opened again, they are as they were.
  const before = readFileSync(files.x402.path + PAIR_SUFFIX, 'utf8');
  BothLedgers.open(files).close();
  assert.equal(readFileSync(files.x402.path + PAIR_SUFFIX, 'utf8'), before);
});

test('a stop between the two files is made good by the next start for both, and stops a start for one meanwhile', () => {
  for (const missing of ['x402', 'mpp'] as const) {
    const { dir, files } = held();
    const there = missing === 'x402' ? 'mpp' : 'x402';
    rmSync(files[missing].path + PAIR_SUFFIX);
    // As a stop in the middle of writing leaves it: the unfinished file under its other name.
    writeFileSync(`${files[missing].path + PAIR_SUFFIX}.tmp`, '{"anchor_led');
    refusal(() => openAlone(files[there].path, files[there].network));
    const both = BothLedgers.open(files);
    assert.ok(existsSync(files[missing].path + PAIR_SUFFIX), 'written before the ledgers were handed over');
    both.close();
    assert.deepEqual(filesIn(dir), BOTH);
    refusal(() => openAlone(files[missing].path, files[missing].network));
  }
});

test('if a file cannot be written, neither ledger is handed over and neither is left locked', () => {
  const dir = folder();
  const files = at(dir);
  // The place of the second file's unfinished name is taken by a folder.
  mkdirSync(`${files.mpp.path + PAIR_SUFFIX}.tmp`);
  assert.throws(() => BothLedgers.open(files), /EISDIR|EPERM|EACCES/);
  assert.ok(!existsSync(files.x402.path + LOCK_SUFFIX) && !existsSync(files.mpp.path + LOCK_SUFFIX));
  assert.ok(!existsSync(files.mpp.path + PAIR_SUFFIX));
});

test('one of the two is not opened alone, whichever, and the refusal makes and changes nothing', () => {
  const { dir, files } = held();
  for (const [mine, other] of [['x402', 'mpp'], ['mpp', 'x402']] as const) {
    const { message, forAgent } = refusal(() => openAlone(files[mine].path, files[mine].network));
    // Why, which settings are missing, and how a person goes back, with what that gives up.
    assert.ok(message.includes(`the ledger ${files[mine].path} is one of two`), message);
    assert.match(message, /could be paid for a second time, so nothing is opened and nothing is paid/);
    assert.ok(message.includes(`ANCHOR_SECOND_NETWORK=${files[other].network.name}, `), message);
    assert.ok(message.includes('ANCHOR_SECOND_LEDGER_PATH=') && message.includes('ANCHOR_SECOND_POLICY_FILE'), message);
    assert.ok(message.includes('To go back to one network, a person removes both files'), message);
    assert.ok(message.includes(`${files[mine].network.name === 'base-sepolia' ? 'base' : 'tempo'}.ledger.jsonl.pair and `), message);
    assert.match(message, /the same purchase, under the same intent id too, is paid for again if it is asked for/);
    // An agent is not told how.
    assert.match(forAgent, /one of two/);
    assert.doesNotMatch(forAgent, /remove|\.pair|delete/);
    assert.deepEqual(filesIn(dir), BOTH);
  }
  // Reading is as it was.
  assert.deepEqual(Ledger.read(files.x402.path, BASE), []);
  BothLedgers.read(files);
});

test('it is refused whatever the other ledger holds, open or paid or nothing, and when it is gone', () => {
  const { files } = held();
  const tempo = new Ledger(files.mpp.path, TEMPO);
  const id = randomUUID();
  tempo.create(id, { idempotencyKey: id, agentId: 'agent', destination: '0x0', amount: '1', asset: 'OUSD', intentId: 'order-1' });
  for (const step of [() => {}, () => tempo.transition(id, 'authorized', 'reported', { policyId: 'p', policyVersion: 1 }), () => tempo.transition(id, 'submitting', 'reported', { provider: 'mpp' }), () => tempo.transition(id, 'completed', 'verified')]) {
    step();
    refusal(() => openAlone(files.x402.path, BASE));
  }
  tempo.close();
  rmSync(files.mpp.path);
  refusal(() => openAlone(files.x402.path, BASE));
  // And two networks do not start on a ledger that is gone: opening it would make an empty one.
  for (const gone of ['mpp', 'x402'] as const) {
    const w = held();
    rmSync(w.files[gone].path);
    assert.match(refusal(() => BothLedgers.open(w.files)).message, /is not there\. What it held is not known/);
    assert.ok(!existsSync(w.files[gone].path), 'and none was made');
    rmSync(w.files[gone].path + PAIR_SUFFIX);
    refusal(() => BothLedgers.open(w.files));
    assert.ok(!existsSync(w.files[gone].path));
  }
});

test('two ledgers that were not held together are not opened together, whichever of them was in a pair', () => {
  const { dir, files } = held();
  const other = at(dir, ['base-2.ledger.jsonl', 'tempo-2.ledger.jsonl']);
  for (const wrong of [{ x402: files.x402, mpp: other.mpp }, { x402: other.x402, mpp: files.mpp }]) {
    const { message, forAgent } = refusal(() => BothLedgers.open(wrong));
    assert.match(message, /was held together with .*These settings name .*-2\.ledger\.jsonl/);
    assert.doesNotMatch(forAgent, /remove|\.pair/);
    assert.deepEqual(filesIn(dir), BOTH, 'no ledger was made');
  }
  // Two pairs, crossed.
  BothLedgers.open(other).close();
  refusal(() => BothLedgers.open({ x402: files.x402, mpp: other.mpp }));
  // One ledger under both networks is no pair.
  assert.throws(() => BothLedgers.open({ x402: files.x402, mpp: { path: files.x402.path, network: TEMPO } }), /one ledger|belongs to the network/);
});

test('ledgers that were each used alone before can be put together, and with both files removed each is one of one again', () => {
  const dir = folder();
  const files = at(dir);
  openAlone(files.x402.path, BASE).close();
  openAlone(files.mpp.path, TEMPO).close();
  assert.deepEqual(filesIn(dir), ['base.ledger.jsonl', 'tempo.ledger.jsonl'], 'one network leaves no such file');
  BothLedgers.open(files).close();
  refusal(() => openAlone(files.x402.path, BASE));
  // What the message says a person does.
  for (const { path } of Object.values(files)) rmSync(path + PAIR_SUFFIX);
  openAlone(files.x402.path, BASE).close();
  openAlone(files.mpp.path, TEMPO).close();
});

test('a folder with both can be moved, renamed or copied as a whole; a ledger moved out of it cannot be used by itself or with a new partner', () => {
  const { dir } = held();
  const moved = join(folder(), 'other place');
  renameSync(dir, moved);
  const files = at(moved);
  BothLedgers.open(files).close();
  refusal(() => openAlone(files.x402.path, BASE));
  const copy = join(folder(), 'copy');
  cpSync(moved, copy, { recursive: true });
  BothLedgers.open(at(copy)).close();

  // The two in folders beside each other, moved together.
  const parent = folder();
  for (const name of ['one', 'two']) mkdirSync(join(parent, name));
  const apart = (root: string) => ({ x402: { path: join(root, 'one', 'l.ledger.jsonl'), network: BASE }, mpp: { path: join(root, 'two', 'l.ledger.jsonl'), network: TEMPO } });
  BothLedgers.open(apart(parent)).close();
  const elsewhere = join(folder(), 'moved');
  renameSync(parent, elsewhere);
  BothLedgers.open(apart(elsewhere)).close();
  // One of them alone moved, with its file.
  const away = join(elsewhere, 'three');
  renameSync(join(elsewhere, 'one'), away);
  const alone = { path: join(away, 'l.ledger.jsonl'), network: BASE };
  refusal(() => openAlone(alone.path, BASE));
  refusal(() => BothLedgers.open({ x402: alone, mpp: apart(elsewhere).mpp }));
});

test('a file that is damaged, cannot be read, is from later or leads nowhere refuses, alone and together', () => {
  const good = { anchor_ledger_pair: 1, network: BASE.id, other: { network: TEMPO.id, ledger: 'tempo.ledger.jsonl' } };
  const bad: Record<string, string> = {
    empty: '',
    'half of it': JSON.stringify(good).slice(0, 40),
    'not an object': 'null',
    'a list': '[]',
    'no version': JSON.stringify({ ...good, anchor_ledger_pair: undefined }),
    'a later version': JSON.stringify({ ...good, anchor_ledger_pair: 2 }),
    'no partner': JSON.stringify({ ...good, other: undefined }),
    'a partner with no path': JSON.stringify({ ...good, other: { network: TEMPO.id, ledger: '' } }),
    'a network on no list': JSON.stringify({ ...good, other: { ...good.other, network: 'eip155:1' } }),
    'a partner on its own network': JSON.stringify({ ...good, other: { ...good.other, network: BASE.id } }),
    'no network of its own': JSON.stringify({ ...good, network: 7 }),
  };
  for (const [name, text] of Object.entries(bad)) {
    const { dir, files } = held();
    writeFileSync(files.x402.path + PAIR_SUFFIX, text);
    for (const work of [() => openAlone(files.x402.path, BASE), () => BothLedgers.open(files)]) {
      const { message, forAgent } = refusal(work);
      assert.match(message, /cannot be used: (it is damaged|a later version of Anchor wrote it)\./, name);
      assert.doesNotMatch(forAgent, /remove/);
    }
    assert.deepEqual(filesIn(dir), BOTH);
    // What the message says a person does. It is written again.
    rmSync(files.x402.path + PAIR_SUFFIX);
    BothLedgers.open(files).close();
    assert.deepEqual(filesIn(dir), BOTH);
  }
  // Not a file at all.
  const { files } = held();
  rmSync(files.x402.path + PAIR_SUFFIX);
  mkdirSync(files.x402.path + PAIR_SUFFIX);
  assert.match(refusal(() => openAlone(files.x402.path, BASE)).message, /cannot be used: it cannot be read \(E/);
  // A link that leads nowhere is there all the same.
  const led = held();
  rmSync(led.files.x402.path + PAIR_SUFFIX);
  symlinkSync(join(led.dir, 'nowhere'), led.files.x402.path + PAIR_SUFFIX, 'junction');
  refusal(() => openAlone(led.files.x402.path, BASE));
  refusal(() => BothLedgers.open(led.files));
  // A path that would write on a terminal's other lines is shown as what it is.
  const w = held();
  writeFileSync(w.files.x402.path + PAIR_SUFFIX, JSON.stringify({ ...good, other: { network: TEMPO.id, ledger: 'a\u001b[2K\u202eb' } }));
  const { message } = refusal(() => openAlone(w.files.x402.path, BASE));
  assert.doesNotMatch(message, /\p{C}/u);
  assert.match(message, /\\u\{1b\}\[2K\\u\{202e\}b/);
});

test('a ledger of the other network under these settings is refused as that, and nothing is said of removing a file', () => {
  const { files } = held();
  assert.throws(() => openAlone(files.mpp.path, BASE), (error: Error) => error instanceof LedgerNetworkMismatch && /belongs to the network tempo:42431/.test(error.message));
});

test('the same ledger by another road is the same one: a link to it, a link to its folder, and on Windows other letters', (t) => {
  const { dir, files } = held();
  const roads: string[] = [];
  const links = folder();
  try {
    symlinkSync(files.x402.path, join(links, 'linked.ledger.jsonl'), 'file');
    roads.push(join(links, 'linked.ledger.jsonl'));
  } catch {
    t.diagnostic('links to a file cannot be made here');
  }
  symlinkSync(dir, join(links, 'folder'), 'junction');
  roads.push(join(links, 'folder', 'base.ledger.jsonl'));
  if (process.platform === 'win32') roads.push(files.x402.path.toUpperCase(), files.x402.path.replaceAll('\\', '/'));
  for (const road of roads) {
    refusal(() => openAlone(road, BASE));
    // And it is the partner the other one names.
    BothLedgers.open({ x402: { path: road, network: BASE }, mpp: files.mpp }).close();
  }
  assert.deepEqual(filesIn(dir), BOTH);
  // Put together through a link, it is known by its own path afterwards.
  const fresh = at(folder());
  openAlone(fresh.x402.path, BASE).close();
  symlinkSync(join(fresh.x402.path, '..'), join(links, 'fresh'), 'junction');
  BothLedgers.open({ x402: { path: join(links, 'fresh', 'base.ledger.jsonl'), network: BASE }, mpp: fresh.mpp }).close();
  refusal(() => openAlone(fresh.x402.path, BASE));
  BothLedgers.open(fresh).close();
});

test('a ledger that was put together after the first look and before the lock is not opened, and not left locked', () => {
  const dir = folder();
  const files = at(dir);
  openAlone(files.x402.path, BASE).close();
  // What another process does in between: the ledger asks its network whether funds are real as it takes its lock.
  let asked = 0;
  const between = {
    id: BASE.id,
    name: BASE.name,
    get realFunds(): boolean {
      asked += 1;
      if (asked === 2) {
        const both = BothLedgers.open(files);
        both.close();
      }
      return false;
    },
  };
  assert.throws(() => openAlone(files.x402.path, between), PairedLedger);
  assert.ok(asked >= 2);
  assert.deepEqual(filesIn(dir), BOTH);
});
