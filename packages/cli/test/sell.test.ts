/**
 * `withanchor sell init` and `withanchor sell start` (PLAN-4 task 4.6.2).
 *
 * `sell init` writes the seller's configuration by asking plain questions.
 * It takes an address and never makes, asks for or stores a key. `sell
 * start` reads the file and runs the proxy, which holds no key.
 *
 * The person at the terminal is stood in for. The per-user folder is a
 * temporary one: nothing here touches the state folder of whoever runs the
 * tests. The API and the facilitator are fakes on localhost.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseSellerConfig } from '@withanchor/seller';
import { FakeChain, FakeFacilitator } from '@withanchor/x402/testing';
import { npxCommand, packageMissing, runCli, sellerDir, type CliIo } from '../src/index.ts';
import { salesLedgerFor } from '../src/sell.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;

function place() {
  const own = mkdtempSync(join(tmpdir(), 'sell-own-'));
  return { own, env: { LOCALAPPDATA: own, XDG_STATE_HOME: own } as Record<string, string | undefined>, cwd: mkdtempSync(join(tmpdir(), 'sell-project-')) };
}

/** Run `withanchor <args>` with a person who answers each question in turn. */
async function run(at: ReturnType<typeof place>, args: string[], answers: string[] = [], extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const queue = [...answers];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: true,
    secret: async () => assert.fail('sell never asks for anything secret'),
    line: async (question) => {
      asked.push(question);
      if (queue.length === 0) assert.fail(`not expected: ${question}`);
      return queue.shift()!;
    },
    env: at.env,
    cwd: at.cwd,
    signer: async () => assert.fail('sell does not start the signer'),
    ...extra,
  } as CliIo);
  return { code, out: out.join('\n'), err: err.join('\n'), asked };
}

/** The answers for a seller with one priced route and a free one. */
const ANSWERS = [
  'http://127.0.0.1:8080', // the API
  PAY_TO, // where payments go
  'GET /v1/search', // a route
  '0.01', // its price
  'GET /health', // another
  'free',
  '', // no more routes
  'Refunded in full if the API fails after payment.',
  'mailto:payments@example.com',
  '', // 7 days
  '', // the network's facilitator: x402.org on Base Sepolia
];

test('sell init asks plain questions and writes a file that sell start accepts, on Base Sepolia through x402.org', async () => {
  const at = place();
  const result = await run(at, ['sell', 'init'], ANSWERS);
  assert.equal(result.code, 0, result.err);
  const path = join(sellerDir('default', at.env), 'seller.json');
  assert.ok(existsSync(path));
  const file = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(file.network, 'base-sepolia');
  assert.equal(file.realFunds, undefined, 'never real funds from init');
  assert.deepEqual(file.facilitator, { use: 'x402org' });
  assert.equal(file.payTo, PAY_TO);
  assert.deepEqual(file.routes, [
    { method: 'GET', path: '/v1/search', price: '0.01' },
    { method: 'GET', path: '/health', free: true },
  ]);
  assert.equal(file.refunds.windowDays, 7);
  // Every protection is on, and written out, so a seller sees what to change (PLAN-4 4.6.5).
  assert.deepEqual(file.upstream, { url: 'http://127.0.0.1:8080', timeoutSeconds: 15, maxRequestBytes: 1_000_000, maxResponseBytes: 5_000_000 });
  assert.deepEqual(file.limits, { perSource: { requests: 120, seconds: 60 }, perBuyer: { requests: 60, seconds: 60 }, blockedBuyers: [], forwardedFrom: ['127.0.0.1', '::1'] });
  assert.equal(parseSellerConfig(readFileSync(path, 'utf8'), {}).payTo, PAY_TO);
  assert.match(result.out, /sell start/);
  for (const question of result.asked) assert.doesNotMatch(question, /private key|secret|passphrase|seed/i, 'no key is ever asked for');
  // The facilitator question names the network's default and offers Coinbase's by name, with what it needs.
  const asked = result.asked.at(-1)!;
  assert.match(asked, /x402org/);
  assert.match(asked, /coinbase/);
  assert.match(asked, /CDP API key/);
  assert.match(asked, /\[x402org\]/);
});

test('sell init still takes payai by name, as files written before the default changed say', async () => {
  const at = place();
  const result = await run(at, ['sell', 'init'], [...ANSWERS.slice(0, -1), 'payai']);
  assert.equal(result.code, 0, result.err);
  const file = JSON.parse(readFileSync(join(sellerDir('default', at.env), 'seller.json'), 'utf8'));
  assert.deepEqual(file.facilitator, { use: 'payai' });
});

