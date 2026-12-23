/**
 * The answers a seller keeps, to send again to a buyer that lost one
 * (docs/redelivery.md, section 2).
 *
 * A folder beside the sales ledger, with one file for each sale whose buyer
 * sent a payment identifier: `<sale id>.answer`. A file holds what the
 * proxy would send: the status, the headers it passes on, and the body. It
 * never holds the request, the identifier or anything about the payment.
 *
 *   whole or not at all   a file is written under a temporary name, flushed
 *                         to the disk, and only then given its own name. A
 *                         write that was cut off leaves a temporary name,
 *                         which is never read and is removed at the next
 *                         start.
 *   checked before use    the body's SHA-256 is written in the file's first
 *                         line, and an answer is handed back only when the
 *                         body still has that SHA-256 and that length.
 *   bounded               the files together never pass `maxTotalBytes`.
 *                         What does not fit is not kept, and the caller is
 *                         told so.
 *   private               the folder ignores itself (`.gitignore`), so it is
 *                         never committed. On Linux and macOS only the
 *                         seller's own user can open it; on Windows it has
 *                         the permissions of the folder it is in.
 *
 * The answers are not encrypted. They may hold a buyer's data.
 *
 * Nothing here decides what may be sent, or when a file is removed: the
 * proxy does, from the sales ledger. This is only the folder.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** How often one sale's answer is sent again, in all (docs/redelivery.md, section 3). Not a setting. */
export const MAX_REDELIVERIES = 5;

/** What a seller keeps of answers when its file does not say. */
export const DEFAULT_REDELIVERY = Object.freeze({ keepHours: 24, maxTotalBytes: 1_000_000_000 });

const SUFFIX = '.answer';
const TEMPORARY = '.tmp-';
const LEDGER_SUFFIX = '.ledger.jsonl';

/**
 * The folder of kept answers that belongs to a sales ledger: beside it, and
 * named for it, so that two ledgers in one folder never share one.
 * `sales.ledger.jsonl` keeps its answers in `sales.answers`.
 */
export function answersFolderFor(ledgerPath: string): string {
  const name = basename(ledgerPath);
  const stem = name.endsWith(LEDGER_SUFFIX) ? name.slice(0, -LEDGER_SUFFIX.length) : name;
  return join(dirname(ledgerPath), `${stem || 'sales'}.answers`);
}

/** An answer as the proxy sends it. */
export interface KeptAnswer {
  status: number;
  /** The headers the proxy passes on from the API, lower case. */
  headers: Record<string, string | string[]>;
  body: Buffer;
  /** The body's SHA-256, in lower-case hex. */
  sha256: string;
}

/** A sale id is the only thing a file is ever named for. Anything else is not looked for. */
const SALE_ID = /^sale_[0-9a-f]{32}$/;

export class AnswerStore {
  readonly dir: string;
  readonly maxTotalBytes: number;
  /** Sale id -> the size of its file. */
  private readonly sizes = new Map<string, number>();
  private used = 0;
  private counter = 0;

  /** Opens the folder, making it if it is not there, and removes what a cut-off write left. Throws if the folder cannot be made or read. */
  constructor(dir: string, maxTotalBytes: number) {
    this.dir = dir;
    this.maxTotalBytes = maxTotalBytes;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ignore = join(dir, '.gitignore');
    if (!existsSync(ignore)) writeFileSync(ignore, '# Answers kept for buyers, by Anchor\'s seller. Not encrypted. Never commit them.\n*\n', { mode: 0o600 });
    for (const name of readdirSync(dir)) {
      if (name.includes(TEMPORARY)) {
        rmSync(join(dir, name), { force: true });
        continue;
      }
      if (!name.endsWith(SUFFIX)) continue;
      const saleId = name.slice(0, -SUFFIX.length);
      if (!SALE_ID.test(saleId)) continue;
      const size = statSync(join(dir, name)).size;
      this.sizes.set(saleId, size);
      this.used += size;
    }
  }

