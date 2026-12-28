/**
 * The signer's entry point.
 *
 *   npm run signer -- init
 *   npm run signer
 *
 * Run it yourself, in a terminal of your own, and not from the program the
 * agent runs in. It asks for a passphrase and signs until you stop it.
 * Nothing restarts it: a restart needs you.
 *
 * Run like this it stays in its terminal. `withanchor signer` runs it with
 * `--lasting`: see commands.ts, and `signer-process.ts` in `@withanchor/cli`
 * for how it is started.
 *
 * Everything a person reads goes to standard error. Standard output is not
 * used.
 */
import { url as debuggerUrl } from 'node:inspector';
import { runSigner } from './commands.ts';
import { Interrupted, isTerminal, leaveTerminal, readLine, readSecret } from './prompt.ts';

const args = process.argv.slice(2);
const lasting = args.includes('--lasting');
// Windows ends a program with its window, so a lasting signer has one of its own there.
const ownWindow = lasting && process.platform === 'win32';
if (ownWindow) process.title = 'Anchor signer';

/** What a signer that goes on lets go of, for as long as it runs. */
const leave = (dir: string): void => {
  if (!ownWindow) leaveTerminal();
  // Windows does not let anyone rename or delete a folder that a program is in, and this one may run for days.
  process.chdir(dir);
};

/** Empty a window of the signer's own, with what was scrolled out of it, and go to its top. */
const clear = (): void => void process.stderr.write('\u001b[2J\u001b[3J\u001b[H');

let serving = false;
const stopped = new Promise<void>((resolve) => {
  process.once('SIGINT', () => resolve());
  // Before it serves there is nothing to close, and it may be waiting at a prompt for a person who has gone.
  process.once('SIGTERM', () => (serving ? resolve() : process.exit(1)));
  // The end of the terminal. A window of its own that is closed is a stop, and Windows gives it five seconds.
  // Elsewhere a lasting signer is in a session of its own and is not told of its terminal's end. If it is told of one, it goes on.
  if (lasting) process.on('SIGHUP', () => (ownWindow ? resolve() : undefined));
});

try {
  process.exitCode = await runSigner(args, {
    out: (line) => console.error(line),
    secret: readSecret,
    line: readLine,
    terminal: isTerminal(),
    execArgv: process.execArgv,
    debugger: debuggerUrl() !== undefined,
    env: process.env,
    ...(lasting ? { lasting: { window: ownWindow, leave, ...(ownWindow ? { clear } : {}) } } : {}),
    serving: () => {
      serving = true;
      return stopped;
    },
  });
  // The window goes with this process, and what it says would go unread.
  if (ownWindow && process.exitCode !== 0 && isTerminal()) await readLine('Press Enter to close this window. ');
} catch (error) {
  // Ctrl-C at a prompt. Anything else is the command's own to report, and it has.
  if (!(error instanceof Interrupted)) console.error('signer: stopped');
  process.exitCode = 1;
}
// The handlers above must not keep a finished command alive.
process.removeAllListeners('SIGINT');
process.removeAllListeners('SIGTERM');
process.removeAllListeners('SIGHUP');
