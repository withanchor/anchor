/**
 * The command has a name this project owns.
 *
 * A bare `npx anchor` outside this folder fetches an unrelated npm package,
 * and a Solana development tool installs a command called `anchor`. So the
 * command is `withanchor`, shipped in `@withanchor/cli`: `npx @withanchor/cli
 * <command>` runs it without installing anything, and installed it is
 * `withanchor <command>`. Nothing a reader reads, and nothing the program
 * prints, names the old command.
 *
 * Records are exempt: `NOTES.md` (and its private twin) and `DECISIONS.md`
 * are dated records of what was run and decided, and they keep the words of
 * their day.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { CLI_USAGE } from '../src/cli.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const RECORDS = new Set(['NOTES.md', 'DECISIONS.md']);

/** Every file under a folder, leaving out installed packages. */
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name.startsWith('.')) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** What a reader reads and what the program prints: the documents, the examples and every package's source. */
const READ = [
  ...readdirSync(REPO).filter((name) => name.endsWith('.md') && !RECORDS.has(name) && !/^(NOTES|PLAN|CLAUDE)/.test(name)).map((name) => join(REPO, name)),
  ...walk(join(REPO, 'docs')),
  ...walk(join(REPO, 'examples')),
  ...readdirSync(join(REPO, 'packages')).flatMap((pkg) => [
    ...walk(join(REPO, 'packages', pkg, 'src')),
    ...readdirSync(join(REPO, 'packages', pkg)).filter((name) => name.endsWith('.md')).map((name) => join(REPO, 'packages', pkg, name)),
  ]),
].filter((path) => /\.(md|ts|json)$/.test(path));

/** Ways of telling someone to run the old command. */
const OLD = [
  /\bnpx (?:-y |--yes )?anchor\b/,
  /\bnpm (?:run|exec) anchor\b/,
  /[`"']anchor (?:init|policy|signer|fetch|approve|ledger|<command>)/,
  /usage: anchor\b/,
  // The name the program gives itself when it says something went wrong.
  /[`'"]anchor: /,
  // Indented, as a printed line or a comment shows a command.
  /(?:^\s*\*|[`"'])\s+anchor (?:init|policy|signer|fetch|approve|ledger)\b/,
];

test('the command is withanchor, shipped in @withanchor/cli', () => {
  const cli = JSON.parse(readFileSync(join(REPO, 'packages', 'cli', 'package.json'), 'utf8')) as { name: string; bin: Record<string, string> };
  assert.equal(cli.name, '@withanchor/cli');
  assert.deepEqual(cli.bin, { withanchor: './src/main.ts' });
  const root = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(root.scripts.anchor, undefined, 'no script is called anchor either');
  assert.match(CLI_USAGE, /^usage: withanchor <command>/);
});

test('nothing a reader reads, and nothing the program prints, says to run a bare npx anchor or the old command', () => {
  assert.ok(READ.length > 50, `only ${READ.length} files were read`);
  const found: string[] = [];
  for (const path of READ) {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const old of OLD) if (old.test(line)) found.push(`${relative(REPO, path)}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(found, []);
});

test('a command the program or the docs tell a person to run starts with npx @withanchor/cli', () => {
  const said = READ.flatMap((path) => readFileSync(path, 'utf8').match(/\bnpx @withanchor\/\w+ \w+/g) ?? []);
  assert.ok(said.length >= 10, 'the docs show the command');
  for (const command of said) assert.match(command, /^npx @withanchor\/cli (?:setup|init|rule|allow|policy|signer|fetch|approve|ledger|mcp|quote|status|wallet|alerts|pause|resume|sell|send|receipt)$/, command);
});
