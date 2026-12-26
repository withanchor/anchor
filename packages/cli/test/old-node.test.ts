/**
 * A Node that is too old (release 0.2.0 plan, step 0.1).
 *
 * Started on a Node older than its package.json allows, `withanchor` says
 * so in one sentence on standard error and stops, before anything else runs.
 * Without the check a person gets whatever that Node trips over first in
 * what the command imports: on Node 18, that `node:util` has no `parseEnv`.
 *
 * The check is the first thing the entry file does, so the entry file must
 * itself load on an old Node. The last tests here hold it to that.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { moduleOf, NEEDED, startedOn, tooOld } from './stated-node.ts';

const SRC = join(import.meta.dirname, '..', 'src');
const MAIN = join(SRC, 'main.ts');
const VERSION = (JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;
const [MAJOR, MINOR] = NEEDED.split('.').map(Number) as [number, number];

test('the Node the check asks for is the one package.json states', () => {
  assert.equal(NEEDED, '22.18');
  assert.match(tooOld('20.0.0'), /needs Node 22\.18 or newer/);
});

test('on an older Node the command says so in one sentence on standard error, fails, and runs nothing else', () => {
  for (const found of [`${MAJOR}.${MINOR - 1}.1`, `${MAJOR}.0.0`, '20.20.2', '18.20.8', '16.20.2', '14.21.3', '12.22.12', '9.11.2', '0.10.48']) {
    // `--version` would print the version on standard output if the command itself ran.
    const run = startedOn(found, MAIN, ['--version']);
    assert.equal(run.stderr, `${tooOld(found)}\n`, found);
    assert.equal(run.stdout, '', `${found}: nothing else ran`);
    assert.equal(run.status, 1, found);
  }
});

test('the sentence names the Node found, the Node needed and where to get it, and is one line', () => {
  const said = startedOn('18.20.8', MAIN, ['--help']).stderr;
  assert.match(said, /^withanchor: /);
  assert.match(said, /Node 18\.20\.8/);
  assert.match(said, /Node 22\.18 or newer/);
  assert.match(said, /https:\/\/nodejs\.org/);
  assert.equal(said.trimEnd().split('\n').length, 1);
  assert.doesNotMatch(said, /\bat .*\(|Error|node:internal/, 'no stack and no error name');
});

test('on the oldest Node allowed, and on any newer one, the command runs as before and says nothing more', () => {
  for (const found of [`${MAJOR}.${MINOR}.0`, `${MAJOR}.${MINOR + 1}.0`, `${MAJOR + 1}.0.0`, `${MAJOR}.${MINOR}.0-nightly20250731abcdef`]) {
    const run = startedOn(found, MAIN, ['--version']);
    assert.equal(run.stdout.trim(), VERSION, found);
    assert.equal(run.stderr, '', found);
    assert.equal(run.status, 0, found);
  }
});

test('a version that cannot be read does not stop the command and does not crash it', () => {
  for (const found of ['', 'banana', '22']) {
    const run = startedOn(found, MAIN, ['--version']);
    assert.equal(run.stdout.trim(), VERSION, JSON.stringify(found));
    assert.equal(run.stderr, '', JSON.stringify(found));
    assert.equal(run.status, 0, JSON.stringify(found));
  }
});

test('a command that fails still fails with its own message and its own exit code', () => {
  const run = startedOn(`${MAJOR}.${MINOR}.0`, MAIN, ['no-such-command']);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /^withanchor: unknown command no-such-command\nusage: withanchor <command>/);
  assert.equal(run.status, 2);
});

/** Send the entry file's one load, `./run.ts`, to a module made for the test. */
const insteadOfTheCommand = (code: string): string[] => [
  '--import',
  moduleOf(
    `import { registerHooks } from 'node:module';
     registerHooks({ resolve: (specifier, context, next) => (/^\\.\\/run\\.(ts|js)$/.test(specifier) ? { url: ${JSON.stringify(moduleOf(code))}, shortCircuit: true } : next(specifier, context)) });`,
  ),
];

test('a command that never finishes is not a success: the process leaves with 13, as Node does for a top-level await that never settles', () => {
  const run = startedOn(`${MAJOR}.${MINOR}.0`, MAIN, ['--version'], insteadOfTheCommand('await new Promise(() => {});'));
  assert.equal(run.status, 13);
  assert.equal(run.stdout, '');
});

test('an error the command does not catch is still shown by Node, and fails with 1', () => {
  const run = startedOn(`${MAJOR}.${MINOR}.0`, MAIN, ['--version'], insteadOfTheCommand("throw new Error('not caught');"));
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Error: not caught/);
  // And an exit code the command set itself is kept.
  const set = startedOn(`${MAJOR}.${MINOR}.0`, MAIN, ['--version'], insteadOfTheCommand('process.exitCode = 3;'));
  assert.equal(set.status, 3);
});

// ---------------------------------------------------------------------------
// What keeps the entry file loadable on an old Node
// ---------------------------------------------------------------------------

/** The entry file without its comments. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('the entry file is plain JavaScript that loads nothing before the check: no static import, no export, no top-level await', () => {
  const text = readFileSync(MAIN, 'utf8');
  // A script allows none of the three, and no type either: if this parses, the file has none.
  assert.doesNotThrow(() => new Script(text, { filename: MAIN }));
  assert.doesNotMatch(code(text), /\bawait\b/, 'no await at all');
  assert.doesNotMatch(code(text), /\bimport\s*\.\s*meta\b/);
  // One load, of the command, and only when the check has passed.
  assert.deepEqual(code(text).match(/\b(?:import|require)\s*\([^)]*\)/g), ["import('./run.ts')"]);
  assert.ok(code(text).indexOf("import('./run.ts')") > code(text).indexOf('process.versions.node'), 'the check comes first');
});

test('the entry file uses none of the newer syntax an old Node stops at', () => {
  const text = code(readFileSync(MAIN, 'utf8'));
  // The ones an old Node fails on in the rest of the command today: `??=` on Node 14, optional chaining and `??` on Node 12.
  assert.doesNotMatch(text, /\?\?|\?\./);
  // And others that Node 12.17, the oldest that loads this file at all, or the ones just after it, did not know or knew only in part.
  assert.doesNotMatch(text, /\basync\b|\.\.\.|\*\*|\bcatch\s*\{|#\w+\s*[=(;]|\b\d+n\b|\b\d+_\d+/);
});

test('the command itself is in run.ts, which the package does not export: importing the package starts nothing', () => {
  assert.match(readFileSync(join(SRC, 'run.ts'), 'utf8'), /await runCli\(process\.argv\.slice\(2\), \{/);
  assert.doesNotMatch(readFileSync(join(SRC, 'index.ts'), 'utf8'), /run\.ts|main\.ts/);
});
