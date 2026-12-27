/**
 * A first run that stops part-way, after each single write there is.
 *
 * Each stop is real: a process that is killed where it stands, with nothing
 * run on the way out. What it leaves is marked by the note, is not used by
 * any command, is never finished, and is moved aside, whole, when a person
 * types `start again`.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { halfMadeSetup, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, openKeystore, readSealed, RULE_KEY_FILE, SETUP_NOTE_FILE } from '../src/index.ts';
import { filesIn, firstArgs, madeUp, place, type Place, refused, run, runProcess, stopAll } from './first-run-help.ts';

after(stopAll);

/** Every write of a first run, in the order the design gives. */
const FILES = [SETUP_NOTE_FILE, RULE_KEY_FILE, KEYSTORE_FILE, JOURNAL_FILE, 'policy.json', 'public-key.pem'];
const WRITES = [...FILES.flatMap((name) => [`${name} unfinished`, `${name} named`, name]), 'note removed'];

interface Stopped {
  at: Place;
  passphrase: string;
  left: Record<string, string>;
  shown: string;
}
const stopped = new Map<string, Stopped>();

before(async () => {
  // Four at a time: each is a process that makes real keys.
  const waiting = [...WRITES];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let what = waiting.shift(); what !== undefined; what = waiting.shift()) {
        const at = place();
        const passphrase = madeUp();
        const ran = await runProcess(firstArgs(at), [passphrase, passphrase], { FIRST_RUN_STOP: what });
        assert.ok(ran.said.trimEnd().endsWith(`wrote ${what}`), `not stopped after ${what}: ${ran.said}${ran.shown}`);
        assert.equal(ran.url, '');
        const left = filesIn(at.root);
        // The lock of a process that is gone. It is no part of a setup, and stops nobody (lock.test.ts).
        for (const name of Object.keys(left)) if (/^signer\/signer-[0-9a-f]{16}\.lock$/.test(name)) delete left[name];
        stopped.set(what, { at, passphrase, left, shown: ran.shown });
      }
    }),
  );
});

/** A file by the name it would have when finished. */
const plain = (name: string) => name.replace(/\.[0-9a-f]{16}\.unfinished$/, '').replace(/^.*\//, '');

test('the writes are the design\'s, in its order', () => {
  assert.equal(stopped.size, 19);
  for (const [i, name] of FILES.entries()) {
    // After it has its name: every file up to this one, and none after.
    const have = new Set(Object.keys(stopped.get(name)!.left).map(plain));
    assert.deepEqual(have, new Set(FILES.slice(0, i + 1)));
  }
});

for (const what of WRITES.filter((name) => name !== 'note removed' && name !== `${SETUP_NOTE_FILE} unfinished`)) {
  test(`stopped after "${what}": the note is there, nothing uses what is left, and it is moved aside and never completed`, { timeout: 60_000 }, async () => {
    const { at, passphrase, left, shown } = stopped.get(what)!;
    assert.ok(existsSync(join(at.dir, SETUP_NOTE_FILE)));
    assert.equal(halfMadeSetup(at.dir), true);
    // Every file with its own name is whole; the wallet's address was never shown.
    if (existsSync(join(at.dir, KEYSTORE_FILE))) assert.ok(!shown.includes(openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), passphrase).address));

    // No other command uses it, or asks for a passphrase for it.
    for (const args of [['start', '--dir', at.dir, '--port', '0'], ['init', '--dir', at.dir]]) {
      const ran = await run(args, [passphrase]);
      await refused(ran, 1);
      assert.equal(ran.asked.length, 0);
      assert.match(ran.seen.at(-1)!, /stopped part-way, and what it left is not used.*Run that setup again/);
    }
    // The next run asks. Anything but the exact words leaves all of it where it is.
    for (const answer of ['', 'y', 'yes', 'Start again', 'start again ']) {
      const ran = await run(firstArgs(at), [answer, passphrase, passphrase]);
      await refused(ran, 1);
      assert.deepEqual(ran.asked, ['Type "start again" to do that and begin from nothing: ']);
      assert.deepEqual(filesIn(at.root), left);
    }
    // The words move every file, as it is, and then the run begins from nothing: a new rule is shown and a passphrase asked for.
    const again = await run(firstArgs(at), ['start again']);
    await refused(again, 1);
    assert.match(again.asked[1]!, /^New passphrase/, 'it went on with what was left');
    assert.match(again.seen.at(-1)!, /stopped\. Nothing was made/);
    const now = filesIn(at.root);
    assert.deepEqual(Object.values(now).sort(), Object.values(left).sort(), 'a file was changed, lost or added');
    for (const name of Object.keys(now)) assert.match(name, /^(signer|payments)\/setup-set-aside-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\/[^/]+$/);
    assert.deepEqual(Object.keys(now).map((name) => name.split('/').at(-1)).sort(), Object.keys(left).map((name) => name.split('/').at(-1)).sort());
    assert.equal(halfMadeSetup(at.dir), false);
  });
}

test('stopped before the note has its name: nothing was made, and the next run is a first one', { timeout: 60_000 }, async () => {
  const { at } = stopped.get(`${SETUP_NOTE_FILE} unfinished`)!;
  assert.equal(halfMadeSetup(at.dir), false);
  const ran = await run(firstArgs(at), []);
  await refused(ran, 1);
  assert.match(ran.asked[0]!, /^New passphrase/);
});

