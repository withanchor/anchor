/**
 * The signer's count: an append-only file with one line for every signature
 * it has given.
 *
 * This is what the totals are counted from, and not a ledger. The payment
 * server's ledger is in the folder the agent works in and can be deleted
 * there; this file is the signer's own.
 *
 * A line is written, with its line ending, and flushed to disk BEFORE the
 * signature it stands for is made. So a signature that exists is always
 * counted, and the only thing a crash can leave is a last line with no line
 * ending: a signature that was never given. Such a line is moved to a file
 * beside this one (`.torn`) when the journal is next opened, as a ledger's
 * is.
 *
 * Every line carries a MAC over itself and the MAC of the line before, under
 * a key sealed in the wallet keystore. The first line names the keystore.
 * So a line cannot be edited, added, reordered or taken out of the middle
 * by anyone without the passphrase, and one keystore's count cannot stand
 * in for another's. A journal that fails this does not open.
 *
 * What the MACs cannot show: that the file is the LATEST one. An earlier
 * copy of the whole file is a chain of lines the signer wrote, and opens.
 * So does no file at all, if a person says it may. A running signer keeps
 * its count in memory and is not affected by either.
 *
 * One writer. A signature is never taken out of the count.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** One signature given. Amounts are whole numbers of the asset's smallest unit, as text. */
export interface JournalEntry {
  seq: number;
  at: string;
  /** The network's id, as a ledger would record it. */
  network: string;
  realFunds: boolean;
  /** The asset as a rule names it, for example `USDC`. */
  asset: string;
  payer: string;
  to: string;
  value: string;
  /** When the authorisation stops being usable, in seconds. */
  validBefore: number;
  nonce: string;
  policyId: string;
  policyVersion: number;
  /** The approval this signature was given on, when the rule asked for one. An approval is signed under once. */
  approvalId?: string;
}

export type NewEntry = Omit<JournalEntry, 'seq' | 'at'>;

/** The count cannot be used. The message is safe to show: it holds no key. */
export class JournalError extends Error {}

export interface JournalOptions {
  /** The key sealed in the wallet keystore for this. 32 bytes. */
  key: Buffer;
  /** The keystore's id. The journal belongs to that keystore and to no other. */
  keystoreId: string;
}

const KIND = 'anchor-signer/v1';
const TORN_SUFFIX = '.torn';

const isText = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200;

function isEntry(value: Record<string, unknown>): boolean {
  return (
    Number.isSafeInteger(value.seq) &&
    [value.at, value.network, value.asset, value.payer, value.to, value.nonce, value.policyId].every(isText) &&
    typeof value.realFunds === 'boolean' &&
    typeof value.value === 'string' &&
    /^\d{1,78}$/.test(value.value) &&
    Number.isSafeInteger(value.validBefore) &&
    Number.isSafeInteger(value.policyVersion) &&
    (value.approvalId === undefined || isText(value.approvalId))
  );
}

export class Journal {
  private fd: number | undefined;
  private readonly key: Buffer;
  private lastMac: string;
  private readonly list: JournalEntry[] = [];
  private readonly nonces = new Set<string>();
  /** Set when a write failed part-way. The file then no longer says what this object holds, and nothing more is written. */
  private broken?: string;
  readonly path: string;

  private constructor(path: string, key: Buffer, fd: number, lastMac: string, entries: JournalEntry[]) {
    this.path = path;
    this.key = key;
    this.fd = fd;
    this.lastMac = lastMac;
    for (const entry of entries) this.remember(entry);
  }

  private remember(entry: JournalEntry): void {
    this.list.push(entry);
    this.nonces.add(entry.nonce.toLowerCase());
  }

  private static mac(key: Buffer, previous: string, body: string): string {
    return createHmac('sha256', key).update(`${previous}\n${body}`).digest('hex');
  }

  private static sameMac(a: string, b: unknown): boolean {
    return typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  }

