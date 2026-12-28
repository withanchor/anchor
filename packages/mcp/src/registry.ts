/**
 * A record of every ledger with real funds, so that a ledger that has gone
 * missing is not taken for an empty one.
 *
 * The total of a rule is counted from what the ledgers hold. Delete a ledger,
 * or cut it short, and its payments leave the count. A server cannot tell that from a
 * ledger that was never written, unless something outside the ledger says
 * it existed. That is this registry: a folder beside the ledgers with one
 * small file for each ledger, written when the ledger is first made or first
 * seen, saying how long it was when last recorded.
 *
 *   a registered ledger that is not there          no payment
 *   a registered ledger shorter than recorded      no payment
 *   a record that cannot be read                   no payment
 *   a ledger with no record yet                    registered at the next start
 *   no ledger and no record                        the first ever: nothing to refuse
 *
 * "No payment" is on every network with real funds, since a rule has one
 * total over all of them. Nothing here repairs anything. It never makes a ledger, never
 * removes a record and never lowers the length in one. Putting the file
 * back, or deciding that its payments are to be counted some other way, is
 * a person's to do.
 *
 * What this does not do. It is a guard against a mistake, such as a file
 * deleted by a clean-up. Whoever deletes the ledger and its record together
 * is not stopped; the signer's own count, which a payment server cannot
 * reach, is what holds then. It knows a ledger's length and not its content:
 * a ledger swapped for another at least as long is not noticed. And the
 * record is brought up to date at start, in each payment's step and at the
 * end, not after every line, so a cut that leaves the file at least as long
 * as it was at the last of those is not noticed either.
 *
 * Each record has one writer: the server of its network brings it up to
 * date. Any server may make a record that is not there yet, with a call
 * that fails if it is, and that is the only thing two servers can both do.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Network, Payment } from '@withanchor/core';
import { networkWithId, type X402Network } from '@withanchor/x402';
import { countedOnOtherNetworks, realFundsLedgers } from './ledgers.ts';

/** The folder of records, beside the ledgers. Fixed, and git-ignored by name. Its name is not one a ledger pattern matches. */
export const LEDGER_REGISTRY = 'real-funds.registry';

/** A registered ledger is missing or shorter than recorded, or its record cannot be read. Nothing is paid. The message is safe to print. */
export class LedgerNotAsRecorded extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerNotAsRecorded';
  }
}

interface LedgerRecord {
  /** The ledger's file name. */
  ledger: string;
  /** The network's identifier. */
  network: string;
  /** When the record was first made. */
  registered: string;
  /** How long the ledger was when last recorded, in bytes, counting finished lines only. */
  bytes: number;
  /** When that length was recorded. */
  recorded: string;
}

const recordPathFor = (home: string, network: X402Network) => join(home, LEDGER_REGISTRY, `${network.name}.json`);

const isTime = (value: unknown): value is string => typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));

/** Read a record. Undefined when it is not what a record is, for this ledger and this network. */
function readRecord(path: string, ledgerPath: string, network: X402Network): LedgerRecord | undefined {
  try {
    const said: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof said !== 'object' || said === null || Array.isArray(said)) return undefined;
    const { ledger, network: id, registered, bytes, recorded } = said as Record<string, unknown>;
    if (ledger !== basename(ledgerPath) || id !== network.id) return undefined;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return undefined;
    if (!isTime(registered) || !isTime(recorded)) return undefined;
    return { ledger, network: id, registered, bytes, recorded };
  } catch {
    return undefined;
  }
}

/**
 * How long a ledger is, counting finished lines only. A writer that died
 * part-way through a line leaves the start of it at the end of the file, and
 * the next writer takes that out. It was never part of the ledger, so it is
 * not part of the length recorded.
 */
function finishedLength(ledgerPath: string): number {
  const fd = openSync(ledgerPath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return 0;
    // The usual case: the file ends where a line ends.
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    if (last[0] === 0x0a) return size;
  } finally {
    closeSync(fd);
  }
  return readFileSync(ledgerPath).lastIndexOf(0x0a) + 1;
}

const TODO = 'What to do, for the person who runs the server:';

/**
 * Check every registered ledger of the networks with real funds in `home`.
 * Throws `LedgerNotAsRecorded` for the first that is missing, shorter than
 * recorded, or whose record cannot be read. Reads only: it makes no file and
 * changes none.
 */
export function assertLedgersAsRecorded(home: string): void {
  for (const { network, path } of realFundsLedgers(home)) {
    const recordPath = recordPathFor(home, network);
    if (!existsSync(recordPath)) continue;
    const record = readRecord(recordPath, path, network);
    if (!record) {
      throw new LedgerNotAsRecorded(
        `the record of the ledger ${path} cannot be read (${recordPath}), so how long that ledger should be is not known, and nothing is paid on any network with real funds. ` +
          `${TODO} look at that file. It is written by the payment server and by nothing else`,
      );
    }
    const was = `${record.bytes} bytes long when last recorded, at ${record.recorded} (${recordPath})`;
    if (!existsSync(path)) {
      throw new LedgerNotAsRecorded(
        `the ledger ${path} is not there, and it was: ${was}. A missing ledger is not an empty one. ` +
          `Its payments count against the totals of your rules, so nothing is paid on any network with real funds while it is gone. ` +
          `${TODO} put the file back from wherever it went. If it cannot be had back, what it held has to be counted again from the chain before anything more is paid. ` +
          `Removing its record starts that count from nothing, and is yours alone to decide`,
      );
    }
    const size = statSync(path).size;
    if (size < record.bytes) {
      throw new LedgerNotAsRecorded(
        `the ledger ${path} is ${size} bytes long and was ${was}. A ledger only grows. ` +
          `Part of it is gone, and with it payments that count against the totals of your rules, so nothing is paid on any network with real funds. ` +
          `${TODO} put the whole file back from wherever a copy is. If there is none, what it held has to be counted again from the chain before anything more is paid`,
      );
    }
  }
}

