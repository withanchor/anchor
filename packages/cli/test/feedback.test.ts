/**
 * The feedback log (PLAN-3 step 5): what people say after trying the
 * quickstart is kept in NOTES.md, one row each, with a column for every
 * question the "I tried the quickstart" issue form asks. If the form gains
 * a question, the log gains a column.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');

/** Each question of the form, by its id, and the column that answers it in the log. */
const COLUMNS: Record<string, string> = {
  result: 'Paid unaided',
  time: 'Quickstart time',
  stuck: 'Where they got stuck',
  setup: 'Setup',
};

const NOTES = read('NOTES.md');
const heading = NOTES.search(/\n## [^\n]*[Ff]eedback log/);
const end = NOTES.indexOf('\n## ', heading + 1);
const LOG = heading < 0 ? '' : NOTES.slice(heading, end < 0 ? undefined : end);

test('NOTES.md has a feedback log', () => {
  assert.ok(heading >= 0, 'no "## ... feedback log" section in NOTES.md');
});

test('the log has a column for every question the quickstart form asks, and the form asks nothing else', () => {
  const form = read('.github', 'ISSUE_TEMPLATE', 'quickstart_feedback.yml');
  const ids = [...form.matchAll(/^\s*id:\s*(\S+)\s*$/gm)].map((match) => match[1]!);
  assert.deepEqual(ids.sort(), Object.keys(COLUMNS).sort(), 'the form changed: give the log a column for each question');
  const header = LOG.split('\n').find((line) => line.startsWith('| #'));
  assert.ok(header, 'the log has no table');
  const cells = header.split('|').map((cell) => cell.trim());
  for (const column of Object.values(COLUMNS)) assert.ok(cells.includes(column), `the log has no "${column}" column`);
});

test('the log keeps to the rules of the public notebook: no wallet address, transaction hash or email address', () => {
  assert.doesNotMatch(LOG, /0x[0-9a-fA-F]{40}/, 'a wallet address');
  assert.doesNotMatch(LOG, /0x[0-9a-fA-F]{64}/, 'a transaction hash');
  assert.doesNotMatch(LOG, /[\w.+-]+@[\w-]+\.[\w.]+/, 'an email address');
});
