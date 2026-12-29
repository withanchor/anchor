/**
 * `ledger check [<file>]`.
 *
 * With no file named, the ledger the payment server's settings name, the
 * settings being found as every command finds them (settings.ts): so the
 * check is the same command from any folder.
 *
 * Reads a ledger file and says what state it is in: whether every line can
 * be read, whether every event is one the ledger would have written, whether
 * the last line was finished, which network the file belongs to, and which
 * payments are waiting for recovery. The checking is `checkLedger` in
 * `@withanchor/core`; this file is the command around it.
 *
 * A seller's sales ledger is checked too, by its own rules
 * (`checkSaleLedger`): the file says which kind it is in its first line,
 * and the command reads that and checks it as what it is.
 *
 * It only reads. The file is not opened for writing, nothing is repaired and
 * nothing is moved, so it is safe to run on a ledger whose writer is running.
 * A writer caught part-way through a line shows up as an unfinished last
 * line: run it again.
 */
import { isAbsolute, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { checkLedger, checkSaleLedger, type LedgerCheck, type SaleLedgerCheck } from '@withanchor/core';
import { ConfigError, loadConfig } from '@withanchor/mcp';
import type { Io } from './policy.ts';
import { networksOf } from './networks.ts';
import { findSettings, SettingsNotFound, SettingsRefused } from './settings.ts';

/** What the command needs to find the settings when no file is named. Without these, a file must be. */
export interface LedgerIo extends Io {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

const USAGE = `usage:
  ledger check [<file>] [--network <id>]
  ledger check [--env <settings file> | --profile <name>]

Reads the ledger and changes nothing. With no file, the ledger the payment
server's settings name: the settings file named with --env, the profile named
with --profile, ./.env if it is the server's settings, then your default
profile, "test". Settings that name two networks have a ledger for each, and
both are checked; --network <name> checks the one of that network. With a
file, --network says which network the ledger must be bound to (for Base
Sepolia: eip155:84532).

A seller's sales ledger (sales.ledger.jsonl, beside the seller's
configuration) is named as a file, and checked by its own rules: the file
says which kind of ledger it is.

Exit code: 0  clean: every line reads, every event is legal, the last line is
              finished, and no payment is waiting for recovery (for a sales
              ledger: every sale is final)
           1  something is wrong with the file; each finding is listed
           2  bad input
           3  the file is sound, and payments in it need recovery (for a
              sales ledger: sales in it are not final yet)`;

/** Bad input from whoever ran the command. */
class Usage extends Error {}

function parse(args: string[]): { file?: string; network?: string; env?: string; profile?: string } {
  const files: string[] = [];
  let network: string | undefined;
  const named: { env?: string; profile?: string } = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--network' || arg.startsWith('--network=')) {
      const value = arg === '--network' ? args[++i] : arg.slice('--network='.length);
      if (value === undefined || value === '') throw new Usage('--network needs a value');
      network = value;
    } else if (arg === '--env' || arg === '--profile' || arg.startsWith('--env=') || arg.startsWith('--profile=')) {
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      named[name === '--env' ? 'env' : 'profile'] = value;
    } else if (arg.startsWith('--')) {
      throw new Usage(`unknown option ${arg}`);
    } else {
      files.push(arg);
    }
  }
  if (files.length > 1) throw new Usage('one ledger file at a time');
  if (files.length === 1 && (named.env !== undefined || named.profile !== undefined)) throw new Usage('name the ledger file, or the settings that name it, not both');
  return { ...(files.length === 1 ? { file: files[0]! } : {}), network, ...named };
}

