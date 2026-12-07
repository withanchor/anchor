/**
 * The issue templates (PLAN-3 step 5): a bug report that asks for the ledger
 * check's output and never for the ledger or a key, a question, and
 * feedback on the quickstart.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const FOLDER = join(import.meta.dirname, '..', '..', '..', '.github', 'ISSUE_TEMPLATE');
const read = (name: string) => readFileSync(join(FOLDER, name), 'utf8').replace(/\r\n/g, '\n');

test('there are three templates and no blank issue, and security problems are sent elsewhere', () => {
  assert.deepEqual(readdirSync(FOLDER).sort(), ['bug_report.yml', 'config.yml', 'question.yml', 'quickstart_feedback.yml']);
  const config = read('config.yml');
  assert.match(config, /^blank_issues_enabled: false$/m);
  assert.match(config, /security@withanchor\.dev/);
});

test('every template says never to paste a key, a passphrase, a keystore, an env file or a ledger file', () => {
  for (const name of ['bug_report.yml', 'question.yml', 'quickstart_feedback.yml']) {
    assert.match(read(name), /Never paste a key, a passphrase, a keystore, an env file or a ledger file/i, name);
  }
});

test('the bug report asks for the ledger check output, not the ledger, and makes the sender confirm nothing is secret', () => {
  const bug = read('bug_report.yml');
  assert.match(bug, /label: Output of `npx @withanchor\/cli ledger check <ledger file>`/);
  assert.match(bug, /Not the ledger file itself/);
  assert.match(bug, /Nothing above is a key, a passphrase, a keystore, an env file or a ledger file\.\n\s+required: true/);
  assert.match(bug, /security@withanchor\.dev/);
  // No field asks for a key, a private key, a seed, a passphrase or an env file.
  for (const label of [...bug.matchAll(/label: (.+)/g)].filter((m) => !m[1]!.startsWith('Nothing above'))) assert.doesNotMatch(label[1]!, /private key|seed|passphrase|\.env|keystore content/i, label[1]!);
});
