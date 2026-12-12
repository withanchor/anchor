/**
 * Operational ledger.
 *
 * An append-only log of what happened to each payment. It is an operational
 * record, not a financial ledger: it holds no balances and is not a source of
 * truth for money, only for what this SDK did (`reported`) and what a provider
 * confirmed (`verified`).
 *
 * Most lines are state transitions. A line with a `kind` is a fact recorded
 * about a payment that does NOT move it: its `from` and `to` are both the
 * payment's current state, and it never passes through the state machine. That
 * is how something can be learned about a payment after it is final (I2).
 *
 * One more kind of line is not about a payment at all: the binding, which says
 * which network this ledger belongs to. A ledger opened with a network is
 * bound to it, once and for ever:
 *
 *   a new or empty file          is bound to the network it is opened with
 *   a bound file                 opens only with the network it is bound to,
 *                                and never without one
 *   a file with payments and no  comes from before bindings existed, when
 *   binding                      every payment was a test payment. It opens
 *                                on a network without real funds and is bound
 *                                to it then. It never opens on a network with
 *                                real funds.
 *
 * Storage is one JSON object per line. Every append is flushed to disk before
 * it returns (I4), so the log survives a crash at any point.
 *
 * A line and its line ending are written together, and an append returns
 * only after every byte of both is written and flushed: a write the disk
 * took only part of is carried on until it is whole, and if it cannot be,
 * the append throws and this ledger object writes nothing more. So the only
 * thing a crash or a failed write can leave behind is
 * a last line with no line ending, and such a line is one whose append never
 * returned: whatever that event guards never started. The provider is called
 * only after the `submitting` line and its ending are on disk (I4), so no
 * payment that was sent can be in such a line.
 *
 * When a ledger is opened for writing and the file does not end with a line
 * ending, what follows the last one is not an event. It is copied, as it is,
 * to a file beside the ledger (the ledger's path with `.torn` added) for
 * whoever wants to know what it said, and then cut off the ledger, before
 * anything is written. This is the one time bytes leave the file, and they
 * are kept. Were the line left in place, the next one would be written onto
 * the end of it and be lost with it.
 *
 * Someone who only reads the ledger moves nothing. To a reader a last line
 * with no line ending is one its writer has not finished: if it cannot be
 * read yet it is passed over, and if all of it is there it is read.
 *
 * Any other line that cannot be read is damage, and nobody can say what it
 * held. A ledger with such a line does not open, for writing or for reading.
 *
 * A ledger has one writer, and a lock file beside it (the ledger's path with
 * `.lock` added) is what makes that so. A writer makes the file when it
 * opens the ledger, with a call that fails if the file is there, and removes
 * it when it closes. A second writer does not open: it throws `LedgerLocked`,
 * which says who holds the lock. Two writers would each hold their own
 * picture of the file, and each could start an attempt at the same purchase
 * (I6, I7).
 *
 * A writer that is killed leaves its lock behind. On a ledger for a network
 * without real funds, the next writer takes such a lock over when it is
 * certain the process that left it is gone: the lock names this machine and
 * this operating system, and the system says no process has that id. A lock
 * that cannot be judged is never taken over. Where funds are real, no lock
 * is: a person looks at what happened and removes the file.
 *
 * Anything else that needs to know what a ledger holds uses `Ledger.read`,
 * which opens nothing for writing and takes no lock.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { assertNetwork, LedgerNetworkMismatch, type Network } from './network.ts';
import type { SignedApproval } from './policy.ts';
import { assertTransition, NEEDS_RECOVERY, type Source, type State } from './state.ts';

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
function takeLock(path: string, mayTakeOver: boolean): string {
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
function releaseLock(path: string, mine: string): void {
  const lockPath = path + LOCK_SUFFIX;
  try {
    if (readFileSync(lockPath, 'utf8') !== mine) return;
    unlinkSync(lockPath);
  } catch {
    /* not there, or not ours to remove */
  }
}

