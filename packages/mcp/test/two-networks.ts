/**
 * What the tests of real processes on two networks stand on: a folder with
 * the settings, both rules and the public key as a person has them, one
 * signer, the seller that is paid either way (both-kit.ts), and both chains
 * as RPC endpoints on localhost, so that the program under test is started
 * as it is by a person and reads its chains as it always does.
 *
 * Not a test file, and nothing here reaches a real network.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy, type Payment, type Policy } from '@withanchor/core';
import { mppNetworkNamed, signingHash, type TempoTransfer } from '@withanchor/mpp';
import { FakeTempo, startMppSeller, type MppSeller } from '@withanchor/mpp/testing';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, FakeRpc, startSeller, type Auth, type Seller } from '@withanchor/x402/testing';
import { runCli, type CliIo } from '@withanchor/cli';
import { Journal, JOURNAL_FILE, listen, RULE_KEY_FILE, sealRuleKey, Signer, stateDir, writeSealed, type Listening } from '@withanchor/signer';
import type { PayAnswer } from '../src/index.ts';
import { startTwoWayShop, type TwoWayShop, type Way } from './both-kit.ts';
import { onEnd, own } from './processes.ts';

export const SEPOLIA = networkNamed('base-sepolia');
export const MODERATO = mppNetworkNamed('tempo-moderato');
export const WAYS: readonly Way[] = ['x402', 'mpp'];
export const otherWay = (way: Way): Way => (way === 'x402' ? 'mpp' : 'x402');
export const NAMES: Record<Way, string> = { x402: 'base-sepolia', mpp: 'tempo-moderato' };
export const IDS: Record<Way, string> = { x402: SEPOLIA.id, mpp: MODERATO.id };
const PLENTY = 10n ** 9n;

const buyer = privateKeyToAccount(generatePrivateKey());
export const seller = privateKeyToAccount(generatePrivateKey()).address;
/** Paid at `/stranger`, and named by no rule here unless a test signs one that does. */
export const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
/** Made up for these tests. The rule key it seals signs nothing else. */
const RULE_PASSPHRASE = 'made up for two networks in these tests';

/** The fake Base chain with an RPC endpoint in front of it: what is executed on it is there to be read. */
class BaseBehindRpc extends FakeChain {
  readonly rpc = new FakeRpc();
  /** Whether what lands now is in a block the reader sees. If not, the money moved and the endpoint does not say so yet. */
  final = true;
  override execute(auth: Auth): string {
    super.execute(auth);
    return this.rpc.use(auth.from, auth.nonce, this.final ? this.rpc.finalized : this.rpc.latest + 1, { to: auth.to, value: auth.value });
  }
}

export interface Networks {
  shop: TwoWayShop;
  base: BaseBehindRpc;
  tempo: FakeTempo;
  signer: Listening & { journal: Journal };
  x402Shop: Seller;
  mppShop: MppSeller;
  facilitator: FakeFacilitator;
  /** Stands for the person's own state folder: it holds the signer's count, and the rule key once a person is there. */
  own: string;
  /** Everything back to its start: both wallets full, both chains answering, nothing moved. */
  reset(): void;
  /** This wallet is full and the other one empty. */
  onlyFull(way: Way): void;
  /** That chain does not confirm any payment from here on. It still says what a wallet holds. */
  silence(way: Way): void;
  /** The seller takes a paid request and never answers, with the money moved or not. */
  hang(way: Way, after: 'moved' | 'nothing moved'): void;
  /** Transfers on each chain since `reset`. */
  moved(): Record<Way, number>;
  /** What the two chains together saw. */
  paidInAll(): number;
  close(): void;
}

