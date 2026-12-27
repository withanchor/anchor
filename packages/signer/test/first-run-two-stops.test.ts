/**
 * A first run for two networks that stops part-way, after each single write.
 *
 * As in first-run-stops.test.ts, each stop is a process that is killed where
 * it stands. What is new with two rules is the next run: it may be for one
 * network, for the two in the other order, or with its files elsewhere. It
 * moves all that the stopped one left, or nothing and says why.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import type { SignedPolicy } from '@withanchor/core';
import { firstRunPaths } from '../src/first-run.ts';
import { halfMadeSetup, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, openKeystore, readSealed, RULE_KEY_FILE, SETUP_NOTE_FILE, signerControl } from '../src/index.ts';
import { leftovers as leftoversV1 } from './first-run-v1-reader.ts';
import { filesIn, firstArgs, madeUp, place, type Place, refused, run, runProcess, stopAll, swapped, twoArgs } from './first-run-help.ts';

const SLOW = { timeout: 180_000 };
after(stopAll);

const SECOND = 'policy.tempo-moderato.json';
/** Every write of a first run for two networks, in its order. */
const FILES = [SETUP_NOTE_FILE, RULE_KEY_FILE, KEYSTORE_FILE, JOURNAL_FILE, 'policy.json', SECOND, 'public-key.pem'];
const WRITES = [...FILES.flatMap((name) => [`${name} unfinished`, `${name} named`, name]), 'note removed'];

/** The same two networks, Tempo first: each rule at the place it had, and each at the other's. */
const tempoFirst = (at: Place) => swapped(twoArgs(at), ['--network', 'tempo-moderato'], ['--second-network', 'base-sepolia'], ['--rule', at.secondRule], ['--second-rule', at.rule]);
const crossed = (at: Place) => swapped(twoArgs(at), ['--network', 'tempo-moderato'], ['--second-network', 'base-sepolia']);
/** Runs that do not look everywhere the stopped one wrote. */
const elsewhere = (at: Place): string[][] => [
  firstArgs(at),
  swapped(firstArgs(at), ['--network', 'tempo-moderato'], ['--rule', at.secondRule]),
  swapped(twoArgs(at), ['--second-rule', join(at.root, 'other', SECOND)]),
  swapped(twoArgs(at), ['--rule', join(at.root, 'other', 'policy.json')]),
  swapped(twoArgs(at), ['--public-key', join(at.root, 'other', 'public-key.pem')]),
];
const ELSEWHERE = /The setup that stopped was for two networks, and this run does not name every place it wrote to, or was about to\. Nothing was moved/;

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
        const ran = await runProcess(twoArgs(at), [passphrase, passphrase], { FIRST_RUN_STOP: what });
        assert.ok(ran.said.trimEnd().endsWith(`wrote ${what}`), `not stopped after ${what}: ${ran.said}${ran.shown}`);
        assert.equal(ran.url, '');
        const left = filesIn(at.root);
        for (const name of Object.keys(left)) if (/^signer\/signer-[0-9a-f]{16}\.lock$/.test(name)) delete left[name];
        stopped.set(what, { at, passphrase, left, shown: ran.shown });
      }
    }),
  );
});

/** A file by the name it would have when finished. */
const plain = (name: string) => name.replace(/\.[0-9a-f]{16}\.unfinished$/, '').replace(/^.*\//, '');
const last = (name: string) => name.split('/').at(-1)!;
const withoutLocks = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([name]) => !name.endsWith('.lock')));

test('the second rule is written after the first and before the public key, and the note goes last', () => {
  assert.equal(stopped.size, 22);
  for (const [i, name] of FILES.entries()) {
    const have = new Set(Object.keys(stopped.get(name)!.left).map(plain));
    assert.deepEqual(have, new Set(FILES.slice(0, i + 1)));
  }
});

