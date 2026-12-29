/**
 * While a version is a beta, plain `npx @withanchor/cli` installs the latest
 * release that is not, and the docs must not send a reader there for a
 * command it does not have. A command added since 0.1.0 is written
 * `npx @withanchor/cli@beta <command>`.
 *
 * A global install is the same: `npm install -g @withanchor/cli` gives that
 * older release, and the pages that install the command go on to describe
 * this one. So the install line names the `beta` tag, and so does the `npx`
 * a page offers in place of the installed command.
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

test('while this is a beta, a page that installs the command installs the beta, and offers npx at the beta in its place', { skip: !cliVersion().includes('-') && 'not a beta' }, () => {
  const pages = ROOTS.flatMap(files);
  const installing: string[] = [];
  const wrong: string[] = [];
  for (const page of pages) {
    const text = readFileSync(join(REPO, page), 'utf8');
    const installs = [...text.matchAll(/npm (?:install|i) (?:-g|--global) @withanchor\/cli(@[0-9A-Za-z.-]+)?/g)];
    if (installs.length === 0) continue;
    installing.push(page.replaceAll('\\', '/'));
    for (const match of installs) if (match[1] !== '@beta') wrong.push(`${page}: ${match[0]}`);
    // On such a page, npx without a tag would run the release the page is not written for.
    for (const match of text.matchAll(/npx (?:-y )?@withanchor\/cli(?![@\w/-])[^\n]{0,24}/g)) wrong.push(`${page}: ${match[0]}`);
    // And the page says which version the tag installs, or that it is the beta.
    assert.ok(text.includes(cliVersion()) || /\bthe beta\b/.test(text), `${page} does not say what @beta installs`);
  }
  assert.deepEqual(installing.sort(), ['README.md', 'packages/cli/README.md', 'site/public/SKILL.md', 'site/src/content/docs/quickstart.mdx'], 'the pages that install the command');
  assert.deepEqual(wrong, [], 'a plain install gives 0.1.0, which is not the version these pages describe: write @withanchor/cli@beta');
});
