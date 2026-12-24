/**
 * The issue templates (PLAN-3 step 5): a bug report that asks for the ledger
 * check's output and never for the ledger or a key, a question, and
 * feedback on the quickstart. And two for contributors (PLAN-4 task 4.5.1):
 * "I want to add something", and a design proposal for what is not open
 * without a design agreed first. packages/cli/test/contributing.test.ts
 * holds those two to CONTRIBUTING.md.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const FOLDER = join(import.meta.dirname, '..', '..', '..', '.github', 'ISSUE_TEMPLATE');
const read = (name: string) => readFileSync(join(FOLDER, name), 'utf8').replace(/\r\n/g, '\n');

test('there are five templates and no blank issue, and security problems are sent elsewhere', () => {
  assert.deepEqual(readdirSync(FOLDER).sort(), ['add_something.yml', 'bug_report.yml', 'config.yml', 'design_proposal.yml', 'question.yml', 'quickstart_feedback.yml']);
  const config = read('config.yml');
  assert.match(config, /^blank_issues_enabled: false$/m);
  assert.match(config, /security@withanchor\.dev/);
});

test('every template says never to paste a key, a passphrase, a keystore, an env file or a ledger file', () => {
  for (const name of ['add_something.yml', 'bug_report.yml', 'design_proposal.yml', 'question.yml', 'quickstart_feedback.yml']) {
    assert.match(read(name), /Never paste a key, a passphrase, a keystore, an env file or a ledger file/i, name);
  }
});

test('the two forms for contributors have a name, a description and a body, and ask the sender to confirm nothing is secret', () => {
  for (const name of ['add_something.yml', 'design_proposal.yml']) {
    const form = read(name);
    assert.match(form, /security@withanchor\.dev/, name);
    assert.match(form, /^name: .+\ndescription: .+\nlabels: \[enhancement\]\nbody:\n/, name);
    assert.match(form, /Nothing above is a key, a passphrase, a keystore, an env file or a ledger file\.\n\s+required: true/, name);
    // No field asks for a key, a private key, a seed, a passphrase or an env file.
    for (const label of [...form.matchAll(/label: (.+)/g)].filter((m) => !m[1]!.startsWith('Nothing above'))) assert.doesNotMatch(label[1]!, /private key|seed|passphrase|\.env|keystore content/i, label[1]!);
  }
  assert.match(read('add_something.yml'), /label: The proof you will bring/);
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
