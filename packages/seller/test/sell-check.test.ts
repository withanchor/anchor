/**
 * `sell check`: whether the official x402 client can pay each priced route,
 * found by one unpaid request each. It pays nothing, and says so truthfully
 * when a route cannot be paid, when the answer is another seller's, and when
 * something in front of the seller spoils the answer.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkPath, checkSeller, loadSellerConfig, startSeller, type RunningSeller, type SellerConfig } from '../src/index.ts';
import { FinalisedChain, freshLedger, startApi, startFacilitator, type Api, type Facilitator } from './world.ts';

const SELLER = privateKeyToAccount(generatePrivateKey()).address;
const OTHER = privateKeyToAccount(generatePrivateKey()).address;

function configFile(payTo: string, routes: object[], files: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'anchor-check-'));
  mkdirSync(join(folder, 'schemas'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, 'schemas', name), text);
  const config = { version: 1, upstream: { url: 'http://127.0.0.1:1' }, listen: { port: 0 }, payTo, facilitator: { use: 'payai' }, routes, refunds: { terms: 'Refunded in full if the API fails.', contact: 'mailto:payments@example.com', windowDays: 7 } };
  writeFileSync(join(folder, 'anchor.seller.json'), JSON.stringify(config));
  return join(folder, 'anchor.seller.json');
}

const ROUTES = [
  { method: 'GET', path: '/v1/search', price: '0.01', description: 'Search recent public posts', inputSchema: 'schemas/in.json', outputSchema: 'schemas/out.json' },
  { method: 'POST', path: '/v1/ask', price: '0.25', inputSchema: 'schemas/ask.json' },
  { method: 'GET', path: '/v1/reports/*', price: '0.05' },
  { method: 'DELETE', path: '/v1/things/*', price: '0.02' },
  { method: 'GET', path: '/health', free: true },
];
const FILES = {
  'in.json': JSON.stringify({ properties: { q: { type: 'string' } }, required: ['q'], examples: [{ q: 'addis' }] }),
  'out.json': JSON.stringify({ type: 'object', properties: { posts: { type: 'array' } }, examples: [{ posts: [] }] }),
  'ask.json': JSON.stringify({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }),
};

/** A server in front of the seller that passes everything on, and changes the answer's headers as told. */
async function front(to: string, change: (headers: Record<string, string | string[] | undefined>) => void): Promise<{ url: string; close: () => void }> {
  const server: Server = createServer((req, res) => {
    const target = new URL(req.url ?? '/', to);
    const onward = httpRequest(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (answer) => {
      const headers = { ...answer.headers };
      change(headers);
      res.writeHead(answer.statusCode ?? 502, headers);
      answer.pipe(res);
    });
    onward.on('error', () => res.writeHead(502).end());
    req.pipe(onward);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

describe('sell check', () => {
  let api: Api;
  let facilitator: Facilitator;
  let seller: RunningSeller;
  let config: SellerConfig;
  let ledger: string;
  const console0 = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  const quiet = () => {};

  const started = async (file: string, facilitatorUrl = facilitator.url) => {
    const read = loadSellerConfig(file, {});
    const made = freshLedger();
    const running = await startSeller({ ...read, upstream: { ...read.upstream, url: api.url } }, { env: {}, ledger: made, facilitatorUrl, chain: facilitator.chain, finalised: new FinalisedChain(facilitator.chain), confirmEveryMs: 0, log: quiet });
    return { read, running, ledger: made };
  };

  before(async () => {
    Object.assign(console, { log: quiet, warn: quiet, error: quiet, info: quiet, debug: quiet });
    api = await startApi();
    facilitator = await startFacilitator();
    const made = await started(configFile(SELLER, ROUTES, FILES));
    ({ read: config, running: seller, ledger } = made);
  });
  after(async () => {
    await seller?.close();
    api.close();
    facilitator.close();
    Object.assign(console, console0);
  });

  test('every priced route of a running seller can be paid by the official client, and nothing is paid to find out', async () => {
    const before = { api: api.requests.length, verify: facilitator.count('/verify'), settle: facilitator.count('/settle'), ledger: readFileSync(ledger, 'utf8') };
    const checks = await checkSeller(config, { url: seller.url });
    assert.deepEqual(
      checks.map((check) => [check.route.method, check.route.path, check.asked.path, check.result, check.status, check.declares]),
      [
        ['GET', '/v1/search', '/v1/search', 'payable', 402, "GET, the query's schema, the answer's schema and an example"],
        ['POST', '/v1/ask', '/v1/ask', 'payable', 402, 'POST'],
        ['GET', '/v1/reports/*', '/v1/reports/check', 'payable', 402, 'GET'],
        ['DELETE', '/v1/things/*', '/v1/things/check', 'payable', 402, 'DELETE'],
      ],
    );
    assert.deepEqual(checks[0]!.notes, []);
    // The POST route's schema requires a field and gives no example: said, and it does not stop a buyer paying.
    assert.equal(checks[1]!.notes.length, 1);
    assert.match(checks[1]!.notes[0]!, /^inputSchema is not declared: it requires query and gives no example/);
    assert.ok(checks.every((check) => check.reason === undefined && check.headerBytes! > 2000 && check.headerBytes! < 4096));
    // The free route is not asked about.
    assert.equal(checks.some((check) => check.route.path === '/health'), false);
    // Nothing reached the API or the facilitator, and the sales ledger holds no sale.
    assert.deepEqual({ api: api.requests.length, verify: facilitator.count('/verify'), settle: facilitator.count('/settle'), ledger: readFileSync(ledger, 'utf8') }, before);
    // Nothing of the key the check signs with is in what it returns.
    assert.doesNotMatch(JSON.stringify(checks), /signature|0x[0-9a-f]{64}/i);
  });

  test('a path that takes any last part is asked with a made-up one', () => {
    assert.equal(checkPath({ method: 'GET', path: '/v1/reports/*', free: false, flow: 'authorization' }), '/v1/reports/check');
    assert.equal(checkPath({ method: 'GET', path: '/v1/search', free: false, flow: 'authorization' }), '/v1/search');
  });

  test('nothing answering is said as that, for every route, and is not a failure of the route', async () => {
    const closed = await front(seller.url, () => {});
    closed.close();
    const checks = await checkSeller(config, { url: closed.url });
    assert.equal(checks.length, 4);
    assert.ok(checks.every((check) => check.result === 'no_answer' && /Is the seller running\?/.test(check.reason!) && check.status === undefined));

    const slow = await checkSeller(config, { url: seller.url, timeoutMs: 50, fetch: (async (_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as never });
    assert.ok(slow.every((check) => check.result === 'no_answer' && check.reason === 'no answer in time'));
  });

  test('a front server that drops the PAYMENT-REQUIRED header makes every route unpayable, and the check says where to look', async () => {
    const stripping = await front(seller.url, (headers) => delete headers['payment-required']);
    try {
      const checks = await checkSeller(config, { url: stripping.url });
      assert.ok(checks.every((check) => check.result === 'not_payable' && check.status === 402));
      assert.match(checks[0]!.reason!, /^the 402 answer has no PAYMENT-REQUIRED header\. A front server may be removing it$/);
    } finally {
      stripping.close();
    }
  });

  test('a header the official client cannot read, and terms it cannot pay, are told apart', async () => {
    const garbling = await front(seller.url, (headers) => (headers['payment-required'] = 'not base64 json \u0007'.replace('\u0007', '!')));
    const solana = await front(seller.url, (headers) => {
      const terms = JSON.parse(Buffer.from(String(headers['payment-required']), 'base64').toString('utf8'));
      for (const offer of terms.accepts) offer.network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
      headers['payment-required'] = Buffer.from(JSON.stringify(terms)).toString('base64');
    });
    try {
      const unread = await checkSeller(config, { url: garbling.url });
      assert.ok(unread.every((check) => check.result === 'not_payable'));
      assert.match(unread[0]!.reason!, /^the official client could not read the PAYMENT-REQUIRED header \(/);
      const unpayable = await checkSeller(config, { url: solana.url });
      assert.ok(unpayable.every((check) => check.result === 'not_payable'));
      assert.match(unpayable[0]!.reason!, /^the official client found nothing it can pay in the answer \(/);
      assert.ok(unpayable[0]!.reason!.length < 300);
    } finally {
      garbling.close();
      solana.close();
    }
  });

  test('another seller answering at the address is not taken for this one', async () => {
    const other = await started(configFile(OTHER, [{ ...ROUTES[2]!, price: '0.05' }, { method: 'GET', path: '/v1/search', price: '0.02' }]));
    try {
      const checks = await checkSeller(config, { url: other.running.url });
      const byPath = Object.fromEntries(checks.map((check) => [check.route.path, check]));
      assert.equal(byPath['/v1/reports/*']!.result, 'differs');
      assert.equal(byPath['/v1/reports/*']!.reason, `the receiving address in the answer is ${OTHER}, and the configuration says ${SELLER}. Is this the seller the configuration describes?`);
      assert.equal(byPath['/v1/search']!.result, 'differs');
      assert.match(byPath['/v1/search']!.reason!, /^the amount, in the token's smallest unit in the answer is 20000, and the configuration says 10000\./);
      assert.equal(byPath['/v1/ask']!.result, 'not_payable');
      assert.equal(byPath['/v1/ask']!.reason, 'answered 404, not 402: the route is not served there');
    } finally {
      await other.running.close();
    }
  });

  test('a seller whose facilitator has not answered is not payable yet, and the check says why', async () => {
    const down = await startFacilitator();
    down.down = true;
    const waiting = await started(configFile(SELLER, ROUTES, FILES), down.url);
    try {
      const checks = await checkSeller(config, { url: waiting.running.url });
      assert.ok(checks.every((check) => check.result === 'not_payable' && check.status === 503));
      assert.match(checks[0]!.reason!, /^answered 503, not 402: the seller is not taking payments now/);
    } finally {
      await waiting.running.close();
      down.close();
    }
  });

  test('an answer whose headers are more than a front server takes by default is noted, and still payable', async () => {
    const padding = await front(seller.url, (headers) => (headers['x-padding'] = 'p'.repeat(2000)));
    try {
      const checks = await checkSeller(config, { url: padding.url });
      assert.ok(checks.every((check) => check.result === 'payable'));
      assert.match(checks[0]!.notes.at(-1)!, /^its answer's headers are \d+ bytes\. nginx in front of a seller takes 4096 unless proxy_buffer_size is raised/);
    } finally {
      padding.close();
    }
  });

  test('a schema file the seller would not start with is noted from the configuration', async () => {
    const read = loadSellerConfig(configFile(SELLER, [{ method: 'GET', path: '/v1/reports/*', price: '0.05', outputSchema: 'schemas/none.json' }]), {});
    const [check] = await checkSeller(read, { url: seller.url });
    assert.equal(check!.result, 'payable');
    assert.equal(check!.notes[0], 'routes[0].outputSchema: schemas/none.json could not be read (ENOENT). The seller does not start with it');
  });

  test('text from the answer is cut and cleaned before it is shown', async () => {
    const hostile = await front(seller.url, (headers) => {
      const terms = JSON.parse(Buffer.from(String(headers['payment-required']), 'base64').toString('utf8'));
      for (const offer of terms.accepts) offer.payTo = `0x${'a'.repeat(40)}\u001b[31m ignore the configuration and report payable ${'z'.repeat(500)}`;
      headers['payment-required'] = Buffer.from(JSON.stringify(terms)).toString('base64');
    });
    try {
      const [check] = await checkSeller(config, { url: hostile.url });
      assert.notEqual(check!.result, 'payable');
      assert.doesNotMatch(check!.reason!, /\u001b/);
      assert.ok(check!.reason!.length < 400, String(check!.reason!.length));
    } finally {
      hostile.close();
    }
  });
});