export async function startNetworks(): Promise<Networks> {
  const base = new BaseBehindRpc();
  await base.rpc.start();
  const tempo = await new FakeTempo().start();
  const facilitator = new FakeFacilitator(base);
  const body = { report: 'the answer is 42' };
  const x402Shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body },
    { path: '/other', price: '$0.01', payTo: seller, body },
    { path: '/stranger', price: '$0.01', payTo: stranger, body },
    { path: '/usdc-only', price: '$0.01', payTo: stranger, body },
  ]);
  const mppShop = await startMppSeller(tempo, [
    { path: '/report', amount: '10000', recipient: seller, body },
    { path: '/other', amount: '10000', recipient: seller, body },
    { path: '/stranger', amount: '10000', recipient: stranger, body },
    { path: '/ousd-only', amount: '10000', recipient: stranger, body },
  ]);
  const shop = await startTwoWayShop({ x402: x402Shop.origin, mpp: mppShop.origin });
  const own = mkdtempSync(join(tmpdir(), 'two-networks-own-'));
  const journal = Journal.create(join(stateDir({ LOCALAPPDATA: own, XDG_STATE_HOME: own }), JOURNAL_FILE), { key: randomBytes(32), keystoreId: randomUUID() });
  const listening = await listen(
    new Signer({
      address: buyer.address,
      signTypedData: (args) => buyer.signTypedData(args),
      signTempoTransfer: (transfer: TempoTransfer) => buyer.sign({ hash: signingHash(transfer) }),
      pinned: developer.publicKey,
      realFunds: false,
      journal,
    }),
    { port: 0 },
  );
  const holds = (x402: bigint, mpp: bigint) => {
    base.rpc.balances.set(buyer.address.toLowerCase(), x402);
    tempo.balances.set(buyer.address.toLowerCase(), mpp);
  };
  return {
    shop, base, tempo, x402Shop, mppShop, facilitator, own,
    signer: Object.assign(listening, { journal }),
    reset() {
      shop.reset();
      facilitator.mode = 'ok';
      mppShop.mode = 'ok';
      base.final = true;
      base.transfers = 0;
      base.now = Math.floor(Date.now() / 1000);
      // Its blocks are those of a chain that is up to date. The final one is stamped a little ahead, so that a payment made now is within what the reader looks through.
      base.rpc.latest = base.rpc.finalized;
      base.rpc.genesis = base.now - base.rpc.finalized + 5;
      tempo.now = base.now;
      tempo.included.length = 0;
      tempo.failing.clear();
      holds(PLENTY, PLENTY);
    },
    onlyFull: (way) => holds(way === 'x402' ? PLENTY : 0n, way === 'mpp' ? PLENTY : 0n),
    silence(way) {
      if (way === 'x402') base.final = false;
      else for (const method of ['eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']) tempo.failing.add(method);
    },
    hang(way, after) {
      if (way === 'x402') facilitator.mode = after === 'moved' ? 'hang_after_execute' : 'hang_before_execute';
      else mppShop.mode = after === 'moved' ? 'hang_after_broadcast' : 'hang_before_broadcast';
    },
    moved: () => ({ x402: base.transfers, mpp: tempo.included.length }),
    paidInAll: () => base.transfers + tempo.included.length,
    close() {
      shop.close();
      x402Shop.close();
      mppShop.close();
      base.rpc.close();
      tempo.close();
      listening.close();
    },
  };
}

/** A rule for one network, signed by the person of these tests. */
const signedRule = (way: Way, over: Partial<Policy> = {}) =>
  signPolicy(
    {
      id: `pol_${NAMES[way]}-1`,
      version: 1,
      agentId: 'agent',
      asset: way === 'x402' ? 'USDC' : 'OUSD',
      maxPerPayment: '20000',
      maxTotal: '1000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
      ...over,
    },
    developer.privateKey,
  );

export interface Folder {
  dir: string;
  /**
   * A rule for one network, for this folder. Its id is this folder's own: the one signer behind every test remembers
   * the newest version of each id it has seen, and what it has signed under it.
   */
  rule(way: Way, over?: Partial<Policy>): ReturnType<typeof signedRule>;
  ledgers: Record<Way, string>;
  rules: Record<Way, string>;
  /** Settings that name both networks, Base first. */
  both: Record<string, string>;
  /** Settings that name both networks, this one first. */
  first(way: Way): Record<string, string>;
  /** Settings that name one network, on the same files. */
  one: Record<Way, Record<string, string>>;
  held(way: Way): Payment[];
  /** Whether either ledger says, on disk, that a payment entered `submitting`. */
  submittingOnDisk(way?: Way): boolean;
}

