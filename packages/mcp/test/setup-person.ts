/**
 * One person's computer, for the tests of `withanchor setup` on two networks:
 * a state folder, a home folder and a project, all empty, and a person at a
 * terminal who types what a test says and nothing else.
 *
 * Real: the command, the signer's first run and the signer it goes on as, the
 * sealed files, the port, the settings, the ledgers. The seller, both chains
 * and what a chain says a wallet holds come from two-networks.ts. Stood in
 * for: the person, how the signer is started (it runs in this process), and
 * Tempo's faucet, which is asked at the test network's public address and
 * never answers from there. Every other address but this machine's fails the
 * test, so nothing here can reach a network.
 *
 * Not a test file.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { FIRST_PAYMENT, runCli, type CliIo } from '@withanchor/cli';
import { intentStatus, Ledger, type SignedPolicy } from '@withanchor/core';
import { tempoChainReaderFor } from '@withanchor/mpp';
import { Interrupted, KEYSTORE_FILE, portTaken, readSealed, runSigner, signerControl, stateDir } from '@withanchor/signer';
import { chainReaderFor, fetchOnNewConnection } from '@withanchor/x402';
import type { Way } from './both-kit.ts';
import { MODERATO, type Networks, SEPOLIA } from './two-networks.ts';

/** Made up for these tests. The keys it seals open nothing else. */
const PASSPHRASE = 'plover hinge marrow quill, made up';

const ports: number[] = [];
async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  ports.push(port);
  return port;
}

export async function endSigner(port: number): Promise<void> {
  await signerControl({ url: `http://127.0.0.1:${port}` }).stop();
  for (let i = 0; i < 200 && (await portTaken(port)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}
/** End every signer these tests started. For `afterEach`. */
export async function endSigners(): Promise<void> {
  for (const port of ports.splice(0)) await endSigner(port).catch(() => {});
}

/** Every file under a folder, by its path with forward slashes, with what it holds. */
export function filesIn(dir: string): Record<string, string> {
  const all: Record<string, string> = {};
  for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true, recursive: true }) : []) {
    if (entry.isFile()) all[relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/')] = readFileSync(join(entry.parentPath, entry.name), 'latin1');
  }
  return all;
}

export interface Did {
  code: number;
  out: string;
  err: string;
  /** Everything shown and asked, in its order. */
  screen: string;
  /** Each question answered with a line. */
  questions: string[];
  /** Each passphrase typed: into which program, and what was on the screen by then. */
  typings: Array<{ into: 'signer' | 'command'; question: string; before: string }>;
  /** The arguments of each signer that was started. */
  started: string[][];
}

export type Over = Partial<CliIo> & {
  /** What is typed for a passphrase, when it is not the one there is. */
  secret?: (question: string) => Promise<string>;
  platform?: string;
  /** Tempo's faucet: whether it gives what it is asked for. Left out, it does. */
  faucetGives?: boolean;
};

export async function computer(n: Networks) {
  const root = mkdtempSync(join(tmpdir(), 'setup-both-'));
  const [own, home, project] = ['own', 'home', 'project'].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [own, home, project]) mkdirSync(dir);
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming') };
  const dir = stateDir(env);
  const port = await freePort();
  /** Each wallet Tempo's faucet was asked to fill. */
  const faucetAsked: string[] = [];

  /** Run a command as this person. A question with no answer left fails the test, and so does an answer never asked for. */
  const run = async (args: string[], answers: string[] = [], over: Over = {}): Promise<Did> => {
    const { secret = async () => PASSPHRASE, platform = 'linux', faucetGives = true, ...rest } = over;
    const did: Did = { code: -1, out: '', err: '', screen: '', questions: [], typings: [], started: [] };
    const left = [...answers];
    const show = (to: 'out' | 'err') => (text: string) => {
      did[to] += `${text}\n`;
      did.screen += `${text}\n`;
    };
    const typed = (into: 'signer' | 'command') => async (question: string) => {
      did.typings.push({ into, question, before: did.screen });
      did.screen += `${question}\n`;
      return secret(question);
    };
    const line = async (question: string) => {
      did.questions.push(question);
      const answer = left.shift();
      if (answer === undefined) assert.fail(`nobody expected to be asked: ${question}\n${did.screen}`);
      did.screen += `${question}${answer}\n`;
      if (answer === '^C') throw new Interrupted('interrupted');
      return answer;
    };
    const io: CliIo = {
      out: show('out'),
      err: show('err'),
      terminal: true,
      env,
      cwd: project,
      secret: typed('command'),
      line,
      signer: async () => assert.fail('the signer is started as a process of its own'),
      pause: async () => {},
      testSeller: '',
      signerProcess: {
        platform,
        here: async () => assert.fail('a signer in this terminal'),
        lasting: (given) => {
          did.started.push(given);
          let end = () => {};
          const ended = runSigner(given, { out: show('out'), secret: typed('signer'), line, terminal: true, execArgv: ['--disable-sigusr1'], lasting: { window: false, leave: () => {} }, env, serving: () => new Promise<void>((stop) => (end = stop)) });
          return { ended, letGo: () => {}, end: () => end() };
        },
      },
      ...rest,
      reach: {
        chain: chainReaderFor(SEPOLIA, n.base.rpc.url),
        tempoChain: tempoChainReaderFor(MODERATO, n.tempo.url),
        httpTimeoutMs: 5000,
        submitTimeoutMs: 5000,
        fetch: async (input, init) => {
          const url = String(input);
          if (url === MODERATO.rpcUrl) {
            const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: string[] };
            assert.equal(method, 'tempo_fundAddress');
            faucetAsked.push(params[0]!);
            if (faucetGives) n.tempo.balances.set(params[0]!.toLowerCase(), 1_000_000_000_000n);
            return Response.json({ jsonrpc: '2.0', id: 1, result: [] });
          }
          assert.ok(url.startsWith('http://127.0.0.1:'), `asked for ${url}`);
          return fetchOnNewConnection(input, init);
        },
        ...rest.reach,
      },
    };
    did.code = await runCli(args, io);
    assert.equal(left.length, 0, `never asked for: ${left.join(', ')}\n${did.screen}`);
    assert.ok(!did.screen.includes(PASSPHRASE) && !JSON.stringify(did.started).includes(PASSPHRASE), 'a passphrase was shown, or handed to a process');
    return did;
  };

  return {
    root, own, home, project, env, dir, port, run, faucetAsked,
    payments: join(dir, '..', 'payments'),
    setup: (args: string[] = [], ...more: [string[]?, Over?]) => run(['setup', '--port', String(port), ...args], ...more),
    /** The wallet, once there is one. */
    wallet: () => String(readSealed(join(dir, KEYSTORE_FILE)).about.address),
  };
}
export type Computer = Awaited<ReturnType<typeof computer>>;

/** The files of a setup for two, and what is in them. */
export function filesOf(c: Computer) {
  const at = join(c.payments, 'test');
  const rules: Record<Way, string> = { x402: join(at, 'policy.json'), mpp: join(at, 'policy.tempo-moderato.json') };
  const ledgers: Record<Way, string> = { x402: join(at, 'anchor.ledger.jsonl'), mpp: join(at, 'tempo-moderato.ledger.jsonl') };
  return {
    settings: join(at, 'settings.env'), rules, ledgers,
    rule: (way: Way) => (JSON.parse(readFileSync(rules[way], 'utf8')) as SignedPolicy).policy,
    first: (way: Way) => intentStatus(Ledger.read(ledgers[way], way === 'x402' ? SEPOLIA : MODERATO), FIRST_PAYMENT),
  };
}