export interface PaymentRequest {
  idempotencyKey: string;
  agentId: string;
  destination: string;
  /** Amount in the asset's smallest unit, as a decimal string (USDC: 6 places). */
  amount: string;
  asset: string;
  /** What is being paid for, when the adapter needs it (for x402: the paid URL). */
  resource?: string;
  /**
   * The most the caller said it would pay, in the same unit as `amount`.
   * Present when the amount came from the provider's quote and not from the
   * caller. It is a record of what was asked; `amount` is what is paid.
   */
  maxAmount?: string;
  /**
   * A person's approval of this one payment, for a policy that asks for one
   * above a set amount. It is checked like the policy is, and it is recorded
   * here with what was asked, as it was given. A payment that needs none
   * ignores it.
   */
  approval?: SignedApproval;
  /**
   * The purchase this payment is an attempt at (see `intent.ts`). Every
   * attempt at the same purchase carries the same id: one the caller gave,
   * or one derived from what is bought (`derived:` and a hash). Absent on
   * payments made without one, so every ledger written before it reads as
   * it did. While one attempt at an intent is in `submitting`, `submitted`
   * or `unknown`, no other may enter `submitting` (I7).
   */
  intentId?: string;
}

/**
 * A request to pay for a resource at whatever the provider quotes, up to a
 * maximum. The amount and the destination are not the caller's to give: they
 * come from the quote, and the signed policy decides whether they are allowed.
 */
export interface QuotedPaymentRequest {
  idempotencyKey: string;
  agentId: string;
  asset: string;
  /** What is being paid for. The provider prices it. */
  resource: string;
  /** The most the caller will pay, in the asset's smallest unit, as a decimal string. */
  maxAmount: string;
  /**
   * Approvals the caller has in hand. The price is not known until it is
   * asked, so the caller cannot pick: the engine uses the one that fits the
   * quoted payment exactly and has not been used, if there is one.
   */
  approvals?: readonly SignedApproval[];
}

/**
 * Facts that can be recorded about a payment without moving it.
 *
 *   reference  the provider's own reference for a settled payment, confirmed
 *              by the provider or chain (for x402: the transaction hash)
 *   delivery   what was paid for arrived. Reported by this SDK, which saw it
 *              arrive. It says nothing about whether the money moved.
 */
export type FactKind = 'reference' | 'delivery';

/**
 * What arrived, as the SDK that received it measured it: how many bytes, the
 * SHA-256 of those bytes in lower-case hex, and whether that was all of it
 * (false when reading stopped early). Three facts and no content: what was
 * paid for is never written to the ledger.
 */
export interface DeliveryRecord {
  bytes: number;
  sha256: string;
  complete: boolean;
}

function isDeliveryRecord(value: unknown): value is DeliveryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { bytes, sha256, complete } = value as Record<string, unknown>;
  return Number.isSafeInteger(bytes) && (bytes as number) >= 0 && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) && typeof complete === 'boolean';
}

/**
 * Small, flat values an adapter will need again to recover a payment after a
 * crash, such as how long its authorisation was valid for. The engine stores
 * them in the `submitting` event, on disk before the provider is called, and
 * hands them back on recovery. Never put a secret in here.
 */
export type RecoveryContext = Readonly<Record<string, string | number | boolean>>;

export interface LedgerEvent {
  seq: number;
  at: string;
  paymentId: string;
  from: State | null;
  to: State;
  source: Source;
  /** Absent on a state transition. Present on a fact, which leaves the state alone. */
  kind?: FactKind;
  /** Present on the first event of a payment only. */
  request?: PaymentRequest;
  policyId?: string;
  policyVersion?: number;
  /** Present on the `authorized` event of a payment that was let through by a person's approval: that approval's id. On no other event. */
  approvalId?: string;
  provider?: string;
  /** Present on the `submitting` event when the adapter supplied one. */
  providerContext?: RecoveryContext;
  providerRef?: string;
  note?: string;
  /** Present on a delivery fact when the adapter measured what arrived. Absent on lines written before it existed. */
  delivery?: DeliveryRecord;
}

/** The line that binds a ledger file to a network. It names no payment and moves none. */
export interface LedgerBinding {
  seq: number;
  at: string;
  ledger: { network: string };
}

export interface Payment {
  id: string;
  request: PaymentRequest;
  state: State;
  policyId?: string;
  policyVersion?: number;
  /** The approval that let this payment through, when it needed one. An approval pays once: no other payment has this id. */
  approvalId?: string;
  provider?: string;
  /** What the adapter asked to have back on recovery, as recorded with the intent. */
  providerContext?: RecoveryContext;
  /** The most recent reference, reported or verified. */
  providerRef?: string;
  /** The provider's reference for the settled payment, confirmed by the provider or chain. */
  verifiedRef?: string;
  /**
   * Whether what was paid for arrived. Tracked apart from `state`, which is
   * only about the money: a payment can be `completed` and not delivered.
   * Only meaningful for adapters that deliver something as part of paying.
   */
  delivered: boolean;
  /** What arrived, if the adapter measured it: size, hash and whether it was all of it. */
  delivery?: DeliveryRecord;
  /** How many times this payment entered `submitting`. Must never exceed 1 (I3). */
  submissions: number;
  history: LedgerEvent[];
}

