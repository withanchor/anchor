/**
 * The seller's configuration file (docs/seller.md, section 3): every check
 * the loader makes before a proxy may start. Each refusal is a message that
 * is safe to print: it names fields and variables, and never quotes a value
 * that could be a credential.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadSellerConfig, parseSellerConfig, SellerConfigError, routeFor, type SellerConfig } from '../src/index.ts';

const PAY_TO = '0x1111111111111111111111111111111111111111';
const CHECKSUMMED = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

/** A valid file, as `sell init` would write it. Each test changes one thing. */
function file(): any {
  return {
    version: 1,
    upstream: { url: 'http://127.0.0.1:8080' },
    payTo: PAY_TO,
    routes: [
      { method: 'GET', path: '/v1/posts/search', price: '0.01', description: 'Search recent public posts' },
      { method: 'GET', path: '/v1/reports/*', price: '0.05' },
      { method: 'GET', path: '/health', free: true },
    ],
    refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
  };
}

const parse = (value: unknown, env: Record<string, string | undefined> = {}): SellerConfig => parseSellerConfig(JSON.stringify(value), env);
/** Expect a refusal whose message matches. */
function refused(value: unknown, message: RegExp, env: Record<string, string | undefined> = {}) {
  assert.throws(() => parse(value, env), (error: unknown) => {
    assert.ok(error instanceof SellerConfigError, `a SellerConfigError, got ${String(error)}`);
    assert.match((error as Error).message, message);
    return true;
  });
}
const change = (edit: (f: any) => void) => {
  const f = file();
  edit(f);
  return f;
};

test('a minimal file gets the defaults the design names', () => {
  const config = parse(file());
  assert.equal(config.network.name, 'base-sepolia');
  assert.equal(config.token, 'USDC');
  assert.equal(config.facilitator.use, 'x402org', 'Base Sepolia\'s default');
  assert.equal(config.facilitator.url, 'https://x402.org/facilitator');
  assert.equal(config.delivery, 'included');
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 4021 });
  assert.deepEqual(
    { timeout: config.upstream.timeoutSeconds, request: config.upstream.maxRequestBytes, response: config.upstream.maxResponseBytes },
    { timeout: 15, request: 1_000_000, response: 5_000_000 },
  );
  assert.equal(config.minimumValiditySeconds, 50, '15 for the API, 20 to settle, 10 for the receipt read and 5 to spare');
  const [search, reports, health] = config.routes;
  assert.deepEqual([search.method, search.path, search.amount, search.flow, search.free], ['GET', '/v1/posts/search', '10000', 'authorization', false]);
  assert.equal(reports.amount, '50000');
  assert.equal(health.free, true);
  assert.equal(health.amount, undefined);
  assert.equal(config.payTo, PAY_TO);
});

test('the price is decimal text, converted once to whole units; never a float, never zero', () => {
  assert.equal(parse(change((f) => (f.routes[0].price = '1.5'))).routes[0].amount, '1500000');
  refused(change((f) => (f.routes[0].price = 0.01)), /routes\[0\]\.price.*text/);
  refused(change((f) => (f.routes[0].price = '0')), /routes\[0\]\.price.*zero.*"free": true/);
  refused(change((f) => (f.routes[0].price = '0.000000')), /zero/);
  refused(change((f) => (f.routes[0].price = '0.0000001')), /routes\[0\]\.price/);
  refused(change((f) => (f.routes[0].price = '-1')), /routes\[0\]\.price/);
  refused(change((f) => (f.routes[0].price = '1e3')), /routes\[0\]\.price/);
  refused(change((f) => delete f.routes[0].price), /routes\[0\].*price.*free/);
  refused(change((f) => (f.routes[2].price = '0.01')), /routes\[2\].*free.*price/);
});

