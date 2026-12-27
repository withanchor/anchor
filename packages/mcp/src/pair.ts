/**
 * The file that says a ledger is one of two.
 *
 * A server that holds two networks reads both ledgers before it pays
 * (both.ts): a purchase that one of them has open or has paid is not paid
 * from the other. A program that is given one network reads one ledger. If
 * it is started on one ledger of such a pair, after the server for both has
 * stopped, no lock is held and nothing in the ledger it opens says that
 * another one may already hold the purchase it is asked for. It would pay it
 * a second time.
 *
 * So when two ledgers are opened for writing together, a small file is left
 * beside each, `<ledger>.pair`, that names the other. Both are on disk
 * before the ledgers are handed to anyone who could pay (`BothLedgers.open`).
 * Every program that opens a buyer's ledger for writing on one network does
 * it with `openAlone`, which refuses a ledger with such a file, always: also
 * when nothing is open in the other one, since a purchase that was completed
 * there under an intent id is as unknown here as one that is open. Two
 * ledgers are opened together again only with the partner the files name.
 *
 * No setting and no option goes round it. A person goes back to one network
 * by removing both files, and the message says what that gives up. Anchor
 * itself never removes one.
 *
 *   the place     beside the file the ledger's path leads to, through any
 *                 symbolic link, so that a ledger reached by another way
 *                 has the same one
 *   the partner   named from the folder the file is in, so that a folder
 *                 with both ledgers can be moved or renamed as a whole
 *   doubt         a file that is there and cannot be read, or says something
 *                 this version does not know, stops as one that is right does
 *
 * What it cannot do: an older version does not look for it. Neither does a
 * ledger have one that was copied or moved away without it, or that is
 * reached by a second name of the same file (a hard link).
 *
 * It holds no key and no payment, but it does hold a path on this machine,
 * so it is on the list of what git must ignore (`IGNORE_LINES` in the
 * command package). Only on test networks: two networks are never held
 * together where funds are real, and there `openAlone` looks for nothing.
 */
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Ledger, LedgerNetworkMismatch, type Network } from '@withanchor/core';
import { MPP_NETWORKS } from '@withanchor/mpp';
import { NETWORKS } from '@withanchor/x402';

/** Added to a ledger's path: the file that names the ledger it is held together with. */
export const PAIR_SUFFIX = '.pair';

/** A ledger and the network it is for. */
export interface NamedLedger {
  path: string;
  network: Network & { readonly name: string };
}

/**
 * A ledger that is one of two is not opened by itself, or with another
 * partner. `message` is for the person at the terminal or the log: it says
 * how one goes back to one network. `forAgent` is what an agent is told, and
 * says nothing of that.
 */
export class PairedLedger extends Error {
  readonly forAgent: string;
  constructor(message: string, forAgent: string) {
    super(message);
    this.name = 'PairedLedger';
    this.forAgent = forAgent;
  }
}

const TOLD_AGENT = {
  alone:
    'this ledger is one of two that a payment server for two networks holds, and these settings name one network only: what was bought on the other could be paid for a second time. ' +
    "Nothing is paid until a person has put it right. The payment server's own log says how",
  other: "the two ledgers these settings name are not the two that were held together before. Nothing is paid until a person has put it right. The payment server's own log says how",
  unreadable: "the file that says which other ledger this one is held together with cannot be read, so nothing is paid until a person has looked at it. The payment server's own log says more",
} as const;

/** Text from a file, or a path, on one line of a log: nothing in it can overwrite the line or change the order of what is read. */
const printed = (text: string): string => text.replace(/\p{C}/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** Where a path leads: through every link, in the letters the disk has it in. For a file that is not there, its folder's. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
  }
  try {
    return join(realpathSync.native(dirname(resolve(path))), basename(path));
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw error;
    return resolve(path);
  }
}

