/**
 * What the tests of `withanchor sell setup` run in: a person's computer with
 * an empty state folder, an API of theirs, and a buyer.
 *
 * Real: the command, the file it writes, the proxy it starts (on a free port
 * of this machine), both sales ledgers, the official x402 client that `sell
 * check` uses; and for the buyer `withanchor fetch`, its rule, its ledger and
 * a signer that holds a key made here. Stood in for: the person, who types
 * what a test says and nothing else; the API, which writes down every request
 * it gets; the facilitator and both chains, in this process.
 *
 * Nothing here touches a network, a signer of whoever runs the tests, or
 * their state folder. Not a test file.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SaleLedger, signPolicy, type Policy, type Sale } from '@withanchor/core';
import { signingHash } from '@withanchor/mpp';
import { FakeTempo, MODERATO } from '@withanchor/mpp/testing';
import { tempoRpcReader, type TempoReader } from '@withanchor/seller';
import { Journal, listen, Signer } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator } from '@withanchor/x402/testing';
import { runCli, sellerDir, type CliIo } from '../src/index.ts';

export const SEPOLIA = networkNamed('base-sepolia');
export const address = () => privateKeyToAccount(generatePrivateKey()).address;
export const PAY_TO = address();
export const CONTACT = 'refunds@example.com';

/** Long enough for a slow machine. Nothing here is meant to take this long. */
export const LONG = 120_000;

export async function until(condition: () => boolean, what: string | (() => string), timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${typeof what === 'string' ? what : what()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const listening = async (server: Server, port = 0): Promise<number> => {
  server.listen(port, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return (server.address() as AddressInfo).port;
};
const stop = (server: Server) => {
  server.closeAllConnections();
  server.close();
};

/** A port that was free a moment ago. */
export async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listening(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Something that has a port, and answers nothing of use. */
export async function holdPort(): Promise<{ port: number; close: () => void }> {
  const server = createServer((_req, res) => res.writeHead(418).end());
  const port = await listening(server);
  return { port, close: () => stop(server) };
}

/** The facilitator's HTTP interface over the fake one, with what it was asked. */
async function facilitatorAt(fake: FakeFacilitator) {
  const asked: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text === '' ? undefined : JSON.parse(text);
    const path = new URL(req.url ?? '/', 'http://facilitator.invalid').pathname;
    asked.push(path);
    const result =
      path === '/supported' ? await fake.getSupported() : path === '/verify' ? await fake.verify(body.paymentPayload, body.paymentRequirements) : path === '/settle' ? { ...(await fake.settle(body.paymentPayload)), network: body.paymentRequirements.network } : undefined;
    res.writeHead(result === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ?? { errorMessage: 'not found' }));
  });
  server.keepAliveTimeout = 60_000;
  return { url: `http://127.0.0.1:${await listening(server)}`, asked, close: () => stop(server) };
}

export interface Ran {
  code: number;
  out: string;
  err: string;
  all: string;
  asked: string[];
  /** Every line up to the moment this is called: also what came after the command had ended. */
  later: () => string;
}

export interface Selling {
  /** The person's answers, in order. Left out: a question fails the test. */
  typed?: string[];
  /** Whether there is a terminal. */
  terminal?: boolean;
  /** Run while it sells, once the last line is printed. It is stopped afterwards. */
  while?: (url: string, said: () => string) => Promise<void>;
  /** Stop it as soon as it listens. */
  stopAtOnce?: boolean;
  /** Stop it as a person does, with Ctrl-C, once the last line is printed: the command listens for the signal itself. */
  ctrlC?: boolean;
  io?: Partial<CliIo>;
}

const LAST_LINE = /goes on in this terminal\. Stop it with Ctrl-C\.$/;

export type Shop = Awaited<ReturnType<typeof shop>>;

/** One person's computer, with an API on it. */
export async function shop() {
  const own = mkdtempSync(join(tmpdir(), 'sell-setup-own-'));
  const cwd = mkdtempSync(join(tmpdir(), 'sell-setup-project-'));
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own };

  /** Every request the API got: its method and its URL. It takes a POST on /v1/ask and nowhere else. */
  const got: string[] = [];
  const api = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      got.push(`${req.method} ${req.url}`);
      const path = new URL(req.url!, 'http://api.invalid').pathname;
      const known = path.startsWith('/v1/');
      const status = !known ? 404 : req.method === 'POST' && path !== '/v1/ask' ? 405 : 200;
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(status === 200 ? { answer: 'what was paid for', by: req.method } : { error: status }));
    });
  });
  const apiUrl = `http://127.0.0.1:${await listening(api)}`;

  const base = new FakeChain();
  const facilitator = new FakeFacilitator(base);
  const relay = await facilitatorAt(facilitator);
  const tempo = await new FakeTempo().start();
  const rpc = tempoRpcReader(tempo.url);
  // One chain for the seller and the buyer. The fake has no way in over RPC, so what the proxy sends is included here.
  const sends: string[] = [];
  const reader: TempoReader = {
    ...rpc,
    wouldSucceed: async () => true,
    send: async (raw) => {
      sends.push(raw);
      return (await tempo.include(raw)).hash;
    },
  };
  const path = join(sellerDir('default', env), 'seller.json');

  /** Run `withanchor <args>`. */
  const run = async (args: string[], how: Selling = {}): Promise<Ran> => {
    const out: string[] = [];
    const err: string[] = [];
    const all: string[] = [];
    const asked: string[] = [];
    const typed = [...(how.typed ?? [])];
    const said = () => all.join('\n');
    const code = await runCli(args, {
      out: (line) => {
        out.push(line);
        all.push(line);
        if (how.ctrlC && LAST_LINE.test(line)) setImmediate(() => process.emit('SIGINT'));
      },
      err: (line) => void (err.push(line), all.push(line)),
      terminal: how.terminal ?? true,
      secret: async () => assert.fail('sell never asks for anything secret'),
      line: async (question) => {
        asked.push(question);
        all.push(question);
        if (typed.length === 0) assert.fail(`the person was asked something the test did not expect: ${question}\n${said()}`);
        return typed.shift()!;
      },
      env,
      cwd,
      signer: async () => assert.fail('sell does not start the signer'),
      sellerReach: { facilitatorUrl: relay.url, chain: base, finalised: base, confirmEveryMs: 50, mpp: { reader } },
      stopSeller: how.ctrlC ? undefined : async ({ url }) => {
        if (how.stopAtOnce) return;
        await until(() => LAST_LINE.test(all.at(-1)!), () => `the last line of sell setup, after:\n${said()}`);
        await how.while?.(url, said);
      },
      ...how.io,
    } as CliIo);
    assert.deepEqual(typed, [], `not everything the test had ready was asked for:\n${said()}`);
    return { code, out: out.join('\n'), err: err.join('\n'), all: said(), asked, later: said };
  };

  const file = (at = path) => JSON.parse(readFileSync(at, 'utf8'));
  const sales = (payTo = PAY_TO, at = path): Sale[] => SaleLedger.read(join(dirname(at), 'sales.ledger.jsonl'), { network: { id: SEPOLIA.id, realFunds: false }, payTo });
  const mppSales = (payTo = PAY_TO, at = path): Sale[] => SaleLedger.read(join(dirname(at), 'sales-tempo-moderato.ledger.jsonl'), { network: { id: MODERATO.id, realFunds: false }, payTo });

  return {
    own, cwd, env, got, apiUrl, base, relay, tempo, reader, sends, path, dir: dirname(path), run, file, sales, mppSales,
    there: () => existsSync(path),
    close: () => {
      stop(api);
      relay.close();
      tempo.close();
    },
  };
}

