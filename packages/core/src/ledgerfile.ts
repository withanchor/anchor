/**
 * The file layer both ledgers share: the buyer's (`Ledger`) and the
 * seller's (`SaleLedger`). Not exported from the package: each ledger
 * exports what of it a caller needs.
 *
 * What it does, for a ledger at `path`:
 *
 *   one writer       a lock file beside it (`path` + `.lock`), made with a
 *                    call that fails if it is there; taken over only where
 *                    the caller allows it and the process that left it is
 *                    certainly gone
 *   an unfinished    moved to a file beside it (`path` + `.torn`), then cut
 *   last line        off the ledger, before anything is written
 *   append           one line and its line ending, all of it, flushed
 *                    before it returns; a write that fails part-way marks
 *                    the writer broken and it writes nothing more
 *
 * The rules are told in full at the top of ledger.ts, and hold for both
 * ledgers alike.
 */
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';

/** Added to a ledger's path: the file beside it where its unfinished last lines are kept once they are taken out. */
export const TORN_SUFFIX = '.torn';

/** Added to a ledger's path: the file that says the ledger has a writer. */
export const LOCK_SUFFIX = '.lock';

/** Added to a lock's path for the moment a lock left behind is replaced, so that one writer at a time does that. */
const TAKEOVER_SUFFIX = '.takeover';

/** What a lock file says of the writer that made it. Any part may be missing: the file is read as found. */
export interface LockHolder {
  pid?: number;
  /** When that process started. An id is given out again once a process has ended; this tells one holder of it from the next. */
  started?: string;
  /** When it took the lock. */
  taken?: string;
  /** The machine it ran on, by name. */
  host?: string;
  /** The operating system it ran on, as Node names it. */
  platform?: string;
}

/**
 * The ledger has another writer, or one stopped without closing it and left
 * its lock behind. Nothing was opened and nothing was written. The message
 * is for a person: it names the lock file, who took it, whether that process
 * is running, and what to do.
 */
export class LedgerLocked extends Error {
  /** The ledger that could not be opened. */
  readonly path: string;
  readonly holder: LockHolder;
  /**
   * Whether a process with the holder's id is running now. Undefined when the
   * lock names none, when it was taken on another machine or operating system
   * (an id from there says nothing here), or when the system will not say.
   */
  readonly running: boolean | undefined;

  constructor(path: string, holder: LockHolder, running: boolean | undefined, message: string) {
    super(message);
    this.name = 'LedgerLocked';
    this.path = path;
    this.holder = holder;
    this.running = running;
  }
}

/** When this process started, to the second. */
const PROCESS_STARTED = new Date(Math.floor(Date.now() / 1000 - process.uptime()) * 1000).toISOString();

const lockTime = (value: unknown): string | undefined => (typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? value : undefined);
/** A process id that can be asked about: a whole number above zero. Zero and below mean a group of processes to the system. */
const lockPid = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 2 ** 31 ? value : undefined);
const lockName = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[^\x20-\x7e]/.test(value) ? value : undefined);

/** What a lock file holds, and who it says took it. Only ever reads. Undefined text: the file is not there. */
function lockAt(lockPath: string): { text: string | undefined; holder: LockHolder } {
  let text: string;
  try {
    text = readFileSync(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: undefined, holder: {} };
    // It is there and cannot be read: nothing is known of who took it.
    return { text: '', holder: {} };
  }
  try {
    const said: unknown = JSON.parse(text.slice(0, 2000));
    if (typeof said !== 'object' || said === null || Array.isArray(said)) return { text, holder: {} };
    const { pid, started, taken, host, platform } = said as Record<string, unknown>;
    return { text, holder: { pid: lockPid(pid), started: lockTime(started), taken: lockTime(taken), host: lockName(host), platform: lockName(platform) } };
  } catch {
    return { text, holder: {} };
  }
}

/** Whether a process with this id exists now. Signal 0 asks and sends nothing. Undefined when the system will not say. */
function isRunning(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    // It is there, and belongs to someone else.
    if (code === 'EPERM') return true;
    return undefined;
  }
}

