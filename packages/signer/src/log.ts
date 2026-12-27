/**
 * The signer's log: what its terminal would show, kept in a file.
 *
 * A signer that goes on after its terminal has nowhere else to say what it
 * decides. The file holds the lines a terminal shows today: the wallet's
 * address, the rule key's fingerprint, each request signed or refused, a
 * pause, a stop. Never a key and never a passphrase: nothing that writes
 * here is handed one.
 *
 * It is for a person to read and is evidence of nothing. The count is the
 * record (journal.ts): it is authenticated and flushed, and this is
 * neither. So a line that cannot be written is let go, and the signer goes
 * on.
 *
 * Whoever can call the signer can make it write lines, so the file has a
 * limit: at `MAX_LOG_BYTES` it is moved to `signer.log.1`, over the one
 * that was there, and a new one is begun. The two together are the most it
 * takes on disk. On macOS and Linux only its owner can read it; on Windows
 * it has the permissions of the folder it is in, as the signer's other
 * files do.
 */
import { appendFileSync, chmodSync, renameSync, statSync } from 'node:fs';

export const LOG_FILE = 'signer.log';

/** How large the log grows before it is moved aside. Some 25,000 lines. */
export const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** The longest line kept. A reason can repeat what a caller sent. */
const MAX_LINE = 1000;

const HAS_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

/**
 * Text that may hold a caller's words, as one line that is safe to show: a
 * rule nobody signed can carry a line ending in its id, and with it a line
 * of the caller's own making, or codes that move a terminal's cursor.
 */
export const oneLine = (text: string): string => text.slice(0, MAX_LINE).replace(/[^\x20-\x7e]/g, '?') + (text.length > MAX_LINE ? '...' : '');

export class SignerLog {
  readonly path: string;
  private readonly maxBytes: number;
  /** Why the file could not be opened, if it could not: the code the system gave. */
  readonly problem?: string;

  constructor(path: string, maxBytes: number = MAX_LOG_BYTES) {
    this.path = path;
    this.maxBytes = maxBytes;
    try {
      appendFileSync(path, '', { mode: 0o600 });
      // One that was there keeps the permissions it was made with, unless they are put right.
      if (process.platform !== 'win32') chmodSync(path, 0o600);
      // Windows opens a folder for this without a word, and refuses only the write.
      if (!statSync(path).isFile()) this.problem = 'EISDIR';
    } catch (error) {
      this.problem = (error as NodeJS.ErrnoException).code ?? 'error';
    }
  }

  /** Keep one line, with the time in front if it does not start with one. Never throws. */
  write(line: string, now: Date = new Date()): void {
    const text = `${oneLine(HAS_TIME.test(line) ? line : `${now.toISOString()}  ${line}`)}\n`;
    try {
      let size = 0;
      try {
        size = statSync(this.path).size;
      } catch {
        // Not there: it was taken away. A new one is begun.
      }
      if (size > 0 && size + text.length > this.maxBytes) renameSync(this.path, `${this.path}.1`);
    } catch {
      // It could not be moved. The line is still tried below, and the next one tries the move again.
    }
    try {
      appendFileSync(this.path, text, { mode: 0o600 });
    } catch {
      // The count is the record, and it does not depend on this file.
    }
  }
}
