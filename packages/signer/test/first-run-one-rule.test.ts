/**
 * A first run for one network, held letter for letter to what it did before
 * it could make two rules.
 *
 * `first-run-one-rule.expected.json` was written by the code of the commit
 * before that work began (827e700), and is not made by any switch here. One
 * thing was changed since, by hand: what a window of the signer's own shows
 * above the passphrase is brief now (first-run-window.test.ts). What
 * is compared: the exit code, every line shown and every question, each write
 * in its order, the note as it stands on disk, the signed rule, the log and
 * the names of the files left. What differs from one run to the next (ids,
 * times, ports, hashes, folders) is written as what it is. The usage text
 * under a wrong option is left out: it is where a new option is told of.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { KEYSTORE_FILE, LOG_FILE, RULE_KEY_FILE, SETUP_NOTE_FILE } from '../src/index.ts';
import { filesIn, firstArgs, madeUp, place, type Place, run, stopAll } from './first-run-help.ts';

after(stopAll);

const expected = JSON.parse(readFileSync(join(import.meta.dirname, 'first-run-one-rule.expected.json'), 'utf8')) as Record<string, unknown>;
const SELLERS = [`0x${'1'.repeat(40)}`, `0x${'2'.repeat(40)}`];

function plainly(at: Place) {
  const names: Array<[string | RegExp, string]> = [
    [at.root, '<folder>'],
    [/"[A-Za-z0-9+/]{86}=="/g, '"<signature>"'],
    [/\b[0-9a-f]{64}\b/g, '<hash>'], [/([0-9a-f]{4} ){15}[0-9a-f]{4}/g, '<key>'], [/0x(?!1{40}|2{40})[0-9a-fA-F]{40}\b/g, '<wallet>'],
    [/\b[0-9a-f]{16}(?=\.(lock|unfinished)\b)/g, '<id>'],
    [/\b\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d(\.\d+)?Z(-\d+)?/g, '<time>'], [/\b\d{1,2} [A-Z][a-z]+ \d{4}, \d\d:\d\d UTC([+-][\d:]+)?/g, '<day>'],
    [/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>'], [/"process": \d+/g, '"process": <n>'], [/as process \d+/g, 'as process <n>'], [/--port \d+/g, '--port <port>'],
  ];
  return (text: string): string => {
    let said = text;
    for (const [what, as] of names) said = said.replaceAll(what, as);
    return said.replaceAll('\\', '/');
  };
}

/** One run and all that can be seen of it. */
async function did(at: Place, args: string[], answers: string[], over: Parameters<typeof run>[2] = {}, stopAfter?: string): Promise<unknown> {
  const plain = plainly(at);
  const wrote: string[] = [];
  let note = '';
  const ran = await run(args, answers, {
    wrote: (what) => {
      wrote.push(plain(what));
      if (what === SETUP_NOTE_FILE) note = readFileSync(join(at.dir, SETUP_NOTE_FILE), 'utf8');
      if (what === stopAfter) throw new Error('stop here');
    },
    ...over,
  });
  const served = ran.url !== '';
  ran.stop();
  const code = await ran.code;
  const usage = ran.seen.findIndex((line) => line.startsWith('usage:'));
  const files = filesIn(at.root);
  const text = (name: string) => (files[name] === undefined ? undefined : plain(Buffer.from(files[name], 'base64').toString('utf8')).split('\n'));
  return {
    code, served, wrote, note: plain(note).split('\n'),
    seen: (usage === -1 ? ran.seen : ran.seen.slice(0, usage)).map(plain),
    files: Object.keys(files).map(plain).sort(),
    rule: text('payments/policy.json'),
    log: text(`signer/${LOG_FILE}`),
  };
}

const RUNS: Record<string, () => Promise<unknown[]>> = {
  'Base Sepolia, any seller': async () => {
    const at = place();
    const [passphrase, args] = [madeUp(), firstArgs(at)];
    return [await did(at, args, [passphrase, passphrase]), await did(at, args, []), await did(at, ['start', '--dir', at.dir, '--port', '0'], [passphrase])];
  },
  'Tempo Moderato, two passphrases, sellers and an approval, in a window': async () => {
    const at = place();
    const [rule, wallet] = [madeUp(), madeUp()];
    const args = [...firstArgs(at, ['--destination', SELLERS[0]!, '--destination', SELLERS[1]!, '--approve-above', '2500', '--rule-number', '12', '--two-passphrases', '--lasting'])];
    args[args.indexOf('base-sepolia')] = 'tempo-moderato';
    return [await did(at, args, [rule, rule, wallet, wallet], { lasting: { window: true, leave: () => {} } })];
  },
  'a rule key that is there': async () => {
    const [source, at] = [place(), place()];
    const passphrase = madeUp();
    await (await run(['init', '--dir', source.dir], [passphrase, passphrase, passphrase, passphrase])).code;
    mkdirSync(at.dir);
    cpSync(join(source.dir, RULE_KEY_FILE), join(at.dir, RULE_KEY_FILE));
    return [await did(at, firstArgs(at), [passphrase])];
  },
  'stopped, then started again': async () => {
    const at = place();
    const [passphrase, args] = [madeUp(), firstArgs(at)];
    const ran = [await did(at, args, [passphrase, passphrase], {}, 'policy.json unfinished'), await did(at, args, ['no'])];
    const keystore = join(at.dir, KEYSTORE_FILE);
    const own = readFileSync(keystore);
    writeFileSync(keystore, 'mine');
    ran.push(await did(at, args, ['start again']));
    writeFileSync(keystore, own);
    ran.push(await did(at, ['init', '--dir', at.dir], []), await did(at, args, ['start again', passphrase, passphrase]));
    return ran;
  },
  'what is refused': async () => {
    const at = place();
    const base = firstArgs(at);
    const swap = (name: string, value: string) => base.map((arg, i) => (base[i - 1] === name ? value : arg));
    const without = (name: string) => base.filter((arg, i) => arg !== name && base[i - 1] !== name);
    const ran: unknown[] = [];
    for (const args of [
      swap('--network', 'base-mainnet'), without('--rule'), without('--network'), without('--any-seller'), swap('--rule', at.publicKey), swap('--public-key', join(at.dir, KEYSTORE_FILE)),
      swap('--max-per-payment', '500001'), [...base, '--approve-above', '10000'], swap('--expires-in', '1m'), [...base, '--rule-number', '0'], [...base, '--rule', 'x'], [...base, '--third-network', 'x'],
    ]) ran.push(await did(at, args, []));
    const passphrase = madeUp();
    ran.push(await did(at, base, []), await did(at, base, [passphrase, 'another']), await did(at, base, [], { terminal: false }));
    mkdirSync(join(at.root, 'payments'));
    writeFileSync(at.publicKey, 'mine');
    ran.push(await did(at, base, []));
    return ran;
  },
};

for (const [name, runs] of Object.entries(RUNS)) {
  test(`one rule: ${name}`, { timeout: 180_000 }, async () => {
    assert.deepEqual(JSON.parse(JSON.stringify(await runs())), expected[name]);
  });
}
