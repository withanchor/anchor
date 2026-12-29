/**
 * A free port for a test that starts a signer and stops it by its port.
 *
 * Test files run side by side, each in a process of its own. A port the
 * system gives for 0 is free again as soon as it is looked at, so two files
 * can be given the same one. A signer is stopped by whoever asks at its
 * port, so the one file then ends the other's signer in the middle of a
 * test. That failed on Linux on 2026-12-28.
 *
 * These are below the ports any system gives out by itself (from 32768 on
 * Linux, from 49152 on Windows and macOS), and each process has a hundred of
 * its own. Process ids of files that run at the same time are close to each
 * other, and are multiples of four on Windows, so the number of blocks is a
 * prime.
 */
import { createServer } from 'node:net';

const FIRST = 20_000;
const EACH = 100;
const BLOCKS = 113;

const start = FIRST + (process.pid % BLOCKS) * EACH;
let given = 0;

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

/** The next port of this process that nothing holds. None is given twice until all were. */
export async function freePort(): Promise<number> {
  for (let tried = 0; tried < EACH; tried++) {
    const port = start + (given++ % EACH);
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port from ${start} to ${start + EACH - 1}`);
}