export function makeFolder(networks: Networks): Folder {
  const dir = mkdtempSync(join(tmpdir(), 'two-networks-'));
  const publicKeyFile = join(dir, 'public-key.pem');
  writeFileSync(publicKeyFile, developer.publicKey.export({ type: 'spki', format: 'pem' }));
  const ledgers: Record<Way, string> = { x402: join(dir, 'anchor.ledger.jsonl'), mpp: join(dir, 'tempo-moderato.ledger.jsonl') };
  const rules: Record<Way, string> = { x402: join(dir, 'policy.json'), mpp: join(dir, 'tempo-policy.json') };
  // Never all digits: `rule` would take that for a number and go on counting from it.
  const id = `f${randomUUID().slice(0, 7)}`;
  const rule: Folder['rule'] = (way, over) => signedRule(way, { id: `pol_${NAMES[way]}-${id}`, ...over });
  for (const way of WAYS) writeFileSync(rules[way], JSON.stringify(rule(way)));
  const common = { ANCHOR_SIGNER_URL: networks.signer.url, POLICY_PUBLIC_KEY_FILE: publicKeyFile, RECOVER_EVERY_SECONDS: '3600' };
  const one: Folder['one'] = {
    x402: { ...common, ANCHOR_NETWORK: NAMES.x402, POLICY_FILE: rules.x402, LEDGER_PATH: ledgers.x402, RPC_URL: networks.base.rpc.url },
    mpp: { ...common, ANCHOR_NETWORK: NAMES.mpp, POLICY_FILE: rules.mpp, LEDGER_PATH: ledgers.mpp, RPC_URL: networks.tempo.url },
  };
  const held = (way: Way): Payment[] => Ledger.read(ledgers[way], way === 'x402' ? SEPOLIA : MODERATO);
  const first = (way: Way) => {
    const { ANCHOR_NETWORK, POLICY_FILE, LEDGER_PATH, RPC_URL } = one[otherWay(way)] as Record<string, string>;
    return { ...one[way], ANCHOR_SECOND_NETWORK: ANCHOR_NETWORK!, ANCHOR_SECOND_POLICY_FILE: POLICY_FILE!, ANCHOR_SECOND_LEDGER_PATH: LEDGER_PATH!, ANCHOR_SECOND_RPC_URL: RPC_URL! };
  };
  return {
    dir, rule, ledgers, rules, one, held, first,
    get both() {
      return first('x402');
    },
    submittingOnDisk: (way) => (way ? [way] : WAYS).some((each) => existsSync(ledgers[each]) && readFileSync(ledgers[each], 'utf8').includes('"submitting"')),
  };
}

/** Where a payment is stopped, and what the two chains together saw by then. */
export interface KillPoint {
  at: string;
  movedByThen: number;
  /** Nothing had been recorded as sent, so the choice of a wallet is free again. */
  free: boolean;
  arm(networks: Networks, folder: Folder, kill: () => Promise<never>): void;
}

export const KILL_POINTS: readonly KillPoint[] = [
  { at: 'before `submitting` is on disk', movedByThen: 0, free: true, arm: ({ shop }, folder, kill) => (shop.onLook = () => (folder.submittingOnDisk() ? undefined : kill())) },
  { at: 'after `submitting` is on disk, before anything is sent', movedByThen: 0, free: false, arm: ({ shop }, folder, kill) => (shop.onLook = () => (folder.submittingOnDisk() ? kill() : undefined)) },
  { at: 'after sending, before the money moves', movedByThen: 0, free: false, arm: ({ shop }, _folder, kill) => (shop.onPaid = () => kill()) },
  { at: 'after the money moved, before the answer', movedByThen: 1, free: false, arm: ({ shop }, _folder, kill) => (shop.onSettled = () => kill()) },
];

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');

export interface Running {
  client: Client;
  pid: number;
  log(): string;
  /** Resolves once the log says this. */
  says(what: RegExp): Promise<void>;
  pay(url: string, maxAmount: string, intentId?: string): Promise<PayAnswer>;
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  /** End it as an agent tool does, and wait until it is gone. */
  stop(): Promise<void>;
  /** End it at once, with no chance to do anything, and wait until it is gone. */
  kill(): Promise<void>;
}

const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
const until = async (done: () => boolean, what: () => string, limit = 60_000): Promise<void> => {
  for (const end = Date.now() + limit; !done(); await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, what());
};