/** The refusal, for a lock that is there. What to do is always a person's to act on. */
function lockedBy(path: string, holder: LockHolder, why?: string): LedgerLocked {
  const lockPath = path + LOCK_SUFFIX;
  const otherMachine = holder.host !== undefined && holder.host !== hostname();
  const otherSystem = holder.platform !== undefined && holder.platform !== process.platform;
  // A process id from another machine or system names a process there. Asking this one about it would answer for a stranger.
  const running = holder.pid === undefined || otherMachine || otherSystem ? undefined : isRunning(holder.pid);
  const who =
    holder.pid === undefined
      ? 'The file does not say which process took it.'
      : `It was taken${holder.taken ? ` at ${holder.taken}` : ''} by process ${holder.pid}${holder.started ? `, which started at ${holder.started}` : ''}${otherMachine ? `, on another machine (${holder.host})` : otherSystem ? `, on another operating system (${holder.platform})` : ''}.`;
  const state =
    running === false
      ? ' That process is not running: a writer stopped without closing the ledger and left the lock behind.'
      : running === true
        ? ' A process with that id is running. If it is a payment server or another Anchor command, it is writing this ledger now, and the lock goes when it stops. If nothing of Anchor is running, the lock was left behind and the id has been given to another process since.'
        : '';
  return new LedgerLocked(
    path,
    holder,
    running,
    `ledger ${path} has another writer, or one stopped without closing it: the lock file ${lockPath} is there. ${who}${state}${why ? ` ${why}` : ''} ` +
      'What to do, for the person who runs it: make sure nothing else is writing this ledger, then remove the file yourself and start again. Nothing removes it for you',
  );
}

/**
 * Take the lock of the ledger at `path`, or throw `LedgerLocked`. Returns
 * what was written into the lock, which is how this writer knows the lock
 * as its own when it lets go.
 *
 * `mayTakeOver`: whether a lock left by a process that is certainly gone may
 * be replaced. Replacing is done while holding a second file, made the same
 * way, so that of several writers that find the same lock left behind only
 * one replaces it. Under it the lock is read again: if it is no longer the
 * one that was judged, another writer has it, and this one is refused.
 */
export function takeLock(path: string, mayTakeOver: boolean): string {
  const lockPath = path + LOCK_SUFFIX;
  const mine = `${JSON.stringify({ pid: process.pid, started: PROCESS_STARTED, taken: new Date().toISOString(), host: hostname(), platform: process.platform })}\n`;
  /** Make the lock file, if it is not there. False: it is there. */
  const make = (): boolean => {
    let fd: number;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      throw new Error(`ledger ${path}: its lock file ${lockPath} could not be made (${code ?? 'unknown error'}), so the ledger was not opened`);
    }
    try {
      const bytes = Buffer.from(mine);
      if (writeSync(fd, bytes) !== bytes.length) throw new Error('short write');
      closeSync(fd);
    } catch {
      // A lock that does not say whose it is could never be let go of. It is taken away again, and the ledger does not open.
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
      try {
        unlinkSync(lockPath);
      } catch {
        /* stays, and says nothing */
      }
      throw new Error(`ledger ${path}: its lock file ${lockPath} could not be written, so the ledger was not opened`);
    }
    return true;
  };

  if (make()) return mine;
  const found = lockAt(lockPath);
  // Gone between the two calls: its writer closed. Once more, and no more than that.
  if (found.text === undefined) {
    if (make()) return mine;
    throw lockedBy(path, lockAt(lockPath).holder);
  }
  const { holder } = found;
  const gone = holder.pid !== undefined && holder.host === hostname() && holder.platform === process.platform && isRunning(holder.pid) === false;
  if (!gone || !mayTakeOver) throw lockedBy(path, holder);

  const guard = lockPath + TAKEOVER_SUFFIX;
  let held: number;
  try {
    held = openSync(guard, 'wx');
  } catch {
    throw lockedBy(path, holder, `Another writer has begun the takeover of that lock, or stopped in the middle of one: the file ${guard} is there too, and is removed the same way.`);
  }
  try {
    const now = lockAt(lockPath);
    if (now.text !== undefined) {
      // Another writer replaced it first. The lock is that writer's.
      if (now.text !== found.text) throw lockedBy(path, now.holder);
      unlinkSync(lockPath);
    }
    if (!make()) throw lockedBy(path, lockAt(lockPath).holder);
    return mine;
  } finally {
    try {
      closeSync(held);
    } catch {
      /* closed */
    }
    try {
      unlinkSync(guard);
    } catch {
      /* stays, and stops the next takeover until a person removes it */
    }
  }
}

