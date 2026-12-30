/**
 * `find()` with an optional published delivery record: one extra GET, matched
 * locally, never throws.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, mock, test } from 'node:test';
import { find, type Found } from '../src/index.ts';
import { NETWORK, USDC } from './fakes.ts';

const RECORDED = readFileSync(new URL('./fixtures/discovery-search.json', import.meta.url), 'utf8');
const sepolia = { network: NETWORK, asset: USDC } as const;

let discovery: Server;
let origin: string;

before(async () => {
  discovery = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://discovery.invalid');
    if (url.pathname === '/discovery/search') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(RECORDED);
    }
    res.writeHead(404).end();
  });
  discovery.listen(0);
  await new Promise((resolve) => discovery.once('listening', resolve));
  origin = `http://127.0.0.1:${(discovery.address() as AddressInfo).port}`;
});

after(() => {
  discovery.closeAllConnections();
  discovery.close();
});

const at = (path: string) => `${origin}${path}`;
const listed = (found: Found) => {
  assert.equal(found.status, 'listed', found.status === 'unavailable' ? found.reason : undefined);
  return found as Extract<Found, { status: 'listed' }>;
};

const entry = (resource: string, method = 'GET') => ({
  resource,
  type: 'http',
  x402Version: 2,
  accepts: [{ scheme: 'exact', network: NETWORK, amount: '1000', asset: USDC, payTo: '0x0000000000000000000000000000000000000001' }],
  extensions: method ? { bazaar: { info: { input: { type: 'http', method: method.toLowerCase() } } } } : undefined,
});

const listing = (resources: unknown[]) => JSON.stringify({ x402Version: 2, resources });

const recordBody = (rows: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ license: 'CC-BY-4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/', window_days: 30, rows, ...extra });

const freezeNow = (iso: string) => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse(iso) });
};

afterEach(() => {
  mock.timers.reset();
});

// ---- No record: behaviour unchanged -----------------------------------------

test('find: with no delivery record, only the discovery query runs and the answer has no record fields', async () => {
  const seen: URL[] = [];
  const fetchSpy: typeof fetch = async (input) => {
    seen.push(new URL(String(input)));
    if (new URL(String(input)).pathname === '/discovery/search') {
      return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('missing', { status: 404 });
  };
  const found = listed(
    await find({ ...sepolia, discoveryUrl: at('/discovery/search'), fetch: fetchSpy }),
  );
  assert.equal(seen.length, 1);
  const q = seen[0]!;
  assert.equal(q.pathname, '/discovery/search');
  assert.equal(q.searchParams.get('type'), 'http');
  assert.equal(q.searchParams.get('scheme'), 'exact');
  assert.equal(q.searchParams.get('network'), NETWORK);
  assert.equal(q.searchParams.get('asset'), USDC);
  assert.equal(q.searchParams.get('limit'), '20');
  assert.equal('deliveryRecord' in found, false);
  assert.equal(found.received, 5);
  assert.equal(found.skipped, 0);
  assert.equal(found.partial, true);
  assert.equal(found.services.length, 5);
  assert.ok(found.services.every((s) => !('lastDelivery' in s)));
});

// ---- One GET for the record; listed URLs are not sent -----------------------

test('find: the delivery record is fetched once in one GET and no listed URL is sent', async () => {
  const seen: URL[] = [];
  const rows = [{ url: 'https://api.stablecoingateways.com/v1/fx/rates', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T00:00:00.000Z' }];
  const fetchSpy: typeof fetch = async (input) => {
    const url = new URL(String(input));
  seen.push(url);
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.host === 'record.example' && url.pathname === '/sellers.json') {
      return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('missing', { status: 404 });
  };

  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: fetchSpy,
    }),
  );

  assert.equal(seen.filter((u) => u.host === 'record.example').length, 1);
  assert.equal(seen.filter((u) => u.pathname === '/discovery/search').length, 1);
  for (const url of seen) {
    assert.doesNotMatch(url.href, /stablecoingateways|omniterminal|crosscheck|rook-x402/, 'no listed URL was requested');
  }
  assert.equal(found.deliveryRecord?.status, 'read');
});

// ---- Record outages: unavailable metadata, full service list ----------------

test('find: a record timeout is unavailable with a reason and every service is kept', async () => {
  const hang: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    const error = new Error('timed out');
    error.name = 'TimeoutError';
    throw error;
  };
  const without = listed(await find({ ...sepolia, discoveryUrl: at('/discovery/search') }));
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: hang,
    }),
  );
  assert.deepEqual(found.services, without.services);
  const meta = found.deliveryRecord;
  assert.equal(meta?.status, 'unavailable');
  if (meta?.status === 'unavailable') {
    assert.match(meta.reason, /no answer within/);
    assert.equal(meta.filtered, false);
  }
});

test('find: whatever the fetch throws, find answers with a reason and never throws', async () => {
  for (const [thrown, said] of [[null, 'null'], [undefined, 'undefined'], ['record down', 'record down']] as const) {
    const breaks: typeof fetch = async (input) => {
      if (String(input).startsWith('https://record.example/')) throw thrown;
      return new Response(listing([entry('https://seller.example/a')]));
    };
    const found = listed(
      await find({ ...sepolia, discoveryUrl: at('/any'), deliveryRecord: { url: 'https://record.example/r.json', maxAgeDays: 7 }, fetch: breaks }),
    );
    assert.equal(found.services.length, 1);
    assert.deepEqual(found.deliveryRecord, {
      status: 'unavailable',
      source: 'record.example',
      reason: `could not reach the delivery record: ${said}`,
      filtered: false,
    });

    const directoryBreaks: typeof fetch = async () => {
      throw thrown;
    };
    assert.deepEqual(await find({ ...sepolia, discoveryUrl: at('/any'), fetch: directoryBreaks }), {
      status: 'unavailable',
      reason: `could not reach the discovery service: ${said}`,
    });
  }
});

test('find: a record larger than the cap is unavailable and every service is kept', async () => {
  const fetchHuge: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('x'.repeat(3_000_000), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const without = listed(await find({ ...sepolia, discoveryUrl: at('/discovery/search') }));
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/big.json' },
      fetch: fetchHuge,
    }),
  );
  assert.deepEqual(found.services, without.services);
  assert.equal(found.deliveryRecord?.status, 'unavailable');
  if (found.deliveryRecord?.status === 'unavailable') assert.match(found.deliveryRecord.reason, /larger than/);
});

test('find: a record that is not JSON is unavailable and every service is kept', async () => {
  const fetchBad: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('<html>nope</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const without = listed(await find({ ...sepolia, discoveryUrl: at('/discovery/search') }));
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/bad.json' },
      fetch: fetchBad,
    }),
  );
  assert.deepEqual(found.services, without.services);
  if (found.deliveryRecord?.status === 'unavailable') assert.match(found.deliveryRecord.reason, /not JSON/);
});

test('find: HTTP failure on the record is unavailable and every service is kept', async () => {
  const fetchHttp: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{"error":"later"}', { status: 503, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/down.json' },
      fetch: fetchHttp,
    }),
  );
  assert.equal(found.deliveryRecord?.status, 'unavailable');
  if (found.deliveryRecord?.status === 'unavailable') assert.match(found.deliveryRecord.reason, /HTTP 503/);
  assert.equal(found.services.length, 5);
});

test('find: a record with no rows array is unavailable and every service is kept', async () => {
  const fetchNorows: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ license: 'CC-BY-4.0' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/empty.json' },
      fetch: fetchNorows,
    }),
  );
  if (found.deliveryRecord?.status === 'unavailable') assert.match(found.deliveryRecord.reason, /no rows/);
  assert.equal(found.services.length, 5);
});

// ---- Dates read strictly ------------------------------------------------------

test('find: delivery dates are parsed strictly and bad or future values count as no date', async () => {
  const rows = [
    { url: 'https://seller.example/good', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00.000Z' },
    { url: 'https://seller.example/broken', method: 'GET', network: NETWORK, last_delivered_at: 'not-a-date' },
    { url: 'https://seller.example/future', method: 'GET', network: NETWORK, last_delivered_at: '2099-01-01T00:00:00.000Z' },
    { url: 'https://seller.example/null', method: 'GET', network: NETWORK, last_delivered_at: null },
    { url: 'https://seller.example/missing-field', method: 'GET', network: NETWORK },
  ];
  const resources = [
    entry('https://seller.example/good'),
    entry('https://seller.example/broken'),
    entry('https://seller.example/future'),
    entry('https://seller.example/null'),
    entry('https://seller.example/missing-field'),
    entry('https://seller.example/no-row'),
  ];
  const fetchDates: typeof fetch = async () =>
    new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchRecord: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return fetchDates(input);
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: fetchRecord,
      limit: 20,
    }),
  );
  const byUrl = Object.fromEntries(
    found.services.map((s) => [s.url, 'lastDelivery' in s ? s.lastDelivery!.date : ('absent' as const)]),
  );
  assert.equal(byUrl['https://seller.example/good'], '2026-12-01T12:00:00.000Z');
  assert.equal(byUrl['https://seller.example/broken'], null);
  assert.equal(byUrl['https://seller.example/future'], null);
  assert.equal(byUrl['https://seller.example/null'], null);
  assert.equal(byUrl['https://seller.example/missing-field'], null);
  assert.equal(byUrl['https://seller.example/no-row'], null);
});

test('find: delivery dates accept Z and +00:00 UTC, and reject other offsets and shapes', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/year-only', method: 'GET', network: NETWORK, last_delivered_at: '2026' },
    { url: 'https://seller.example/slash-date', method: 'GET', network: NETWORK, last_delivered_at: '12/27/2026' },
    { url: 'https://seller.example/feb30', method: 'GET', network: NETWORK, last_delivered_at: '2026-02-30T00:00:00.000Z' },
    { url: 'https://seller.example/offset-utc', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00+00:00' },
    { url: 'https://seller.example/offset-minus', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00-00:00' },
    { url: 'https://seller.example/offset-tokyo', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00+09:00' },
    { url: 'https://seller.example/no-zone', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00' },
    { url: 'https://seller.example/lowercase-z', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00.000z' },
    { url: 'https://seller.example/hour24', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T24:00:00.000Z' },
    { url: 'https://seller.example/no-ms', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00Z' },
    { url: 'https://seller.example/sub-ms', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T12:00:00.123456Z' },
  ];
  const resources = rows.map((r) => entry(r.url as string));
  const fetchStrict: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: fetchStrict,
      limit: 20,
    }),
  );
  const dates = Object.fromEntries(found.services.map((s) => [s.url, s.lastDelivery?.date]));
  assert.equal(dates['https://seller.example/year-only'], null);
  assert.equal(dates['https://seller.example/slash-date'], null);
  assert.equal(dates['https://seller.example/feb30'], null);
  assert.equal(dates['https://seller.example/offset-utc'], '2026-12-01T12:00:00.000Z');
  assert.equal(dates['https://seller.example/offset-minus'], null);
  assert.equal(dates['https://seller.example/offset-tokyo'], null);
  assert.equal(dates['https://seller.example/no-zone'], null);
  assert.equal(dates['https://seller.example/lowercase-z'], null);
  assert.equal(dates['https://seller.example/hour24'], null);
  assert.equal(dates['https://seller.example/no-ms'], '2026-12-01T12:00:00.000Z');
  assert.equal(dates['https://seller.example/sub-ms'], '2026-12-01T12:00:00.123Z');
});

test('find: +00:00 delivery dates count toward maxAgeDays filtering', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    {
      url: 'https://seller.example/a',
      method: 'GET',
      network: NETWORK,
      last_delivered_at: '2026-12-01T12:00:00+00:00',
    },
  ];
  const resources = [entry('https://seller.example/a')];
  const fetchUtc: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 30 },
      fetch: fetchUtc,
      limit: 20,
    }),
  );
  assert.equal(found.services.length, 1);
  assert.equal(found.services[0]!.lastDelivery?.date, '2026-12-01T12:00:00.000Z');
  assert.equal(found.deliveryRecord?.filtered, true);
});

// ---- partial when next_cursor ------------------------------------------------

test('find: a record with next_cursor is partial and does not apply maxAgeDays filtering', async () => {
  const rows = [{ url: 'https://seller.example/old', method: 'GET', network: NETWORK, last_delivered_at: '2020-01-01T00:00:00.000Z' }];
  const resources = [entry('https://seller.example/old'), entry('https://seller.example/young')];
  const fetchAll: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') {
      return new Response(recordBody(rows, { next_cursor: 'page2' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 7 },
      fetch: fetchAll,
      limit: 20,
    }),
  );
  assert.equal(found.deliveryRecord?.status, 'read');
  assert.equal(found.deliveryRecord?.partial, true);
  assert.equal(found.deliveryRecord?.filtered, false);
  if (found.deliveryRecord?.status === 'read') assert.ok(found.deliveryRecord.reason?.includes('next_cursor'));
  assert.equal(found.services.length, 2, 'nothing dropped while the record is partial');
});

// ---- URL, method, network matching -------------------------------------------

test('find: of two rows for one service the later date wins, in either order', async () => {
  const row = (date: string | null) => ({ url: 'https://seller.example/dup', method: 'GET', network: NETWORK, last_delivered_at: date });
  const early = '2026-01-01T00:00:00.000Z';
  const late = '2026-06-01T00:00:00.000Z';
  const cases: [string | null, string | null, string | null][] = [
    [early, late, late],
    [late, early, late],
    [null, late, late],
    [late, null, late],
  ];
  for (const [first, second, expected] of cases) {
    const fetchDup: typeof fetch = async (input) =>
      new Response(String(input).startsWith('https://record.example/') ? recordBody([row(first), row(second)]) : listing([entry('https://seller.example/dup')]));
    const found = listed(
      await find({ ...sepolia, discoveryUrl: at('/any'), deliveryRecord: { url: 'https://record.example/r.json' }, fetch: fetchDup }),
    );
    assert.equal(found.services[0]?.lastDelivery?.date, expected, `${first} then ${second}`);
  }
});

test('find: rows match listings only when WHATWG-normalised href, method and network agree', async () => {
  const rows = [
    {
      url: 'https://seller.example/path',
      method: 'POST',
      network: NETWORK,
      last_delivered_at: '2026-12-02T00:00:00.000Z',
    },
    {
      url: 'https://seller.example/other/',
      method: 'GET',
      network: NETWORK,
      last_delivered_at: '2026-12-03T00:00:00.000Z',
    },
    {
      url: 'http://seller.example/http-only',
      method: 'GET',
      network: NETWORK,
      last_delivered_at: '2026-12-04T00:00:00.000Z',
    },
    {
      url: 'https://seller.example/dup',
      method: 'GET',
      network: NETWORK,
      last_delivered_at: '2026-01-01T00:00:00.000Z',
    },
    {
      url: 'https://seller.example/dup',
      method: 'GET',
      network: NETWORK,
      last_delivered_at: '2026-06-01T00:00:00.000Z',
    },
  ];
  const resources = [
    entry('https://seller.example/path', 'POST'),
    entry('https://seller.example/other', 'GET'),
    entry('https://seller.example/http-only', 'GET'),
    entry('https://seller.example/dup', 'GET'),
    entry('https://seller.example/wrong-net', 'GET'),
  ];
  resources[4]!.accepts[0]!.network = 'eip155:1';
  const fetchMatch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: fetchMatch,
      limit: 20,
    }),
  );
  const dates = Object.fromEntries(found.services.filter((s) => s.network === NETWORK).map((s) => [s.url, s.lastDelivery?.date]));
  assert.equal(dates['https://seller.example/path'], '2026-12-02T00:00:00.000Z');
  assert.equal(dates['https://seller.example/other'], null, 'trailing slash on the row only does not match the listing href');
  assert.equal(dates['https://seller.example/http-only'], null, 'http on the row does not match an https listing');
  assert.equal(dates['https://seller.example/dup'], '2026-06-01T00:00:00.000Z', 'the newer duplicate row wins');
});

test('find: record rows without a usable method are ignored; listings with no method match GET rows', async () => {
  const rows = [
    { url: 'https://seller.example/no-method', network: NETWORK, last_delivered_at: '2026-12-01T00:00:00.000Z' },
    { url: 'https://seller.example/bad-method', method: 'NOT_A_METHOD!', network: NETWORK, last_delivered_at: '2026-12-02T00:00:00.000Z' },
    { url: 'https://seller.example/implicit-get', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-03T00:00:00.000Z' },
    { url: 'https://seller.example/declared-post', method: 'POST', network: NETWORK, last_delivered_at: '2026-12-04T00:00:00.000Z' },
  ];
  const resources = [
    entry('https://seller.example/no-method'),
    entry('https://seller.example/bad-method'),
    entry('https://seller.example/implicit-get'),
    entry('https://seller.example/declared-post', 'POST'),
  ];
  const fetchMethods: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: fetchMethods,
      limit: 20,
    }),
  );
  const dates = Object.fromEntries(found.services.map((s) => [new URL(s.url).pathname, s.lastDelivery?.date]));
  assert.equal(dates['/no-method'], null);
  assert.equal(dates['/bad-method'], null);
  assert.equal(dates['/implicit-get'], '2026-12-03T00:00:00.000Z');
  assert.equal(dates['/declared-post'], '2026-12-04T00:00:00.000Z');
});

test('find: maxAgeDays is applied before limit, and partial reflects rows left after filtering', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/first-listed', method: 'GET', network: NETWORK, last_delivered_at: '2026-11-01T00:00:00.000Z' },
    { url: 'https://seller.example/second-listed', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
    { url: 'https://seller.example/third-listed', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-29T00:00:00.000Z' },
  ];
  const resources = [
    entry('https://seller.example/first-listed'),
    entry('https://seller.example/second-listed'),
    entry('https://seller.example/third-listed'),
  ];
  const fetchOrder: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 10 },
      fetch: fetchOrder,
      limit: 1,
    }),
  );
  assert.deepEqual(
    found.services.map((s) => new URL(s.url).pathname),
    ['/second-listed'],
  );
  assert.equal(found.partial, true);
  assert.equal(found.deliveryRecord?.filtered, true);
});

test('find: partial after maxAgeDays is false when the directory sent every match and filtering leaves at most limit', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/a', method: 'GET', network: NETWORK, last_delivered_at: '2026-11-01T00:00:00.000Z' },
    { url: 'https://seller.example/b', method: 'GET', network: NETWORK, last_delivered_at: '2026-11-02T00:00:00.000Z' },
    { url: 'https://seller.example/c', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
  ];
  const resources = [entry('https://seller.example/a'), entry('https://seller.example/b'), entry('https://seller.example/c')];
  const fetchPartial: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 10 },
      fetch: fetchPartial,
      limit: 2,
    }),
  );
  assert.equal(found.services.length, 1);
  assert.equal(new URL(found.services[0]!.url).pathname, '/c');
  assert.equal(found.partial, false);
});

test('find: partial stays true after maxAgeDays when the directory reported partialResults', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/young', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
  ];
  const resources = [entry('https://seller.example/young')];
  const fetchDirPartial: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(
      JSON.stringify({ x402Version: 2, partialResults: true, resources }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 30 },
      fetch: fetchDirPartial,
      limit: 20,
    }),
  );
  assert.equal(found.services.length, 1);
  assert.equal(found.partial, true);
});

test('find: partial stays true after maxAgeDays when pagination total exceeds received entries', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/young', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
  ];
  const resources = [entry('https://seller.example/young')];
  const fetchTotal: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(
      JSON.stringify({ x402Version: 2, resources, pagination: { total: 50 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 30 },
      fetch: fetchTotal,
      limit: 20,
    }),
  );
  assert.equal(found.services.length, 1);
  assert.equal(found.partial, true);
});

test('find: a delivery record URL with credentials is refused before any GET', async () => {
  const seen: URL[] = [];
  const fetchSpy: typeof fetch = async (input) => {
    seen.push(new URL(String(input)));
    return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = await find({
    ...sepolia,
    discoveryUrl: at('/discovery/search'),
    deliveryRecord: { url: 'https://user:secret@record.example/sellers.json' },
    fetch: fetchSpy,
  });
  assert.equal(found.status, 'unavailable');
  if (found.status === 'unavailable') assert.match(found.reason, /delivery record/);
  assert.equal(seen.some((u) => u.username), false);
});

test('find: HTTP failure on the record ignores a JSON body', async () => {
  const fetchHttp: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(
      recordBody([{ url: 'https://seller.example/never', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T00:00:00.000Z' }]),
      { status: 503, headers: { 'content-type': 'application/json' } },
    );
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/down.json' },
      fetch: fetchHttp,
    }),
  );
  assert.equal(found.deliveryRecord?.status, 'unavailable');
  if (found.deliveryRecord?.status === 'unavailable') assert.match(found.deliveryRecord.reason, /HTTP 503/);
  assert.ok(found.services.every((s) => s.lastDelivery === undefined));
});

test('find: maxAgeDays keeps only services delivered inside the window when the record is complete', async () => {
  const rows = [
    { url: 'https://seller.example/recent', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
    { url: 'https://seller.example/aged', method: 'GET', network: NETWORK, last_delivered_at: '2026-11-01T00:00:00.000Z' },
    { url: 'https://seller.example/none', method: 'GET', network: NETWORK, last_delivered_at: null },
  ];
  const resources = [entry('https://seller.example/recent'), entry('https://seller.example/aged'), entry('https://seller.example/none')];
  const fetchAge: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  freezeNow('2026-12-30T00:00:00.000Z');
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 10 },
      fetch: fetchAge,
      limit: 20,
    }),
  );
  assert.equal(found.deliveryRecord?.filtered, true);
  assert.deepEqual(
    found.services.map((s) => new URL(s.url).pathname),
    ['/recent'],
  );
});

test('find: when the record cannot be read but maxAgeDays was asked for, the list stays unfiltered', async () => {
  const resources = [entry('https://seller.example/a'), entry('https://seller.example/b')];
  const fetchFail: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/discovery/search') return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.host === 'record.example') return new Response('{}', { status: 500 });
    return new Response(listing(resources), { status: 200 });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/discovery/search'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 5 },
      fetch: fetchFail,
    }),
  );
  assert.equal(found.deliveryRecord?.status, 'unavailable');
  assert.equal(found.deliveryRecord?.filtered, false);
  assert.equal(found.services.length, 5);
});

// ---- Record URL passed to fetch unchanged ------------------------------------

test('find: the delivery record fetch uses the caller URL string without normalising it', async () => {
  const seen: string[] = [];
  const rows = [{ url: 'https://seller.example/a', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-01T00:00:00.000Z' }];
  const fetchSpy: typeof fetch = async (input) => {
    const href = typeof input === 'string' ? input : String(input);
    if (href.includes('records.example')) seen.push(href);
    if (href.includes('/discovery/search')) return new Response(RECORDED, { status: 200, headers: { 'content-type': 'application/json' } });
    if (href.startsWith('https://records.example')) {
      return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('missing', { status: 404 });
  };
  const withQuery = 'https://records.example/a?b=1&c=%7E';
  await find({
    ...sepolia,
    discoveryUrl: at('/discovery/search'),
    deliveryRecord: { url: withQuery },
    fetch: fetchSpy,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], withQuery);

  seen.length = 0;
  const noSlash = 'https://records.example';
  await find({
    ...sepolia,
    discoveryUrl: at('/discovery/search'),
    deliveryRecord: { url: noSlash },
    fetch: fetchSpy,
  });
  assert.equal(seen[0], noSlash);
});

// ---- Future dates judged when the record finishes reading --------------------

test('find: future delivery dates use the moment the record was read, not when find was called', async () => {
  freezeNow('2026-01-01T00:00:00.000Z');
  const rowDate = '2026-01-02T00:00:00.000Z';
  const rows = [{ url: 'https://seller.example/edge', method: 'GET', network: NETWORK, last_delivered_at: rowDate }];
  const resources = [entry('https://seller.example/edge')];
  const fetchDelayed: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') {
      return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    mock.timers.tick(3 * 86_400_000);
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: fetchDelayed,
      limit: 20,
    }),
  );
  assert.equal(found.services[0]!.lastDelivery?.date, rowDate);
});

// ---- window_days and maxAgeDays ----------------------------------------------

test('find: maxAgeDays above window_days attaches dates but filters nothing and says why', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/recent', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
    { url: 'https://seller.example/aged', method: 'GET', network: NETWORK, last_delivered_at: '2026-11-01T00:00:00.000Z' },
  ];
  const resources = [entry('https://seller.example/recent'), entry('https://seller.example/aged')];
  const fetchWide: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') {
      return new Response(recordBody(rows, { window_days: 10 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 15 },
      fetch: fetchWide,
      limit: 20,
    }),
  );
  assert.equal(found.services.length, 2);
  assert.equal(found.deliveryRecord?.filtered, false);
  if (found.deliveryRecord?.status === 'read') assert.match(found.deliveryRecord.reason ?? '', /window_days/);
});

test('find: maxAgeDays equal to window_days filters inside the window', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/recent', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
    { url: 'https://seller.example/aged', method: 'GET', network: NETWORK, last_delivered_at: '2026-11-01T00:00:00.000Z' },
  ];
  const resources = [entry('https://seller.example/recent'), entry('https://seller.example/aged')];
  const fetchEq: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') {
      return new Response(recordBody(rows, { window_days: 10 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 10 },
      fetch: fetchEq,
      limit: 20,
    }),
  );
  assert.equal(found.services.length, 1);
  assert.equal(found.deliveryRecord?.filtered, true);
  if (found.deliveryRecord?.status === 'read') assert.equal(found.deliveryRecord.reason, undefined);
});

test('find: missing window_days keeps every service when maxAgeDays was asked for', async () => {
  freezeNow('2026-12-30T00:00:00.000Z');
  const rows = [
    { url: 'https://seller.example/recent', method: 'GET', network: NETWORK, last_delivered_at: '2026-12-28T00:00:00.000Z' },
    { url: 'https://seller.example/aged', method: 'GET', network: NETWORK, last_delivered_at: '2026-11-01T00:00:00.000Z' },
  ];
  const resources = [entry('https://seller.example/recent'), entry('https://seller.example/aged')];
  const fetchNoWindow: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') {
      return new Response(recordBody(rows, { window_days: undefined }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json', maxAgeDays: 7 },
      fetch: fetchNoWindow,
      limit: 20,
    }),
  );
  assert.equal(found.services.length, 2);
  assert.equal(found.deliveryRecord?.filtered, false);
  if (found.deliveryRecord?.status === 'read') assert.match(found.deliveryRecord.reason ?? '', /window_days/);
});

test('find: a lowercase method on the row does not match a GET listing', async () => {
  const rows = [{ url: 'https://seller.example/get-lower', method: 'get', network: NETWORK, last_delivered_at: '2026-12-01T00:00:00.000Z' }];
  const resources = [entry('https://seller.example/get-lower')];
  const fetchLower: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.host === 'record.example') return new Response(recordBody(rows), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(listing(resources), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const found = listed(
    await find({
      ...sepolia,
      discoveryUrl: at('/any'),
      deliveryRecord: { url: 'https://record.example/sellers.json' },
      fetch: fetchLower,
      limit: 20,
    }),
  );
  assert.equal(found.services[0]!.lastDelivery?.date, null);
});