test('stopped once the note is gone: the setup is whole, and its signer starts', { timeout: 60_000 }, async () => {
  const { at, passphrase } = stopped.get('note removed')!;
  assert.deepEqual(new Set(Object.keys(filesIn(at.root)).map((name) => name.split('/').at(-1)!).filter((name) => !name.endsWith('.lock'))), new Set(FILES.slice(1)));
  const ran = await run(['start', '--dir', at.dir, '--port', '0'], [passphrase]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  ran.stop();
  assert.equal(await ran.code, 0);
});

/** A setup stopped with every file written and the note still there, for a test to change. */
async function half(): Promise<Place> {
  const at = place();
  const passphrase = madeUp();
  const ran = await run(firstArgs(at), [passphrase, passphrase], {
    wrote: (what) => {
      if (what === 'public-key.pem') throw new Error('stop here');
    },
  });
  await refused(ran, 1);
  assert.equal(halfMadeSetup(at.dir), true);
  return at;
}

test('started again, it makes a new wallet and a new rule key, and what was moved aside is not among them', { timeout: 60_000 }, async () => {
  const at = await half();
  const old = readFileSync(join(at.dir, KEYSTORE_FILE), 'utf8');
  const passphrase = madeUp();
  const ran = await run(firstArgs(at), ['start again', passphrase, passphrase]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  const now = readFileSync(join(at.dir, KEYSTORE_FILE), 'utf8');
  assert.notEqual(JSON.parse(now).about.address, JSON.parse(old).about.address);
  assert.notEqual(JSON.parse(now).about.ruleKey, JSON.parse(old).about.ruleKey);
  assert.equal(JSON.parse(readFileSync(at.rule, 'utf8')).policy.id, 'pol_base-sepolia-1');
  assert.ok(existsSync(join(at.dir, LOG_FILE)));
  ran.stop();
  await ran.code;
});

test('stopped while files are moved: the rest is still marked, and the next run moves it', { timeout: 60_000 }, async () => {
  for (const stop of [`${RULE_KEY_FILE} moved`, `${KEYSTORE_FILE} moved`, 'public-key.pem moved']) {
    const at = await half();
    const before = Object.values(filesIn(at.root)).sort();
    const cut = await run(firstArgs(at), ['start again'], {
      wrote: (what) => {
        if (what === stop) throw new Error('stop here');
      },
    });
    await refused(cut, 1);
    assert.equal(halfMadeSetup(at.dir), true, 'the note was moved before the rest');
    const rest = await run(firstArgs(at), ['start again']);
    assert.match(rest.asked[1]!, /^New passphrase/);
    assert.deepEqual(Object.values(filesIn(at.root)).sort(), before);
  }
});

test('a note that is not of the files beside it moves nothing: not a changed file, not another path, not a note that cannot be read', { timeout: 60_000 }, async () => {
  const at = await half();
  const note = join(at.dir, SETUP_NOTE_FILE);
  const written = readFileSync(note, 'utf8');
  const movesNothing = async (why: RegExp) => {
    const before = filesIn(at.root);
    const ran = await run(firstArgs(at), ['start again', madeUp()]);
    await refused(ran, 1);
    assert.equal(ran.asked.length, 0);
    assert.match(ran.seen.at(-1)!, why);
    assert.deepEqual(filesIn(at.root), before);
  };
  // Somebody's own keystore where that setup's would be.
  const hers = join(at.dir, KEYSTORE_FILE);
  const theirs = readFileSync(hers);
  writeFileSync(hers, 'another keystore');
  await movesNothing(/is not what the setup that stopped wrote, so nothing was moved/);
  writeFileSync(hers, theirs);
  for (const text of ['', '{', 'null', '{"setup":"setup-under-way/v1"}', written.replace('setup-under-way/v1', 'setup-under-way/v2')]) {
    writeFileSync(note, text);
    await movesNothing(/says that a setup is under way and cannot be read\. Nothing was moved/);
  }
  // A path in the note is nothing to it: only the files of a first run are ever moved.
  const mine = join(at.root, 'mine.txt');
  writeFileSync(mine, 'mine');
  writeFileSync(note, JSON.stringify({ ...JSON.parse(written), path: mine, dir: at.root, files: { ...JSON.parse(written).files, [mine]: 'x', extra: mine } }));
  const ran = await run(firstArgs(at), ['start again']);
  await ran.code;
  assert.equal(readFileSync(mine, 'utf8'), 'mine');
});

test('a rule key that was there before the setup that stopped stays where it is', { timeout: 60_000 }, async () => {
  const source = place();
  const passphrase = madeUp();
  await (await run(['init', '--dir', source.dir], [passphrase, passphrase, passphrase, passphrase])).code;
  const at = place();
  mkdirSync(at.dir);
  renameSync(join(source.dir, RULE_KEY_FILE), join(at.dir, RULE_KEY_FILE));
  const before = readFileSync(join(at.dir, RULE_KEY_FILE));
  const cut = await run(firstArgs(at), [passphrase], {
    wrote: (what) => {
      if (what === KEYSTORE_FILE) throw new Error('stop here');
    },
  });
  await refused(cut, 1);
  const again = await run(firstArgs(at), ['start again']);
  await again.code;
  assert.match(again.asked[1]!, /^Passphrase of the rule key that is there/);
  assert.deepEqual(readFileSync(join(at.dir, RULE_KEY_FILE)), before);
  assert.equal(existsSync(join(at.dir, KEYSTORE_FILE)), false);
});

test('a write that fails is said, with whether anything was made', { timeout: 60_000 }, async () => {
  const at = await half();
  rmSync(at.root, { recursive: true });
  mkdirSync(at.root);
  writeFileSync(join(at.root, 'payments'), 'a file where the folder would be');
  const passphrase = madeUp();
  const ran = await run(firstArgs(at), [passphrase, passphrase]);
  await refused(ran, 1);
  assert.match(ran.seen.at(-1)!, /could not be written \(E[A-Z]+\)\. Nothing was made/);
  assert.equal(existsSync(join(at.dir, KEYSTORE_FILE)), false);
});
