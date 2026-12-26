/**
 * The continuous checks (PLAN-3 task 3.4): what they run, where, and what
 * they must never have.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');
const WORKFLOW = readFileSync(join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const SCRIPTS = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string>; engines: { node: string } });

test('every push and pull request runs the suite, the typecheck, the build, the dist tests, the benchmark and the install check', () => {
  assert.match(WORKFLOW, /^on:\n  push:\n  pull_request:\n/m);
  for (const step of ['npm ci', 'npm run typecheck', 'npm test', 'npm run build', 'npm run test:dist', 'npm run bench -- --seed 1', 'npm run install-check']) {
    assert.ok(WORKFLOW.includes(`run: ${step}`), `the workflow does not run ${step}`);
  }
  for (const script of ['typecheck', 'build', 'test:dist', 'bench', 'install-check']) assert.ok(SCRIPTS.scripts[script], `npm run ${script} does not exist`);
});

test('on Linux, Windows and macOS, on the oldest supported Node and the newest with long-term support', () => {
  assert.match(WORKFLOW, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  const oldest = SCRIPTS.engines.node.replace(/^>=/, '');
  const quoted = oldest.replaceAll('.', '\\.');
  assert.match(WORKFLOW, new RegExp(`node: \\['${quoted}(\\.0)?', 'lts/\\*'\\]`));
  // Never 'current': between releases that resolves to an alpha build of Node.
  assert.doesNotMatch(WORKFLOW, /node: \[.*'current'/);
});

test('it uses no secret, can write nothing, and names no network with real funds', () => {
  assert.doesNotMatch(WORKFLOW, /secrets\./);
  assert.doesNotMatch(WORKFLOW, /\.env\b|EVM_PRIVATE_KEY|ANCHOR_NETWORK|ALLOW_UNTESTED_NETWORKS|bench:live|npm run (pay|chaos|seller|signer|wallet)/);
  assert.match(WORKFLOW, /^permissions:\n  contents: read\n/m);
  assert.match(WORKFLOW, /persist-credentials: false/);
});
