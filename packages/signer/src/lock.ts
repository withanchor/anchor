/**
 * One signer for each folder, and so for each keystore.
 *
 * Two signers on one keystore each count from what they hold in memory, so
 * each would sign up to a rule's whole total, and the count they both wrote
 * would not open again. So a signer holds a lock in its folder for as long
 * as it has the count open, and one that finds another's does not start.
 *
 * Two things must be so, and they pull against each other: a lock is never
 * taken from a signer that is alive, and a crash never leaves a folder that
 * no signer can be started in. A file alone cannot do both, because a
 * process id is given out again. So a lock names two things:
 *
 *   the process    if no process has that id, whoever made the lock is gone
 *   its port       a signer takes its port before its lock and lets go of
 *                  it after, and the system frees a port when a process
 *                  ends, however it ends. So if the id is in use and the
 *                  port is not, the id belongs to another program now, and
 *                  whoever made the lock is gone
 *
 * Only when one of the two says so for certain is a lock passed over. What
 * cannot be judged (a lock from another machine, one that cannot be read)
 * counts as held, and the refusal names the file for a person to remove.
 *
 * Each signer makes a lock file of its own, under a name nobody else ever
 * has, and only then looks for others. Of two that start at once, whichever
 * looks last sees the other: both may be refused, and never does each miss
 * the other. That is also why a lock left behind can be removed without a
 * second lock around it: its name is never used again, so the file removed
 * is always the one that was judged.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { portTaken, stopCommand } from './http.ts';

const LOCK_NAME = /^signer-[0-9a-f]{16}\.lock$/;

/** What a lock says of the signer that made it. */
export interface SignerLockHolder {
  pid: number;
  port: number;
  /** When it took the lock. */
  taken: string;
  /** The machine it runs on, by name, and that machine's operating system. */
  host: string;
  platform: string;
}

/** Another signer has this folder, or what is there cannot be judged. The message is for a person, and says what to do. */
export class SignerLocked extends Error {
  /** Who has it. Undefined when the lock does not say. */
  readonly holder?: SignerLockHolder;

  constructor(message: string, holder?: SignerLockHolder) {
    super(message);
    this.name = 'SignerLocked';
    this.holder = holder;
  }
}

function holderIn(text: string): SignerLockHolder | undefined {
  try {
    const { pid, port, taken, host, platform } = JSON.parse(text) as Record<string, unknown>;
    const plain = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[^\x20-\x7e]/.test(value);
    // Zero and below mean a group of processes to the system.
    const sound = Number.isInteger(pid) && (pid as number) > 0 && (pid as number) < 2 ** 31 && Number.isInteger(port) && (port as number) > 0 && (port as number) <= 65535;
    return sound && plain(taken) && plain(host) && plain(platform) ? { pid: pid as number, port: port as number, taken, host, platform } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether no process has this id, for certain. Signal 0 asks and sends nothing. */
function noProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

const ONE = 'One keystore has one signer: two would each sign up to a rule\'s whole total.';

/**
 * Look at one lock. The refusal if it is held or cannot be judged, `gone`
 * if whoever made it is certainly gone, undefined if it is not there now.
 * `myPort`: a port this process holds itself, which nobody else can then hold.
 */
async function judge(path: string, myPort?: number): Promise<SignerLocked | 'gone' | undefined> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    text = '';
  }
  const holder = holderIn(text);
  const byHand = `If you are sure that no signer runs on this keystore, remove the file ${path} yourself and start again.`;
  if (!holder) return new SignerLocked(`another signer may hold this folder: the lock ${path} is there and does not say whose it is. ${ONE} ${byHand}`);
  if (holder.host !== hostname() || holder.platform !== process.platform) {
    return new SignerLocked(`a signer on another machine or system (${holder.host}, ${holder.platform}) took this folder at ${holder.taken}. ${ONE} End it there. ${byHand}`, holder);
  }
  if (noProcess(holder.pid) || holder.port === myPort || !(await portTaken(holder.port))) return 'gone';
  return new SignerLocked(
    `a signer runs on this keystore already: process ${holder.pid}, at port ${holder.port}, since ${holder.taken}. ${ONE} Use that one, or end it with: ${stopCommand(holder.port)}. ${byHand}`,
    holder,
  );
}

const locksIn = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => LOCK_NAME.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new SignerLocked(`cannot look for another signer in ${dir}: ${(error as NodeJS.ErrnoException).code ?? 'unreadable'}`);
  }
};

/**
 * Whether another signer has this folder now: the refusal, or undefined. It
 * only looks, and changes nothing. For saying so before anybody types a
 * passphrase; `takeSignerLock` is what holds.
 */
export async function signerIn(dir: string): Promise<SignerLocked | undefined> {
  for (const name of locksIn(dir)) {
    const found = await judge(join(dir, name));
    if (found instanceof SignerLocked) return found;
  }
  return undefined;
}

export interface SignerLock {
  /** Let go. A second call does nothing, and none throws. */
  release(): void;
}

/**
 * Take this folder for the signer that holds `port`, or throw
 * `SignerLocked`. The port must be held already, and until after the
 * release: that is what tells a lock in use from one left behind.
 */
export async function takeSignerLock(dir: string, port: number): Promise<SignerLock> {
  const name = `signer-${randomBytes(8).toString('hex')}.lock`;
  const path = join(dir, name);
  const holder: SignerLockHolder = { pid: process.pid, port, taken: new Date().toISOString(), host: hostname(), platform: process.platform };
  try {
    mkdirSync(dir, { recursive: true });
    // Whole before it has its name: a lock that was cut short would say nothing, and could never be passed over.
    const fd = openSync(`${path}.new`, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(holder)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(`${path}.new`, path);
  } catch (error) {
    throw new SignerLocked(`cannot make a lock in ${dir}: ${(error as NodeJS.ErrnoException).code ?? 'unwritable'}. Without one, nothing would keep a second signer from starting`);
  }
  const release = () => {
    try {
      unlinkSync(path);
    } catch {
      /* gone already, or it stays: this process and its port are what it is judged by */
    }
  };
  try {
    for (const other of locksIn(dir)) {
      if (other === name) continue;
      const found = await judge(join(dir, other), port);
      if (found instanceof SignerLocked) throw found;
      if (found === 'gone') {
        try {
          unlinkSync(join(dir, other));
        } catch {
          /* another signer removed it, or it stays and is judged again next time */
        }
      }
    }
  } catch (error) {
    release();
    throw error;
  }
  return { release };
}
