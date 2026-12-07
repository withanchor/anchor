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
 * test that is blocked in `spawnSync`, so each `spawnSync` carries a timeout
 * of its own (`SYNC_LIMIT`), after which the child is killed.
 *
 * Not a test file. Nothing here starts a process by itself.
 */
import type { ChildProcess } from 'node:child_process';

/** The options for a test that starts a real process. Generous: on a slow machine a start takes seconds. */
export const REAL_PROCESS = { timeout: 120_000 } as const;

/** The longest a `spawnSync` child may run before it is killed. */
export const SYNC_LIMIT = 30_000;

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