  private pathOf(saleId: string): string {
    if (!SALE_ID.test(saleId)) throw new Error('kept answers: not a sale id');
    return join(this.dir, saleId + SUFFIX);
  }

  /** The bytes the kept files take together. */
  get usedBytes(): number {
    return this.used;
  }

  /** Whether one more answer of up to `bytes` is sure to fit. */
  hasRoomFor(bytes: number): boolean {
    return this.used + bytes <= this.maxTotalBytes;
  }

  /** The sales that have a kept answer. */
  saleIds(): string[] {
    return [...this.sizes.keys()];
  }

  has(saleId: string): boolean {
    return this.sizes.has(saleId);
  }

  /**
   * Keep a sale's answer. True once it is on disk under its own name. False
   * when it does not fit, or could not be written: nothing is left behind
   * then. A sale's answer is kept once; a second call for the same sale
   * changes nothing and is true.
   */
  keep(saleId: string, answer: { status: number; headers: Record<string, string | string[]>; body: Buffer }): boolean {
    const path = this.pathOf(saleId);
    if (this.sizes.has(saleId)) return true;
    const sha256 = createHash('sha256').update(answer.body).digest('hex');
    const head = Buffer.from(`${JSON.stringify({ v: 1, status: answer.status, headers: answer.headers, bytes: answer.body.length, sha256 })}\n`, 'utf8');
    const size = head.length + answer.body.length;
    if (this.used + size > this.maxTotalBytes) return false;
    const temporary = `${path}${TEMPORARY}${process.pid}-${(this.counter += 1)}`;
    try {
      const file = openSync(temporary, 'wx', 0o600);
      try {
        writeSync(file, head);
        if (answer.body.length > 0) writeSync(file, answer.body);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, path);
    } catch {
      rmSync(temporary, { force: true });
      return false;
    }
    // The new name is in the folder; ask for the folder itself to be flushed where that can be asked.
    try {
      const folder = openSync(this.dir, 'r');
      try {
        fsyncSync(folder);
      } finally {
        closeSync(folder);
      }
    } catch {
      // Not on Windows. The file itself is flushed.
    }
    this.sizes.set(saleId, size);
    this.used += size;
    return true;
  }

  /**
   * A sale's kept answer, or undefined when there is none or the file is not
   * what was written: it cannot be read, or its body no longer has the
   * length and SHA-256 written with it.
   */
  read(saleId: string): KeptAnswer | undefined {
    if (!SALE_ID.test(saleId) || !this.sizes.has(saleId)) return undefined;
    let raw: Buffer;
    try {
      raw = readFileSync(this.pathOf(saleId));
    } catch {
      return undefined;
    }
    const end = raw.indexOf(0x0a);
    if (end < 0) return undefined;
    let head: unknown;
    try {
      head = JSON.parse(raw.subarray(0, end).toString('utf8'));
    } catch {
      return undefined;
    }
    if (typeof head !== 'object' || head === null) return undefined;
    const { v, status, headers, bytes, sha256 } = head as Record<string, unknown>;
    if (v !== 1 || !Number.isInteger(status) || (status as number) < 100 || (status as number) > 599) return undefined;
    if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) return undefined;
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return undefined;
    const body = raw.subarray(end + 1);
    if (body.length !== bytes || createHash('sha256').update(body).digest('hex') !== sha256) return undefined;
    const kept: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value === 'string') kept[name] = value;
      else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) kept[name] = value as string[];
      else return undefined;
    }
    return { status: status as number, headers: kept, body, sha256 };
  }

  /** Remove a sale's kept answer, if there is one. */
  remove(saleId: string): void {
    const size = this.sizes.get(saleId);
    if (size === undefined) return;
    try {
      rmSync(this.pathOf(saleId), { force: true });
    } catch {
      return; // still there: it is still counted, and is tried again on the next pass
    }
    this.sizes.delete(saleId);
    this.used -= size;
  }
}
