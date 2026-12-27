/**
 * A first run in a process of its own, for the tests. The program under test
 * is the real one, `runSigner` with the real prompts. Around it:
 *
 *   the keyboard      this process's input is a pipe that says it is a
 *                     terminal. The test types into it, so a passphrase
 *                     reaches this process through the prompt alone: it is in
 *                     no argument, variable or file of it
 *   the network       every way out of Node is recorded and refused
 *   FIRST_RUN_STOP    the name of a write. The process is killed right after it
 *   FIRST_RUN_MEMORY  a folder. Once it serves, what the process can reach is
 *                     written there
 *   FIRST_RUN_LEAK    keep a passphrase and a rule key on purpose, so that a
 *                     test knows it would see them
 */
import dgram from 'node:dgram';
import dns from 'node:dns';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { writeHeapSnapshot } from 'node:v8';
import { readLine, readSecret } from '../src/prompt.ts';

const dialled: string[] = [];
const refuse = (what: string) => (): never => {
  dialled.push(what);
  throw new Error('no network here');
};
net.Socket.prototype.connect = refuse('connect') as never;
dgram.Socket.prototype.send = refuse('send') as never;
// Listening on 127.0.0.1 looks that address up, which asks nobody. A name would be asked of the network.
const lookup = dns.lookup as (host: string, ...rest: unknown[]) => void;
(dns as { lookup: unknown }).lookup = (host: string, ...rest: unknown[]) => (net.isIP(host) ? lookup(host, ...rest) : refuse(`lookup ${host}`)());
(dns as { resolve: unknown }).resolve = refuse('resolve');
globalThis.fetch = refuse('fetch') as never;

Object.assign(process.stdin, { isTTY: true, setRawMode: () => process.stdin });

// Every block that a short buffer was cut from. Held weakly, so that looking at them does not keep them.
const blocks = new Set<WeakRef<ArrayBufferLike>>();
const known = new WeakSet<ArrayBufferLike>();
if (process.env.FIRST_RUN_MEMORY) {
  const from = Buffer.from as (...args: unknown[]) => Buffer;
  (Buffer as { from: unknown }).from = (...args: unknown[]) => {
    const made = from.apply(Buffer, args);
    if (!known.has(made.buffer)) {
      known.add(made.buffer);
      blocks.add(new WeakRef(made.buffer));
    }
    return made;
  };
}

const kept = globalThis as unknown as { leaked?: unknown[] };
const { FIRST_RUN_STOP: stop, FIRST_RUN_MEMORY: memory, FIRST_RUN_LEAK: leak } = process.env;
if (leak) kept.leaked = [generateKeyPairSync('ed25519').privateKey];

const { runSigner } = await import('../src/index.ts');
process.exitCode = await runSigner(process.argv.slice(2), {
  out: (line) => console.error(line),
  secret: async (question) => {
    const typed = await readSecret(question);
    kept.leaked?.push(typed);
    return typed;
  },
  line: readLine,
  terminal: true,
  execArgv: process.execArgv,
  env: {},
  wrote: (what) => {
    console.log(`wrote ${what}`);
    if (what === stop) process.kill(process.pid, 'SIGKILL');
  },
  serving: async ({ url }) => {
    if (memory) {
      writeHeapSnapshot(join(memory, 'heap.json'));
      // Not in a snapshot: what the blocks that are still there hold.
      writeFileSync(join(memory, 'blocks.bin'), Buffer.concat([...blocks].flatMap((block) => block.deref() ?? []).map((block) => new Uint8Array(block))));
    }
    console.log(`serving ${url}`);
    await new Promise<void>((resolve) => process.stdin.once('end', resolve).resume());
  },
});
console.log(`dialled ${JSON.stringify(dialled)}`);
// A pipe that was read from keeps a process alive where a terminal does not.
process.stdin.destroy();