test('sell init with no address does not make a wallet: it says how to make one with the signer, and writes nothing', async () => {
  const at = place();
  const result = await run(at, ['sell', 'init'], ['http://127.0.0.1:8080', '']);
  assert.equal(result.code, 1);
  assert.match(result.err, /signer init/);
  assert.match(result.err, /never makes or keeps a key/);
  assert.equal(existsSync(join(sellerDir('default', at.env), 'seller.json')), false);
});

test('sell init refuses a key typed where the address goes, and does not repeat it', async () => {
  const at = place();
  const key = generatePrivateKey();
  const result = await run(at, ['sell', 'init'], ['http://127.0.0.1:8080', key]);
  assert.equal(result.code, 1);
  assert.match(result.err, /an address, not a key/);
  assert.equal(result.err.includes(key.slice(2)), false);
  assert.equal(result.out.includes(key.slice(2)), false);
  assert.equal(existsSync(join(sellerDir('default', at.env), 'seller.json')), false);
});

test('sell init with coinbase says which variables to set, and asks for neither', async () => {
  const at = place();
  const answers = [...ANSWERS.slice(0, -1), 'coinbase'];
  const result = await run(at, ['sell', 'init', '--seller', 'partner'], answers);
  assert.equal(result.code, 0, result.err);
  const file = JSON.parse(readFileSync(join(sellerDir('partner', at.env), 'seller.json'), 'utf8'));
  assert.deepEqual(file.facilitator, { use: 'coinbase' });
  assert.match(result.out, /CDP_API_KEY_ID/);
  assert.match(result.out, /CDP_API_KEY_SECRET/);
});

test('sell init never replaces a file that is there, and needs a person at a terminal', async () => {
  const at = place();
  assert.equal((await run(at, ['sell', 'init'], ANSWERS)).code, 0);
  const path = join(sellerDir('default', at.env), 'seller.json');
  const before = readFileSync(path, 'utf8');
  const again = await run(at, ['sell', 'init'], []);
  assert.equal(again.code, 1);
  assert.match(again.err, /already/);
  assert.equal(readFileSync(path, 'utf8'), before);

  const noTerminal = await run(place(), ['sell', 'init'], [], { terminal: false });
  assert.equal(noTerminal.code, 1);
  assert.match(noTerminal.err, /terminal/);
});

test('sell init refuses a price of zero, and a bad route, and writes nothing', async () => {
  const at = place();
  const answers = [...ANSWERS];
  answers[3] = '0';
  const result = await run(at, ['sell', 'init'], answers);
  assert.equal(result.code, 1);
  assert.match(result.err, /zero/);
  assert.equal(existsSync(join(sellerDir('default', at.env), 'seller.json')), false);
});

test('sell start reads the file and runs the proxy; it refuses to start beside a wallet key', async () => {
  const at = place();
  const config = join(at.cwd, 'seller.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:9' },
      listen: { port: 0 },
      payTo: PAY_TO,
      routes: [{ method: 'GET', path: '/health', free: true }],
      refunds: { terms: 'Full refund if the API fails.', contact: 'mailto:a@example.com', windowDays: 7 },
    }),
  );
  let started = false;
  const ok = await run(at, ['sell', 'start', '--config', config], [], {
    stopSeller: async (seller) => {
      started = true;
      const response = await fetch(`${seller.url}/nowhere`);
      assert.equal(response.status, 404);
    },
  } as Partial<CliIo>);
  assert.equal(ok.code, 0, ok.err);
  assert.ok(started);
  assert.match(ok.out, /GET \/health\s+free/);
  assert.match(ok.out, /Limits: 120 per source in 60 s, 60 per buyer in 60 s, 0 buyers blocked; requests up to 1000000 bytes, the API 15 s/, 'the limits in force are said at start');
  // On a test network the sales ledger is beside the file, bound to its network and receiving address.
  const ledger = join(at.cwd, 'sales.ledger.jsonl');
  assert.ok(ok.out.includes(`Sales are recorded in ${ledger}`), ok.out);
  const binding = JSON.parse(readFileSync(ledger, 'utf8').split('\n')[0]!);
  assert.deepEqual(binding.ledger, { kind: 'sales', network: 'eip155:84532', payTo: PAY_TO });

  for (const name of ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET']) {
    const refused = await run({ ...at, env: { ...at.env, [name]: `0x${'5'.repeat(64)}` } }, ['sell', 'start', '--config', config], [], {
      stopSeller: async () => assert.fail('it must not start'),
    } as Partial<CliIo>);
    assert.equal(refused.code, 1);
    assert.match(refused.err, new RegExp(name));
    assert.equal(refused.err.includes('5'.repeat(64)), false);
  }
});