/** The money moved and the goods did not arrive. Nothing fetches them again yet. */
export function paidNotDelivered(payment: Payment): boolean {
  return payment.state === 'completed' && !payment.delivered;
}

export class Ledger {
  /** Undefined for a ledger that was only read. */
  private readonly fd: number | undefined;
  private seq = 0;
  private readonly payments = new Map<string, Payment>();
  private readonly byKey = new Map<string, string>();
  /** Approval id -> the payment it authorised. An approval pays once. */
  private readonly approvals = new Map<string, string>();
  /** Intent id -> its one attempt whose outcome is open (I7). */
  private readonly openByIntent = new Map<string, string>();
  readonly path: string;
  /** The network this ledger is bound to. Undefined for a ledger opened without one. */
  readonly network?: Network;
  /** The network id found in the file, if the file has a binding. */
  private boundTo?: string;
  /**
   * Set when a write to the file failed part-way. What the file holds is
   * then no longer what this object holds, and it writes nothing more. The
   * way out is to open the ledger again, which reads the file as it is.
   */
  private broken?: string;
  /** What this writer wrote into the lock file. Undefined for a ledger that was only read, and once it is closed. */
  private lock?: string;

  /**
   * Open the ledger at `path`, creating it if need be. Give the `network` the
   * payments are made on and the file is bound to it; the rules are at the top
   * of this file. Throws `LedgerNetworkMismatch`, before anything is written,
   * if the file belongs to another network, and `LedgerLocked` if the ledger
   * has another writer.
   */
  constructor(path: string, network?: Network, mode: 'write' | 'read' = 'write') {
    this.path = path;
    if (network) assertNetwork(network);
    this.network = network;
    if (mode === 'read') {
      this.fd = this.open(path, network, mode);
      return;
    }
    // A file that belongs to another network is refused as that, and its lock is not touched.
    const bound = Ledger.boundIn(path);
    if (bound !== undefined) {
      if (network === undefined) throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${bound}; it must be opened with that network`);
      if (network.id !== bound) throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${bound} and cannot be opened on ${network.id}`);
    }
    // One writer. A lock left behind is taken over only where no real funds are involved.
    const lock = takeLock(path, !network?.realFunds);
    try {
      this.fd = this.open(path, network, mode);
    } catch (error) {
      releaseLock(path, lock);
      throw error;
    }
    this.lock = lock;
  }

  /** The network the file at `path` says it belongs to, if it says. Only reads. */
  private static boundIn(path: string): string | undefined {
    const text = Ledger.textOf(path);
    if (text === undefined) return undefined;
    let bound: string | undefined;
    for (const line of text.split('\n')) {
      if (!line.includes('"ledger"')) continue;
      let id: unknown;
      try {
        id = (JSON.parse(line) as { ledger?: { network?: unknown } }).ledger?.network;
      } catch {
        // Not a line that can be read. Opening the ledger says what is wrong with it.
        continue;
      }
      if (typeof id !== 'string' || id.length === 0) continue;
      if (bound !== undefined && bound !== id) throw new LedgerNetworkMismatch(`ledger: the file is bound to two networks, ${bound} and ${id}`);
      bound = id;
    }
    return bound;
  }

  /** Read the file, check it against the network, and for a writer open it for appending. Returns the open file, or undefined for a reader. */
  private open(path: string, network: Network | undefined, mode: 'write' | 'read'): number | undefined {
    // For a writer: what follows the last line ending, if anything, and where it starts.
    let unfinished: Buffer | undefined;
    let wholeLines = 0;
    if (mode === 'read') {
      const text = Ledger.textOf(path);
      if (text !== undefined) this.replay(text, true);
    } else if (existsSync(path)) {
      const data = readFileSync(path);
      wholeLines = data.lastIndexOf(0x0a) + 1;
      if (wholeLines < data.length) unfinished = data.subarray(wholeLines);
      this.replay(data.toString('utf8'), false);
    }

    if (network) {
      if (this.boundTo === undefined && this.payments.size > 0 && network.realFunds) {
        throw new LedgerNetworkMismatch(
          `ledger ${path} holds payments and does not say which network they were made on. ` +
            `It cannot be opened on ${network.id}, where funds are real. Use a new ledger file.`,
        );
      }
      if (this.boundTo !== undefined && this.boundTo !== network.id) {
        throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${this.boundTo} and cannot be opened on ${network.id}`);
      }
    } else if (this.boundTo !== undefined) {
      throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${this.boundTo}; it must be opened with that network`);
    }

    // A reader: nothing is opened and nothing is written, not the file, not a binding.
    if (mode === 'read') return undefined;
    if (unfinished) Ledger.moveAside(path, wholeLines, unfinished);
    const fd = openSync(path, 'a');
    try {
      if (network && this.boundTo === undefined) {
        const binding: LedgerBinding = { seq: this.seq + 1, at: new Date().toISOString(), ledger: { network: network.id } };
        this.writeLine(fd, JSON.stringify(binding));
        this.seq = binding.seq;
        this.boundTo = network.id;
      }
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return fd;
  }

  /**
   * What the ledger at `path` holds, for someone who is not its writer. The
   * file is read and nothing else: it is not created, not bound and not
   * written to. A file that is not there holds no payments.
   *
   * The same rules apply as when opening it: a file that belongs to another
   * network, or that holds payments and names no network where funds are
   * real, throws `LedgerNetworkMismatch`.
   *
   * Whoever reads a ledger this way is going to count what it holds, so
   * nothing here is guessed. Only a file that is not there holds nothing: a
   * path that cannot be examined throws. A line that cannot be read throws
   * too, unless it is a last line with no line ending, which is a line its
   * writer has not finished: the payment it belongs to has gone no further
   * than the lines before it say. A reader leaves that line where it is.
   */
  static read(path: string, network: Network): Payment[] {
    return new Ledger(path, network, 'read').all();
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
  private static moveAside(path: string, offset: number, unfinished: Buffer): void {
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
  private static textOf(path: string): string | undefined {
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return undefined;
      throw new Error(`ledger ${path} could not be read: ${code ?? (error instanceof Error ? error.message : String(error))}`);
    }
  }

  /**
   * Rebuild state from disk, re-checking every transition as it goes. What
   * follows the last line ending is not a whole line: a writer never takes
   * it for an event, and a reader does only if all of it is there (`asReader`).
   * The rules are at the top of this file.
   */
  private replay(text: string, asReader: boolean): void {
    const lines = text.split('\n');
    // Everything before the last line ending is a whole line. What follows it, if anything, is not.
    const tail = lines.length - 1;
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      if (index === tail && !asReader) continue;
      let event: LedgerEvent | LedgerBinding;
      try {
        event = JSON.parse(line) as LedgerEvent | LedgerBinding;
      } catch {
        if (index !== tail) {
          throw new Error(`ledger ${this.path}: line ${index + 1} cannot be read, and it is not a line left unfinished at the end. What the file holds is not known`);
        }
        // A torn final line means the process died mid-write. That event never
        // returned to the caller, so the action it guards never started.
        continue;
      }
      if (typeof event === 'object' && event !== null && 'ledger' in event) {
        const id = event.ledger?.network;
        if (typeof id !== 'string' || id.length === 0) throw new Error(`ledger: line ${event.seq} is a binding that names no network`);
        if (this.boundTo !== undefined && this.boundTo !== id) {
          throw new LedgerNetworkMismatch(`ledger: the file is bound to two networks, ${this.boundTo} and ${id}`);
        }
        this.boundTo = id;
      } else {
        this.apply(event);
      }
      this.seq = Math.max(this.seq, event.seq);
    }
  }

  /** A fact must name the payment's current state on both sides, or it is refused. */
  private static assertFact(payment: Payment | undefined, event: Pick<LedgerEvent, 'paymentId' | 'from' | 'to' | 'kind' | 'source' | 'providerRef' | 'delivery'>): void {
    if (!payment) throw new Error(`ledger: ${event.kind} event for unknown payment ${event.paymentId}`);
    if (event.from !== payment.state || event.to !== payment.state) {
      throw new Error(`ledger: a ${event.kind} event cannot move payment ${payment.id} (${event.from} -> ${event.to}, state is ${payment.state})`);
    }
    if (event.kind === 'reference') {
      if (event.source !== 'verified') throw new Error('ledger: a reference must be verified by the provider or chain');
      if (!event.providerRef) throw new Error('ledger: a reference event needs a providerRef');
      if (event.delivery !== undefined) throw new Error('ledger: a delivery record belongs on a delivery event');
    } else if (event.kind === 'delivery') {
      if (event.source !== 'reported') throw new Error('ledger: delivery is reported by the SDK that saw it, not verified by a provider');
      if (event.delivery !== undefined && !isDeliveryRecord(event.delivery)) {
        throw new Error('ledger: a delivery record is a whole number of bytes, a sha256 in lower-case hex and whether it was complete');
      }
    } else {
      throw new Error(`ledger: unknown event kind ${String(event.kind)}`);
    }
  }

  /**
   * An approval's id goes on the event that authorises a payment and on no
   * other, and one approval authorises one payment. A log that says
   * otherwise is refused, as one with a second `submitting` is.
   */
  private assertApproval(event: Pick<LedgerEvent, 'paymentId' | 'to' | 'kind' | 'approvalId'>): void {
    if (event.approvalId === undefined) return;
    if (event.kind !== undefined || event.to !== 'authorized' || typeof event.approvalId !== 'string' || event.approvalId === '') {
      throw new Error(`ledger: an approval is recorded with the event that authorises a payment, and with no other (payment ${event.paymentId})`);
    }
    const holder = this.approvals.get(event.approvalId);
    if (holder !== undefined) throw new Error(`ledger: approval ${event.approvalId} was already used, by payment ${holder}`);
  }

  /**
   * I7: an attempt at an intent enters `submitting` only while no other
   * attempt at it is open. A log that says otherwise is refused, as one
   * with a second `submitting` is.
   */
  private assertOneOpenAttempt(payment: Payment | undefined, to: State): void {
    const intentId = payment?.request.intentId;
    if (to !== 'submitting' || typeof intentId !== 'string') return;
    const holder = this.openByIntent.get(intentId);
    if (holder !== undefined && holder !== payment!.id) {
      throw new Error(`ledger: payment ${payment!.id} cannot be sent while payment ${holder}, for the same intent ${intentId}, is still open (I7)`);
    }
  }

  private apply(event: LedgerEvent): void {
    this.assertApproval(event);
    let payment = this.payments.get(event.paymentId);
    if (event.kind !== undefined) {
      Ledger.assertFact(payment, event);
      payment = payment!;
      if (event.kind === 'reference') {
        payment.verifiedRef = event.providerRef;
        payment.providerRef = event.providerRef;
      } else {
        payment.delivered = true;
        if (event.delivery) payment.delivery = event.delivery;
      }
      payment.history.push(event);
      return;
    }
    if (!payment) {
      if (event.from !== null || !event.request) {
        throw new Error(`ledger: first event for ${event.paymentId} must create it`);
      }
      payment = { id: event.paymentId, request: event.request, state: event.to, delivered: false, submissions: 0, history: [] };
      this.payments.set(payment.id, payment);
      this.byKey.set(event.request.idempotencyKey, payment.id);
    } else {
      assertTransition(payment.id, payment.state, event.to, event.source);
      if (event.from !== payment.state) {
        throw new Error(`ledger: event ${event.seq} expects ${event.from} but payment is ${payment.state}`);
      }
      this.assertOneOpenAttempt(payment, event.to);
      payment.state = event.to;
    }
    const intentId = payment.request.intentId;
    if (typeof intentId === 'string') {
      if (NEEDS_RECOVERY.has(payment.state)) this.openByIntent.set(intentId, payment.id);
      else if (this.openByIntent.get(intentId) === payment.id) this.openByIntent.delete(intentId);
    }
    if (event.to === 'submitting') {
      payment.submissions += 1;
      if (payment.submissions > 1) {
        throw new Error(`ledger: payment ${payment.id} submitted twice (I3)`);
      }
    }
    if (event.approvalId !== undefined) {
      this.approvals.set(event.approvalId, payment.id);
      payment.approvalId = event.approvalId;
    }
    payment.policyId = event.policyId ?? payment.policyId;
    payment.policyVersion = event.policyVersion ?? payment.policyVersion;
    payment.provider = event.provider ?? payment.provider;
    payment.providerContext = event.providerContext ?? payment.providerContext;
    payment.providerRef = event.providerRef ?? payment.providerRef;
    payment.history.push(event);
  }

  /**
   * Put one line and its line ending on disk, all of it, and flush it. It
   * returns only when that is done (I4). A write may take fewer bytes than
   * it was given and say so only in the count it returns, so the count is
   * checked and the rest written. If any of it fails, part of a line may be
   * on disk: this object is marked broken, and the error goes to the caller.
   */
  private writeLine(fd: number, line: string): void {
    if (this.broken !== undefined) throw new Error(this.broken);
    const data = Buffer.from(line + '\n', 'utf8');
    try {
      let done = 0;
      while (done < data.length) {
        const wrote = writeSync(fd, data, done, data.length - done);
        if (!(wrote > 0)) throw new Error('the disk took none of it');
        done += wrote;
      }
      fsyncSync(fd);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.broken = `ledger ${this.path}: an earlier write failed part-way (${why}). This process writes nothing more to it; open the ledger again`;
      throw error;
    }
  }

  /** Validate, write, flush, then update memory. Returns only once durable. */
  private append(partial: Omit<LedgerEvent, 'seq' | 'at'>): LedgerEvent {
    const event: LedgerEvent = { seq: this.seq + 1, at: new Date().toISOString(), ...partial };
    // Validate against current state BEFORE writing, so a bad event never reaches disk.
    const current = this.payments.get(event.paymentId);
    this.assertApproval(event);
    if (event.kind !== undefined) {
      Ledger.assertFact(current, event);
    } else if (current) {
      assertTransition(current.id, current.state, event.to, event.source);
      if (event.to === 'submitting' && current.submissions >= 1) {
        throw new Error(`ledger: payment ${current.id} submitted twice (I3)`);
      }
      this.assertOneOpenAttempt(current, event.to);
    }
    if (this.fd === undefined) throw new Error(`ledger: ${this.path} was opened for reading only`);
    this.writeLine(this.fd, JSON.stringify(event));
    this.apply(event);
    this.seq = event.seq;
    return event;
  }

  create(paymentId: string, request: PaymentRequest): Payment {
    if (this.byKey.has(request.idempotencyKey)) {
      throw new Error(`ledger: idempotency key ${request.idempotencyKey} already used (I6)`);
    }
    this.append({ paymentId, from: null, to: 'created', source: 'reported', request });
    return this.get(paymentId)!;
  }

  transition(
    paymentId: string,
    to: State,
    source: Source,
    extra: Partial<Pick<LedgerEvent, 'policyId' | 'policyVersion' | 'approvalId' | 'provider' | 'providerContext' | 'providerRef' | 'note'>> = {},
  ): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    this.append({ paymentId, from: payment.state, to, source, ...extra });
    return payment;
  }

  /**
   * Record the provider's own reference for a payment, as confirmed by the
   * provider or chain. The payment does not move: this works on a final one.
   */
  recordReference(paymentId: string, providerRef: string): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    this.append({ paymentId, from: payment.state, to: payment.state, source: 'verified', kind: 'reference', providerRef });
    return payment;
  }

  /**
   * Record that what was paid for arrived. The payment does not move, and the
   * money is not implied either way. Recording it twice changes nothing.
   *
   * `delivery` says what arrived: its size, its hash and whether it was all
   * of it. Only those three are written, whatever else the object holds, so
   * no content can reach the ledger this way.
   */
  recordDelivery(paymentId: string, delivery?: DeliveryRecord): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    if (!payment.delivered) {
      const record = delivery === undefined ? undefined : { bytes: delivery.bytes, sha256: delivery.sha256, complete: delivery.complete };
      this.append({ paymentId, from: payment.state, to: payment.state, source: 'reported', kind: 'delivery', ...(record ? { delivery: record } : {}) });
    }
    return payment;
  }

  get(paymentId: string): Payment | undefined {
    return this.payments.get(paymentId);
  }

  findByKey(idempotencyKey: string): Payment | undefined {
    const id = this.byKey.get(idempotencyKey);
    return id ? this.payments.get(id) : undefined;
  }

  all(): Payment[] {
    return [...this.payments.values()];
  }

  /** Highest policy version this ledger has ever acted on. Blocks rollback to an older policy. */
  highestPolicyVersion(policyId: string): number {
    let highest = 0;
    for (const p of this.payments.values()) {
      if (p.policyId === policyId && p.policyVersion !== undefined) highest = Math.max(highest, p.policyVersion);
    }
    return highest;
  }

  /**
   * Close the file and let go of the lock. A second call does nothing. The
   * lock is removed only if it is still the one this writer made.
   */
  close(): void {
    if (this.fd === undefined || this.lock === undefined) return;
    const lock = this.lock;
    this.lock = undefined;
    try {
      closeSync(this.fd);
    } finally {
      releaseLock(this.path, lock);
    }
  }
}