test('routes: exact paths, and * only for whole trailing segments; two routes that could meet one request are refused', () => {
  const config = parse(file());
  assert.equal(routeFor(config, 'GET', '/v1/posts/search')?.path, '/v1/posts/search');
  assert.equal(routeFor(config, 'GET', '/v1/reports/2026-12-14')?.path, '/v1/reports/*');
  assert.equal(routeFor(config, 'GET', '/v1/reports/a/b')?.path, '/v1/reports/*');
  assert.equal(routeFor(config, 'GET', '/v1/reports/'), undefined, 'the * is one segment or more');
  assert.equal(routeFor(config, 'GET', '/v1/reports'), undefined);
  assert.equal(routeFor(config, 'GET', '/v1/posts/search/more'), undefined, 'an exact path is exact');
  assert.equal(routeFor(config, 'POST', '/v1/posts/search'), undefined, 'the method is part of the route');
  assert.equal(routeFor(config, 'GET', '/V1/POSTS/SEARCH'), undefined, 'paths are matched as written');
  assert.equal(routeFor(config, 'GET', '/admin'), undefined);

  refused(change((f) => (f.routes[0].path = '/v1/:id')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].path = '/v1/*/x')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].path = '/v1/x*')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].path = 'v1/x')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].path = '/v1/../admin')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].path = '/v1//x')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].path = '/v1/x?y=1')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].path = '/v1/%2e%2e')), /routes\[0\]\.path/);
  refused(change((f) => (f.routes[0].method = 'get')), /routes\[0\]\.method/);
  refused(change((f) => (f.routes[0].method = 'CONNECT')), /routes\[0\]\.method/);
  refused(change((f) => f.routes.push({ method: 'GET', path: '/v1/posts/search', price: '0.02' })), /routes\[0\].*routes\[3\].*same request/);
  refused(change((f) => f.routes.push({ method: 'GET', path: '/v1/reports/daily', free: true })), /routes\[1\].*routes\[3\].*same request/);
  refused(change((f) => f.routes.push({ method: 'GET', path: '/v1/*', price: '1' })), /same request/);
  refused(change((f) => f.routes.push({ method: 'GET', path: '/*', price: '1' })), /same request/);
  // The same path under another method is another route.
  assert.equal(parse(change((f) => f.routes.push({ method: 'POST', path: '/v1/posts/search', price: '0.02' }))).routes.length, 4);
  refused(change((f) => (f.routes = [])), /routes/);
});

test('the order of work is per route: authorization by default, upfront when asked, nothing else', () => {
  assert.equal(parse(change((f) => (f.routes[0].flow = 'upfront'))).routes[0].flow, 'upfront');
  refused(change((f) => (f.routes[0].flow = 'escrow')), /routes\[0\]\.flow/);
  refused(change((f) => (f.routes[2].flow = 'upfront')), /routes\[2\]\.flow.*free/);
});

test('delivery: included by default, facilitator by choice; finalised is not built yet', () => {
  assert.equal(parse(change((f) => (f.delivery = 'facilitator'))).delivery, 'facilitator');
  refused(change((f) => (f.delivery = 'finalised')), /delivery "finalised".*not built yet.*later step/);
  assert.throws(() => parse(change((f) => (f.delivery = 'finalised'))), (error: Error) => !/4\.7/.test(error.message), 'it no longer names a step it does not arrive with');
  refused(change((f) => (f.delivery = 'never')), /delivery/);
});

test('the receiving address is an address, with its checksum checked; it is never a key', () => {
  assert.equal(parse(change((f) => (f.payTo = CHECKSUMMED))).payTo, CHECKSUMMED);
  assert.equal(parse(change((f) => (f.payTo = CHECKSUMMED.toLowerCase()))).payTo, CHECKSUMMED, 'kept with its checksum');
  refused(change((f) => (f.payTo = CHECKSUMMED.replace('a', 'A'))), /payTo.*checksum/);
  refused(change((f) => (f.payTo = '0x1234')), /payTo/);
  refused(change((f) => (f.payTo = '0x0000000000000000000000000000000000000000')), /payTo/);
  refused(change((f) => delete f.payTo), /payTo/);
});

test('the network: from the fixed list, Base Sepolia by default; real funds need "realFunds": true and a proven network', () => {
  refused(change((f) => (f.network = 'base-goerli')), /network/);
  refused(change((f) => (f.network = 'base-mainnet')), /base-mainnet.*real funds.*"realFunds": true/);
  const real = parse(change((f) => Object.assign(f, { network: 'base-mainnet', realFunds: true })));
  assert.equal(real.network.name, 'base-mainnet');
  assert.equal(real.realFunds, true);
  refused(change((f) => Object.assign(f, { network: 'arbitrum-one', realFunds: true })), /arbitrum-one.*untested/);
  refused(change((f) => Object.assign(f, { network: 'arbitrum-one', realFunds: true })), /arbitrum-one/, { ALLOW_UNTESTED_NETWORKS: '1' });
  refused(change((f) => (f.realFunds = true)), /realFunds.*base-sepolia/);
  refused(change((f) => (f.token = 'USDT')), /token.*USDC/);
});