/** Remove the lock of the ledger at `path`, if it is still the one this writer made. Never throws. */
export function releaseLock(path: string, mine: string): void {
  const lockPath = path + LOCK_SUFFIX;
  try {
    if (readFileSync(lockPath, 'utf8') !== mine) return;
    unlinkSync(lockPath);
  } catch {
    /* not there, or not ours to remove */
  }
}

/**
 * Take the unfinished last line out of the ledger at `path`: first copy it
 * to the file beside the ledger and flush that, then cut it off the ledger
 * and flush that. In that order, so that at no moment is it in neither. If
 * the copy cannot be made, nothing is cut and the ledger does not open. A
 * crash between the two leaves it in both, and the next opening copies it
 * again: twice in the side file is harmless.
 *
 * The side file is one JSON object per line: when it was moved, where in
 * the ledger it began, how many bytes, and the text. It is never read by
 * the ledger. It holds whatever the line held, so it is as private as the
 * ledger is.
 */
export function moveAside(path: string, offset: number, unfinished: Buffer): void {
  const text = unfinished.toString('utf8');
  const record = Buffer.from(
    JSON.stringify({
      at: new Date().toISOString(),
      offset,
      bytes: unfinished.length,
      text,
      // Only when the text is not the bytes exactly, as when the cut fell inside a character.
      ...(Buffer.from(text, 'utf8').equals(unfinished) ? {} : { base64: unfinished.toString('base64') }),
    }) + '\n',
  );
  const side = openSync(path + TORN_SUFFIX, 'a');
  try {
    if (writeSync(side, record) !== record.length) throw new Error(`ledger ${path}: its unfinished last line could not be copied to ${path + TORN_SUFFIX}, so it was not removed`);
    fsyncSync(side);
  } finally {
    closeSync(side);
  }
  const ledger = openSync(path, 'r+');
  try {
    if (fstatSync(ledger).size !== offset + unfinished.length) throw new Error(`ledger ${path} changed while it was being opened: it has another writer`);
    ftruncateSync(ledger, offset);
    fsyncSync(ledger);
  } finally {
    closeSync(ledger);
  }
}

/** The text of the file at `path`, for a reader. Undefined only when there is no such file. */
export function textOf(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    throw new Error(`ledger ${path} could not be read: ${code ?? (error instanceof Error ? error.message : String(error))}`);
  }
}

/**
 * The ledger's file, open for appending. `write` puts one line and its line
 * ending on disk, all of it, and flushes it. It returns only when that is
 * done (I4). A write may take fewer bytes than it was given and say so only
 * in the count it returns, so the count is checked and the rest written. If
 * any of it fails, part of a line may be on disk: the writer is marked
 * broken, and the error goes to the caller. A broken writer writes nothing
 * more; the way out is to open the ledger again, which reads the file as it
 * is.
 */
export class AppendFile {
  readonly fd: number;
  private readonly path: string;
  private broken?: string;
  /**
   * Set once closed. The number of a closed file is given to the next file
   * this process opens, which may be another ledger: a write after the close
   * must never reach it.
   */
  private closed = false;

  constructor(path: string) {
    this.path = path;
    this.fd = openSync(path, 'a');
  }

  write(line: string): void {
    if (this.closed) throw new Error(`ledger ${this.path} is closed: nothing more is written to it by this process`);
    if (this.broken !== undefined) throw new Error(this.broken);
    const data = Buffer.from(line + '\n', 'utf8');
    try {
      let done = 0;
      while (done < data.length) {
        const wrote = writeSync(this.fd, data, done, data.length - done);
        if (!(wrote > 0)) throw new Error('the disk took none of it');
        done += wrote;
      }
      fsyncSync(this.fd);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.broken = `ledger ${this.path}: an earlier write failed part-way (${why}). This process writes nothing more to it; open the ledger again`;
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }
}

/**
 * The binding lines of the text of a ledger: each line that names a
 * `ledger`, as it was found, with its line number. Lines that cannot be read
 * are passed over: opening the ledger says what is wrong with them.
 */
export function bindingsIn(text: string): Array<{ line: number; ledger: Record<string, unknown> }> {
  const found: Array<{ line: number; ledger: Record<string, unknown> }> = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.includes('"ledger"')) continue;
    try {
      const parsed = JSON.parse(line) as { ledger?: unknown };
      if (typeof parsed === 'object' && parsed !== null && typeof parsed.ledger === 'object' && parsed.ledger !== null) found.push({ line: index + 1, ledger: parsed.ledger as Record<string, unknown> });
    } catch {
      continue;
    }
  }
  return found;
}