/** Whether two paths lead to one file. Asked of the disk where both are there; otherwise the paths are compared, on Windows whatever the case of their letters. */
export function sameFile(one: string, other: string): boolean {
  try {
    const [a, b] = [statSync(one, { bigint: true }), statSync(other, { bigint: true })];
    if (a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino;
  } catch {
    // One of them is not there, or cannot be looked at.
  }
  const [a, b] = [realPath(one), realPath(other)];
  return a === b || (process.platform === 'win32' && a.toLowerCase() === b.toLowerCase());
}

/** The pair file of the ledger at this path. */
export const pairFileOf = (ledgerPath: string): string => realPath(ledgerPath) + PAIR_SUFFIX;

interface Partner {
  /** The pair file. */
  file: string;
  /** The other ledger, as a whole path. */
  path: string;
  network: { id: string; name: string };
}

const listed = [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)].filter((network) => !network.realFunds);

/** What the pair file of a ledger says, or undefined when there is none. Throws `PairedLedger` for one that cannot be used. */
function partnerOf({ path, network }: NamedLedger): Partner | undefined {
  const file = pairFileOf(path);
  const unreadable = (why: string): PairedLedger =>
    new PairedLedger(
      `the file ${file} cannot be used: ${why}. It is left beside a ledger that a payment server for two networks has held, and names the other ledger. ` +
        'Without it nobody can tell which one that is, and what was bought there could be paid for a second time, so nothing is opened. ' +
        'A person who knows which ledger it was held together with can remove this one file, and start with settings that name both: it is then written again.',
      TOLD_AGENT.unreadable,
    );
  try {
    // Not by reading alone: a link that leads nowhere is there, and reads as a file that is not.
    lstatSync(file);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return undefined;
    throw unreadable(`it cannot be looked at (${codeOf(error) ?? 'no reason given'})`);
  }
  let said: unknown;
  try {
    said = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw unreadable(codeOf(error) === undefined ? 'it is damaged' : `it cannot be read (${codeOf(error)})`);
  }
  const { anchor_ledger_pair: version, network: mine, other } = (said ?? {}) as { anchor_ledger_pair?: unknown; network?: unknown; other?: { network?: unknown; ledger?: unknown } | null };
  if (typeof version === 'number' && version > 1) throw unreadable('a later version of Anchor wrote it');
  const partner = listed.find((one) => one.id === other?.network);
  if (version !== 1 || typeof other?.ledger !== 'string' || other.ledger === '' || other.ledger.includes('\0') || partner === undefined) throw unreadable('it is damaged');
  const own = listed.find((one) => one.id === mine);
  if (own === undefined || own === partner) throw unreadable('it is damaged');
  // Not a matter of pairs: these settings name the ledger of another network, and are told so in the ledger's own words.
  if (own.id !== network.id) throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${own.id} and cannot be opened on ${network.id}`);
  return { file, path: resolve(dirname(file), other.ledger), network: { id: partner.id, name: partner.name } };
}

/** Throw if this ledger is one of two. */
function assertAlone(ledger: NamedLedger): void {
  const partner = partnerOf(ledger);
  if (partner === undefined) return;
  const [there, other] = [printed(partner.path), partner.network.name];
  throw new PairedLedger(
    `the ledger ${ledger.path} is one of two. A payment server that holds two networks has had it open together with ${there}, on ${other}: the file ${partner.file} says so. ` +
      `These settings name ${ledger.network.name} only. What is open or already paid in the other ledger would not be seen, and could be paid for a second time, so nothing is opened and nothing is paid. ` +
      `To go on with both networks, the settings need ANCHOR_SECOND_NETWORK=${other}, ANCHOR_SECOND_LEDGER_PATH=${there} and ANCHOR_SECOND_POLICY_FILE with the rule for ${other}. ` +
      `To go back to one network, a person removes both files, ${partner.file} and ${printed(realPath(partner.path) + PAIR_SUFFIX)}, after making sure that no payment in the other ledger is still open. ` +
      `From then on nothing that was bought on ${other} is known here: the same purchase, under the same intent id too, is paid for again if it is asked for.`,
    TOLD_AGENT.alone,
  );
}

/**
 * Open a ledger for writing, for a program that pays on this one network.
 * As `new Ledger(path, network)`, and it throws `PairedLedger` for a ledger
 * that is one of two. Looked at before, so that a refusal opens and makes
 * nothing, and again with the lock in hand: until then a server for both
 * could have had it.
 */
export function openAlone(path: string, network: NamedLedger['network']): Ledger {
  // Two networks are never held together where funds are real.
  if (network.realFunds) return new Ledger(path, network);
  assertAlone({ path, network });
  const ledger = new Ledger(path, network);
  try {
    assertAlone({ path, network });
  } catch (error) {
    ledger.close();
    throw error;
  }
  return ledger;
}

/** Throw unless these two may be opened together: neither has a pair file, or every one there is names the other of the two, and both ledgers are there. */
export function assertPair(ledgers: readonly [NamedLedger, NamedLedger]): void {
  if (sameFile(ledgers[0].path, ledgers[1].path)) throw new Error(`the two networks are given one ledger, ${ledgers[0].path}. Each network has a ledger of its own`);
  for (const [at, ledger] of ledgers.entries()) {
    const partner = partnerOf(ledger);
    if (partner === undefined) continue;
    const other = ledgers[1 - at]!;
    // A ledger that is gone is not an empty one, and opening it would make it that.
    const gone = [ledger.path, partner.path].find((path) => !existsSync(path));
    if (gone !== undefined) {
      throw new PairedLedger(
        `the file ${partner.file} says that the ledgers ${ledger.path} and ${printed(partner.path)} were held together, and ${printed(gone)} is not there. What it held is not known, so nothing is opened. ` +
          'Put it back where it was, or, if both were moved, move the .pair file of each with it and keep them as they were to each other.',
        TOLD_AGENT.other,
      );
    }
    if (partner.network.id === other.network.id && sameFile(partner.path, other.path)) continue;
    throw new PairedLedger(
      `the ledger ${ledger.path} was held together with ${printed(partner.path)}, on ${partner.network.name}: the file ${partner.file} says so. These settings name ${other.path}, on ${other.network.name}, with it. ` +
        'What is open or already paid in the first of these would not be seen, and could be paid for a second time, so nothing is opened. ' +
        `Name the ledger it was held together with. To hold it with another one all the same, a person removes both files, ${partner.file} and ${printed(realPath(partner.path) + PAIR_SUFFIX)}, ` +
        `after making sure that no payment in ${printed(partner.path)} is still open. From then on nothing that was bought there is known here, and the same purchase is paid for again if it is asked for.`,
      TOLD_AGENT.other,
    );
  }
}

const ABOUT =
  'This ledger is held together with the other one named here, by one payment server that pays on two networks. Each knows what was bought on its own network only. ' +
  'Anchor does not open one without the other while this file is here. Do not remove it unless you mean to go back to one network.';

/**
 * Leave the two files, for a caller that has both ledgers open for writing.
 * One that is there stays as it is. When this returns both are on disk. A
 * stop between the two leaves one, which stops a program with one network on
 * that ledger, and at the next start of a server for both the other is
 * written: it has not paid until then.
 */
export function recordPair(ledgers: readonly [NamedLedger, NamedLedger]): void {
  assertPair(ledgers);
  for (const [at, ledger] of ledgers.entries()) {
    const file = pairFileOf(ledger.path);
    if (existsSync(file)) continue;
    const other = ledgers[1 - at]!;
    const from = relative(dirname(file), realPath(other.path));
    const said = { anchor_ledger_pair: 1, about: ABOUT, network: ledger.network.id, other: { network: other.network.id, ledger: process.platform === 'win32' ? from.replaceAll('\\', '/') : from } };
    // Whole or not at all. The name beside it is always the same one: whoever writes it holds this ledger's lock.
    const beside = `${file}.tmp`;
    const fd = openSync(beside, 'w', 0o600);
    try {
      writeSync(fd, JSON.stringify(said, null, 2) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(beside, file);
    flushFolder(dirname(file));
  }
  // What was written is what will be read.
  assertPair(ledgers);
}

/** That a file has its name is the folder's to keep. Windows keeps it with the rename and opens no folder. */
function flushFolder(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