test('the facilitator by default is the network\'s: x402.org on Base Sepolia, PayAI on Base', () => {
  const real = (f: any) => Object.assign(f, { network: 'base-mainnet', realFunds: true });
  assert.deepEqual(parse(file()).facilitator, { use: 'x402org', url: 'https://x402.org/facilitator' });
  assert.deepEqual(parse(change((f) => (f.facilitator = {}))).facilitator, { use: 'x402org', url: 'https://x402.org/facilitator' });
  assert.deepEqual(parse(change(real)).facilitator, { use: 'payai', url: 'https://facilitator.payai.network' });
  assert.deepEqual(parse(change((f) => (real(f).facilitator = {}))).facilitator, { use: 'payai', url: 'https://facilitator.payai.network' });
  // Chosen by name, on either network.
  assert.deepEqual(parse(change((f) => (f.facilitator = { use: 'x402org' }))).facilitator, { use: 'x402org', url: 'https://x402.org/facilitator' });
  const env = { CDP_API_KEY_ID: 'made-up-id', CDP_API_KEY_SECRET: 'made-up-secret' };
  assert.equal(parse(change((f) => (real(f).facilitator = { use: 'coinbase' })), env).facilitator.use, 'coinbase');
  // x402.org's facilitator is for test networks only: on a network with real funds it is refused, and the file says what to use.
  refused(change((f) => (real(f).facilitator = { use: 'x402org' })), /x402org.*test networks only.*payai.*coinbase/);
});

test('a file written before the default changed, which says payai, keeps PayAI on either network', () => {
  const sepolia = parse(change((f) => (f.facilitator = { use: 'payai' })));
  assert.deepEqual(sepolia.facilitator, { use: 'payai', url: 'https://facilitator.payai.network' });
  const base = parse(change((f) => Object.assign(f, { network: 'base-mainnet', realFunds: true, facilitator: { use: 'payai' } })));
  assert.deepEqual(base.facilitator, { use: 'payai', url: 'https://facilitator.payai.network' });
});

test('the facilitator: coinbase by name, any other only by url and marked so', () => {
  const env = { CDP_API_KEY_ID: 'made-up-id', CDP_API_KEY_SECRET: 'made-up-secret' };
  const coinbase = parse(change((f) => (f.facilitator = { use: 'coinbase' })), env);
  assert.deepEqual(coinbase.facilitator, { use: 'coinbase', url: 'https://api.cdp.coinbase.com/platform/v2/x402' });
  assert.equal(JSON.stringify(coinbase).includes('made-up'), false, 'the credential is not in the configuration');
  const other = parse(change((f) => (f.facilitator = { url: 'https://facilitator.example.com/x402/' })));
  assert.deepEqual(other.facilitator, { use: 'other', url: 'https://facilitator.example.com/x402' });
  refused(change((f) => (f.facilitator = { use: 'dexter' })), /facilitator\.use.*x402org.*payai.*coinbase/);
  refused(change((f) => (f.facilitator = { use: 'payai', url: 'https://x.example.com' })), /facilitator.*not both/);
  refused(change((f) => (f.facilitator = { url: 'http://facilitator.example.com' })), /facilitator\.url.*https/);
});

test('coinbase with no credential refuses, and names each missing variable and no value', () => {
  const f = change((f) => (f.facilitator = { use: 'coinbase' }));
  refused(f, /CDP_API_KEY_ID.*CDP_API_KEY_SECRET/);
  refused(f, /and CDP_API_KEY_SECRET is not set/, { CDP_API_KEY_ID: 'made-up-id' });
  refused(f, /and CDP_API_KEY_ID is not set/, { CDP_API_KEY_SECRET: 'made-up-secret' });
  refused(f, /CDP_API_KEY_ID/, { CDP_API_KEY_ID: '', CDP_API_KEY_SECRET: 'made-up-secret' });
  try {
    parse(f, { CDP_API_KEY_ID: 'made-up-id' });
  } catch (error) {
    assert.equal(String((error as Error).message).includes('made-up-id'), false);
  }
});

