/**
 * What a priced route tells a buyer before it pays: how it is called (the
 * `bazaar` extension), and, in the body, what it costs and how to pay.
 *
 * The seller here is read from a configuration file, as `sell start` reads
 * it, because a route's schemas are files beside it. The buyer that pays is
 * the official x402 client, which copies a seller's extensions into its
 * payment: the declaration must not get in its way.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { validateDiscoveryExtension } from '@x402/extensions/bazaar';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { loadSellerConfig, MAX_SCHEMA_BYTES, SellerStartRefused, startSeller, type RunningSeller, type SellerConfig } from '../src/index.ts';
import { FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, type Api, type Facilitator } from './world.ts';

const SELLER = privateKeyToAccount(generatePrivateKey()).address;
const TERMS = 'Refunded in full if the API fails after payment.';

const SEARCH_IN = { properties: { q: { type: 'string', description: 'What to search for' }, limit: { type: 'integer' } }, required: ['q'], examples: [{ q: 'addis', limit: 3 }] };
const SEARCH_OUT = { type: 'object', properties: { posts: { type: 'array' } }, required: ['posts'], examples: [{ posts: [{ id: 1, text: 'hello' }] }] };
const ASK_IN = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], examples: [{ query: 'weather in Addis' }] };
/** As large as a schema file may be, to the byte. */
const LARGEST = (() => {
  const empty = JSON.stringify({ properties: { q: { type: 'string', description: '' } } });
  return JSON.stringify({ properties: { q: { type: 'string', description: 'd'.repeat(MAX_SCHEMA_BYTES - empty.length) } } });
})();

/** The same size, with an example as large as the schema leaves room for. */
const LARGEST_OUT = (() => {
  const with0 = (description: string, example: string) => JSON.stringify({ type: 'object', properties: { text: { type: 'string', description } }, examples: [{ text: example }] });
  const room = MAX_SCHEMA_BYTES - with0('', '').length;
  return with0('d'.repeat(Math.floor(room / 2)), 'e'.repeat(room - Math.floor(room / 2)));
})();

/** A seller's folder: its configuration and its schema files. */
function folderWith(routes: object[], files: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), 'anchor-declares-'));
  mkdirSync(join(folder, 'schemas'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, 'schemas', name), text);
  const config = { version: 1, upstream: { url: 'http://127.0.0.1:1' }, listen: { port: 0 }, payTo: SELLER, facilitator: { use: 'payai' }, routes, refunds: { terms: TERMS, contact: 'mailto:payments@example.com', windowDays: 7 } };
  writeFileSync(join(folder, 'anchor.seller.json'), JSON.stringify(config));
  return join(folder, 'anchor.seller.json');
}

