/**
 * The files a public repository is expected to have (PLAN-3 task 2.4): the
 * licence, a notice, a security policy with a way to report, a guide for
 * contributors and a changelog. Checked for what they must say, not for how.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (name: string) => readFileSync(join(REPO, name), 'utf8').replace(/\r\n/g, '\n');

test('the licence is the Apache License 2.0, word for word, and every package says so', () => {
  // The SHA-256 of https://www.apache.org/licenses/LICENSE-2.0.txt, with LF line endings.
  assert.equal(createHash('sha256').update(read('LICENSE')).digest('hex'), 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30');
  assert.match(read('NOTICE'), /^Anchor, the open-source payments engine\nCopyright 2026 /);
  for (const name of readdirSync(join(REPO, 'packages')).filter((n) => existsSync(join(REPO, 'packages', n, 'package.json')))) {
    assert.equal(JSON.parse(read(`packages/${name}/package.json`)).license, 'Apache-2.0', name);
  }
});

test('the security policy names the contact, asks for no public issue, and says there is no bounty', () => {
  const policy = read('SECURITY.md');
  assert.match(policy, /security@withanchor\.dev/);
  assert.match(policy, /do not open a public issue/i);
  assert.match(policy, /no bug bounty/i);
  for (const kind of [/pay twice/i, /exceed a rule/i, /sign outside a rule/i, /lose or forge a ledger record/i, /leak a key/i]) assert.match(policy, kind);
  assert.doesNotMatch(policy, /not set up yet|no address has been chosen/i, 'the placeholder from before the contact was chosen');
});

test('the contributors\' guide gives the commands, every invariant, and the rule about what stays open', () => {
  const guide = read('CONTRIBUTING.md');
  for (const command of ['npm test', 'npm run typecheck']) assert.ok(guide.includes(command), command);
  const state = read('packages/core/src/state.ts');
  const invariants = [...new Set(state.match(/\bI\d\b/g) ?? [])];
  assert.ok(invariants.length >= 7);
  for (const id of invariants) assert.match(guide, new RegExp(`\\*\\*${id}\\*\\*`), `${id} is not in CONTRIBUTING.md`);
  assert.match(guide, /touches keys, or decides whether money moves, stays in the/);
});

test('the changelog has an entry for 0.1.0', () => {
  assert.match(read('CHANGELOG.md'), /^## 0\.1\.0\b/m);
});

/** The text under a heading, up to the next heading of the same level or higher. */
function section(markdown: string, heading: string): string | undefined {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line === heading);
  if (start < 0) return undefined;
  const level = heading.indexOf(' ');
  const end = lines.findIndex((line, i) => i > start && /^#+ /.test(line) && line.indexOf(' ') <= level);
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim();
}

test('the risks are stated once, in the same words, on the docs page and in docs/risks.md', () => {
  // The docs page called Risks is them, and nothing else.
  const inReadme = read('site/src/content/docs/limits.md').replace(/^---[\s\S]*?---\n/, '').trim();
  const inDocs = section(read('docs/risks.md'), '# Risks');
  assert.ok(inReadme, 'the docs page opens with the risks');
  assert.ok(inDocs, 'docs/risks.md has a "# Risks" heading');
  // The same words: the docs page links the files it names, docs/risks.md only names them.
  const words = (text: string) => text.replace(/\[(`[^`]+`)\]\(https:\/\/github\.com\/withanchor\/anchor\/[^)]+\)/g, '$1');
  assert.equal(words(inReadme!), words(inDocs!));
  for (const risk of [/not audited|Nobody outside the project has\s+audited/i, /final/i, /Nothing in the code limits an amount/, /everything the rules you signed allow, up\s+to all the wallet holds/, /signer protects against/i, /ledger file is the record/i, /proven/i, /not yet verified/i, /deliver nothing/i, /benchmark/i, /law/i]) {
    assert.match(inReadme, risk);
  }
});