test('a field named like a credential is refused anywhere in the file, and so is a value that looks like a key', () => {
  refused(change((f) => (f.facilitator = { use: 'coinbase', apiKey: 'x' })), /facilitator\.apiKey.*credential.*environment/, { CDP_API_KEY_ID: 'a', CDP_API_KEY_SECRET: 'b' });
  refused(change((f) => (f.upstream.secret = 'x')), /upstream\.secret.*credential/);
  refused(change((f) => (f.upstream.password = 'x')), /upstream\.password.*credential/);
  refused(change((f) => (f.listing = { name: 'x', accessToken: 'x' })), /listing\.accessToken.*credential/);
  refused(change((f) => (f.privateKey = 'x')), /privateKey.*credential/);
  refused(change((f) => (f.routes[0].authorization = 'Bearer x')), /routes\[0\]\.authorization.*credential/);
  // A value that looks like a private key, wherever it is, is refused without being quoted.
  const key = `0x${'ab'.repeat(32)}`;
  for (const edit of [(f: any) => (f.routes[0].description = key), (f: any) => (f.listing = { name: key }), (f: any) => (f.refunds.terms = `-----BEGIN EC PRIVATE KEY-----`)]) {
    assert.throws(() => parse(change(edit)), (error: unknown) => {
      assert.match((error as Error).message, /looks like a key/);
      assert.equal((error as Error).message.includes(key), false);
      return true;
    });
  }
  // The token label is the one field of that name that is allowed.
  assert.equal(parse(change((f) => (f.token = 'USDC'))).token, 'USDC');
});

test('unknown fields are refused by name, so a mistyped setting does not pass silently', () => {
  refused(change((f) => (f.delivry = 'included')), /unknown field "delivry"/);
  refused(change((f) => (f.upstream.timeout = 15)), /unknown field "upstream\.timeout"/);
  refused(change((f) => (f.routes[0].prize = '1')), /unknown field "routes\[0\]\.prize"/);
  refused(change((f) => (f.version = 2)), /version/);
  assert.throws(() => parseSellerConfig('{ not json', {}), (error: unknown) => error instanceof SellerConfigError && /JSON/.test((error as Error).message));
  assert.throws(() => parseSellerConfig('[]', {}), SellerConfigError);
});

test('upstream credentials come from named environment variables only, and a missing one stops the start by name', () => {
  const f = change((f) => (f.upstream.headersFromEnv = { Authorization: 'UPSTREAM_AUTHORIZATION', 'X-Api-Key': 'PARTNER_KEY' }));
  const config = parse(f, { UPSTREAM_AUTHORIZATION: 'Bearer made-up', PARTNER_KEY: 'made-up' });
  assert.deepEqual(config.upstream.headersFromEnv, { Authorization: 'UPSTREAM_AUTHORIZATION', 'X-Api-Key': 'PARTNER_KEY' });
  assert.equal(JSON.stringify(config).includes('made-up'), false, 'values are not kept in the configuration');
  assert.throws(() => parse(f, { UPSTREAM_AUTHORIZATION: 'Bearer made-up' }), (error: unknown) => {
    assert.match((error as Error).message, /PARTNER_KEY.*not set/);
    assert.equal((error as Error).message.includes('made-up'), false);
    return true;
  });
  refused(change((f) => (f.upstream.headersFromEnv = { Authorization: 'Bearer abc' })), /headersFromEnv.*variable/);
  refused(change((f) => (f.upstream.headersFromEnv = { Host: 'X' })), /headersFromEnv.*Host/, { X: 'y' });
  refused(change((f) => (f.upstream.headersFromEnv = { 'Payment-Signature': 'X' })), /headersFromEnv/, { X: 'y' });
  refused(change((f) => (f.upstream.headersFromEnv = { 'X-Key': 'EVM_PRIVATE_KEY' })), /EVM_PRIVATE_KEY/, { EVM_PRIVATE_KEY: 'y' });
  refused(change((f) => (f.upstream.headersFromEnv = { 'X-Key': 'CDP_API_KEY_SECRET' })), /CDP_API_KEY_SECRET/, { CDP_API_KEY_SECRET: 'y' });
});

test('the upstream address: http or https, with no user name, password, query or fragment', () => {
  assert.equal(parse(change((f) => (f.upstream.url = 'https://api.example.com/base/'))).upstream.url, 'https://api.example.com/base');
  refused(change((f) => (f.upstream.url = 'ftp://api.example.com')), /upstream\.url/);
  refused(change((f) => (f.upstream.url = 'https://user:pass@api.example.com')), /upstream\.url.*user/);
  refused(change((f) => (f.upstream.url = 'https://api.example.com/?key=1')), /upstream\.url/);
  refused(change((f) => delete f.upstream), /upstream/);
});

