/**
 * `ledger check <file>`.
 *
 * Reads a ledger file and says what state it is in: whether every line can
 * be read, whether every event is one the ledger would have written, whether
 * the last line was finished, which network the file belongs to, and which
 * payments are waiting for recovery. The checking is `checkLedger` in
 * `@withanchor/core`; this file is the command around it.
 *
 * It only reads. The file is not opened for writing, nothing is repaired and
 * nothing is moved, so it is safe to run on a ledger whose writer is running.
 * A writer caught part-way through a line shows up as an unfinished last
 * line: run it again.
 */
import { checkLedger, type LedgerCheck } from '@withanchor/core';
import type { Io } from './policy.ts';

const USAGE = `usage:
  ledger check <file> [--network <id>]

Reads the ledger and changes nothing. With --network, the ledger must be bound
to that network (for Base Sepolia: eip155:84532).

Exit code: 0  clean: every line reads, every event is legal, the last line is
              finished, and no payment is waiting for recovery
           1  something is wrong with the file; each finding is listed
           2  bad input
           3  the file is sound, and payments in it need recovery`;

/** Bad input from whoever ran the command. */
class Usage extends Error {}

function parse(args: string[]): { file: string; network?: string } {
  const files: string[] = [];
  let network: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--network' || arg.startsWith('--network=')) {
      const value = arg === '--network' ? args[++i] : arg.slice('--network='.length);
      if (value === undefined || value === '') throw new Usage('--network needs a value');
      network = value;
    } else if (arg.startsWith('--')) {
      throw new Usage(`unknown option ${arg}`);
    } else {
      files.push(arg);
    }
  }
  if (files.length !== 1) throw new Usage(files.length === 0 ? 'missing the ledger file' : 'one ledger file at a time');
  return { file: files[0]!, network };
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function report(check: LedgerCheck, io: Io): number {
  const states = Object.entries(check.states).map(([state, n]) => `${n} ${state}`);
  const row = (label: string, value: string) => io.out(`  ${label.padEnd(15)} ${value}`);
  io.out(`ledger ${check.path}`);
  row('lines', String(check.lines));
  row('network', check.network ?? 'none recorded');
  row('payments', check.payments === 0 ? '0' : `${check.payments}${states.length ? `: ${states.join(', ')}` : ''}`);
  if (check.linesNotJudged > 0) row('not judged', `${count(check.linesNotJudged, 'line', 'lines')} about a payment that already has a finding`);
  row('needs recovery', check.needsRecovery.length === 0 ? 'none' : String(check.needsRecovery.length));
  for (const open of check.needsRecovery) io.out(`  payment ${open.paymentId}: ${open.state} since ${open.at || 'a time the line does not give'} (line ${open.line})`);

  if (check.findings.length > 0) {
    for (const finding of check.findings) io.err(`  ${finding.line === undefined ? '' : `line ${finding.line}: `}${finding.message}`);
    io.err(`NOT CLEAN: ${count(check.findings.length, 'finding', 'findings')}`);
    return 1;
  }
  if (check.needsRecovery.length > 0) {
    io.err(`NOT SETTLED: ${count(check.needsRecovery.length, 'payment needs', 'payments need')} recovery. The file itself is sound`);
    return 3;
  }
  io.out('clean');
  return 0;
}

/** Run `ledger check ...`. Returns the exit code; what each one means is in the usage text. */
export function runLedger(args: string[], io: Io): number {
  try {
    const [command, ...rest] = args;
    if (command !== 'check') throw new Usage(command ? `unknown command ${command}` : 'missing command');
    const { file, network } = parse(rest);
    return report(checkLedger(file, { network }), io);
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`ledger: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    throw error;
  }
}