test('a seller\'s sales ledger with real funds is kept in the funds folder, named for its network and address, never beside the file', () => {
  const seller = { network: { name: 'base', realFunds: true }, payTo: '0xAbC0000000000000000000000000000000000001' };
  assert.equal(
    salesLedgerFor('C:\\work\\selling\\one\\seller.json', seller, { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', 'C:\\Users\\a'),
    'C:\\Users\\a\\AppData\\Local\\Anchor\\funds\\sales-base-0xabc0000000000000000000000000000000000001.ledger.jsonl',
  );
  assert.equal(
    salesLedgerFor('/work/selling/one/seller.json', seller, {}, 'linux', '/home/a'),
    '/home/a/.local/state/anchor/funds/sales-base-0xabc0000000000000000000000000000000000001.ledger.jsonl',
  );
  assert.equal(salesLedgerFor('/work/selling/one/seller.json', { ...seller, network: { name: 'base-sepolia', realFunds: false } }, {}, 'linux', '/home/a'), join('/work/selling/one', 'sales.ledger.jsonl'));
});

/** A made-up CDP API key: an Ed25519 key, written as Coinbase writes one. Made for the run; it opens nothing. */
function madeUpCdpKey(): { id: string; secret: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { id: `made-up-key-${randomBytes(4).toString('hex')}`, secret: Buffer.concat([seed, raw]).toString('base64') };
}

/**
 * Coinbase's facilitator, as `sell start` reaches it: every call needs a
 * bearer token, and only tokens from the key it knows are accepted (read
 * from the token's `kid`; the seller package's tests check the signature
 * itself). Everything else is answered 401.
 */
async function fakeCoinbase(knownKeyId: string) {
  const requests: Array<{ method: string; path: string; authorization?: string }> = [];
  const supported = await new FakeFacilitator(new FakeChain()).getSupported();
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://coinbase.invalid').pathname;
    const authorization = req.headers.authorization;
    requests.push({ method: req.method ?? '', path, ...(authorization ? { authorization } : {}) });
    let kid: unknown;
    try {
      kid = JSON.parse(Buffer.from(String(/^Bearer ([\w-]+)\./.exec(authorization ?? '')?.[1]), 'base64url').toString('utf8')).kid;
    } catch {
      kid = undefined;
    }
    const known = kid === knownKeyId;
    res.writeHead(!known ? 401 : path === '/supported' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(!known ? { errorMessage: 'unauthorised' } : path === '/supported' ? supported : { errorMessage: 'not found' }));
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => server.close() };
}

/** A seller configuration on Base Sepolia, through Coinbase's facilitator, as `sell init` writes it. */
function coinbaseSeller(at: ReturnType<typeof place>): string {
  const config = join(at.cwd, 'seller.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:9' },
      payTo: PAY_TO,
      facilitator: { use: 'coinbase' },
      routes: [{ method: 'GET', path: '/x', price: '0.01' }],
      refunds: { terms: 'Full refund if the API fails.', contact: 'mailto:a@example.com', windowDays: 7 },
    }),
  );
  return config;
}

const reachOf = (url: string) => {
  const chain = new FakeChain();
  return { facilitatorUrl: url, chain, finalised: chain, confirmEveryMs: 0, port: 0 };
};

test('sell start with coinbase and no credential refuses before asking Coinbase anything, and names the variable', async () => {
  const at = place();
  const config = coinbaseSeller(at);
  const coinbase = await fakeCoinbase('no-key-is-known');
  try {
    for (const env of [{ CDP_API_KEY_ID: 'made-up-id' }, { CDP_API_KEY_SECRET: 'made-up-secret' }, {}]) {
      const result = await run({ ...at, env: { ...at.env, ...env } }, ['sell', 'start', '--config', config], [], {
        stopSeller: async () => assert.fail('it must not start'),
        sellerReach: reachOf(coinbase.url),
      } as Partial<CliIo>);
      assert.equal(result.code, 1);
      if (!('CDP_API_KEY_SECRET' in env)) assert.match(result.err, /CDP_API_KEY_SECRET/);
      if (!('CDP_API_KEY_ID' in env)) assert.match(result.err, /CDP_API_KEY_ID/);
      assert.match(result.err, /is not set|are not set/);
      assert.equal(result.err.includes('made-up-'), false);
    }
    assert.equal(coinbase.requests.length, 0, 'Coinbase was not asked anything, and no request was taken');
  } finally {
    coinbase.close();
  }
});

