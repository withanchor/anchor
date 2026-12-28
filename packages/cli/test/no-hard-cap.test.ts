/**
 * From version 0.2.0 nothing in Anchor's code limits an amount: the signed
 * rule does. A page or a line of code that still promised a limit of 0.10
 * or 2.00 USDC would have a person put more behind Anchor than they can
 * lose. So this looks for such a promise in everything that is read today.
 *
 * Records are left as they were written: the changelog, the notebook, the
 * decisions, the evidence and the notes of each release.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');

/** What still speaks of the hard caps, and why it may. */
const SPEAKS_OF_THEM: Record<string, string> = {
  'docs/refunds.md': 'an approved design, a record, with a dated line at its top',
  'docs/signer.md': 'an approved design, a record, with a line at its top',
  'packages/mcp/src/needs-person.ts': 'knows the refusal of a signer from an earlier version',
};

function files(dir: string, wanted: RegExp, deep = true): string[] {
  return readdirSync(join(REPO, dir)).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist' || name === '.astro') return [];
    const path = join(dir, name);
    if (statSync(join(REPO, path)).isDirectory()) return deep ? files(path, wanted) : [];
    return wanted.test(name) ? [path] : [];
  });
}

const packages = readdirSync(join(REPO, 'packages'));
const READ_TODAY = [
  'README.md', 'SECURITY.md', 'CONTRIBUTING.md', '.env.example',
  ...files('docs', /\.md$/, false),
  ...packages.flatMap((name) => files(join('packages', name, 'src'), /\.ts$/)),
  ...packages.map((name) => join('packages', name, 'README.md')),
  ...files('examples', /\.(ts|md)$/),
  ...files('bench', /\.(ts|md)$/),
  ...files(join('site', 'src'), /\.(md|mdx|astro|ts)$/),
  ...files(join('site', 'public'), /\.(md|txt)$/),
].map((path) => relative(REPO, join(REPO, path)).replaceAll('\\', '/'));

/** Its paragraphs, each on one line, without the marks of a comment. */
const paragraphs = (path: string) =>
  readFileSync(join(REPO, path), 'utf8').replace(/\r\n/g, '\n').split(/\n\s*(?:\*|\/\/)?\s*\n/).map((part) => part.replace(/\n\s*(?:\*|\/\/)?\s*/g, ' '));

test('no source file and no page read today speaks of a hard cap, but the ones named here', () => {
  assert.ok(READ_TODAY.length > 150, `${READ_TODAY.length} files looked at`);
  const found = READ_TODAY.filter((path) => paragraphs(path).some((part) => /hard.?caps?\b|HARD_CAPS|capped in code/i.test(part) && !/\bup to 0\.2\.0-beta\.1\b/.test(part)));
  assert.deepEqual(found.sort(), Object.keys(SPEAKS_OF_THEM).sort());
});

test('where the old amounts are given as a limit, the paragraph says which versions had it', () => {
  const limit = /0\.10 USDC (?:a|per) (?:payment|transfer)|2(?:\.00)? USDC in (?:all|total)|more than 2\.00 USDC/;
  let seen = 0;
  for (const path of READ_TODAY.filter((name) => !(name in SPEAKS_OF_THEM))) {
    for (const part of paragraphs(path).filter((text) => limit.test(text))) {
      seen += 1;
      assert.match(part, /0\.1\.0|0\.2\.0[ -]beta|\bbetas?\b|[Ee]arlier versions?|those versions/, `${path}: ${part.trim().slice(0, 200)}`);
    }
  }
  assert.ok(seen >= 6, `${seen} such paragraphs`);
});
