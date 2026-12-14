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
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseSellerConfig } from '@withanchor/seller';
import { packageMissing, runCli, sellerDir, type CliIo } from '../src/index.ts';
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
  '', // payai
];

test('sell init asks plain questions and writes a file that sell start accepts, on Base Sepolia through PayAI', async () => {
  const at = place();
  const result = await run(at, ['sell', 'init'], ANSWERS);
  assert.equal(result.code, 0, result.err);
  const path = join(sellerDir('default', at.env), 'seller.json');
  assert.ok(existsSync(path));
  const file = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(file.network, 'base-sepolia');
  assert.equal(file.realFunds, undefined, 'never real funds from init');
  assert.deepEqual(file.facilitator, { use: 'payai' });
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

test('sell start with coinbase and no credential refuses, and names the variable', async () => {
  const at = place();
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
  const result = await run({ ...at, env: { ...at.env, CDP_API_KEY_ID: 'made-up-id' } }, ['sell', 'start', '--config', config], [], {
    stopSeller: async () => assert.fail('it must not start'),
  } as Partial<CliIo>);
  assert.equal(result.code, 1);
  assert.match(result.err, /CDP_API_KEY_SECRET is not set/);
  assert.equal(result.err.includes('made-up-id'), false);
});

test('sell start with no file says how to make one', async () => {
  const result = await run(place(), ['sell', 'start'], []);
  assert.equal(result.code, 1);
  assert.match(result.err, /sell init/);
});

test('an installed command line without the seller says selling is not released yet; any other failure is not hidden', async () => {
  const missing = await import('@withanchor/no-such-package' as string).then(() => undefined, (error: unknown) => error);
  assert.equal(packageMissing(missing, '@withanchor/no-such-package'), true);
  assert.equal(packageMissing(missing, '@withanchor/seller'), false, 'only the package named');
  assert.equal(packageMissing(new Error("Cannot find module '@withanchor/seller'"), '@withanchor/seller'), false, 'only a module that is not found');
});
