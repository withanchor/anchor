/**
 * Runs a payer as a separate process, and starts it again when it dies.
 *
 * This is all the benchmark assumes about whatever runs a payer in real use:
 * a job that did not finish is run again. It is the same for every payer. It
 * passes nothing from one life of a payer to the next; what a payer knows
 * after a restart is what it wrote to disk itself.
 *
 * A payer process speaks on its standard output, one line at a time:
 *
 *   at <point>       it has reached the named point and is waiting there.
 *                    The supervisor kills it. The payer never ends itself:
 *                    every death in the benchmark is a kill from outside.
 *   result <words>   its last word on the payment, before it exits by itself.
 *
 * One thing more is done between lives: a payer that is killed leaves its
 * ledger's lock behind, and the supervisor, which saw it end, removes that
 * lock before the next life (see `clearLeftLock`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { LOCK_SUFFIX, type Network } from '@withanchor/core';

/** Whatever a payer runs against. It is told which process the payer is, so that a fault can kill it. */
export interface Target {
  payer?: ChildProcess;
}

export interface LifeSpec {
  /** The payer's entry file. */
  script: string;
  args: string[];
  /** Added to this process's environment for the payer. */
  env?: Record<string, string>;
  /** The ledger the payer writes, and the network it opens it on. Its lock is removed once the payer is gone (`clearLeftLock`). */
  ledger?: { path: string; network: Network };
}

export interface Life {
  /** True when the process was killed, false when it exited by itself. */
  killed: boolean;
  /** Where it was waiting when it was killed, if it said. */
  at?: string;
  /** What it printed, apart from `at` lines. */
  lines: string[];
  stderr: string;
}

export interface Outcome {
  lives: Life[];
  /** The payer's own last word on the payment, without the leading `result`. */
  result: string;
}

/** A payer that has not finished in this long is stuck, and that is a fault in the benchmark. */
const LIFE_LIMIT_MS = 120_000;
/** A payment whose payer keeps dying past this many lives is a fault in the benchmark too. */
const MOST_LIVES = 6;

function onLines(stream: NodeJS.ReadableStream, handle: (line: string) => void): void {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      handle(buffer.slice(0, end).trimEnd());
      buffer = buffer.slice(end + 1);
    }
  });
}

/** What a lock file says, if it is one. */
function lockIn(text: string): { pid?: unknown; host?: unknown; platform?: unknown } | undefined {
  try {
    const said: unknown = JSON.parse(text);
    return typeof said === 'object' && said !== null && !Array.isArray(said) ? said : undefined;
  } catch {
    return undefined;
  }
}

/** The networks the ledger file at `path` says it belongs to. Empty when it is not there or says none. */
function boundIn(path: string): string[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"ledger"')) continue;
    try {
      const id = (JSON.parse(line) as { ledger?: { network?: unknown } }).ledger?.network;
      if (typeof id === 'string') ids.push(id);
    } catch {
      // A torn last line: the payer was killed while writing it.
    }
  }
  return ids;
}

/**
 * Remove the lock that the payer process `pid`, now gone, left on its ledger
 * at `path`, which it opened on `network`. True when it was removed.
 *
 * The ledger takes such a lock over by itself when the system says no process
 * has the id the lock names. But an id is given out again once its process
 * has ended, and on Windows that is soon: often to the next payer, started a
 * moment later. The ledger then sees the id running and refuses, which is
 * right for it, since it cannot tell a new holder of the id from a live
 * writer. The supervisor can: it started that process, saw it end, and runs
 * nothing else on this ledger in the meantime. So it removes the lock, as the
 * ledger's refusal asks a person to do. The ledger's own rule is not changed.
 *
 * Only a lock that names `pid` on this machine and this system is removed;
 * anything else is left for the next life to judge. Where funds are real, or
 * the file belongs to a network other than `network`, nothing is removed.
 * Call it only once the process has ended: its `close` has been seen.
 */
export function clearLeftLock(path: string, network: Network, pid: number): boolean {
  if (network.realFunds) return false;
  if (boundIn(path).some((id) => id !== network.id)) return false;
  const lockPath = path + LOCK_SUFFIX;
  let text: string;
  try {
    text = readFileSync(lockPath, 'utf8');
  } catch {
    return false;
  }
  const holder = lockIn(text);
  if (holder?.pid !== pid || holder.host !== hostname() || holder.platform !== process.platform) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/** One life of a payer process on a lane: from its start to its exit or its kill. */
export function runLife(lane: Target, spec: LifeSpec): Promise<Life> {
  // The payer gets this process's environment and what the spec adds. A wallet
  // for a network with real funds is never passed on, whatever this process holds.
  const { EVM_PRIVATE_KEY_MAINNET: _never, ...inherited } = process.env;
  const child = spawn(process.execPath, [spec.script, ...spec.args], { env: { ...inherited, ...spec.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  lane.payer = child;
  const life: Life = { killed: false, lines: [], stderr: '' };
  let stuck = false;
  const limit = setTimeout(() => {
    stuck = true;
    child.kill('SIGKILL');
  }, LIFE_LIMIT_MS);

  onLines(child.stdout, (line) => {
    if (!line.startsWith('at ')) return void life.lines.push(line);
    life.at = line.slice(3);
    child.kill('SIGKILL');
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => (life.stderr += chunk));

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    // `close` comes after the exit and after both pipes have been read to their end.
    child.on('close', (code, signal) => {
      clearTimeout(limit);
      if (lane.payer === child) lane.payer = undefined;
      // The process has ended. A lock it left is removed now, before anything can start the next life.
      if (spec.ledger !== undefined && child.pid !== undefined) clearLeftLock(spec.ledger.path, spec.ledger.network, child.pid);
      if (stuck) return reject(new Error(`a payer did not finish within ${LIFE_LIMIT_MS} ms: ${spec.script}`));
      life.killed = signal !== null;
      if (!life.killed && code !== 0) {
        // The error's own line, not the last one: Node ends what it prints with its version.
        const lines = life.stderr.trim().split('\n').map((line) => line.trimEnd());
        const why = lines.find((line) => /^[A-Za-z_$][\w$.]*( \[[^\]]+\])?: /.test(line)) ?? lines.at(-1) ?? '';
        return reject(new Error(`a payer exited with code ${code}: ${why.slice(0, 600)}`));
      }
      resolve(life);
    });
  });
}

/**
 * One intended payment: run the payer, and run it again for as long as it
 * keeps dying. `next` is asked for each life in turn, counting from 1.
 */
export async function runPayment(lane: Target, next: (life: number) => LifeSpec): Promise<Outcome> {
  const lives: Life[] = [];
  for (let n = 1; n <= MOST_LIVES; n += 1) {
    const life = await runLife(lane, next(n));
    lives.push(life);
    if (life.killed) continue;
    const last = life.lines.filter((line) => line.startsWith('result ')).at(-1);
    if (last === undefined) throw new Error(`a payer exited without a result: ${life.stderr.trim().split('\n').at(-1) ?? ''}`);
    return { lives, result: last.slice(7) };
  }
  throw new Error(`a payer was still dying after ${MOST_LIVES} lives`);
}
