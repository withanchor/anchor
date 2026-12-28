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
const SITE = JSON.parse(readFileSync(join(REPO, 'site', 'package.json'), 'utf8')) as { scripts: Record<string, string>; engines: { node: string } };

/** One job of the workflow, by its key: from its line to the next job's, or to the end. */
function job(name: string): string {
  const jobs = WORKFLOW.slice(WORKFLOW.indexOf('\njobs:\n'));
  const found = new RegExp(`^  ${name}:\\n(?:(?:    .*)?\\n)*`, 'm').exec(jobs);
  assert.ok(found, `the workflow has no job "${name}"`);
  return found[0];
}

test('every push and pull request runs the suite, the typecheck, the build, the dist tests, the benchmark, the install check and the upgrade check', () => {
  assert.match(WORKFLOW, /^on:\n  push:\n  pull_request:\n/m);
  for (const step of ['npm ci', 'npm run typecheck', 'npm test', 'npm run build', 'npm run test:dist', 'npm run bench -- --seed 1', 'npm run install-check', 'npm run upgrade-check']) {
    assert.ok(WORKFLOW.includes(`run: ${step}`), `the workflow does not run ${step}`);
  }
  for (const script of ['typecheck', 'build', 'test:dist', 'bench', 'install-check', 'upgrade-check']) assert.ok(SCRIPTS.scripts[script], `npm run ${script} does not exist`);
});

test('on Linux, Windows and macOS, on the oldest supported Node and the newest with long-term support', () => {
  assert.match(WORKFLOW, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  const oldest = SCRIPTS.engines.node.replace(/^>=/, '');
  const quoted = oldest.replaceAll('.', '\\.');
  assert.match(WORKFLOW, new RegExp(`node: \\['${quoted}(\\.0)?', 'lts/\\*'\\]`));
  // Never 'current': between releases that resolves to an alpha build of Node.
  assert.doesNotMatch(WORKFLOW, /node: \[.*'current'/);
});

test('the site is built offline and its static tests run, in a job of their own, once', () => {
  const site = job('site');
  // One system and one Node: nothing in the static tests depends on either, and the matrix is the packages'.
  assert.match(site, /^    runs-on: ubuntu-latest$/m);
  assert.doesNotMatch(site, /matrix/);
  // The Node the site is built with for deploy, which is not the packages' oldest: Astro needs a newer one.
  const deployed = /^FROM node:(\d+)-slim AS build$/m.exec(readFileSync(join(REPO, 'site', 'deploy', 'Dockerfile'), 'utf8'))?.[1];
  assert.ok(deployed, 'the deploy image names no Node');
  assert.match(site, new RegExp(`node-version: '${deployed}'`));
  assert.ok(SITE.engines.node.startsWith(`>=${deployed}.`), 'the site asks for a Node on that line');
  // The root's packages first: the site's tests load the packages' source. Then the site's own, then the tests.
  const steps = [...site.matchAll(/^      - (?:name: .*\n        )?(?:working-directory: (\S+)\n        )?run: (.*)$/gm)].map((step) => `${step[1] ?? '.'}: ${step[2]}`);
  assert.deepEqual(steps, ['.: npm ci', 'site: npm ci', 'site: npm run test:static']);
  assert.equal(SITE.scripts['test:static'], 'node scripts/test.ts static', 'the script the job runs is the one that builds offline and runs the static tests');
  // The packages' job does not run them a second time on every system.
  assert.doesNotMatch(job('check'), /working-directory: site|test:static/);
});

test('no job runs the browser tests or installs a browser', () => {
  assert.doesNotMatch(WORKFLOW, /run: .*(test:browser|playwright)/);
  // "npm test" in site/ would run them: the root's "npm test" is the only one in the workflow.
  assert.doesNotMatch(job('site'), /run: npm test$/m);
});

test('it uses no secret, can write nothing, and names no network with real funds', () => {
  assert.doesNotMatch(WORKFLOW, /secrets\./);
  assert.doesNotMatch(WORKFLOW, /\.env\b|EVM_PRIVATE_KEY|ANCHOR_NETWORK|ALLOW_UNTESTED_NETWORKS|bench:live|npm run (pay|chaos|seller|signer|wallet)/);
  assert.match(WORKFLOW, /^permissions:\n  contents: read\n/m);
  // Every checkout, in every job.
  const checkouts = WORKFLOW.match(/uses: actions\/checkout@/g) ?? [];
  assert.ok(checkouts.length >= 2, 'each job checks the repository out');
  assert.equal((WORKFLOW.match(/uses: actions\/checkout@v4\n        with:\n          persist-credentials: false/g) ?? []).length, checkouts.length);
});