/** Every answer as an option: both methods, both protocols. */
export const everyOption = (s: Shop, port: number, over: Record<string, string | undefined> = {}): string[] => {
  const given: Record<string, string | undefined> = {
    '--api': s.apiUrl,
    '--charge': `${s.apiUrl}/v1/search`,
    '--method': 'both',
    '--price': '0.01',
    '--pay-to': PAY_TO,
    '--pay-to-is': 'own',
    '--example': 'none',
    '--refund-terms': 'Refunded in full if the API fails after payment.',
    '--refund-contact': CONTACT,
    '--refund-days': '7',
    '--port': String(port),
    ...over,
  };
  return ['sell', 'setup', ...Object.entries(given).flatMap(([name, value]) => (value === undefined ? [] : [name, value]))];
};

/**
 * A buyer who may pay `payTo`, on one network: `withanchor fetch` with
 * settings, a signed rule, a ledger and a signer of its own.
 */
export async function buyerOn(s: Shop, network: 'base-sepolia' | 'tempo-moderato', payTo: string) {
  const account = privateKeyToAccount(generatePrivateKey());
  const developer = generateKeyPairSync('ed25519');
  const dir = mkdtempSync(join(tmpdir(), 'sell-setup-buyer-'));
  const journal = Journal.create(join(dir, 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = await listen(
    new Signer({
      address: account.address,
      signTypedData: (data) => account.signTypedData(data),
      signTempoTransfer: (transfer) => account.sign({ hash: signingHash(transfer) }),
      pinned: developer.publicKey,
      realFunds: false,
      journal,
    }),
    { port: 0 },
  );
  const policy: Policy = {
    id: 'pol_buyer', version: 1, agentId: 'buyer', asset: network === 'base-sepolia' ? 'USDC' : 'OUSD', maxPerPayment: '20000', maxTotal: '1000000',
    allowedDestinations: [payTo], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z',
  };
  mkdirSync(join(dir, '.anchor'));
  writeFileSync(join(dir, '.anchor', 'policy.json'), JSON.stringify(signPolicy(policy, developer.privateKey)));
  writeFileSync(join(dir, '.anchor', 'public-key.pem'), developer.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(
    join(dir, '.env'),
    [
      `ANCHOR_NETWORK=${network}`,
      `POLICY_FILE=${join(dir, '.anchor', 'policy.json')}`,
      `POLICY_PUBLIC_KEY_FILE=${join(dir, '.anchor', 'public-key.pem')}`,
      `LEDGER_PATH=${join(dir, 'anchor.ledger.jsonl')}`,
      `ANCHOR_SIGNER_URL=${signer.url}`,
      ...(network === 'tempo-moderato' ? [`RPC_URL=${s.tempo.url}`] : []),
      '',
    ].join('\n'),
  );
  return {
    address: account.address.toLowerCase(),
    fetch: async (...args: string[]) => {
      s.tempo.now = Math.floor(Date.now() / 1000);
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(['fetch', ...args], {
        out: (line: string) => out.push(line),
        err: (line: string) => err.push(line),
        env: {},
        cwd: dir,
        reach: { httpTimeoutMs: 30_000, submitTimeoutMs: 60_000, chain: s.base },
      } as never);
      return { code, out: out.join('\n'), err: err.join('\n') };
    },
    close: () => signer.close(),
  };
}