describe('what a priced route declares', () => {
  let api: Api;
  let facilitator: Facilitator;
  let seller: RunningSeller;
  const lines: string[] = [];
  const console0 = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  const quiet = (...args: unknown[]) => void lines.push(args.map(String).join(' '));

  const start = (file: string, log: (line: string) => void = quiet) => {
    const read = loadSellerConfig(file, {});
    const config: SellerConfig = { ...read, upstream: { ...read.upstream, url: api.url } };
    return startSeller(config, { env: {}, ledger: freshLedger(), facilitatorUrl: facilitator.url, chain: facilitator.chain, finalised: new FinalisedChain(facilitator.chain), confirmEveryMs: 0, log });
  };
  const unpaid = async (path: string, method = 'GET', from = seller) => {
    const response = await fetch(from.url + path, { method });
    assert.equal(response.status, 402);
    const header = response.headers.get('payment-required')!;
    return { response, header, required: decodePaymentRequiredHeader(header), body: await response.json() };
  };

  before(async () => {
    Object.assign(console, { log: quiet, warn: quiet, error: quiet, info: quiet, debug: quiet });
    api = await startApi();
    facilitator = await startFacilitator();
    seller = await start(
      folderWith(
        [
          { method: 'GET', path: '/v1/search', price: '0.01', description: 'Search recent public posts', mimeType: 'application/json', inputSchema: 'schemas/search-in.json', outputSchema: 'schemas/search-out.json' },
          { method: 'POST', path: '/v1/ask', price: '0.25', inputSchema: 'schemas/ask-in.json' },
          { method: 'GET', path: '/v1/reports/*', price: '0.05' },
          { method: 'DELETE', path: '/v1/things/*', price: '0.02' },
          { method: 'GET', path: '/v1/large', price: '0.01', inputSchema: 'schemas/largest.json', outputSchema: 'schemas/largest-out.json' },
          { method: 'GET', path: '/health', free: true },
        ],
        {
          'search-in.json': JSON.stringify(SEARCH_IN, null, 2),
          'search-out.json': JSON.stringify(SEARCH_OUT),
          'ask-in.json': JSON.stringify(ASK_IN),
          'largest.json': LARGEST,
          'largest-out.json': LARGEST_OUT,
        },
      ),
    );
  });
  after(async () => {
    await seller?.close();
    api.close();
    facilitator.close();
    Object.assign(console, console0);
  });

  test('starting prints nothing about wildcards: the official package\'s warning is about a pattern no seller wrote', async () => {
    // The proxy hands the package one route that takes any path, and the package warns about that for a route that declares bazaar.
    assert.deepEqual(lines.filter((line) => /wildcard/i.test(line)), []);
    // Only that line is dropped. Anything else the packages print still comes through.
    console.warn('[x402] something else worth reading');
    assert.equal(lines.at(-1), '[x402] something else worth reading');
  });

  test('a GET route declares its method, its query and its answer, in the official form, beside Anchor\'s own extensions', async () => {
    const { required } = await unpaid('/v1/search?q=addis');
    const extensions = required.extensions as Record<string, any>;
    assert.deepEqual(validateDiscoveryExtension(extensions.bazaar), { valid: true });
    assert.deepEqual(extensions.bazaar.info, {
      input: { type: 'http', method: 'GET', queryParams: { q: 'addis', limit: 3 } },
      output: { type: 'json', example: { posts: [{ id: 1, text: 'hello' }] } },
    });
    assert.equal(extensions.bazaar.schema.properties.input.properties.queryParams.properties.q.description, 'What to search for');
    assert.deepEqual(extensions.bazaar.schema.properties.input.properties.queryParams.required, ['q']);
    assert.deepEqual(extensions.bazaar.schema.properties.output.properties.example.required, ['posts']);
    assert.equal(extensions.anchor.info.refunds.terms, TERMS, 'the anchor extension is still there');
    assert.ok(extensions['payment-identifier'], 'and so is the payment identifier');
  });

  test('a POST route declares POST and its JSON body, and a route with no schema declares its method', async () => {
    const ask = (await unpaid('/v1/ask', 'POST')).required.extensions as Record<string, any>;
    assert.deepEqual(validateDiscoveryExtension(ask.bazaar), { valid: true });
    assert.deepEqual(ask.bazaar.info, { input: { type: 'http', method: 'POST', bodyType: 'json', body: { query: 'weather in Addis' } } });
    assert.deepEqual(ask.bazaar.schema.properties.input.properties.body.required, ['query']);

    const report = (await unpaid('/v1/reports/2026-12-24')).required.extensions as Record<string, any>;
    assert.deepEqual(validateDiscoveryExtension(report.bazaar), { valid: true });
    assert.deepEqual(report.bazaar.info, { input: { type: 'http', method: 'GET', queryParams: {} } });

    const thing = (await unpaid('/v1/things/7', 'DELETE')).required.extensions as Record<string, any>;
    assert.deepEqual(thing.bazaar.info, { input: { type: 'http', method: 'DELETE', queryParams: {} } });
  });

  test('the 402 answer still fits in a header a client accepts, with schemas as large as they may be', async () => {
    const { header, required } = await unpaid('/v1/large');
    assert.deepEqual(validateDiscoveryExtension((required.extensions as any).bazaar), { valid: true });
    assert.ok(header.length < 6144, `${header.length} bytes`);
    // The official client sends the declaration back inside its payment: one request header, which nginx takes up to 8 KB of by default.
    const client = new x402HTTPClient(registerExactEvmScheme(new x402Client(), { signer: privateKeyToAccount(generatePrivateKey()) }));
    const payment = client.encodePaymentSignatureHeader(await client.createPaymentPayload(required as never));
    const [sent] = Object.values(payment);
    assert.ok(sent!.length < 8192, `${sent!.length} bytes`);
    const response = await fetch(`${seller.url}/v1/large`, { headers: payment });
    assert.equal(response.status, 200, 'and the proxy takes it');
  });

  test('the body of a 402 answer says what the route costs and how to pay, in plain words', async () => {
    const { body } = await unpaid('/v1/search?q=addis');
    assert.deepEqual(Object.keys(body), ['error', 'price', 'network', 'payTo', 'request', 'description', 'refunds', 'howToPay']);
    assert.equal(body.error, 'payment required');
    assert.equal(body.price, '0.01 USDC');
    assert.equal(body.network, `${NETWORK.name} (${NETWORK.id}), a test network`);
    assert.equal(body.payTo, SELLER);
    assert.equal(body.request, 'GET /v1/search');
    assert.equal(body.description, 'Search recent public posts');
    assert.match(body.refunds, new RegExp(TERMS));
    assert.match(body.howToPay, /x402, version 2/);
    assert.match(body.howToPay, /PAYMENT-REQUIRED header/);
    assert.match(body.howToPay, /PAYMENT-SIGNATURE header/);
    assert.match(body.howToPay, /npx @withanchor\/cli fetch /);
    assert.doesNotMatch(body.howToPay, /npx anchor /);
    // Nothing a version 1 client would take for the terms themselves: those are in the header only.
    assert.equal('accepts' in body, false);
    assert.equal('x402Version' in body, false);

    const ask = (await unpaid('/v1/ask', 'POST')).body;
    assert.equal(ask.price, '0.25 USDC');
    assert.equal(ask.request, 'POST /v1/ask');
    assert.equal('description' in ask, false);
    assert.match(ask.howToPay, /--data /, 'a POST is paid for with its body');

    const thing = (await unpaid('/v1/things/7', 'DELETE')).body;
    assert.equal(thing.request, 'DELETE /v1/things/*');
    assert.doesNotMatch(thing.howToPay, /withanchor/, 'Anchor\'s own command line sends GET and POST only, so it is not named here');
  });

  test('a payment that is refused is answered with the reason and the same plain words', async () => {
    const client = new x402HTTPClient(registerExactEvmScheme(new x402Client(), { signer: privateKeyToAccount(generatePrivateKey()) }));
    const first = await fetch(`${seller.url}/v1/reports/daily`);
    const required = client.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json());
    const headers = client.encodePaymentSignatureHeader(await client.createPaymentPayload(required));
    facilitator.facilitator.mode = 'refuse';
    try {
      const response = await fetch(`${seller.url}/v1/reports/daily`, { headers });
      assert.equal(response.status, 402);
      const body = await response.json();
      assert.match(body.error, /insufficient_funds/);
      assert.equal(body.price, '0.05 USDC');
      assert.equal(body.request, 'GET /v1/reports/*');
      assert.match(body.howToPay, /PAYMENT-SIGNATURE/);
    } finally {
      facilitator.facilitator.mode = 'ok';
    }
  });

  test('the official x402 client pays a GET and a POST route that declare their schemas, and the facilitator is sent the declaration', async () => {
    const client = new x402HTTPClient(registerExactEvmScheme(new x402Client(), { signer: privateKeyToAccount(generatePrivateKey()) }));
    for (const [path, init] of [
      ['/v1/search?q=addis', {}],
      ['/v1/ask', { method: 'POST', body: JSON.stringify({ query: 'weather in Addis' }), headers: { 'content-type': 'application/json' } }],
    ] as Array<[string, RequestInit]>) {
      const first = await fetch(seller.url + path, init);
      assert.equal(first.status, 402, path);
      const required = client.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json());
      const payment = await client.createPaymentPayload(required);
      assert.equal((payment.extensions as any)?.bazaar?.info?.input?.method, init.method ?? 'GET', 'the official client copies the declaration into its payment');
      const before = api.requests.length;
      const response = await fetch(seller.url + path, { ...init, headers: { ...(init.headers as Record<string, string>), ...client.encodePaymentSignatureHeader(payment) } });
      assert.equal(response.status, 200, path);
      assert.equal(client.getPaymentSettleResponse((name) => response.headers.get(name)).success, true);
      assert.equal(api.requests.length, before + 1, 'the API was called once');
      assert.equal(api.requests.at(-1)!.method, init.method ?? 'GET');
      const settle = facilitator.requests.filter((request) => request.path === '/settle').at(-1)!;
      assert.equal(settle.body.paymentPayload.extensions.bazaar.info.input.method, init.method ?? 'GET');
    }
  });

  test('a schema that is not declared is said once at start, and the route still asks for payment', async () => {
    const said: string[] = [];
    const other = await start(
      folderWith(
        [{ method: 'GET', path: '/v1/search', price: '0.01', inputSchema: 'schemas/in.json', outputSchema: 'schemas/out.json' }],
        { 'in.json': JSON.stringify({ properties: { q: { type: 'string' } }, required: ['q'] }), 'out.json': JSON.stringify({ type: 'object' }) },
      ),
      (line) => said.push(line),
    );
    try {
      const { required } = await unpaid('/v1/search', 'GET', other);
      assert.deepEqual((required.extensions as any).bazaar.info, { input: { type: 'http', method: 'GET', queryParams: {} } });
      assert.deepEqual(validateDiscoveryExtension((required.extensions as any).bazaar), { valid: true });
      const about = said.filter((line) => /is not declared/.test(line));
      assert.equal(about.length, 2);
      assert.match(about[0]!, /^anchor seller: GET \/v1\/search: inputSchema is not declared: it requires q and gives no example/);
      assert.match(about[1]!, /^anchor seller: GET \/v1\/search: outputSchema is not declared: it gives no example/);
    } finally {
      await other.close();
    }
  });

  test('a schema file that cannot be used stops the start, before anything is opened, and says which', async () => {
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{}, /^routes\[0\]\.inputSchema: schemas\/in\.json could not be read \(ENOENT\)$/],
      [{ 'in.json': 'Search by keyword' }, /^routes\[0\]\.inputSchema: schemas\/in\.json is not JSON$/],
      [{ 'in.json': JSON.stringify({ description: 'x'.repeat(MAX_SCHEMA_BYTES) }) }, /a schema is at most 1024/],
    ];
    for (const [files, pattern] of cases) {
      const file = folderWith([{ method: 'GET', path: '/v1/search', price: '0.01', inputSchema: 'schemas/in.json' }], files);
      await assert.rejects(start(file), (error: Error) => error instanceof SellerStartRefused && pattern.test(error.message), String(pattern));
    }
    // A free route's schema is never read: nothing is declared for it.
    const free = await start(folderWith([{ method: 'GET', path: '/v1/search', price: '0.01' }, { method: 'GET', path: '/health', free: true, inputSchema: 'schemas/none.json' }]));
    await free.close();
  });
});
