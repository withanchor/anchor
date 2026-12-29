/**
 * `withanchor --help` and `withanchor --version`: asked for, they answer on
 * standard output and succeed. A missing or unknown command is still an error.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLI_USAGE, runCli, type CliIo } from '../src/index.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const VERSION = (JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;

function io(): CliIo & { out_: string[]; err_: string[] } {
  const out_: string[] = [];
  const err_: string[] = [];
  return {
    out_,
    err_,
    out: (line: string) => out_.push(line),
    err: (line: string) => err_.push(line),
    terminal: false,
    secret: () => assert.fail('nothing is asked'),
    line: () => assert.fail('nothing is asked'),
    env: {},
    cwd: '.',
    signer: () => assert.fail('no signer is started'),
  } as unknown as CliIo & { out_: string[]; err_: string[] };
}

test('--help, -h and help print the commands on standard output and succeed', async () => {
  for (const asked of [['--help'], ['-h'], ['help']]) {
    const at = io();
    assert.equal(await runCli(asked, at), 0, asked[0]);
    assert.equal(at.out_.join('\n'), CLI_USAGE);
    assert.deepEqual(at.err_, []);
  }
  for (const command of ['init', 'policy', 'signer', 'fetch', 'approve', 'ledger check']) assert.ok(CLI_USAGE.includes(command), command);
  assert.match(CLI_USAGE, /npx @withanchor\/cli/, 'it says how to run it without installing it');
});

test('setup, rule and allow say what they take when asked, on standard output, and do nothing else', async () => {
  for (const command of [['setup'], ['setup', '--real-funds'], ['rule'], ['allow']]) {
    for (const asked of ['--help', '-h']) {
      const at = io();
      assert.equal(await runCli([...command, asked], at), 0, `${command.join(' ')} ${asked}`);
      assert.ok(at.out_.join('\n').startsWith(`usage: withanchor ${command.join(' ')}`), at.out_.join('\n'));
      assert.deepEqual(at.err_, []);
    }
  }
});

test('--version prints the version of the package and succeeds', async () => {
  const at = io();
  assert.equal(await runCli(['--version'], at), 0);
  assert.deepEqual(at.out_, [VERSION]);
});

test('no command, or an unknown one, is still an error, on standard error', async () => {
  for (const asked of [[], ['--no-such-thing'], ['pay']]) {
    const at = io();
    assert.equal(await runCli(asked, at), 2);
    assert.deepEqual(at.out_, []);
    assert.ok(at.err_.join('\n').includes(CLI_USAGE));
  }
});

test('as a real process, --help exits 0', () => {
  const ran = spawnSync(process.execPath, [MAIN, '--help'], { encoding: 'utf8', input: '' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^usage: withanchor <command>/);
});