/** The ledgers the settings name, one for each network, and the network each is bound to. `asked`: what `--network` was given. */
function ledgersOf(named: { env?: string; profile?: string }, asked: string | undefined, io: LedgerIo): Array<{ file: string; network: string }> {
  if (io.cwd === undefined || io.env === undefined) throw new Usage('missing the ledger file');
  try {
    const found = findSettings(named, { cwd: io.cwd, env: io.env });
    const each = networksOf(loadConfig(found.settings));
    // The server reads a path that is not whole from the folder its settings are in. So does this.
    const ledger = ({ ledgerPath, network }: (typeof each)[number], bound = network.id) => ({ file: isAbsolute(ledgerPath) ? ledgerPath : resolve(found.folder, ledgerPath), network: bound });
    if (asked === undefined) return each.map((config) => ledger(config));
    const meant = each.find(({ network }) => network.name === asked || network.id === asked);
    if (meant !== undefined) return [ledger(meant)];
    // One network and another id: the ledger is checked against the id that was given, as it always was, and the check says so.
    if (each.length === 1) return [ledger(each[0], asked)];
    throw new Usage(`these settings name ${each.map(({ network }) => network.name).join(' and ')}, and not ${asked.slice(0, 40).replace(/[^\x20-\x7e]/g, '?')}`);
  } catch (error) {
    if (error instanceof SettingsNotFound || error instanceof SettingsRefused || error instanceof ConfigError) throw new Usage(error.message);
    throw error;
  }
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

/** Whether the file at `path` says it is a seller's sales ledger. Only reads; a file that cannot be read is left to the check to report. */
function isSalesLedger(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return false;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"ledger"')) continue;
    try {
      const kind = (JSON.parse(line) as { ledger?: { kind?: unknown } }).ledger?.kind;
      return kind === 'sales';
    } catch {
      continue;
    }
  }
  return false;
}

function reportSales(check: SaleLedgerCheck, io: Io): number {
  const states = Object.entries(check.states).map(([state, n]) => `${n} ${state}`);
  const row = (label: string, value: string) => io.out(`  ${label.padEnd(15)} ${value}`);
  io.out(`sales ledger ${check.path}`);
  row('lines', String(check.lines));
  row('network', check.network ?? 'none recorded');
  row('paid to', check.payTo ?? 'none recorded');
  row('sales', check.sales === 0 ? '0' : `${check.sales}${states.length ? `: ${states.join(', ')}` : ''}`);
  if (check.linesNotJudged > 0) row('not judged', `${count(check.linesNotJudged, 'line', 'lines')} about a sale that already has a finding`);
  row('not final', check.open.length === 0 ? 'none' : String(check.open.length));
  for (const open of check.open) io.out(`  sale ${open.saleId}: ${open.state} since ${open.at || 'a time the line does not give'} (line ${open.line})`);

  if (check.findings.length > 0) {
    for (const finding of check.findings) io.err(`  ${finding.line === undefined ? '' : `line ${finding.line}: `}${finding.message}`);
    io.err(`NOT CLEAN: ${count(check.findings.length, 'finding', 'findings')}`);
    return 1;
  }
  if (check.open.length > 0) {
    io.err(`NOT FINAL: ${count(check.open.length, 'sale is', 'sales are')} not final yet. The seller's proxy decides them from the chain when it runs; the file itself is sound`);
    return 3;
  }
  io.out('clean');
  return 0;
}

/** Run `ledger check ...`. Returns the exit code; what each one means is in the usage text. */
export function runLedger(args: string[], io: LedgerIo): number {
  try {
    const [command, ...rest] = args;
    if (command !== 'check') throw new Usage(command ? `unknown command ${command}` : 'missing command');
    const parsed = parse(rest);
    if (parsed.file !== undefined) {
      if (isSalesLedger(parsed.file)) return reportSales(checkSaleLedger(parsed.file, parsed.network === undefined ? {} : { network: parsed.network }), io);
      return report(checkLedger(parsed.file, { network: parsed.network }), io);
    }
    // Each network's ledger, one after the other. What the command ends with is the worst of them: a finding, then a payment to recover.
    let worst = 0;
    for (const [index, { file, network }] of ledgersOf(parsed, parsed.network, io).entries()) {
      if (index > 0) io.out('');
      const code = report(checkLedger(file, { network }), io);
      if (code === 1 || (code === 3 && worst === 0)) worst = code;
    }
    return worst;
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`ledger: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    throw error;
  }
}

/** What `ledger --help` prints (cli.ts). */
export { USAGE as LEDGER_USAGE };
