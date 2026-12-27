/** What the first run's tests share. Every passphrase is made up, every folder a scratch one, every port a free one. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runSigner, type SignerIo } from '../src/index.ts';

export interface Place {
  /** The signer's folder. Not there yet. */
  dir: string;
  rule: string;
  /** Where the rule for a second network goes, in a run that makes two. */
  secondRule: string;
  publicKey: string;
  root: string;
}

export function place(): Place {
  const root = mkdtempSync(join(tmpdir(), 'signer-first-'));
  return { root, dir: join(root, 'signer'), rule: join(root, 'payments', 'policy.json'), secondRule: join(root, 'payments', 'policy.tempo-moderato.json'), publicKey: join(root, 'payments', 'public-key.pem') };
}

/** The terms of design point 4, and where the files go. */
export const firstArgs = (at: Place, over: string[] = ['--any-seller']): string[] => [
  'first-run', '--network', 'base-sepolia', '--max-per-payment', '10000', '--max-total', '500000', '--expires-in', '7d',
  '--dir', at.dir, '--port', '0', '--rule', at.rule, '--public-key', at.publicKey, ...over,
];

/** The same terms on both test networks, Base Sepolia first. */
export const twoArgs = (at: Place, over: string[] = ['--any-seller']): string[] => [...firstArgs(at, over), '--second-network', 'tempo-moderato', '--second-rule', at.secondRule];

/** Arguments with the value of one option changed. */
export const swapped = (args: string[], ...changes: Array<[name: string, value: string]>): string[] => args.map((arg, i) => changes.find(([name]) => args[i - 1] === name)?.[1] ?? arg);

/** A passphrase nobody has used before, so that finding it anywhere means it was left there. */
export const madeUp = (): string => `heron ${randomBytes(12).toString('hex')} otter`;

/** Every file under a folder, by its path from there, with what it holds. */
export function filesIn(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const all: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    all[relative(dir, path).replaceAll('\\', '/')] = readFileSync(path).toString('base64');
  }
  return all;
}

export interface Ran {
  code: Promise<number>;
  url: string;
  /** What was shown, and `ASKED <question>` where something was asked. */
  seen: string[];
  asked: string[];
  stop: () => void;
}

const stops: Array<() => void> = [];
/** End whatever a failed test left running. */
export const stopAll = (): void => stops.forEach((stop) => stop());

/**
 * Run a command in this process, with a person who answers from a list, in
 * order. A person with nothing left to answer presses Ctrl-C. Settles once
 * it serves or has ended.
 */
export async function run(args: string[], answers: string[], over: Partial<SignerIo> = {}): Promise<Ran> {
  const seen: string[] = [];
  const asked: string[] = [];
  const left = [...answers];
  let stop = () => {};
  let url = '';
  let code!: Promise<number>;
  const { Interrupted } = await import('../src/index.ts');
  const answer = async (question: string): Promise<string> => {
    seen.push(`ASKED ${question}`);
    asked.push(question);
    const next = left.shift();
    if (next === undefined) throw new Interrupted('interrupted');
    return next;
  };
  await new Promise<void>((ready) => {
    code = runSigner(args, {
      out: (line) => seen.push(line),
      secret: answer,
      line: answer,
      terminal: true,
      execArgv: ['--disable-sigusr1'],
      env: {},
      serving: (running) => {
        url = running.url;
        ready();
        return new Promise<void>((resolve) => (stop = resolve));
      },
      ...over,
    });
    void code.then(() => ready());
  });
  stops.push(() => stop());
  return { code, url, seen, asked, stop: () => stop() };
}

/** It ended with this code and never served. One that serves would not end by itself, so that is looked at first. */
export async function refused(ran: Ran, code: number, message?: string): Promise<void> {
  assert.equal(ran.url, '', `it serves, and should have refused. ${message ?? ran.seen.at(-1)}`);
  assert.equal(await ran.code, code, message);
}

export interface Process {
  url: string;
  shown: string;
  said: string;
  /** How many times something was typed. */
  typings: number;
  signal: NodeJS.Signals | null;
  code: number | null;
  /** Close its keyboard, which ends it, and wait. */
  end(): Promise<void>;
}

/** Run a first run as a process and type at its prompts. Settles once it serves or has ended. */
export async function runProcess(args: string[], typed: string[], env: Record<string, string> = {}, execArgv: string[] = ['--disable-sigusr1']): Promise<Process> {
  const child = spawn(process.execPath, [...execArgv, join(import.meta.dirname, 'first-run-process.ts'), ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const result: Process = {
    url: '', shown: '', said: '', typings: 0, signal: null, code: null,
    end: async () => {
      child.stdin.end();
      await ended;
    },
  };
  child.stdin.on('error', () => {});
  const ended = new Promise<void>((resolve) =>
    child.once('close', (code, signal) => {
      Object.assign(result, { code, signal });
      resolve();
    }),
  );
  const left = [...typed];
  child.stderr.on('data', (chunk) => {
    result.shown += chunk;
    // Each prompt ends in a colon and a space, and is typed at once.
    const asks = () => /: $/.test(result.shown) && (result.shown.match(/: (?=\n|$)/g) ?? []).length > result.typings;
    while (asks() && left.length > 0) {
      result.typings += 1;
      child.stdin.write(`${left.shift()}\r`);
    }
    // Nothing left to answer: the person leaves, and a test that did not expect the question fails at once.
    if (asks()) child.stdin.end();
  });
  await Promise.race([
    ended,
    new Promise<void>((resolve) =>
      child.stdout.on('data', (chunk) => {
        result.said += chunk;
        const at = /serving (\S+)\n/.exec(result.said);
        if (at) {
          result.url = at[1]!;
          resolve();
        }
      }),
    ),
  ]);
  return result;
}
