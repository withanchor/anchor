/**
 * The refund files a seller keeps (docs/refunds.md, sections 1 to 3).
 *
 * A folder beside the sales ledger, with one file for each sale a refund was
 * started for: `<sale id>.json`. `withanchor sell refund` writes it, and is
 * the only thing that does. The running proxy reads it, and writes in the
 * sales ledger only what the chain bears out: the file is a person's claim,
 * never proof.
 *
 *   one per sale          a file is made whole under a temporary name,
 *                         flushed to the disk, and then given its own name
 *                         in a step that fails if that name is taken. A
 *                         second run cannot make a second file, and a write
 *                         that was cut off leaves no file at all.
 *   before anything is    the command makes the file, and only then asks for
 *   sent                  a transfer. From the moment it is there the proxy
 *                         no longer sends that sale's kept answer.
 *   changed whole         the transaction, or a new name for the transfer,
 *                         is added by writing the file again under a
 *                         temporary name and renaming it over the old one.
 *
 * A file names the sale, the amount, the buyer, and how the refund is made:
 *
 *   `send`   by this command, through the signer: the wallet, the payment
 *            ledger used, and the names the transfer was sent under. A
 *            second run from another wallet or ledger is refused, because
 *            there `send` could not know about the first.
 *   `sent`   by the person, with any wallet: only its transaction.
 *
 * Nothing here decides whether a refund may be made, sends anything, or
 * reads the chain. This is only the folder.
 */
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Sale } from '@withanchor/core';

const SUFFIX = '.json';
const TEMPORARY = '.tmp-';
const LEDGER_SUFFIX = '.ledger.jsonl';
const SALE_ID = /^sale_[0-9a-f]{32}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TRANSACTION = /^0x[0-9a-fA-F]{64}$/;
const UNITS = /^[1-9][0-9]{0,77}$/;
/** A transfer's name, as `send` takes one: printable, no spaces, no `#`. */
const NAME = /^[\x21\x22\x24-\x7E]{1,100}$/;
/** The largest refund file that is read. One is a few hundred bytes. */
const MAX_BYTES = 16 * 1024;

/**
 * The folder of refund files that belongs to a sales ledger: beside it, and
 * named for it, as the folder of kept answers is. `sales.ledger.jsonl` keeps
 * its refunds in `sales.refunds`.
 */
export function refundsFolderFor(ledgerPath: string): string {
  const name = basename(ledgerPath);
  const stem = name.endsWith(LEDGER_SUFFIX) ? name.slice(0, -LEDGER_SUFFIX.length) : name;
  return join(dirname(ledgerPath), `${stem || 'sales'}.refunds`);
}

/** The name a sale's refund is sent under: `refund-<sale id>`, then `refund-<sale id>-2`, and so on. */
export function refundTransferName(saleId: string, nth = 1): string {
  return nth <= 1 ? `refund-${saleId}` : `refund-${saleId}-${nth}`;
}

export interface RefundFile {
  version: 1;
  /** The sale's id. The file is named for it. */
  sale: string;
  /** The network, as a CAIP-2 id. */
  network: string;
  /** The token contract. */
  asset: string;
  /** How much, in the token's smallest unit: all the sale received. */
  amount: string;
  /** Who is refunded: the address that paid. */
  buyer: string;
  /** `send`: by this command, through the signer. `sent`: by the person, with any wallet. */
  by: 'send' | 'sent';
  /** `send` only: the wallet the signer holds, which the transfer must come from. */
  wallet?: string;
  /** `send` only: the payment ledger the transfer is recorded in, as an absolute path. */
  ledger?: string;
  /** `send` only: the names the transfer was sent under, in order. The last is the one in use. */
  transfers?: string[];
  /** The refund's transaction, once there is one. With `sent`, from the start. */
  transaction?: string;
  /** When the refund was started. */
  startedAt: string;
}

/** There is already a refund file for this sale. */
export class RefundFileExists extends Error {}

