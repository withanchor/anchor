/**
 * The ledgers of the networks with real funds.
 *
 * Each such network has one ledger, named after it and kept in one folder.
 * The name is not a setting. A rule's total is counted from what these
 * ledgers hold under its id, and is one total across all of them: a server
 * on one network reads the others' ledgers before every payment, so that
 * choosing another network cannot start the total again from zero.
 *
 * Two servers on two of these networks could each read the other's ledger
 * before either had recorded its payment. So the reading, the checks and the
 * record of the payment as authorised are one step, and a lock file in the
 * same folder lets one server at a time take it. See `sharedTotal`.
 */
import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { COUNTS_AS_SPENT, Ledger, type Payment } from '@withanchor/core';
import { NETWORKS, type X402Network } from '@withanchor/x402';

/** The file name of a network's ledger where funds are real. Fixed, and git-ignored by name. */
export function ledgerNameFor(network: X402Network): string {
  return `${network.name}.ledger.jsonl`;
}

/**
 * The name the one mainnet ledger had before each network had its own. No
 * server writes it any more, and a test network still may not take it.
 */
export const OLD_MAINNET_LEDGER = 'mainnet.ledger.jsonl';

/** Every network with real funds and where its ledger is kept, whether or not the file exists yet. */
export function realFundsLedgers(home: string): Array<{ network: X402Network; path: string }> {
  return Object.values(NETWORKS)
    .filter((network) => network.realFunds)
    .map((network) => ({ network, path: join(home, ledgerNameFor(network)) }));
}

/**
 * What the other networks with real funds have in their ledgers, for the
 * engine to count against the rule's total. The files are read from disk
 * each time this is asked, and only read: none is created, bound or written.
 * A ledger that is not there holds nothing. One that cannot be read, or that
 * belongs to a network other than the one it is named for, throws, and the
 * engine then refuses the payment.
 *
 * On a network without real funds there is no such total, and this is empty.
 */
export function countedOnOtherNetworks(network: X402Network, home: string): () => Payment[] {
  if (!network.realFunds) return () => [];
  const others = realFundsLedgers(home).filter((other) => other.network.id !== network.id);
  return () => others.flatMap((other) => Ledger.read(other.path, other.network));
}

/**
 * What these payments have spent of a rule's total, by the rule's id, as the
 * engine counts it. For what a person is told is left. Throws on an amount
 * that is not a whole number of smallest units, for which the engine refuses
 * to pay: read as a number it could make room that is not there.
 */
export function spentUnder(payments: readonly Payment[], policyId: string): bigint {
  let spent = 0n;
  for (const { policyId: under, state, request } of payments) {
    if (under !== policyId || !COUNTS_AS_SPENT.has(state)) continue;
    if (typeof request.amount !== 'string' || !/^\d+$/.test(request.amount)) throw new Error('a payment under the rule has an amount that is not a whole number of smallest units');
    spent += BigInt(request.amount);
  }
  return spent;
}

/** The file that says a server is counting the total. Kept beside the ledgers, fixed, and git-ignored by name. */
export const TOTAL_LOCK = 'real-funds.lock';

/** How long a server waits for another to finish counting before it gives up on a payment. The step itself takes milliseconds. */
const LOCK_WAIT_MS = 2000;

const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * When this process started, to the second. It goes into the lock beside the
 * process id: an id is given out again once a process has ended, and the
 * start time is what lets a person tell this process from a later one.
 */
const PROCESS_STARTED = new Date(Math.floor(Date.now() / 1000 - process.uptime()) * 1000).toISOString();

/** What a lock file says of whoever took it. Any part may be missing: the file may be empty, or older than this. */
interface LockHolder {
  pid?: number;
  /** When that process started. */
  started?: string;
  /** When it took the lock. */
  taken?: string;
  /** The machine it ran on. */
  host?: string;
  /** Its operating system. */
  platform?: string;
}

const time = (value: unknown): string | undefined => (typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value)) ? value : undefined);
/** A process id that can be asked about: a whole number above zero. Zero and below mean a group of processes to the system. */
const processId = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 2 ** 31 ? value : undefined);
const name = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[^\x20-\x7e]/.test(value) ? value : undefined);

