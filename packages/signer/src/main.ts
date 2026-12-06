/**
 * The signer's entry point.
 *
 *   npm run signer -- init
 *   npm run signer
 *
 * Run it yourself, in a terminal of your own, and not from the program the
 * agent runs in. It asks for a passphrase and stays in that terminal until
 * you stop it. Nothing restarts it: a restart needs you.
 *
 * Everything a person reads goes to standard error. Standard output is not
 * used.
 */
import { runSigner } from './commands.ts';
import { Interrupted, isTerminal, readLine, readSecret } from './prompt.ts';

const stopped = new Promise<void>((resolve) => {
  process.once('SIGINT', () => resolve());
  process.once('SIGTERM', () => resolve());
});

try {
  process.exitCode = await runSigner(process.argv.slice(2), {
    out: (line) => console.error(line),
    secret: readSecret,
    line: readLine,
    terminal: isTerminal(),
    execArgv: process.execArgv,
    env: process.env,
    serving: () => stopped,
  });
} catch (error) {
  // Ctrl-C at a prompt. Anything else is the command's own to report, and it has.
  if (!(error instanceof Interrupted)) console.error('signer: stopped');
  process.exitCode = 1;
}
// The handlers above must not keep a finished command alive.
process.removeAllListeners('SIGINT');
process.removeAllListeners('SIGTERM');