/** Why `value` is not a refund file for `saleId`, or undefined if it is one. */
export function refundFileProblem(value: unknown, saleId: string): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'it is not a refund file';
  const file = value as Record<string, unknown>;
  const known = ['version', 'sale', 'network', 'asset', 'amount', 'buyer', 'by', 'wallet', 'ledger', 'transfers', 'transaction', 'startedAt'];
  const extra = Object.keys(file).find((key) => !known.includes(key));
  if (extra !== undefined) return 'it holds something a refund file does not';
  if (file.version !== 1) return 'it is not version 1';
  if (file.sale !== saleId) return 'it names another sale than the one it is named for';
  if (typeof file.network !== 'string' || !/^[a-z0-9-]{1,32}:[a-zA-Z0-9-]{1,64}$/.test(file.network)) return 'it names no network';
  if (typeof file.asset !== 'string' || !ADDRESS.test(file.asset)) return 'it names no token';
  if (typeof file.amount !== 'string' || !UNITS.test(file.amount)) return 'its amount is not a whole number above zero';
  if (typeof file.buyer !== 'string' || !ADDRESS.test(file.buyer)) return 'it names no buyer';
  if (typeof file.startedAt !== 'string' || file.startedAt.length > 40 || Number.isNaN(Date.parse(file.startedAt))) return 'it does not say when it was started';
  if (file.transaction !== undefined && (typeof file.transaction !== 'string' || !TRANSACTION.test(file.transaction))) return 'its transaction is not one';
  if (file.by === 'send') {
    if (typeof file.wallet !== 'string' || !ADDRESS.test(file.wallet)) return 'it names no wallet';
    if (typeof file.ledger !== 'string' || file.ledger.length === 0 || file.ledger.length > 1000) return 'it names no ledger';
    if (!Array.isArray(file.transfers) || file.transfers.length === 0 || file.transfers.length > 50 || !file.transfers.every((name) => typeof name === 'string' && NAME.test(name))) return 'it does not name its transfer';
    return undefined;
  }
  if (file.by === 'sent') {
    if (file.wallet !== undefined || file.ledger !== undefined || file.transfers !== undefined) return 'a refund the person made names no wallet, ledger or transfer of this command';
    if (file.transaction === undefined) return 'a refund the person made names its transaction';
    return undefined;
  }
  return 'it does not say how the refund is made';
}

const pathOf = (folder: string, saleId: string) => join(folder, `${saleId}${SUFFIX}`);
let counter = 0;

