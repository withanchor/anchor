/**
 * The `withanchor` command as a process: `runCli` with the real terminal,
 * the real environment and the real signer.
 *
 * Loading this file runs the command. `main.ts` is the entry point and loads
 * it once it has seen that this Node is new enough; nothing else should.
 */
import { Interrupted, isTerminal, readLine, readSecret } from '@withanchor/signer';
import { runCli } from './cli.ts';
import { runSignerProcess } from './signer-process.ts';

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    // A passphrase is typed at a terminal, by a person, and comes from nowhere else.
    terminal: isTerminal(),
    secret: readSecret,
    line: readLine,
    env: process.env,
    cwd: process.cwd(),
    signer: runSignerProcess,
    // The payment server holds no key, so it runs in this process. It is loaded only when asked for.
    serveMcp: async (env, folder, personCommands) => {
      process.chdir(folder);
      const { serve, HOME } = await import('@withanchor/mcp');
      await serve({ env, home: HOME, personCommands });
      return Number(process.exitCode ?? 0);
    },
  });
} catch (error) {
  // Ctrl-C at a prompt. Anything else is the command's own to report.
  if (!(error instanceof Interrupted)) throw error;
  console.error('withanchor: stopped');
  process.exitCode = 1;
}
