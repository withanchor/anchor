/**
 * The first run in a window of its own, on Windows: whatever is asked there
 * can be seen when the window opens.
 *
 * A console window opens at 120 columns and 30 rows. An older setting, and a
 * small screen, give 80 by 25. A row that is longer than the window is wide
 * takes more than one, and is counted so. What the window has to show all the
 * same: which rules are signed, their amounts, their end, and who may be paid.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import type { SignedPolicy } from '@withanchor/core';
import { Interrupted, NOTHING_TYPED, TO_PASTE } from '../src/index.ts';
import { filesIn, firstArgs, madeUp, place, type Place, run, stopAll, swapped, twoArgs } from './first-run-help.ts';

const SLOW = { timeout: 180_000 };
after(stopAll);

const WINDOWS = [{ columns: 120, rows: 30 }, { columns: 80, rows: 25 }];
/** The rows these lines take. One that fills a row to its end is counted as if it began another. */
const rowsOf = (lines: string[], columns: number): number => lines.reduce((rows, line) => rows + Math.floor(line.length / columns) + 1, 0);
const CLEARED = '--- the window is cleared ---';
const sellers = (many: number) => Array.from({ length: many }, (_, i) => `0x${String(i + 1).padStart(40, 'a')}`);
const listed = (many: number) => sellers(many).flatMap((address) => ['--destination', address]);

const forReal = (at: Place, more: string[]) => [...swapped(firstArgs(at, ['--any-seller', ...more]), ['--network', 'base-mainnet']), '--real-funds'];

/** A run in a window, and what it shows each time it has asked something: from the last time the window was cleared. */
async function inWindow(args: string[], answers: string[]) {
  const ran = await run([...args, '--lasting'], answers, { lasting: { window: true, leave: () => {}, clear: () => ran_seen.push(CLEARED) }, out: (line) => void ran_seen.push(line), secret: ask, line: ask });
  return { ran, seen: ran_seen.splice(0) };
}
const ran_seen: string[] = [];
let answersLeft: string[] = [];
async function ask(question: string): Promise<string> {
  ran_seen.push(`ASKED ${question}`);
  const next = answersLeft.shift();
  if (next === undefined) assert.fail(`nobody expected to be asked: ${question}`);
  return next;
}

/** What the prompt itself puts above a question for a secret, on Windows (prompt.ts). */
const PASTE_LINE = 'To paste here, right-click in the window.';
if (process.platform === 'win32') assert.equal(TO_PASTE, PASTE_LINE);

/** Each question, with everything the window shows above it. */
function screens(seen: string[]): Array<{ question: string; shown: string[] }> {
  const all: Array<{ question: string; shown: string[] }> = [];
  let shown: string[] = [];
  for (const line of seen) {
    if (line === CLEARED) shown = [];
    else if (line.startsWith('ASKED ')) {
      shown = [...shown, ...(/passphrase/.test(line) ? [PASTE_LINE] : []), line.slice('ASKED '.length)];
      all.push({ question: shown.at(-1)!, shown });
    } else shown = [...shown, line];
  }
  return all;
}

for (const [name, args, typed] of [
  ['one rule', (at: Place) => firstArgs(at), 1],
  ['two rules', (at: Place) => twoArgs(at), 1],
  ['two rules, large, with an approval and four sellers', (at: Place) => swapped(twoArgs(at, [...listed(4), '--approve-above', '1234567']), ['--max-per-payment', '123456789'], ['--max-total', '9999123456']), 1],
  ['two rules and thirty sellers', (at: Place) => twoArgs(at, ['--any-seller', ...listed(30)]), 1],
  ['two rules and two passphrases', (at: Place) => [...twoArgs(at), '--two-passphrases'], 2],
  ['two rules, two passphrases and four sellers', (at: Place) => [...twoArgs(at, ['--any-seller', ...listed(4)]), '--two-passphrases'], 2],
  ['one rule for real funds', (at: Place) => forReal(at, []), 1],
  ['one rule for real funds with an approval, four sellers and two passphrases', (at: Place) => forReal(at, [...listed(4), '--approve-above', '2500', '--two-passphrases']), 2],
  ['one rule for real funds and thirty sellers', (at: Place) => forReal(at, listed(30)), 1],
] as const) {
  test(`in a window, ${name}: every question is in sight, and so is what is signed`, SLOW, async () => {
    const at = place();
    const passphrases = Array.from({ length: typed }, madeUp).flatMap((one) => [one, one]);
    // A list of many is read a page at a time, with Enter.
    const pages = name.includes('thirty') ? ['', '', ''] : [];
    const real = name.includes('real funds');
    // For real funds the total comes first, and at the end the wallet's passphrase once more.
    const extra = real ? [...pages, '0.5', ...passphrases, passphrases.at(-1)!] : [...pages, ...passphrases];
    answersLeft = [...extra];
    const { ran, seen } = await inWindow(args(at), []);
    assert.notEqual(ran.url, '', seen.join('\n'));
    assert.equal(answersLeft.length, 0);
    ran.stop();
    assert.equal(await ran.code, 0);

    const each = screens(seen);
    assert.equal(each.length, extra.length);
    for (const { columns, rows } of WINDOWS) {
      for (const { question, shown } of each) {
        const taken = rowsOf(shown, columns);
        assert.ok(taken <= rows, `${question} is on row ${taken} of a window of ${columns} by ${rows}:\n${shown.join('\n')}`);
      }
    }

    // The first thing said, before anything is asked, is when not to type.
    assert.match(each[0]!.shown[1]!, /^If you did not just run "withanchor setup" yourself, close this window\.$/);
    const above = each.find(({ question }) => /passphrase/.test(question))!.shown.join('\n');
    const rules = [at.rule, ...(name.startsWith('two rules') ? [at.secondRule] : [])].map((path) => (JSON.parse(readFileSync(path, 'utf8')) as SignedPolicy).policy);
    const large = name.includes('large');
    for (const { id, asset } of rules) for (const text of [id, large ? `up to 123.456789 ${asset} a payment, 9999.123456 ${asset} in all` : `up to 0.01 ${asset} a payment, 0.50 ${asset} in all`]) assert.ok(above.includes(text), `not shown: ${text}\n${above}`);
    if (rules.length > 1) assert.ok(above.includes(large ? 'up to 19998.246912' : 'up to 1.00'), above);
    assert.match(above, / until +\d{1,2} [A-Z][a-z]+ \d{4}, \d\d:\d\d UTC.* \(7 days\)/);
    assert.match(above, large ? /asked for each payment above 1\.234567/ : name.includes('approval') ? /asked for each payment above 0\.0025 USDC/ : /never asked/);
    if (real) {
      // The rule is above the total as well, with what can be lost.
      const total = each.find(({ question }) => /^This rule is for REAL FUNDS/.test(question))!.shown.join('\n');
      for (const text of ['REAL FUNDS. pol_base-mainnet-1', 'up to 0.01 USDC a payment, 0.50 USDC in all', 'All that your rules allow can be lost']) assert.ok(total.includes(text), total);
      assert.match(each.at(-1)!.shown.join('\n'), /close this window[^]*Save it now[^]*from where you saved it/);
    }
    assert.equal(above.includes('any seller'), !large);
    const everything = seen.join('\n');
    for (const { allowedDestinations } of rules) for (const address of allowedDestinations) assert.ok(everything.includes(address), `not shown: ${address}`);
    if (name.includes('thirty')) assert.match(above, /and the 30 addresses you have just seen/);
  });
}

