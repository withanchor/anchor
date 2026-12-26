/**
 * The helpers in processes.ts, which the tests of the real process stand on.
 *
 * A test here fails for one of two reasons, and they must not look alike:
 * the server did something else than the test asserts, or a child was
 * stopped at its time limit because the machine was slow, busy or asleep.
 * The second used to read "null !== 1", an exit code that was never given.
 * It is now a sentence of its own, and every child that is run to its end
 * goes through the one helper that writes it.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { endChildren, ranToEnd, REAL_PROCESS, runToEnd, StoppedAtLimit, SYNC_LIMIT } from './processes.ts';

afterEach(endChildren);

const NODE = process.execPath;
const NEVER_ENDS = ['-e', 'process.stderr.write("started, and waiting\\n"); setInterval(() => {}, 1000)'];

test('a child that ends is handed back as it ended: its exit code and what it wrote', REAL_PROCESS, async () => {
  const ended = runToEnd(NODE, ['-e', 'console.log("out"); console.error("err"); process.exit(3)']);
  assert.equal(ended.status, 3);
  assert.equal(ended.stdout.trim(), 'out');
  assert.equal(ended.stderr.trim(), 'err');
  // What it is given on standard input, and its environment, reach it.
  const told = runToEnd(NODE, ['-e', 'process.stdin.on("data", (d) => process.stdout.write(process.env.TOLD + String(d)))'], { input: ' and typed', env: { ...process.env, TOLD: 'set' } });
  assert.equal(told.stdout, 'set and typed');

  assert.deepEqual(await ranToEnd(NODE, ['-e', 'console.log("out")']), { status: 0, stdout: 'out\n', stderr: '' });
  const failed = await ranToEnd(NODE, ['-e', 'console.error("err"); process.exit(3)']);
  assert.equal(failed.status, 1, 'any other end is 1, as the tests that use it expect');
  assert.equal(failed.stderr.trim(), 'err');
});

test('a child stopped at its time limit fails the test in words that say so, and never as a wrong exit code', REAL_PROCESS, async () => {
  const says = (error: unknown) => {
    assert.ok(error instanceof StoppedAtLimit, String(error));
    assert.match(error.message, /was stopped after 1 second without ending/);
    assert.match(error.message, /slow, busy with other work or asleep/, 'it names what does this to a test that is right');
    assert.match(error.message, /or the process hangs/, 'and the one cause that is a fault');
    assert.match(error.message, /started, and waiting/, 'what the child had written is in it, for whoever reads the failure');
    assert.ok(error.message.includes(` -e `), 'and what was run');
    return true;
  };
  assert.throws(() => runToEnd(NODE, NEVER_ENDS, { limit: 1000 }), says);
  await assert.rejects(ranToEnd(NODE, NEVER_ENDS, { limit: 1000 }), says);
});

test('a command that is not there is not a time limit: it is handed back, for the test to say what it needs', REAL_PROCESS, () => {
  const missing = runToEnd('no-such-command-anchor-test', []);
  assert.equal(missing.status, null);
  assert.equal((missing.error as NodeJS.ErrnoException | undefined)?.code, 'ENOENT');
});

test('no test of this package runs a child to its end any other way', () => {
  // The example client, which starts a server itself, is given twice the limit: a test's own limit must not be under that.
  assert.ok(REAL_PROCESS.timeout >= SYNC_LIMIT * 2);
  const folder = import.meta.dirname;
  for (const name of readdirSync(folder).filter((file) => file.endsWith('.ts') && file !== 'processes.ts' && file !== 'processes.test.ts')) {
    const source = readFileSync(join(folder, name), 'utf8');
    assert.ok(!/\b(spawnSync|execFileSync|execSync|execFile)\s*\(/.test(source), `${name} runs a child to its end without the limit and its sentence: use runToEnd or ranToEnd from processes.ts`);
  }
});
