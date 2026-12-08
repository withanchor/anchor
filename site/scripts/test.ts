/**
 * The site's tests: build the site offline, run the static tests on what was
 * built, then the browser tests against it.
 *
 * Offline means the hero's badges are not fetched (ANCHOR_SITE_OFFLINE=1), so
 * a build for the tests is the same every time and needs no network. The link
 * check, which does need the network, is its own script: npm run check-links.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const SITE = join(import.meta.dirname, '..');
const env = { ...process.env, ANCHOR_SITE_OFFLINE: '1' };

function run(command: string, args: string[]): void {
  // npx is a .cmd file on Windows, which only a shell can run.
  const shell = command === 'npx' && process.platform === 'win32';
  const result = spawnSync(command, args, { cwd: SITE, env, stdio: 'inherit', shell });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const only = process.argv[2];
if (only !== 'browser') run('npx', ['astro', 'build']);
if (only !== 'browser') run(process.execPath, ['--test', 'test/*.test.ts']);
if (only !== 'static') run('npx', ['playwright', 'test']);
