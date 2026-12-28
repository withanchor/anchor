/**
 * The `withanchor` command as a process: `runCli` with the real terminal,
 * the real environment and the real signer.
 *
 * Loading this file runs the command. `main.ts` is the entry point and loads
 * it once it has seen that this Node is new enough; nothing else should.
 */
import { answered, Interrupted, isTerminal, readLine, readSecret } from '@withanchor/signer';
import { runCli } from './cli.ts';
import { realSignerProcess, runSignerProcess, type SignerProcessIo } from './signer-process.ts';

const io = {
  out: (line: string) => console.log(line),
  err: (line: string) => console.error(line),
  // A passphrase is typed at a terminal, by a person, and comes from nowhere else.
  terminal: isTerminal(),
  env: process.env,
  cwd: process.cwd(),
};
const signerIo: SignerProcessIo = { ...io, ...realSignerProcess };

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    ...io,
    secret: (question) => answered(readSecret, (why) => console.error(why), question),
    line: readLine,
    signer: (args) => runSignerProcess(args, signerIo),
    signerProcess: realSignerProcess,
    // Over the line before it, on a terminal. In a file each would be a line of its own, so there they are left out.
    ...(process.stdout.isTTY ? { progress: (line?: string) => void process.stdout.write(line === undefined ? '\r\u001b[K' : `\r\u001b[K${line.slice(0, (process.stdout.columns || 80) - 1)}`) } : {}),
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
