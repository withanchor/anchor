/**
 * The `anchor` command: one name for the commands a developer runs.
 *
 *   anchor init                       a test wallet, a rule key, settings and ignore lines
 *   anchor policy create|seal-key|show ...
 *   anchor signer [init|start] ...    the separate signer, in a terminal of its own
 *   anchor fetch <url> --max <amount> get a URL, paying for it under the rule if it asks
 *   anchor approve <payment id>       a person's yes to one payment the rule holds back
 *   anchor ledger check <file>
 *
 * `runCli` is given everything it touches, so that a test can stand in for
 * the person and for the terminal. `main.ts` gives it the real ones.
 */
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

export const CLI_USAGE = `usage: anchor <command> ...

  init                 make a test wallet, a rule key, settings and ignore lines
  policy create ...    sign a spending rule (run "anchor policy" for the options)
  policy show ...      read a signed rule
  signer               start the signer; "anchor signer init" makes a keystore by itself
  fetch <url> --max <amount>
                       get a URL, paying for it under the rule if it asks
  approve <payment id> approve one payment that the rule asks a person about
  ledger check <file>  check a ledger file`;

/** Run `anchor <command> ...`. Returns the exit code. */
export async function runCli(args: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'init') return runInit(rest, io);
  if (command === 'policy') return runPolicy(rest, io);
  if (command === 'signer') return io.signer(rest);
  if (command === 'fetch') return runFetch(rest, io);
  if (command === 'approve') return runApprove(rest, io);
  if (command === 'ledger') return runLedger(rest, io);
  io.err(command ? `anchor: unknown command ${command.slice(0, 30)}` : 'anchor: missing command');
  io.err(CLI_USAGE);
  return 2;
}