/** The real payment server, started by the official MCP client: by itself, or as `args` start it. */
export async function startServer(settings: Record<string, string>, cwd: string, args: string[] = [MAIN]): Promise<Running> {
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd, env: settings, stderr: 'pipe' });
  onEnd(() => transport.close());
  let log = '';
  transport.stderr!.on('data', (chunk) => (log += chunk));
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(transport, { timeout: 60_000 }).catch((error: Error) => assert.fail(`the server did not start: ${error.message}\n${log}`));
  const pid = transport.pid!;
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  return {
    client, pid, call,
    log: () => log,
    says: (what) => until(() => what.test(log), () => `the log never said ${what}: ${log}`),
    pay: async (url, maxAmount, intentId) => JSON.parse((await call('pay', { url, max_amount: maxAmount, ...(intentId === undefined ? {} : { intent_id: intentId }) })).text) as PayAnswer,
    async stop() {
      await client.close();
      await until(() => gone(pid), () => `the server did not stop: ${log}`);
    },
    async kill() {
      process.kill(pid, 'SIGKILL');
      await until(() => gone(pid), () => 'the server was not killed');
    },
  };
}

export interface Ran {
  /** `null` when it was killed. */
  code: number | null;
  out: string;
  err: string;
}

/** Start a program to its end. `child` is there to be killed. */
export function runProgram(script: string, args: string[], settings: Record<string, string>, cwd: string): { child: ReturnType<typeof spawn>; ended: Promise<Ran> } {
  // Only what is given, and what Node itself needs to start on Windows: no settings of whoever runs the tests.
  const { SystemRoot, PATH, TEMP, TMP, LOCALAPPDATA, XDG_STATE_HOME } = process.env;
  const env = Object.fromEntries(Object.entries({ SystemRoot, PATH, TEMP, TMP, LOCALAPPDATA, XDG_STATE_HOME, ...settings }).filter((one): one is [string, string] => one[1] !== undefined));
  const child = own(spawn(process.execPath, [script, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }));
  let out = '';
  let err = '';
  child.stdout!.on('data', (chunk) => (out += chunk));
  child.stderr!.on('data', (chunk) => (err += chunk));
  return { child, ended: new Promise((resolve) => child.once('close', (code) => resolve({ code, out, err }))) };
}

/** What a command run by a person did. */
export interface Asked extends Ran {
  /** How many times a passphrase was asked for. */
  typed: number;
  /** What had been said, to either stream, when the first passphrase was asked for. */
  before: string;
}

export interface Person {
  /**
   * `withanchor <args>` in this process, run in the folder by a person at a terminal, with these settings in a file
   * that `--env` names. `answers` are what they type where a question is asked aloud; one left over, or one question
   * too many, fails the test.
   */
  run(args: string[], settings?: Record<string, string>, over?: Partial<CliIo> & { answers?: string[] }): Promise<Asked>;
}

/** The settings file a person's commands name. */
export const SETTINGS_FILE = '.env.server';

export function personIn(networks: Networks, folder: Folder): Person {
  const state = { LOCALAPPDATA: networks.own, XDG_STATE_HOME: networks.own };
  const sealed = join(stateDir(state), RULE_KEY_FILE);
  if (!existsSync(sealed)) {
    mkdirSync(stateDir(state), { recursive: true });
    writeSealed(sealed, sealRuleKey(developer.privateKey, RULE_PASSPHRASE));
  }
  return {
    async run(args, settings, { answers = [], ...over } = {}) {
      if (settings) writeFileSync(join(folder.dir, SETTINGS_FILE), Object.entries(settings).map(([name, value]) => `${name}='${value}'\n`).join(''));
      const [out, err]: [string[], string[]] = [[], []];
      const all: string[] = [];
      const left = [...answers];
      let typed = 0;
      let before = '';
      const code = await runCli(settings ? [...args, '--env', SETTINGS_FILE] : args, {
        out: (line) => void (out.push(line), all.push(line)),
        err: (line) => void (err.push(line), all.push(line)),
        terminal: true,
        env: state,
        cwd: folder.dir,
        secret: async () => {
          if (typed === 0) before = all.join('\n');
          typed += 1;
          return RULE_PASSPHRASE;
        },
        line: async (question) => {
          all.push(question);
          return left.shift() ?? assert.fail(`nobody expected to be asked: ${question}`);
        },
        signer: async () => assert.fail('no command here starts a signer'),
        ...over,
      });
      assert.deepEqual(left, [], 'an answer was never asked for');
      assert.ok(!all.join('\n').includes(RULE_PASSPHRASE), 'a passphrase was shown');
      return { code, out: out.join('\n'), err: err.join('\n'), typed, before };
    },
  };
}