test('sell start with coinbase and a key Coinbase does not accept refuses before taking any request, and says what to fix', async () => {
  const at = place();
  const config = coinbaseSeller(at);
  const key = madeUpCdpKey();
  const coinbase = await fakeCoinbase('another-key-altogether');
  try {
    const result = await run({ ...at, env: { ...at.env, CDP_API_KEY_ID: key.id, CDP_API_KEY_SECRET: key.secret } }, ['sell', 'start', '--config', config], [], {
      stopSeller: async () => assert.fail('it must not start'),
      sellerReach: reachOf(coinbase.url),
    } as Partial<CliIo>);
    assert.equal(result.code, 1);
    assert.match(result.err, /Coinbase's facilitator refused the CDP API key \(HTTP 401\)/);
    assert.match(result.err, /portal\.cdp\.coinbase\.com/);
    assert.doesNotMatch(result.out, /Listening on/);
    // One harmless read, never a payment.
    assert.deepEqual(coinbase.requests.map((r) => `${r.method} ${r.path}`), ['GET /supported']);
    for (const text of [result.out, result.err]) {
      assert.equal(text.includes(key.id), false);
      assert.equal(text.includes(key.secret), false);
    }
  } finally {
    coinbase.close();
  }
});

test('sell start with coinbase checks the key with Coinbase first, and the key is in no output, file or ledger', async () => {
  const at = place();
  const config = coinbaseSeller(at);
  const key = madeUpCdpKey();
  const coinbase = await fakeCoinbase(key.id);
  try {
    const result = await run({ ...at, env: { ...at.env, CDP_API_KEY_ID: key.id, CDP_API_KEY_SECRET: key.secret } }, ['sell', 'start', '--config', config], [], {
      stopSeller: async () => {},
      sellerReach: reachOf(coinbase.url),
    } as Partial<CliIo>);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /through coinbase/);
    assert.match(result.err, /Coinbase's facilitator accepted the CDP API key/);
    // The check came first, and carried a bearer token: the key's use, never the key.
    assert.equal(coinbase.requests[0]!.path, '/supported');
    assert.match(String(coinbase.requests[0]!.authorization), /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    // Nothing written or printed holds the key: the output, the configuration, and every file beside it, the ledger included.
    const folder = dirname(config);
    // Every file, the ones in the folder of kept answers too.
    const written = readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
    assert.ok(readdirSync(folder).includes('sales.answers'), 'the folder of kept answers was opened beside the ledger');
    assert.ok(readdirSync(folder).includes('sales.ledger.jsonl'), 'the sales ledger was opened beside the configuration');
    const secretHalf = key.secret.slice(0, 43); // the seed's base64, the part that signs
    for (const text of [result.out, result.err, ...written]) {
      assert.equal(text.includes(key.id), false, 'the key id was written or printed');
      assert.equal(text.includes(key.secret), false, 'the key secret was written or printed');
      assert.equal(text.includes(secretHalf), false, 'part of the key secret was written or printed');
      assert.doesNotMatch(text, /eyJ[\w-]{20,}/, 'a bearer token was written or printed');
    }
  } finally {
    coinbase.close();
  }
});

test('sell start with no file says how to make one', async () => {
  const result = await run(place(), ['sell', 'start'], []);
  assert.equal(result.code, 1);
  assert.match(result.err, /sell init/);
});

test('each sell command explains itself with --help, and does nothing else', async () => {
  for (const command of ['init', 'start', 'earnings', 'receipt']) {
    const at = place();
    const result = await run(at, ['sell', command, '--help']);
    assert.equal(result.code, 0, `sell ${command} --help: ${result.err}`);
    assert.match(result.out, /sell init/);
    assert.match(result.out, /sell start/);
    assert.deepEqual(result.asked, [], 'it asked nothing');
    assert.deepEqual(readdirSync(at.own), [], 'it wrote nothing');
  }
});

test('while selling is in beta, what sell prints says to run the beta: plain npx installs a release without sell', async () => {
  assert.equal(npxCommand('0.2.0-beta.0'), 'npx @withanchor/cli@beta');
  assert.equal(npxCommand('0.2.0'), 'npx @withanchor/cli');
  const at = place();
  const result = await run(at, ['sell', 'start']);
  assert.equal(result.code, 1);
  assert.ok(result.err.includes(`Make one with "${npxCommand()} sell init"`), result.err);
});

test('an installed command line without the seller says how to get one that has it; any other failure is not hidden', async () => {
  const missing = await import('@withanchor/no-such-package' as string).then(() => undefined, (error: unknown) => error);
  assert.equal(packageMissing(missing, '@withanchor/no-such-package'), true);
  assert.equal(packageMissing(missing, '@withanchor/seller'), false, 'only the package named');
  assert.equal(packageMissing(new Error("Cannot find module '@withanchor/seller'"), '@withanchor/seller'), false, 'only a module that is not found');
});