for (const [name, args] of [
  ['two rules, two passphrases and four sellers', (at: Place) => [...twoArgs(at, listed(4)), '--two-passphrases']],
  ['two rules and thirty sellers', (at: Place) => twoArgs(at, ['--any-seller', ...listed(30)])],
] as const) {
  test(`in a window, ${name}: after any number of tries the question is in sight, under the rules and the reason`, SLOW, async () => {
    const at = place();
    const pages = name.includes('thirty') ? ['', '', ''] : [];
    const tries = Array.from({ length: 12 }, () => ['short', '', madeUp(), madeUp()]).flat();
    answersLeft = [...pages, ...tries];
    ran_seen.splice(0);
    const ran = await run([...args(at), '--lasting'], [], {
      lasting: { window: true, leave: () => {}, clear: () => ran_seen.push(CLEARED) },
      out: (line) => void ran_seen.push(line),
      secret: async (question) => (answersLeft.length > 0 ? ask(question) : (ran_seen.push(`ASKED ${question}`), Promise.reject(new Interrupted('interrupted')))),
      line: ask,
    });
    assert.equal(await ran.code, 1);
    assert.equal(ran.url, '');
    const seen = ran_seen.splice(0);
    assert.equal(seen.at(-1), 'signer: stopped. Nothing was made');
    assert.deepEqual(filesIn(at.root), {});

    const each = screens(seen).slice(pages.length);
    assert.equal(each.length, tries.length + 1);
    for (const { columns, rows } of WINDOWS) {
      for (const { question, shown } of each) {
        const taken = rowsOf(shown, columns);
        assert.ok(taken <= rows, `${question} is on row ${taken} of a window of ${columns} by ${rows}:\n${shown.join('\n')}`);
      }
    }
    for (const [i, { shown }] of each.entries()) {
      assert.match(shown.join('\n'), /You are about to sign two rules:[^]*pol_base-sepolia-1[^]*pol_tempo-moderato-1/);
      if (i === 0) continue;
      const why = [/^That is too short/, /^Nothing was typed/, undefined, /are not the same/][(i - 1) % 4];
      if (why) assert.match(shown.at(-3)!, why);
      else assert.match(shown.at(-1)!, /passphrase again: $/);
    }
    assert.ok(seen.includes(NOTHING_TYPED));
  });
}

test('in a window, for real funds: the passphrase from where it was saved stays in sight, whatever was typed there', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  answersLeft = ['0.5', passphrase, passphrase, ...Array(9).fill(''), madeUp(), ...Array(9).fill(''), madeUp(), passphrase];
  const { ran, seen } = await inWindow(forReal(at, []), []);
  assert.notEqual(ran.url, '', seen.join('\n'));
  assert.equal(answersLeft.length, 0);
  ran.stop();
  assert.equal(await ran.code, 0);
  const each = screens(seen).slice(3);
  assert.equal(each.length, 21);
  for (const { columns, rows } of WINDOWS) for (const { shown } of each) assert.ok(rowsOf(shown, columns) <= rows, shown.join('\n'));
  for (const { shown } of each) assert.match(shown.join('\n'), /Save it now/);
});
