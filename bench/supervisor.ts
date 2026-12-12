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
 */
import { spawn, type ChildProcess } from 'node:child_process';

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