test('the note of two rules says so, and holds hashes only: no path, no network', () => {
  const { at, left } = stopped.get('public-key.pem')!;
  const text = readFileSync(join(at.dir, SETUP_NOTE_FILE), 'utf8');
  const { setup, files, places, ...rest } = JSON.parse(text) as { setup: string; files: Record<string, string>; places: Record<string, string> };
  assert.equal(setup, 'setup-under-way/v2');
  assert.deepEqual(Object.keys(rest), ['started', 'process']);
  const hash = (name: string) => createHash('sha256').update(Buffer.from(left[name]!, 'base64')).digest('hex');
  assert.deepEqual(files, { ruleKey: hash(`signer/${RULE_KEY_FILE}`), keystore: hash(`signer/${KEYSTORE_FILE}`), rule: hash('payments/policy.json'), secondRule: hash(`payments/${SECOND}`), publicKey: hash('payments/public-key.pem') });
  assert.deepEqual(Object.keys(places), ['rule', 'secondRule', 'publicKey']);
  for (const value of Object.values(places)) assert.match(value, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(text, /policy|payments|sepolia|moderato/);
});

for (const [i, what] of WRITES.entries()) {
  if (what === 'note removed' || what === `${SETUP_NOTE_FILE} unfinished`) continue;
  test(`two rules, stopped after "${what}": nothing uses what is left, all of it is moved aside or none, and a fresh run is whole`, SLOW, async () => {
    const { at, passphrase, left, shown } = stopped.get(what)!;
    assert.equal(halfMadeSetup(at.dir), true);
    if (existsSync(join(at.dir, KEYSTORE_FILE))) assert.ok(!shown.includes(openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), passphrase).address));

    for (const args of [['start', '--dir', at.dir, '--port', '0'], ['init', '--dir', at.dir]]) {
      const ran = await run(args, [passphrase]);
      await refused(ran, 1);
      assert.equal(ran.asked.length, 0);
      assert.match(ran.seen.at(-1)!, /stopped part-way, and what it left is not used/);
    }
    // A run that cannot see all of it says so and asks nothing, however little there is so far.
    for (const args of elsewhere(at)) {
      const ran = await run(args, ['start again', passphrase, passphrase]);
      await refused(ran, 1, args.join(' '));
      assert.equal(ran.asked.length, 0);
      assert.match(ran.seen.at(-1)!, ELSEWHERE);
      assert.deepEqual(filesIn(at.root), left);
    }
    // Nor does a version from before there were two.
    assert.throws(() => leftoversV1(firstRunPaths(at.dir, { rulePath: at.rule, publicKeyPath: at.publicKey })), /says that a setup is under way and cannot be read\. Nothing was moved/);
    // The two networks in any order see all of it.
    const next = [twoArgs, tempoFirst, crossed][i % 3]!(at);
    for (const answer of ['', 'yes', 'Start again']) {
      const ran = await run(next, [answer, passphrase, passphrase]);
      await refused(ran, 1);
      assert.deepEqual(ran.asked, ['Type "start again" to do that and begin from nothing: ']);
      for (const name of Object.keys(left)) assert.ok(ran.seen.includes(`  ${join(at.root, name)}`), `not named: ${name}`);
      assert.deepEqual(filesIn(at.root), left);
    }

    const fresh = madeUp();
    const again = await run(next, ['start again', fresh, fresh]);
    assert.notEqual(again.url, '', again.seen.join('\n'));
    assert.equal(again.asked.length, 3);
    const now = withoutLocks(filesIn(at.root));
    const aside = Object.entries(now).filter(([name]) => /^(signer|payments)\/setup-set-aside-[^/]+\/[^/]+$/.test(name));
    // Each one as it was, by its own name.
    assert.deepEqual(aside.map(([name, data]) => [last(name), data]).sort(), Object.entries(left).map(([name, data]) => [last(name), data]).sort());
    assert.deepEqual(Object.keys(now).filter((name) => !aside.some(([one]) => one === name)).map(last).sort(), [...FILES.slice(1), LOG_FILE].sort());
    assert.equal(halfMadeSetup(at.dir), false);

    // It is another wallet with another rule key: no rule that was set aside is taken by it.
    const url = again.url;
    const { address } = await signerControl({ url }).info();
    const seconds = Math.floor(Date.now() / 1000);
    for (const [name, data] of aside.filter(([name]) => /^policy.*\.json$/.test(last(name)))) {
      const rule = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as SignedPolicy;
      const to = `0x${'1'.repeat(40)}`;
      const body = rule.policy.asset === 'USDC'
        ? { network: 'eip155:84532', rule, authorization: { from: address, to, value: '10000', validAfter: '0', validBefore: String(seconds + 60), nonce: `0x${'2'.repeat(64)}` } }
        : { network: 'tempo:42431', rule, transfer: { from: address, to, value: '10000', memo: `0x${'2'.repeat(64)}`, nonce: '7', validAfter: String(seconds - 600), validBefore: String(seconds + 60) } };
      const answer = await fetch(`${url}/v1/sign${rule.policy.asset === 'USDC' ? '' : '/tempo'}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(answer.status, 403, `the rule of ${name} was signed under`);
    }
    again.stop();
    assert.equal(await again.code, 0);
  });
}

test('two rules, stopped before the note has its name: nothing was made, and the next run is a first one', SLOW, async () => {
  const { at } = stopped.get(`${SETUP_NOTE_FILE} unfinished`)!;
  assert.equal(halfMadeSetup(at.dir), false);
  const ran = await run(twoArgs(at), []);
  await refused(ran, 1);
  assert.match(ran.asked[0]!, /^New passphrase/);
});

test('two rules, stopped once the note is gone: the setup is whole, and its signer starts', SLOW, async () => {
  const { at, passphrase } = stopped.get('note removed')!;
  assert.deepEqual(new Set(Object.keys(withoutLocks(filesIn(at.root))).map(last)), new Set(FILES.slice(1)));
  const ran = await run(['start', '--dir', at.dir, '--port', '0'], [passphrase]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  ran.stop();
  assert.equal(await ran.code, 0);
});

/** A setup stopped with every file written and the note still there, for a test to change. */
async function half(args: (at: Place) => string[] = twoArgs, at = place()): Promise<Place> {
  const passphrase = madeUp();
  const ran = await run(args(at), [passphrase, passphrase], {
    wrote: (what) => {
      if (what === 'public-key.pem') throw new Error('stop here');
    },
  });
  await refused(ran, 1);
  assert.equal(halfMadeSetup(at.dir), true);
  return at;
}

/** This run asks nothing, moves nothing, and says this. */
async function movesNothing(at: Place, args: string[], why: RegExp): Promise<string> {
  const before = filesIn(at.root);
  const ran = await run(args, ['start again', madeUp()]);
  await refused(ran, 1, args.join(' '));
  assert.equal(ran.asked.length, 0, ran.asked.join('\n'));
  assert.match(ran.seen.at(-1)!, why);
  assert.deepEqual(filesIn(at.root), before);
  return ran.seen.join('\n');
}

test('two rules, stopped while files are moved: the rest is still marked, and the next run moves it, in either order', SLOW, async () => {
  for (const [stop, next] of [[`${KEYSTORE_FILE} moved`, tempoFirst], ['policy.json moved', crossed], [`${SECOND} moved`, twoArgs], ['public-key.pem moved', tempoFirst]] as const) {
    const at = await half();
    const before = Object.values(filesIn(at.root)).sort();
    const cut = await run(twoArgs(at), ['start again'], {
      wrote: (what) => {
        if (what === stop) throw new Error('stop here');
      },
    });
    await refused(cut, 1);
    assert.equal(halfMadeSetup(at.dir), true, 'the note was moved before the rest');
    await movesNothing(at, firstArgs(at), ELSEWHERE);
    const rest = await run(next(at), ['start again']);
    assert.match(rest.asked[1]!, /^New passphrase/);
    assert.deepEqual(Object.values(filesIn(at.root)).sort(), before);
  }
});

test('a second rule that was changed since is somebody\'s own, and then nothing is moved', SLOW, async () => {
  const at = await half();
  const wrote = readFileSync(at.secondRule);
  for (const [path, args] of [[at.secondRule, twoArgs(at)], [at.secondRule, tempoFirst(at)], [at.rule, crossed(at)]] as const) {
    const own = readFileSync(path);
    writeFileSync(path, 'mine');
    assert.ok((await movesNothing(at, args, /is not what the setup that stopped wrote, so nothing was moved/)).includes(path));
    writeFileSync(path, own);
  }
  // Each rule is known at its own place, and not at the other's.
  const first = readFileSync(at.rule);
  writeFileSync(at.rule, wrote);
  writeFileSync(at.secondRule, first);
  await movesNothing(at, twoArgs(at), /is not what the setup that stopped wrote/);
});

test('a note of two rules that lacks a hash, or was given a path, is not read, or moves no more than it could', SLOW, async () => {
  const at = await half();
  const note = join(at.dir, SETUP_NOTE_FILE);
  const written = JSON.parse(readFileSync(note, 'utf8')) as { setup: string; files: Record<string, string>; places: Record<string, string> };
  const { secondRule: _, ...oneFile } = written.files;
  const { secondRule: __, ...onePlace } = written.places;
  for (const changed of [
    { ...written, setup: 'setup-under-way/v3' },
    { ...written, files: oneFile },
    { ...written, places: onePlace },
    { ...written, places: undefined },
    { ...written, places: { ...written.places, secondRule: at.secondRule } },
    { ...written, files: { ...written.files, secondRule: 'x' } },
  ]) {
    writeFileSync(note, JSON.stringify(changed));
    await movesNothing(at, twoArgs(at), /says that a setup is under way and cannot be read\. Nothing was moved/);
  }
  // Two rules said to be at one place, so that the other is never looked for.
  writeFileSync(note, JSON.stringify({ ...written, places: { ...written.places, secondRule: written.places.rule } }));
  await movesNothing(at, firstArgs(at), /cannot be read\. Nothing was moved/);
  const mine = join(at.root, 'mine.txt');
  writeFileSync(mine, 'mine');
  writeFileSync(note, JSON.stringify({ ...written, path: mine, files: { ...written.files, [mine]: 'x', extra: mine }, places: { ...written.places, extra: mine } }));
  await (await run(twoArgs(at), ['start again'])).code;
  assert.equal(readFileSync(mine, 'utf8'), 'mine');
  assert.equal(existsSync(at.secondRule), false);
});

test('a run that does not look everywhere tells the person what to do, and names no place', SLOW, async () => {
  const at = await half();
  const said = await movesNothing(at, firstArgs(at), ELSEWHERE);
  assert.match(said, /Run it again for both networks, with its files where they were/);
  assert.ok(said.includes(`remove ${join(at.dir, SETUP_NOTE_FILE)} last`));
  assert.ok(!said.includes(at.secondRule));
  // What it says to do, does it: both networks, the words, and then leaving. One network is a first run after that.
  const cleared = await run(twoArgs(at), ['start again']);
  await refused(cleared, 1);
  assert.match(cleared.seen.at(-1)!, /stopped\. Nothing was made/);
  const passphrase = madeUp();
  const one = await run(firstArgs(at), [passphrase, passphrase]);
  assert.notEqual(one.url, '', one.seen.join('\n'));
  one.stop();
  await one.code;
});

test('the same places by another name are the same places', SLOW, async () => {
  const at = await half();
  symlinkSync(dirname(at.rule), join(at.root, 'link'), 'junction');
  const by = (path: string) => join(at.root, 'link', path.slice(dirname(at.rule).length + 1));
  const ran = await run(swapped(twoArgs(at), ['--rule', by(at.rule)], ['--second-rule', by(at.secondRule)], ['--public-key', by(at.publicKey)]), ['start again']);
  await refused(ran, 1);
  assert.match(ran.asked[1]!, /^New passphrase/);
  assert.equal(existsSync(at.rule) || existsSync(at.secondRule) || existsSync(at.publicKey), false);
});

test('a setup for one network stopped, and the next is for two: its rule is moved from either place, and one that is not seen is said', SLOW, async () => {
  const tempoOnly = (at: Place) => swapped(firstArgs(at), ['--network', 'tempo-moderato'], ['--rule', at.secondRule]);
  for (const one of [firstArgs, tempoOnly]) {
    const at = await half(one);
    // The version from then reads the note of one rule, and finds the same files.
    const path = one === firstArgs ? at.rule : at.secondRule;
    assert.equal(leftoversV1(firstRunPaths(at.dir, { rulePath: path, publicKeyPath: at.publicKey })).files.length, 6);
    const before = Object.values(filesIn(at.root)).sort();
    const ran = await run(twoArgs(at), ['start again']);
    assert.match(ran.asked[1]!, /^New passphrase/);
    assert.deepEqual(Object.values(filesIn(at.root)).sort(), before);
    assert.equal(existsSync(path), false);
    assert.doesNotMatch(ran.seen.join('\n'), /Not found/);
  }
  // Somebody's own file where the second rule would go is not that setup's.
  const theirs = await half(firstArgs);
  writeFileSync(theirs.secondRule, 'mine');
  await movesNothing(theirs, twoArgs(theirs), /is not what the setup that stopped wrote, so nothing was moved/);
  // A rule it put elsewhere: the note of one rule cannot say whether there is one, so the person is told.
  const at = place();
  const far = join(at.root, 'far', 'policy.json');
  await half(() => swapped(firstArgs(at), ['--rule', far]), at);
  const ran = await run(twoArgs(at), ['no']);
  await refused(ran, 1);
  assert.ok(ran.seen.includes('Not found where this run looks: its rule. If it was written, it is where that run was told to put it, and it stays there.'), ran.seen.join('\n'));
  assert.ok(existsSync(far));
});

test('two rules and a rule key that was there before: the key stays where it is', SLOW, async () => {
  const [source, at] = [place(), place()];
  const passphrase = madeUp();
  await (await run(['init', '--dir', source.dir], [passphrase, passphrase, passphrase, passphrase])).code;
  mkdirSync(at.dir);
  cpSync(join(source.dir, RULE_KEY_FILE), join(at.dir, RULE_KEY_FILE));
  const before = readFileSync(join(at.dir, RULE_KEY_FILE));
  const cut = await run(twoArgs(at), [passphrase], {
    wrote: (what) => {
      if (what === SECOND) throw new Error('stop here');
    },
  });
  await refused(cut, 1);
  const again = await run(twoArgs(at), ['start again']);
  await again.code;
  assert.match(again.asked[1]!, /^Passphrase of the rule key that is there/);
  assert.deepEqual(readFileSync(join(at.dir, RULE_KEY_FILE)), before);
  assert.equal(existsSync(at.rule) || existsSync(at.secondRule) || existsSync(join(at.dir, KEYSTORE_FILE)), false);
});

test('a note of two rules planted beside a keystore that has worked asks nobody to give it up', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const first = await run(twoArgs(at), [passphrase, passphrase]);
  first.stop();
  assert.equal(await first.code, 0);
  const planted = await half();
  renameSync(join(planted.dir, SETUP_NOTE_FILE), join(at.dir, SETUP_NOTE_FILE));
  await movesNothing(at, twoArgs(at), /wallet\.keystore\.json is already there/);
  const start = await run(['start', '--dir', at.dir, '--port', '0'], [passphrase]);
  assert.notEqual(start.url, '', start.seen.join('\n'));
  start.stop();
  await start.code;
});