/** Read who took a lock. Only ever reads: the file is not this server's to change. */
function holderOf(path: string): LockHolder {
  let text: string;
  try {
    text = readFileSync(path, 'utf8').slice(0, 1000);
  } catch {
    return {};
  }
  // As written before the file said when the process started: an id and a time on one line.
  const old = /^(\d{1,10}) (\S+)\s*$/.exec(text);
  if (old) return { pid: processId(Number(old[1])), taken: time(old[2]) };
  try {
    const said: unknown = JSON.parse(text);
    if (typeof said !== 'object' || said === null || Array.isArray(said)) return {};
    const { pid, started, taken, host, platform } = said as Record<string, unknown>;
    return { pid: processId(pid), started: time(started), taken: time(taken), host: name(host), platform: name(platform) };
  } catch {
    return {};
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

/**
 * What to tell whoever was refused because the lock file is there: which
 * file, who took it, whether that process is still running, and what to do.
 * The answer to "what to do" is always a person's to act on. Nothing here
 * removes the file, and nothing here says an agent should.
 */
function leftover(path: string): string {
  const holder = holderOf(path);
  const otherMachine = holder.host !== undefined && holder.host !== hostname();
  const otherSystem = holder.platform !== undefined && holder.platform !== process.platform;
  const who =
    holder.pid === undefined
      ? 'The file does not say which process took it.'
      : `It was taken${holder.taken ? ` at ${holder.taken}` : ''} by process ${holder.pid}${holder.started ? `, which started at ${holder.started}` : ''}${otherMachine ? `, on another machine (${holder.host})` : otherSystem ? `, on another operating system (${holder.platform})` : ''}.`;
  // A process id from another machine or system names a process there. Asking this one about it would answer for a stranger.
  const running = holder.pid === undefined || otherMachine || otherSystem ? undefined : isRunning(holder.pid);
  const state =
    running === false
      ? ' That process is not running: a payment server stopped while it was counting and left the lock behind.'
      : running === true
        ? ' A process with that id is running. If it is a payment server it may be counting now, and the lock goes when it has finished. If the lock stays, it was left behind: another process may have been given the same id since.'
        : '';
  return (
    `the lock file ${path} is there, so another payment server is counting the total, or one stopped while it was. ${who}${state} ` +
    'What to do, for the person who runs the server: make sure no payment server is running on any network with real funds, then remove the file yourself and start the server again. ' +
    'On start it asks the chain about every payment left open. Nothing removes it for you'
  );
}

/**
 * Run `section` while holding the lock file in `home`, and let go of it
 * afterwards whatever the section did. The file is made with a call that
 * fails if it is already there, which is what makes one holder at a time.
 *
 * If the lock cannot be had within `waitMs` this throws without running the
 * section. It never takes a lock away from whoever holds it: a server that
 * was killed inside the step leaves the file behind, and every payment on
 * every network with real funds is then refused until a person removes it.
 * The refusal names the file, says who took it and whether that process is
 * still running, and says what to do (see `leftover`). Whether the process
 * is running is for the person to weigh; it is never a reason to remove the
 * file here.
 * Waiting blocks this process, which is the point: nothing else may happen
 * between the count and the record.
 */
function holdingLock<T>(home: string, waitMs: number, section: () => T): T {
  const path = join(home, TOTAL_LOCK);
  const deadline = Date.now() + waitMs;
  let fd: number | undefined;
  let last: unknown;
  for (;;) {
    try {
      fd = openSync(path, 'wx');
      break;
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) break;
    Atomics.wait(pause, 0, 0, 5);
  }
  if (fd === undefined) {
    const code = (last as NodeJS.ErrnoException | undefined)?.code;
    throw new Error(
      code === 'EEXIST' ? leftover(path) : `the lock for counting the total could not be taken (${path}): ${code ?? 'unknown error'}`,
    );
  }
  try {
    try {
      writeSync(fd, `${JSON.stringify({ pid: process.pid, started: PROCESS_STARTED, taken: new Date().toISOString(), host: hostname(), platform: process.platform })}\n`);
    } catch {
      // Who holds it is for a person reading the file. Holding it does not depend on that.
    }
    return section();
  } finally {
    // Never an error from here: the section has run, and what it decided stands.
    // A lock that could not be removed stays, and stops the next payment.
    try {
      closeSync(fd);
    } catch {
      /* stays held */
    }
    for (let tries = 0; tries < 50; tries++) {
      try {
        unlinkSync(path);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        Atomics.wait(pause, 0, 0, 5);
      }
    }
  }
}

/**
 * What an engine on a network with real funds needs to keep the one total
 * with the other networks: `countedElsewhere`, as above, and `exclusive`,
 * which runs the engine's count-check-and-authorise step while no other
 * server in the same folder runs its own. Pass both to the engine together.
 *
 * On a network without real funds there is no such total, and this is empty.
 */
export function sharedTotal(
  network: X402Network,
  home: string,
  options: { waitMs?: number } = {},
): { countedElsewhere?: () => Payment[]; exclusive?: <T>(section: () => T) => T } {
  if (!network.realFunds) return {};
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  return {
    countedElsewhere: countedOnOtherNetworks(network, home),
    exclusive: (section) => holdingLock(home, waitMs, section),
  };
}
