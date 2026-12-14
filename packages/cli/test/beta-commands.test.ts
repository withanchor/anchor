/**
 * While a version is a beta, plain `npx @withanchor/cli` installs the latest
 * release that is not, and the docs must not send a reader there for a
 * command it does not have. A command added since 0.1.0 is written
 * `npx @withanchor/cli@beta <command>`.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLI_USAGE, cliVersion } from '../src/index.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');

/** The commands of 0.1.0, from its usage (`git show v0.1.0:packages/cli/src/cli.ts`). */
const IN_0_1_0 = ['init', 'policy', 'signer', 'quote', 'fetch', 'approve', 'ledger', 'mcp', '--help', '--version'];

/** Where the docs are: the pages a reader follows. The owner's untracked plan folder is not docs. */
const ROOTS = ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'docs', join('site', 'src', 'content', 'docs'), join('site', 'public'), 'packages'];
/** Folders a walk does not enter: code, tests, installs, and the owner's untracked plan folder, which is not docs. */
const SKIP = new Set(['node_modules', 'src', 'test', 'dist', join('docs', 'plan4')]);

function files(path: string): string[] {
  const full = join(REPO, path);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return /\.(md|mdx|txt)$/.test(path) ? [path] : [];
  return readdirSync(full)
    .map((entry) => join(path, entry))
    .filter((child) => !SKIP.has(child) && !SKIP.has(child.split(/[\\/]/).at(-1)!))
    .flatMap(files);
}

test('the list of 0.1.0\'s commands is still a list of commands this one has', () => {
  for (const command of IN_0_1_0.filter((name) => !name.startsWith('--'))) assert.match(CLI_USAGE, new RegExp(`^  ${command}\\b`, 'm'), command);
});

test('while this is a beta, the docs give plain npx only for a command 0.1.0 has; anything newer is the beta\'s', { skip: !cliVersion().includes('-') && 'not a beta' }, () => {
  const pages = ROOTS.flatMap(files);
  assert.ok(pages.some((page) => page.endsWith('sell.mdx')), 'the docs pages were found');
  const wrong: string[] = [];
  for (const page of pages) {
    const text = readFileSync(join(REPO, page), 'utf8');
    for (const match of text.matchAll(/npx (?:-y )?@withanchor\/cli (-{0,2}[a-z][a-z-]*)/g)) {
      if (!IN_0_1_0.includes(match[1]!)) wrong.push(`${page}: ${match[0]}`);
    }
  }
  assert.deepEqual(wrong, [], 'plain npx installs 0.1.0, which has no such command: write npx @withanchor/cli@beta');
});
