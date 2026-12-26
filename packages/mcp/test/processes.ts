/**
 * Real processes started by a test, and the clean-up that ends them.
 *
 * A test that starts a child process hands it to `own`, or hands `onEnd` a
 * way to stop it. A file that starts processes runs `afterEach(endChildren)`,
 * and the runner calls that whatever happened in the test: passed, failed
 * part-way, or timed out. So a broken assertion can never leave a child
 * running that holds the test file open, and the run fails instead of
 * hanging.
 *
 * Every test that starts a process also has a timeout (`REAL_PROCESS`), so
 * that a child that never answers fails the test. The runner cannot stop a
 * test that is blocked in `spawnSync`, and a test that never waits for
 * anything is not stopped by its own timeout at all. So a child that is run
 * to its end is run with `runToEnd` (or `ranToEnd`, which does not block),
 * which gives it the one limit, `SYNC_LIMIT`, and stops it there.
 *
 * A child stopped at the limit is not a child that ended wrongly, and the
 * two must not look alike. Stopped, it has no exit code, and a test that went
 * on to compare one failed with "null !== 1", which says the server did
 * something it did not do. It happens to a test that is right when the
 * machine is slow, busy or asleep: every run of these tests that a laptop's
 * standby fell into failed that way. So the helpers throw `StoppedAtLimit`,
 * whose message says what was stopped, after how long, and what does that.
 *
 * Not a test file. Nothing here starts a process by itself.
 */
import { execFile, spawnSync, type ChildProcess, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process';

/** The options for a test that starts a real process. Generous: on a slow machine a start takes seconds. */
export const REAL_PROCESS = { timeout: 120_000 } as const;

/**
 * The longest a child that is run to its end may take before it is stopped.
 * One start of the payment server ends in about a second on a quiet laptop
 * and in about six with the whole suite running beside it.
 */
export const SYNC_LIMIT = 30_000;

/** A child was stopped at its time limit. What it would have done is not known. */
export class StoppedAtLimit extends Error {
  constructor(command: string, args: readonly string[], limit: number, written: string) {
    const seconds = limit / 1000;
    super(
      `${[command, ...args].join(' ')} was stopped after ${seconds} second${seconds === 1 ? '' : 's'} without ending. ` +
        'A test that is right fails this way when the machine is slow, busy with other work or asleep (a laptop in standby); or the process hangs. ' +
        'Run the test again on a machine that is awake and not busy before reading anything else into it. ' +
        `What the process had written: ${written.trim() === '' ? 'nothing' : written.trim().slice(-2000)}`,
    );
    this.name = 'StoppedAtLimit';
  }
}

/** What `runToEnd` and `ranToEnd` take beside the child's own options: another limit, for the test of the limit itself. */
type Limit = { limit?: number };

/**
 * Run a child to its end and hand back how it ended, with its output as text.
 * Throws `StoppedAtLimit` if it has not ended at the limit. A command that
 * could not be started is handed back with its `error`, as `spawnSync` does.
 */
export function runToEnd(command: string, args: readonly string[], options: Omit<SpawnSyncOptions, 'timeout' | 'encoding'> & Limit = {}): SpawnSyncReturns<string> {
  const { limit = SYNC_LIMIT, ...rest } = options;
  const child = spawnSync(command, args, { ...rest, encoding: 'utf8', timeout: limit });
  if ((child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') throw new StoppedAtLimit(command, args, limit, `${child.stdout ?? ''}${child.stderr ?? ''}`);
  return child;
}

/**
 * The same without blocking, for a child that needs something this process
 * serves while it runs. The status is 0 for a child that ended well and 1
 * for any other end; rejects with `StoppedAtLimit` at the limit.
 */
export function ranToEnd(command: string, args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } & Limit = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  const { limit = SYNC_LIMIT, ...rest } = options;
  return new Promise((done, stopped) => {
    const child = own(
      execFile(command, [...args], { ...rest, encoding: 'utf8', timeout: limit }, (error, stdout, stderr) => {
        if (error && error.killed) stopped(new StoppedAtLimit(command, args, limit, `${stdout}${stderr}`));
        else done({ status: error ? 1 : 0, stdout, stderr });
      }),
    );
    child.stdin?.end();
  });
}

const children = new Set<ChildProcess>();
const cleanups: Array<() => unknown> = [];

/** Keep track of a child, so that `endChildren` kills it if it is still running. Returns it. */
export function own<T extends ChildProcess>(child: T): T {
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

/** Something to do when the test ends, whatever happened: for a child started by a library, its own way of stopping it. */
export function onEnd(clean: () => unknown): void {
  cleanups.push(clean);
}

/** End everything the test started that is still running. For `afterEach`. Never throws. */
export async function endChildren(): Promise<void> {
  for (const clean of cleanups.splice(0)) {
    try {
      await clean();
    } catch {
      // It was already stopped, or cannot be stopped this way. The kill below still runs.
    }
  }
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  children.clear();
}
