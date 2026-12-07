/**
 * The `withanchor` command: one name for the commands a developer runs.
 *
 *   withanchor init                           a test wallet, a rule key, settings and ignore lines
 *   withanchor policy create|seal-key|show ...
 *   withanchor signer [init|start] ...        the separate signer, in a terminal of its own
 *   withanchor fetch <url> --max <amount>     get a URL, paying for it under the rule if it asks
 *   withanchor approve <payment id>           a person's yes to one payment the rule holds back
 *   withanchor ledger check <file>
 *
 * `runCli` is given everything it touches, so that a test can stand in for
 * the person and for the terminal. `main.ts` gives it the real ones.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runApprove, type ApproveIo } from './approve.ts';
import { runFetch, type FetchIo } from './fetch.ts';
import { runInit, type InitIo } from './init.ts';
import { runLedger } from './ledger.ts';
import { runPolicy } from './policy.ts';

export interface CliIo extends InitIo, FetchIo, ApproveIo {
  /**
   * Run the signer with these arguments and resolve with its exit code. The
   * signer holds the wallet key, so the real one is a process of its own.
   */
  signer: (args: string[]) => Promise<number>;
}

export const CLI_USAGE = `usage: withanchor <command> ...
       npx @withanchor/cli <command> ...   (the same, without installing it)

  init                 make a test wallet, a rule key, settings and ignore lines
  policy create ...    sign a spending rule (run "withanchor policy" for the options)
  policy show ...      read a signed rule
  signer               start the signer; "withanchor signer init" makes a keystore by itself
  fetch <url> --max <amount>
                       get a URL, paying for it under the rule if it asks
  approve <payment id> approve one payment that the rule asks a person about
  ledger check <file>  check a ledger file
  --help               this list
  --version            the version of this command`;

/** The version in this package's own package.json: one folder up from the source, two from the built JavaScript. */
export function cliVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++, dir = dirname(dir)) {
    const path = join(dir, 'package.json');
    if (!existsSync(path)) continue;
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as { name?: string; version?: string };
    if (manifest.name === '@withanchor/cli' && typeof manifest.version === 'string') return manifest.version;
  }
  return 'unknown';
}

/** Run `withanchor <command> ...`. Returns the exit code. */
export async function runCli(args: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help') {
    io.out(CLI_USAGE);
    return 0;
  }
  if (command === '--version') {
    io.out(cliVersion());
    return 0;
  }
  if (command === 'init') return runInit(rest, io);
  if (command === 'policy') return runPolicy(rest, io);
  if (command === 'signer') return io.signer(rest);
  if (command === 'fetch') return runFetch(rest, io);
  if (command === 'approve') return runApprove(rest, io);
  if (command === 'ledger') return runLedger(rest, io);
  io.err(command ? `withanchor: unknown command ${command.slice(0, 30)}` : 'withanchor: missing command');
  io.err(CLI_USAGE);
  return 2;
}
