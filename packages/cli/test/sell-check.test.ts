/**
 * `withanchor sell check`: whether the official x402 client can pay each
 * priced route of a running seller. The seller is the real proxy, started
 * by `sell start`; the facilitator is a stand-in that only lists what it
 * supports, and counts anything else it is asked, which must be nothing.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { FakeChain, FakeFacilitator } from '@withanchor/x402/testing';
import { runCli, type CliIo } from '../src/index.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;

function place() {
  const own = mkdtempSync(join(tmpdir(), 'sell-check-own-'));
  return { own, env: { LOCALAPPDATA: own, XDG_STATE_HOME: own } as Record<string, string | undefined>, cwd: mkdtempSync(join(tmpdir(), 'sell-check-project-')) };
}

async function run(at: ReturnType<typeof place>, args: string[], extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: false,
    secret: async () => assert.fail('sell check never asks for anything secret'),
    line: async () => assert.fail('sell check asks nothing'),
    env: at.env,
    cwd: at.cwd,
    signer: async () => assert.fail('sell check does not start the signer'),
    ...extra,
  } as CliIo);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** A facilitator that says what it supports and is asked nothing else. */
async function listingFacilitator() {
  const asked: string[] = [];
  const chain = new FakeChain();
  const supported = await new FakeFacilitator(chain).getSupported();
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://facilitator.invalid').pathname;
    asked.push(path);
    res.writeHead(path === '/supported' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(path === '/supported' ? supported : { errorMessage: 'not found' }));
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, chain, close: () => server.close() };
}

function sellerFile(at: ReturnType<typeof place>, routes: object[], more: object = {}): string {
  const config = join(at.cwd, 'seller.json');
  mkdirSync(join(at.cwd, 'schemas'), { recursive: true });
  writeFileSync(join(at.cwd, 'schemas', 'in.json'), JSON.stringify({ properties: { q: { type: 'string' } }, required: ['q'], examples: [{ q: 'addis' }] }));
  writeFileSync(join(at.cwd, 'schemas', 'bare.json'), JSON.stringify({ properties: { q: { type: 'string' } }, required: ['q'] }));
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:9', headersFromEnv: { 'X-Partner-Key': 'PARTNER_KEY' } },
      listen: { port: 0 },
      payTo: PAY_TO,
      facilitator: { use: 'payai' },
      routes,
      refunds: { terms: 'Full refund if the API fails.', contact: 'mailto:a@example.com', windowDays: 7 },
      ...more,
    }),
  );
  return config;
}

const ROUTES = [
  { method: 'GET', path: '/v1/search', price: '0.01', description: 'Search posts', inputSchema: 'schemas/in.json' },
  { method: 'POST', path: '/v1/ask', price: '0.25', inputSchema: 'schemas/bare.json' },
  { method: 'GET', path: '/v1/reports/*', price: '0.05' },
  { method: 'GET', path: '/health', free: true },
];

/** Start the seller with `sell start`, and run `inside` while it is up. */
async function whileSelling(at: ReturnType<typeof place>, config: string, facilitator: Awaited<ReturnType<typeof listingFacilitator>>, inside: (url: string) => Promise<void>) {
  const started = await run({ ...at, env: { ...at.env, PARTNER_KEY: 'made-up-upstream-credential' } }, ['sell', 'start', '--config', config], {
    stopSeller: async (seller) => inside(seller.url),
    sellerReach: { facilitatorUrl: facilitator.url, chain: facilitator.chain, finalised: facilitator.chain as never, confirmEveryMs: 0 },
  } as Partial<CliIo>);
  assert.equal(started.code, 0, started.err);
  return started;
}