test('the time limits must leave room in a payment signed for 60 seconds', () => {
  assert.equal(parse(change((f) => (f.upstream.timeoutSeconds = 20))).minimumValiditySeconds, 55);
  refused(change((f) => (f.upstream.timeoutSeconds = 25)), /timeoutSeconds.*60 seconds/);
  refused(change((f) => (f.upstream.timeoutSeconds = 0)), /timeoutSeconds/);
  refused(change((f) => (f.upstream.maxRequestBytes = -1)), /maxRequestBytes/);
  refused(change((f) => (f.listen = { port: 70000 })), /listen\.port/);
});

test('refund terms are required; the excluded categories are refused from the first version', () => {
  refused(change((f) => delete f.refunds), /refunds/);
  refused(change((f) => (f.refunds.terms = '')), /refunds\.terms/);
  refused(change((f) => (f.refunds.contact = 'call us')), /refunds\.contact/);
  refused(change((f) => (f.refunds.windowDays = 1.5)), /refunds\.windowDays/);
  for (const category of ['alcohol', 'medicines', 'financial products', 'gambling', 'adult']) {
    refused(change((f) => (f.listing = { name: 'x', category })), /listing.*not listed/);
  }
  refused(change((f) => (f.listing = { name: 'x', category: 'data', tags: ['Gambling'] })), /listing.*not listed/);
  assert.equal(parse(change((f) => (f.listing = { name: 'Example', category: 'data', tags: ['search'] }))).listing?.name, 'Example');
});

test('kept answers: on by default for 24 hours and 1 GB; 1 to 168 hours, or 0 for none; never less room than one answer', () => {
  // A file that does not mention it gets the defaults, and is known not to have said so.
  assert.deepEqual(parse(file()).redelivery, { keepHours: 24, maxTotalBytes: 1_000_000_000, stated: false });
  assert.deepEqual(parse(change((f) => (f.redelivery = {}))).redelivery, { keepHours: 24, maxTotalBytes: 1_000_000_000, stated: true });
  assert.deepEqual(parse(change((f) => (f.redelivery = { keepHours: 1, maxTotalBytes: 5_000_000 }))).redelivery, { keepHours: 1, maxTotalBytes: 5_000_000, stated: true });
  assert.equal(parse(change((f) => (f.redelivery = { keepHours: 168 }))).redelivery.keepHours, 168);
  assert.equal(parse(change((f) => (f.redelivery = { keepHours: 0 }))).redelivery.keepHours, 0, '0 keeps none');
  refused(change((f) => (f.redelivery = { keepHours: 169 })), /redelivery\.keepHours must be a whole number from 0 to 168/);
  refused(change((f) => (f.redelivery = { keepHours: -1 })), /redelivery\.keepHours/);
  refused(change((f) => (f.redelivery = { keepHours: 1.5 })), /redelivery\.keepHours/);
  refused(change((f) => (f.redelivery = { keepHours: '24' })), /redelivery\.keepHours/);
  refused(change((f) => (f.redelivery = { maxTotalBytes: 0 })), /redelivery\.maxTotalBytes/);
  refused(change((f) => (f.redelivery = { hours: 24 })), /unknown field "redelivery\.hours"/);
  refused(change((f) => (f.redelivery = true)), /redelivery must be an object.*"keepHours": 0/);
  // Less room than one answer may take: no answer could ever be promised.
  refused(change((f) => (f.redelivery = { maxTotalBytes: 4_999_999 })), /redelivery\.maxTotalBytes is 4999999, less than one answer may be \(upstream\.maxResponseBytes, 5000000\)/);
  assert.equal(parse(change((f) => (f.redelivery = { maxTotalBytes: 5_000_000 }))).redelivery.maxTotalBytes, 5_000_000);
  // With keeping off, the room does not matter.
  assert.equal(parse(change((f) => (f.redelivery = { keepHours: 0, maxTotalBytes: 1 }))).redelivery.keepHours, 0);
});

test('loadSellerConfig reads a file and says which file it could not read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seller-config-'));
  const path = join(dir, 'seller.json');
  writeFileSync(path, JSON.stringify(file()));
  assert.equal(loadSellerConfig(path, {}).file, path);
  assert.throws(() => loadSellerConfig(join(dir, 'missing.json'), {}), (error: unknown) => error instanceof SellerConfigError && /missing\.json/.test((error as Error).message));
});