/**
 * Make a record for every ledger with real funds that is there and has none:
 * one made a moment ago by this server, or one from before there was a
 * registry. A record that exists is never replaced, whatever it says.
 * Returns the networks registered now.
 */
export function registerLedgers(home: string, now: () => Date = () => new Date()): X402Network[] {
  const registered: X402Network[] = [];
  for (const { network, path } of realFundsLedgers(home)) {
    const recordPath = recordPathFor(home, network);
    if (existsSync(recordPath) || !existsSync(path)) continue;
    const at = now().toISOString();
    const record: LedgerRecord = { ledger: basename(path), network: network.id, registered: at, bytes: finishedLength(path), recorded: at };
    mkdirSync(join(home, LEDGER_REGISTRY), { recursive: true });
    let fd: number;
    try {
      // Fails if another server made it first, which is as good.
      fd = openSync(recordPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    registered.push(network);
  }
  return registered;
}

/**
 * Bring one network's record up to its ledger's length now. For the server
 * that writes that ledger, after it has written.
 *
 * It only ever raises the length. With no record, a record that cannot be
 * read, a ledger that is not there or one shorter than recorded, it does
 * nothing: those are for `assertLedgersAsRecorded` to refuse, not for this
 * to tidy away. It never throws: by the time it runs, a payment has been
 * decided, and a record left behind only makes the next check weaker.
 */
export function recordLedgerSize(network: X402Network, home: string, now: () => Date = () => new Date()): void {
  if (!network.realFunds) return;
  const found = realFundsLedgers(home).find((ledger) => ledger.network.id === network.id);
  if (!found) return;
  const recordPath = recordPathFor(home, network);
  const temporary = `${recordPath}.${process.pid}.tmp`;
  try {
    if (!existsSync(recordPath) || !existsSync(found.path)) return;
    const record = readRecord(recordPath, found.path, network);
    if (!record) return;
    const bytes = finishedLength(found.path);
    if (bytes <= record.bytes) return;
    // Whole or not at all: written beside it, then moved over it.
    const fd = openSync(temporary, 'w');
    try {
      writeSync(fd, `${JSON.stringify({ ...record, bytes, recorded: now().toISOString() } satisfies LedgerRecord)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, recordPath);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      /* it was never made, or is already gone */
    }
  }
}

/**
 * What a server does once its own ledger is open: register every ledger with
 * real funds that has no record yet, its own new one and any from before
 * there was a registry, and bring its own record up to date with whatever an
 * earlier run left. Returns the networks registered now. Nothing on a
 * network without real funds.
 */
export function registerAtStart(network: X402Network, home: string, now: () => Date = () => new Date()): X402Network[] {
  if (!network.realFunds) return [];
  const registered = registerLedgers(home, now);
  recordLedgerSize(network, home, now);
  return registered;
}

/**
 * The shared total of `sharedTotal`, with the registry asked inside the
 * step a payment is authorised in: before the count, every registered
 * ledger must be there and as long as recorded, or the step does not run
 * and the engine refuses the payment; after it, this network's record is
 * brought up to date with what the step wrote.
 *
 * On a network without real funds there is no total and no registry, and
 * what was given comes back as it was.
 */
export function guardedByRegistry<S extends { exclusive?: <T>(section: () => T) => T }>(shared: S, network: X402Network, home: string): S {
  const { exclusive } = shared;
  if (!network.realFunds || !exclusive) return shared;
  return {
    ...shared,
    exclusive: <T>(section: () => T): T =>
      exclusive(() => {
        assertLedgersAsRecorded(home);
        try {
          return section();
        } finally {
          recordLedgerSize(network, home);
        }
      }),
  };
}

/**
 * What the other networks with real funds have in their ledgers, for a
 * command that tells a person what is left of a rule. `ledgerPath` is this
 * network's own, and the others are kept beside it. Empty on a network
 * without real funds.
 *
 * Throws when one of them is missing, is shorter than recorded or cannot be
 * read. Whoever asked must then name no figure: with a payment missing from
 * the count it would say that more is left than there is. Reads only.
 */
export function heldElsewhere(network: Network, ledgerPath: string): Payment[] {
  const listed = network.realFunds ? networkWithId(network.id) : undefined;
  if (!listed) return [];
  const home = dirname(ledgerPath);
  assertLedgersAsRecorded(home);
  return countedOnOtherNetworks(listed, home)();
}