/** Write `file` whole under a temporary name in `folder`, flushed to the disk. Returns that name. */
function writeTemporary(folder: string, file: RefundFile): string {
  const problem = refundFileProblem(file, file.sale);
  if (problem !== undefined) throw new Error(`refund file: ${problem}`);
  if (!SALE_ID.test(file.sale)) throw new Error('refund file: a refund file is named for a sale id');
  mkdirSync(folder, { recursive: true });
  const temporary = join(folder, `${TEMPORARY}${process.pid}-${Date.now()}-${(counter += 1)}`);
  const handle = openSync(temporary, 'wx');
  try {
    const data = Buffer.from(`${JSON.stringify(file, null, 2)}\n`);
    let written = 0;
    while (written < data.length) written += writeSync(handle, data, written, data.length - written);
    fsyncSync(handle);
  } catch (error) {
    closeSync(handle);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(handle);
  return temporary;
}

/** Flush the folder's own entry, where the system allows it, so that the new name survives a power cut. */
function flushFolder(folder: string): void {
  try {
    const handle = openSync(folder, 'r');
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  } catch {
    // Windows does not flush a folder this way, and gives the name its own durability.
  }
}

/**
 * Make the refund file for a sale: whole, on the disk, and only if there is
 * none yet. Throws `RefundFileExists` when there is one, and leaves it as it
 * is. Returns only once the file is durable.
 */
export function createRefundFile(folder: string, file: RefundFile): void {
  const temporary = writeTemporary(folder, file);
  try {
    // A hard link is made only if the name is free: the one step that is both "whole" and "only once".
    linkSync(temporary, pathOf(folder, file.sale));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new RefundFileExists(`there is already a refund file for ${file.sale}`);
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  flushFolder(folder);
}

/** Write a sale's refund file again, whole, over the one that is there. Throws when there is none: a refund is never started this way. */
export function updateRefundFile(folder: string, file: RefundFile): void {
  if (!existsSync(pathOf(folder, file.sale))) throw new Error(`refund file: there is no refund file for ${file.sale} to change`);
  const temporary = writeTemporary(folder, file);
  try {
    renameSync(temporary, pathOf(folder, file.sale));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  flushFolder(folder);
}

/** Whether a refund was started for this sale: there is a file under its name, readable or not. */
export function hasRefundFile(folder: string, saleId: string): boolean {
  return SALE_ID.test(saleId) && existsSync(pathOf(folder, saleId));
}

/**
 * A sale's refund file: undefined when there is none, the file when it reads
 * as one, and otherwise why it does not. A file that is there and cannot be
 * read still means a refund was started.
 */
export function readRefundFile(folder: string, saleId: string): RefundFile | { problem: string } | undefined {
  if (!SALE_ID.test(saleId)) return undefined;
  let data: Buffer;
  try {
    data = readFileSync(pathOf(folder, saleId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return { problem: `it could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})` };
  }
  if (data.length > MAX_BYTES) return { problem: 'it is far larger than a refund file' };
  let value: unknown;
  try {
    value = JSON.parse(data.toString('utf8'));
  } catch {
    return { problem: 'it is not JSON' };
  }
  const problem = refundFileProblem(value, saleId);
  return problem === undefined ? (value as RefundFile) : { problem };
}

/** Remove a sale's refund file. Whether that is allowed is the caller's to decide. */
export function removeRefundFile(folder: string, saleId: string): void {
  if (!SALE_ID.test(saleId)) return;
  rmSync(pathOf(folder, saleId), { force: true });
  flushFolder(folder);
}

/** The sales that have a refund file, by their ids. A folder that is not there holds none. Temporary names are not files. */
export function refundFileSales(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(SUFFIX) && SALE_ID.test(name.slice(0, -SUFFIX.length)))
    .map((name) => name.slice(0, -SUFFIX.length))
    .sort();
}

/** What a sale received and has not given back: what a refund of it must be. */
export interface RefundOwed {
  /** All the sale received, in the token's smallest unit. A refund is all of it: partial refunds are a later decision. */
  amount: string;
  /** Who paid, and so who is refunded. */
  buyer: string;
  /** The token contract the sale was paid in. */
  asset: string;
  /** Where the chain showed the payment: a refund comes after it. */
  paid: { transaction?: string; block?: number; logIndex?: number };
}

/**
 * What a refund of this sale must be, or why there is none to make (the
 * table in docs/refunds.md section 1). `later`: the sale is still being
 * confirmed, and asking again later may find it refundable.
 *
 *   confirmed by the chain                 all that was settled
 *   refused or cancelled, and paid anyway  all that the late payment paid
 *   still being confirmed                  refused, for now
 *   no money arrived, or already refunded  refused
 */
export function refundOwed(sale: Sale): RefundOwed | { refused: string; later: boolean } {
  const done = sale.history.find((event) => event.kind === 'refunded');
  if (done || BigInt(sale.amounts.refunded) > 0n) return { refused: `it was already refunded${done?.transaction ? `, by ${done.transaction}` : ''}. A sale is refunded once`, later: false };
  const sent = sale.history.find((event) => event.kind === 'refund_sent');
  if (sent) return { refused: `the sales ledger already records a refund sent for it${sent.transaction ? `, by ${sent.transaction}` : ''}`, later: false };
  return saleReceived(sale);
}

/**
 * What a sale received, whatever the ledger says of a refund of it: the
 * amount, the buyer and the token a refund must have, and where the chain
 * showed the payment. The proxy asks this, because it is the one that
 * writes the refund's lines; everything else asks `refundOwed`.
 */
export function saleReceived(sale: Sale): RefundOwed | { refused: string; later: boolean } {
  const no = (refused: string, later = false) => ({ refused, later });
  const from = { buyer: sale.request.payer, asset: sale.request.asset };
  if (sale.state === 'confirmed') {
    const confirmed = sale.history.find((event) => event.kind === undefined && event.to === 'confirmed');
    const amount = sale.amounts.settled ?? '0';
    if (!UNITS.test(amount)) return no('the chain confirmed it and nothing was settled, so there is nothing to give back');
    return { ...from, amount, paid: { transaction: confirmed?.transaction ?? sale.transaction, block: confirmed?.block, logIndex: confirmed?.logIndex } };
  }
  if (sale.state === 'refused' || sale.state === 'cancelled') {
    const late = sale.history.find((event) => event.kind === 'late_payment');
    if (!late) return no(`it is ${sale.state}, and no money arrived for it`);
    const amount = late.amount !== undefined && UNITS.test(late.amount) ? late.amount : sale.amounts.authorised;
    return { ...from, amount, paid: { transaction: late.transaction, block: late.block } };
  }
  if (sale.state === 'failed' || sale.state === 'unconfirmed') return no(`it is ${sale.state}: the chain at its finalised block shows no money arrived for it`);
  return no(`it is ${sale.state}, still being confirmed: money may have moved, and the chain has not been read at its finalised block yet. Ask again later`, true);
}

/** A transfer as the chain showed it at the finalised block (`transferTo` in `@withanchor/x402`). */
export interface RefundTransfer {
  block: number;
  logIndex: number;
  from: string;
  time: number;
}

const same = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/**
 * Why `transaction` cannot be named as this sale's refund, before the chain
 * is even asked: it is the sale's own payment, or the ledger already names
 * it for another sale, as its payment or as its refund. One transfer is one
 * refund.
 */
export function refundTransactionProblem(sale: Sale, sales: Iterable<Sale>, transaction: string): string | undefined {
  if (!TRANSACTION.test(transaction)) return 'it is not a transaction: 0x and 64 hexadecimal digits';
  for (const other of sales) {
    for (const event of other.history) {
      if (!same(event.transaction, transaction)) continue;
      if (event.kind === 'refund_sent' || event.kind === 'refunded') {
        if (other.id !== sale.id) return `it is already recorded as the refund of another sale, ${other.id}`;
      } else {
        return other.id === sale.id ? 'it is the transaction that paid this sale, not a refund of it' : `it is the transaction that paid another sale, ${other.id}`;
      }
    }
  }
  return undefined;
}

/**
 * Why a transfer the chain showed is not this sale's refund, or undefined if
 * it is one. The caller has already asked the chain for exactly the amount
 * owed, in the sale's token, to the buyer; what is left is that it came
 * after the sale was paid, and, for a refund made by `send`, from the
 * wallet the refund file names.
 */
export function refundTransferProblem(owed: RefundOwed, file: Pick<RefundFile, 'by' | 'wallet'>, found: RefundTransfer): string | undefined {
  const { block, logIndex } = owed.paid;
  if (block === undefined) return 'the ledger does not say in which block the sale was paid, so a transfer cannot be shown to come after it';
  // A confirmed sale names its log: a transfer later in the same block is after it. A late payment names only its block.
  const after = found.block > block || (found.block === block && logIndex !== undefined && found.logIndex > logIndex);
  if (!after) return `it is in block ${found.block}, not after the sale's payment in block ${block}: a transfer made before the sale is not its refund`;
  if (file.by === 'send' && !same(found.from, file.wallet)) return `it came from ${found.from}, not from the wallet the refund was started with, ${file.wallet}`;
  return undefined;
}