  /** Start an empty journal for a keystore. Never replaces one that is there. */
  static create(path: string, options: JournalOptions): Journal {
    mkdirSync(dirname(path), { recursive: true });
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new JournalError(code === 'EEXIST' ? `the count ${path} is already there and is not replaced` : `cannot make the count ${path}: ${code ?? 'unwritable'}`);
    }
    const body = JSON.stringify({ journal: KIND, keystore: options.keystoreId, created: new Date().toISOString() });
    const mac = Journal.mac(options.key, '', body);
    const journal = new Journal(path, options.key, fd, mac, []);
    journal.write(`${body.slice(0, -1)},"mac":"${mac}"}`);
    return journal;
  }

  /**
   * Open a keystore's journal for counting and writing. Throws `JournalError`
   * if the file is not there, belongs to another keystore, or holds a line
   * this keystore's key did not authenticate in that place.
   */
  static open(path: string, options: JournalOptions): Journal {
    if (!existsSync(path)) throw new JournalError(`the count ${path} is not there`);
    let data: Buffer;
    try {
      data = readFileSync(path);
    } catch (error) {
      throw new JournalError(`cannot read the count ${path}: ${(error as NodeJS.ErrnoException).code ?? 'unreadable'}`);
    }
    const whole = data.lastIndexOf(0x0a) + 1;
    const lines = data.subarray(0, whole).toString('utf8').split('\n').slice(0, -1);
    const changed = (line: number, why: string) => new JournalError(`the count ${path} cannot be used: line ${line} ${why}`);

    let previous = '';
    const entries: JournalEntry[] = [];
    if (lines.length === 0) throw new JournalError(`the count ${path} cannot be used: it does not say which keystore it belongs to`);
    for (const [index, line] of lines.entries()) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw changed(index + 1, 'cannot be read');
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw changed(index + 1, 'cannot be read');
      const { mac, ...rest } = parsed;
      const body = JSON.stringify(rest);
      const expected = Journal.mac(options.key, previous, body);
      // The MAC must be right, and the line must be the text this writer writes: the MAC last, nothing spare.
      if (!Journal.sameMac(expected, mac) || line !== `${body.slice(0, -1)},"mac":"${String(mac)}"}`) {
        throw changed(index + 1, 'was not written by this keystore in this place: the file was edited, or it is another keystore\'s');
      }
      if (index === 0) {
        if (rest.journal !== KIND || rest.keystore !== options.keystoreId) throw changed(1, 'does not name this keystore');
      } else {
        if (!isEntry(rest) || rest.seq !== index) throw changed(index + 1, 'is not a signature in its place');
        entries.push(rest as unknown as JournalEntry);
      }
      previous = expected;
    }

    let fd: number;
    try {
      // A last line with no line ending is a signature that was never given. Keep what it said, beside the file, and cut it off.
      if (whole < data.length) appendFileSync(path + TORN_SUFFIX, Buffer.concat([data.subarray(whole), Buffer.from('\n')]));
      fd = openSync(path, 'r+');
      if (whole < data.length) {
        ftruncateSync(fd, whole);
        fsyncSync(fd);
      }
      closeSync(fd);
      fd = openSync(path, 'a');
    } catch (error) {
      throw new JournalError(`cannot open the count ${path} for writing: ${(error as NodeJS.ErrnoException).code ?? 'unwritable'}`);
    }
    return new Journal(path, options.key, fd, previous, entries);
  }

  /** Write one whole line and its ending, and flush. Throws, and writes nothing more, if any of it fails. */
  private write(line: string): void {
    if (this.fd === undefined) throw new JournalError('the count is closed');
    if (this.broken) throw new JournalError(`the count stopped being written (${this.broken})`);
    const bytes = Buffer.from(`${line}\n`, 'utf8');
    try {
      let written = 0;
      while (written < bytes.length) written += writeSync(this.fd, bytes, written, bytes.length - written);
      fsyncSync(this.fd);
    } catch (error) {
      this.broken = (error as NodeJS.ErrnoException).code ?? 'write failed';
      throw new JournalError(`the count could not be written (${this.broken})`);
    }
  }

  /**
   * Count one signature. Returns only once the line is on disk; the caller
   * signs after that and never before. Throws `JournalError` if it could not
   * be written, and then nothing may be signed.
   */
  append(entry: NewEntry, at: Date = new Date()): JournalEntry {
    const full: JournalEntry = {
      seq: this.list.length + 1,
      at: at.toISOString(),
      network: entry.network,
      realFunds: entry.realFunds,
      asset: entry.asset,
      payer: entry.payer,
      to: entry.to,
      value: entry.value,
      validBefore: entry.validBefore,
      nonce: entry.nonce,
      policyId: entry.policyId,
      policyVersion: entry.policyVersion,
      ...(entry.approvalId === undefined ? {} : { approvalId: entry.approvalId }),
    };
    if (!isEntry(full as unknown as Record<string, unknown>)) throw new JournalError('the count was handed something that is not a signature');
    const body = JSON.stringify(full);
    const mac = Journal.mac(this.key, this.lastMac, body);
    this.write(`${body.slice(0, -1)},"mac":"${mac}"}`);
    this.lastMac = mac;
    this.remember(full);
    return full;
  }

  /** Every signature counted, oldest first. */
  get entries(): readonly JournalEntry[] {
    return this.list;
  }

  /** Whether a signature was ever given for this nonce. */
  has(nonce: string): boolean {
    return this.nonces.has(nonce.toLowerCase());
  }

  /** The highest version of a rule that a signature was given under. 0 if none. */
  highestVersion(policyId: string): number {
    let highest = 0;
    for (const entry of this.list) if (entry.policyId === policyId && entry.policyVersion > highest) highest = entry.policyVersion;
    return highest;
  }

  close(): void {
    if (this.fd === undefined) return;
    try {
      closeSync(this.fd);
    } catch {
      /* nothing more can be written either way */
    }
    this.fd = undefined;
  }
}
