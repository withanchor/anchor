/**
 * `withanchor signer`: the separate signer, started as a process of its own.
 *
 * The signer holds the wallet key, so it is not run inside this command's
 * process. It is started the way `npm run signer` starts it: with the
 * option that keeps a debugger from being switched on from outside, and
 * with this terminal as its own, so that the passphrase is typed straight
 * into it. This process only waits.
 */
import { spawn } from 'node:child_process';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The signer's entry point, beside its index and written in the same language: `main.ts` in this repository, `main.js` once installed. */
export function signerMainBeside(index: string): string {
  return join(dirname(index), `main${extname(index)}`);
}

/** What is run: the runtime, its options, the signer's entry point, then the arguments as they were given. */
export function signerCommand(args: string[]): { command: string; args: string[] } {
  const main = signerMainBeside(fileURLToPath(import.meta.resolve('@withanchor/signer')));
  return { command: process.execPath, args: ['--disable-sigusr1', main, ...args] };
}

/** Run the signer and resolve with its exit code. */
export function runSignerProcess(args: string[]): Promise<number> {
  const { command, args: argv } = signerCommand(args);
  return new Promise((resolve) => {
    const child = spawn(command, argv, { stdio: 'inherit' });
    // Ctrl-C reaches both processes. The signer stops by itself; this one waits for it to.
    const wait = () => {};
    process.on('SIGINT', wait);
    process.on('SIGTERM', wait);
    const done = (code: number) => {
      process.off('SIGINT', wait);
      process.off('SIGTERM', wait);
      resolve(code);
    };
    child.once('error', () => {
      console.error('withanchor: the signer could not be started');
      done(1);
    });
    child.once('exit', (code) => done(code ?? 1));
  });
}
