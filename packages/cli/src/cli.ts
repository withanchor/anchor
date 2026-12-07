/**
 * The `withanchor` command: one name for the commands a developer runs.
 *
 *   withanchor init                           a test wallet, a rule key, settings and ignore lines
 *   withanchor policy create|seal-key|show ...
 *   withanchor signer [init|start] ...        the separate signer, in a terminal of its own
 *   withanchor quote <url> [--network <name>] what a paid URL costs, and who would be paid; pays nothing
 *   withanchor fetch <url> --max <amount>     get a URL, paying for it under the rule if it asks
 *   withanchor approve <payment id>           a person's yes to one payment the rule holds back
 *   withanchor ledger check <file>
 *   withanchor mcp [install <tool>]           the payment server, for an agent tool; or add it to one
 *
 * `runCli` is given everything it touches, so that a test can stand in for
 * the person and for the terminal. `main.ts` gives it the real ones.
 */
import { runApprove, type ApproveIo } from './approve.ts';
import { runFetch, type FetchIo } from './fetch.ts';
import { runInit, type InitIo } from './init.ts';
import { runLedger } from './ledger.ts';
import { runMcp, type McpIo } from './mcp.ts';
import { runPolicy } from './policy.ts';
import { runQuote } from './quote.ts';
import { cliVersion } from './version.ts';

export { cliVersion };

export interface CliIo extends InitIo, FetchIo, ApproveIo, McpIo {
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
  quote <url> [--network <name>]
                       what a paid URL costs, and who would be paid. Pays nothing
  fetch <url> --max <amount>
                       get a URL, paying for it under the rule if it asks
  approve <payment id> approve one payment that the rule asks a person about
  ledger check <file>  check a ledger file
  mcp                  start the payment server for an agent tool (run by the tool)
  mcp install <tool>   add the payment server to an agent tool's configuration
  --help               this list
  --version            the version of this command`;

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
  if (command === 'quote') return runQuote(rest, io);
  if (command === 'fetch') return runFetch(rest, io);
  if (command === 'approve') return runApprove(rest, io);
  if (command === 'ledger') return runLedger(rest, io);
  if (command === 'mcp') return runMcp(rest, io);
  io.err(command ? `withanchor: unknown command ${command.slice(0, 30)}` : 'withanchor: missing command');
  io.err(CLI_USAGE);
  return 2;
}