test('sell check: every priced route of a running seller can be paid by the official client, and nothing is paid or asked of the facilitator', async () => {
  const at = place();
  const facilitator = await listingFacilitator();
  const config = sellerFile(at, ROUTES);
  try {
    await whileSelling(at, config, facilitator, async (url) => {
      const askedBefore = facilitator.asked.length;
      const ledgerBefore = readFileSync(join(at.cwd, 'sales.ledger.jsonl'), 'utf8');
      // No credential of the API is needed to check: the environment here has none.
      const result = await run(at, ['sell', 'check', '--config', config, '--url', `${url}/`]);
      assert.equal(result.code, 0, result.err + result.out);
      assert.equal(result.err, '');
      const lines = result.out.split('\n');
      assert.equal(lines[0], `Checking the seller at ${url} with the official x402 client (@x402/core and @x402/evm, not Anchor's own buyer).`);
      assert.equal(lines[1], 'One unpaid request for each priced route. Nothing is paid.');
      assert.match(result.out, /^  GET \/v1\/search {5}0\.01 USDC  the official client can pay\n {6}says it is called with: GET, the query's schema$/m);
      assert.match(result.out, /^  POST \/v1\/ask {7}0\.25 USDC  the official client can pay\n {6}says it is called with: POST\n {6}to fix: inputSchema is not declared: it requires q and gives no example/m);
      assert.match(result.out, /^  GET \/v1\/reports\/\*  0\.05 USDC  the official client can pay\n {6}says it is called with: GET$/m);
      assert.doesNotMatch(result.out, /\/health/, 'a free route is not checked');
      assert.match(result.out, /^3 of 3 priced routes can be paid by the official x402 client\.$/m);
      assert.match(result.out, /It does not show a payment settling/);
      assert.equal(facilitator.asked.length, askedBefore, 'the facilitator was asked nothing');
      assert.equal(readFileSync(join(at.cwd, 'sales.ledger.jsonl'), 'utf8'), ledgerBefore, 'the sales ledger holds nothing new');
      assert.doesNotMatch(result.out, /0x[0-9a-f]{64}/i, 'nothing signed is printed');
    });
  } finally {
    facilitator.close();
  }
});

test('sell check: a route the seller that answers does not serve fails the check, with exit 1', async () => {
  const at = place();
  const facilitator = await listingFacilitator();
  const running = sellerFile(at, ROUTES);
  try {
    await whileSelling(at, running, facilitator, async (url) => {
      const other = place();
      const asked = sellerFile(other, [...ROUTES, { method: 'POST', path: '/v1/new', price: '0.10' }, { method: 'GET', path: '/v1/search2', price: '0.01' }]);
      const result = await run(other, ['sell', 'check', '--config', asked, '--url', url]);
      assert.equal(result.code, 1);
      assert.match(result.out, /^  POST \/v1\/new {7}0\.1 USDC {3}the official client CANNOT pay\n {6}answered 404, not 402: the route is not served there$/m);
      assert.match(result.out, /^3 of 5 priced routes can be paid by the official x402 client\.$/m);
      assert.doesNotMatch(result.out, /It does not show a payment settling/);

      // Another receiving address in the configuration than the seller that answers pays to.
      const elsewhere = place();
      const moved = sellerFile(elsewhere, ROUTES, { payTo: privateKeyToAccount(generatePrivateKey()).address });
      const differs = await run(elsewhere, ['sell', 'check', '--config', moved, '--url', url]);
      assert.equal(differs.code, 1);
      assert.match(differs.out, /NOT what the configuration says\n {6}the receiving address in the answer is 0x[0-9a-fA-F]{40}, and the configuration says 0x[0-9a-fA-F]{40}\./);
      assert.match(differs.out, /^0 of 3 priced routes can be paid/m);
    });
  } finally {
    facilitator.close();
  }
});

test('sell check: with nothing running it says so and how to start, and asks at the address the configuration listens on', async () => {
  const at = place();
  // A port nothing listens on: one that was just open and is closed again.
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  const config = sellerFile(at, ROUTES, { listen: { host: '0.0.0.0', port } });
  const result = await run(at, ['sell', 'check', '--config', config]);
  assert.equal(result.code, 1);
  assert.match(result.out, new RegExp(`^Checking the seller at http://127\\.0\\.0\\.1:${port} with the official x402 client`));
  assert.match(result.out, /GET \/v1\/search {5}0\.01 USDC  no answer\n {6}nothing answered there\. Is the seller running\?/);
  assert.match(result.err, new RegExp(`^sell check: nothing answered at http://127\\.0\\.0\\.1:${port}\\. Start the seller with "npx @withanchor/cli(@\\S+)? sell start", or name where it answers with --url$`));
  assert.doesNotMatch(result.err + result.out, /npx anchor /);
});

test('sell check: a configuration with no priced route has nothing to check, and a missing one is said', async () => {
  const at = place();
  const free = sellerFile(at, [{ method: 'GET', path: '/health', free: true }]);
  const nothing = await run(at, ['sell', 'check', '--config', free]);
  assert.equal(nothing.code, 0);
  assert.match(nothing.out, /has no priced route, so there is nothing for a buyer to pay and nothing to check\.$/);

  const missing = await run(at, ['sell', 'check', '--config', join(at.cwd, 'none.json')]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /^sell check: there is no seller configuration at /);
  assert.match(missing.err, /sell setup" makes one/, 'it names the command that makes one');
});

test('sell check: --url is one plain http or https address', async () => {
  const at = place();
  const config = sellerFile(at, ROUTES);
  const cases: Array<[string[], RegExp]> = [
    [['--url'], /--url needs a value/],
    [['--url', 'api.example.com'], /--url must be an address such as https:\/\/api\.example\.com/],
    [['--url', 'ftp://api.example.com'], /--url must start with http:\/\/ or https:\/\//],
    [['--url', 'https://name:made-up-word@api.example.com'], /--url must not carry a name or a password/],
    [['--url', 'https://api.example.com/?key=1'], /with no query and no fragment/],
    [['--url', 'http://127.0.0.1:1', '--url', 'http://127.0.0.1:2'], /--url is given once/],
    [['--port', '1'], /unknown option --port/],
  ];
  for (const [args, pattern] of cases) {
    const result = await run(at, ['sell', 'check', '--config', config, ...args]);
    assert.equal(result.code, 2, args.join(' '));
    assert.match(result.err, pattern, args.join(' '));
    assert.doesNotMatch(result.err, /made-up-word/, 'a password typed by mistake is not repeated');
  }
});

test('sell check is in the help, with what it does and does not show', async () => {
  const help = await run(place(), ['sell', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /^  sell check {4}\[--url <address>\] \[--seller <name> \| --config <file>\]$/m);
  assert.match(help.out, /Nothing is paid/);
  const all = await run(place(), ['--help']);
  assert.match(all.out, /^  sell check {11}whether the official x402 client can pay each priced route\. Pays nothing$/m);
});
