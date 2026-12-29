/**
 * Protecting the seller (PLAN-4 task 4.6.5, docs/seller.md section 6,
 * "Limits"): a rate limit per source and per buyer address, a block list of
 * buyer addresses, limits on the request's size and time and on how long the
 * API may take, all on by default; and one payment, replayed a thousand
 * times at once, buys one delivery (S2).
 *
 * The order is the point. A request a limit refuses is refused before the
 * facilitator is asked anything and before a line is written to the sales
 * ledger, so a flood can neither fill the seller's disk nor spend its
 * facilitator allowance; and the payment it carried is not used, so the
 * buyer may send it again. A limit never charges a buyer of an
 * `authorization` route without delivering: an API that takes too long is
 * cancelled before settle is asked. On an `upfront` route the money has
 * moved before the API is called, so an API that takes too long there is
 * paid and not delivered, listed for refund, as the approved design has it.
 *
 * All offline: the facilitator and the chain are the fakes in world.ts.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, mock, test } from 'node:test';
import { SaleLedger, type Sale } from '@withanchor/core';
import { saleKey } from '@withanchor/x402';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { DEFAULT_LIMITS, parseSellerConfig, SellerConfigError, startSeller, type RunningSeller, type SellerConfig, type StartOptions } from '../src/index.ts';
import { RateLimit, schemeOf, sourceOf } from '../src/limits.ts';
import { burst, buyer, FinalisedChain, NETWORK, startApi, startFacilitator, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

const SELLER = privateKeyToAccount(generatePrivateKey()).address;
const NO_LIMITS = { perSource: false, perBuyer: false };

function fileFor(apiUrl: string, edit: (file: any) => void = () => {}): any {
  const file: any = {
    version: 1,
    upstream: { url: apiUrl },
    listen: { port: 0 },
    payTo: SELLER,
    routes: [
      { method: 'GET', path: '/v1/search', price: '0.01' },
      { method: 'POST', path: '/v1/upload', price: '0.01' },
      { method: 'POST', path: '/v1/orders', price: '0.25', flow: 'upfront' },
      { method: 'GET', path: '/health', free: true },
    ],
    refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
  };
  edit(file);
  return file;
}
const configFor = (apiUrl: string, edit?: (file: any) => void): SellerConfig => parseSellerConfig(JSON.stringify(fileFor(apiUrl, edit)), {});

interface World {
  api: Api;
  facilitator: Facilitator;
  ledger: string;
  lines: string[];
  seller: RunningSeller;
}
const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.seller.close();
    w.api.close();
    w.facilitator.close();
  }
});

async function world(edit?: (file: any) => void, extra: Partial<StartOptions> = {}): Promise<World> {
  const api = await startApi();
  const facilitator = await startFacilitator();
  const ledger = join(mkdtempSync(join(tmpdir(), 'seller-protect-')), 'sales.ledger.jsonl');
  const lines: string[] = [];
  const seller = await startSeller(configFor(api.url, edit), {
    env: {},
    ledger,
    facilitatorUrl: facilitator.url,
    chain: facilitator.chain,
    finalised: new FinalisedChain(facilitator.chain),
    confirmEveryMs: 0,
    log: (line) => lines.push(line),
    limits: { settleMs: 3000, receiptMs: 1000 },
    ...extra,
  });
  const w = { api, facilitator, ledger, lines, seller };
  worlds.push(w);
  return w;
}

/** What a request may carry: a payment, a body, and the address a front server says it came from. */
interface Send {
  path?: string;
  method?: string;
  payment?: string;
  body?: string;
  from?: string;
}
async function send(w: World, { path = '/v1/search', method = 'GET', payment, body, from }: Send = {}) {
  const headers: Record<string, string> = {};
  if (payment !== undefined) headers['payment-signature'] = payment;
  if (from !== undefined) headers['x-forwarded-for'] = from;
  const response = await fetch(w.seller.url + path, { method, headers, ...(body !== undefined ? { body } : {}) });
  return { status: response.status, body: await response.text(), retryAfter: response.headers.get('retry-after') };
}

async function required(w: World, path = '/v1/search', method = 'GET', from?: string): Promise<Requirements> {
  const response = await fetch(w.seller.url + path, { method, headers: from ? { 'x-forwarded-for': from } : {} });
  await response.arrayBuffer();
  assert.equal(response.status, 402);
  return decodePaymentRequiredHeader(response.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
}

const binding = { network: { id: NETWORK.id, realFunds: false }, payTo: SELLER };
/** The sales the ledger on disk holds now: none when no file was ever written. */
const sales = (w: World): Sale[] => (existsSync(w.ledger) ? SaleLedger.read(w.ledger, binding) : []);
const keyOf = (header: string) => {
  const auth = (decodePaymentSignatureHeader(header) as any).payload.authorization;
  return saleKey(NETWORK.id, USDC, auth.from, auth.nonce);
};
const saleOf = (w: World, header: string) => sales(w).find((sale) => sale.request.key === keyOf(header));
const pathOf = (sale: Sale) => sale.history.map((event) => (event.kind ? `+${event.kind}` : event.to));
const sold = (w: World) => w.api.requests.filter((r) => r.url.startsWith('/v1/')).length;
/** Every call the facilitator was asked, but the list of what it supports, which the proxy asks at start. */
const asked = (w: World) => w.facilitator.requests.filter((r) => r.path !== '/supported').length;

/** Nothing happened for this request but its answer: no facilitator call, no ledger line, no API call, no transfer. */
function untouched(w: World, before: { asked: number; sales: number; sold: number }) {
  assert.equal(asked(w), before.asked, 'the facilitator was asked nothing');
  assert.equal(sales(w).length, before.sales, 'nothing was written to the sales ledger');
  assert.equal(sold(w), before.sold, 'the API was not called');
}
const snapshot = (w: World) => ({ asked: asked(w), sales: sales(w).length, sold: sold(w) });

// --- The configuration ---------------------------------------------------

test('every limit is on by default, and a file without them gets the defaults', () => {
  const config = configFor('http://127.0.0.1:8080');
  assert.deepEqual(config.limits, {
    perSource: { requests: 120, seconds: 60 },
    perBuyer: { requests: 60, seconds: 60 },
    blockedBuyers: [],
    forwardedFrom: ['127.0.0.1', '::1'],
  });
  assert.deepEqual(DEFAULT_LIMITS, { perSource: { requests: 120, seconds: 60 }, perBuyer: { requests: 60, seconds: 60 }, blockedBuyers: [], forwardedFrom: ['127.0.0.1', '::1'] });
  assert.equal(config.upstream.timeoutSeconds, 15);
  assert.equal(config.upstream.maxRequestBytes, 1_000_000);
  assert.equal(config.upstream.maxResponseBytes, 5_000_000);
});

test('the limits are read, a blocked address is kept in one form, and a rate limit may be turned off only by saying so', () => {
  const blocked = privateKeyToAccount(generatePrivateKey()).address;
  const config = configFor('http://127.0.0.1:8080', (f) => {
    f.limits = { perSource: { requests: 10, seconds: 1 }, perBuyer: false, blockedBuyers: [blocked], forwardedFrom: ['10.0.0.7'] };
  });
  assert.deepEqual(config.limits, { perSource: { requests: 10, seconds: 1 }, perBuyer: false, blockedBuyers: [blocked.toLowerCase()], forwardedFrom: ['10.0.0.7'] });
  const partial = configFor('http://127.0.0.1:8080', (f) => (f.limits = { blockedBuyers: [] }));
  assert.deepEqual(partial.limits.perSource, { requests: 120, seconds: 60 }, 'a limit left out is the default, not off');
});

test('limits that cannot be used are refused, naming the field', () => {
  const refused = (limits: unknown, field: RegExp) =>
    assert.throws(() => configFor('http://127.0.0.1:8080', (f) => (f.limits = limits)), (error: Error) => error instanceof SellerConfigError && field.test(error.message));
  refused({ perSource: { requests: 0, seconds: 60 } }, /limits\.perSource\.requests/);
  refused({ perSource: { requests: 10, seconds: 0 } }, /limits\.perSource\.seconds/);
  refused({ perBuyer: { requests: 10 } }, /limits\.perBuyer\.seconds/);
  refused({ perBuyer: true }, /limits\.perBuyer/);
  refused({ perSource: { requests: 10, seconds: 60, burst: 3 } }, /limits\.perSource\.burst/);
  refused({ blockedBuyers: ['not an address'] }, /limits\.blockedBuyers\[0\]/);
  refused({ blockedBuyers: '0x1111111111111111111111111111111111111111' }, /limits\.blockedBuyers/);
  refused({ forwardedFrom: ['localhost'] }, /limits\.forwardedFrom\[0\]/);
  refused({ sources: [] }, /limits\.sources/);
});

// --- The rate limit, alone -------------------------------------------------

test('the rate limit lets a burst through, refuses the next, and refills with time', () => {
  let now = 0;
  const limit = new RateLimit({ requests: 3, seconds: 60 }, () => now);
  assert.deepEqual([1, 2, 3].map(() => limit.take('a').ok), [true, true, true]);
  const refused = limit.take('a');
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.retryAfterSeconds, 20, 'one request comes back every 20 seconds');
  assert.equal(limit.take('b').ok, true, 'another key has its own allowance');
  now += 20_000;
  assert.equal(limit.take('a').ok, true);
  assert.equal(limit.take('a').ok, false);
});

test('the rate limit\'s memory stays bounded however many keys it is shown', () => {
  let now = 0;
  const limit = new RateLimit({ requests: 2, seconds: 10 }, () => now, 1000);
  for (let i = 0; i < 50_000; i++) {
    limit.take(`k${i}`);
    now += 1;
  }
  assert.ok(limit.size <= 1000, `it holds ${limit.size} keys`);
});

test('a source is the connection\'s address, or the front server\'s word for it, and an IPv6 source is its /64', () => {
  const trusted = ['127.0.0.1', '::1'];
  assert.equal(sourceOf('203.0.113.9', undefined, trusted), '203.0.113.9');
  assert.equal(sourceOf('::ffff:203.0.113.9', undefined, trusted), '203.0.113.9');
  assert.equal(sourceOf('203.0.113.9', '198.51.100.1', trusted), '203.0.113.9', 'a header from a peer that is not a listed front is not believed');
  assert.equal(sourceOf('127.0.0.1', '198.51.100.1', trusted), '198.51.100.1');
  assert.equal(sourceOf('::ffff:127.0.0.1', '6.6.6.6, 198.51.100.1', trusted), '198.51.100.1', 'the address the front added, not what the buyer wrote before it');
  assert.equal(sourceOf('127.0.0.1', '198.51.100.1, 127.0.0.1', trusted), '198.51.100.1', 'fronts in a chain are skipped');
  assert.equal(sourceOf('127.0.0.1', 'not an address', trusted), '127.0.0.1');
  assert.equal(sourceOf('127.0.0.1', undefined, trusted), '127.0.0.1');
  assert.equal(sourceOf('2001:db8:1:2:aaaa::1', undefined, trusted), '2001:db8:1:2::/64');
  assert.equal(sourceOf('2001:0db8:0001:0002:ffff:0:0:9', undefined, trusted), '2001:db8:1:2::/64', 'one network, however it is written');
  assert.equal(sourceOf('127.0.0.1', '[2001:db8:1:3::5]', trusted), '2001:db8:1:3::/64');
});

test("the scheme in a 402's resource is the front server's word for it, believed only from a listed address", () => {
  const trusted = ['127.0.0.1', '::1'];
  assert.equal(schemeOf('127.0.0.1', undefined, trusted), 'http', 'no header: what the proxy serves');
  assert.equal(schemeOf('127.0.0.1', 'https', trusted), 'https');
  assert.equal(schemeOf('::ffff:127.0.0.1', 'HTTPS', trusted), 'https');
  assert.equal(schemeOf('::1', 'https, http', trusted), 'https', 'the front nearest the buyer');
  assert.equal(schemeOf('203.0.113.9', 'https', trusted), 'http', 'a header from a peer that is not a listed front is not believed');
  assert.equal(schemeOf('127.0.0.1', 'https', []), 'http', 'no fronts listed, no header believed');
  assert.equal(schemeOf('127.0.0.1', 'javascript', trusted), 'http', 'only http or https');
  assert.equal(schemeOf('127.0.0.1', '', trusted), 'http');
});

test("behind a listed front that ends HTTPS, a 402's resource is the https address the buyer asked for", async () => {
  const resourceOf = async (w: World, headers: Record<string, string>) => {
    const response = await fetch(w.seller.url + '/v1/search', { headers });
    await response.arrayBuffer();
    assert.equal(response.status, 402);
    return decodePaymentRequiredHeader(response.headers.get('payment-required')!).resource?.url;
  };
  // fetch sets the Host header itself: the seller's own address here, the buyer's host name behind a real front.
  const front = { 'x-forwarded-proto': 'https' };
  const w = await world();
  const at = new URL(w.seller.url).host;
  assert.equal(await resourceOf(w, front), `https://${at}/v1/search`, 'the test connects from 127.0.0.1, a listed front by default');
  assert.equal(await resourceOf(w, {}), `http://${at}/v1/search`);
  const unlisted = await world((f) => (f.limits = { forwardedFrom: [] }));
  assert.equal(await resourceOf(unlisted, front), `http://${new URL(unlisted.seller.url).host}/v1/search`, 'from an address not listed, the header is not believed');
});

// --- Per source --------------------------------------------------------------

test('per source: past the limit a request is answered 429 before anything else, on free and priced routes alike', async () => {
  const w = await world((f) => (f.limits = { perSource: { requests: 3, seconds: 60 } }));
  const requirements = await required(w); // 1
  assert.equal((await send(w, { path: '/health' })).status, 200); // 2
  assert.equal((await send(w, { path: '/not-listed' })).status, 404); // 3
  const header = await buyer().pay(requirements);
  const before = snapshot(w);
  const refused = await send(w, { payment: header });
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.retryAfter) >= 1, 'it says when to come back');
  assert.match(refused.body, /nothing was charged/i);
  untouched(w, before);
  assert.equal((await send(w, { path: '/health' })).status, 429, 'free routes too: the API behind them is the seller\'s');
  assert.equal(w.api.requests.length, 1, 'the API saw the one free request let through');
  // Another source has its own allowance, and the payment the limit refused was not used: it buys once.
  const elsewhere = await send(w, { payment: header, from: '198.51.100.20' });
  assert.equal(elsewhere.status, 200, elsewhere.body);
  assert.equal(sold(w), 1);
});

test('per source: the front server\'s X-Forwarded-For is believed only from a listed address', async () => {
  const w = await world((f) => (f.limits = { perSource: { requests: 2, seconds: 60 }, forwardedFrom: [] }));
  assert.equal((await send(w, { path: '/health', from: '198.51.100.1' })).status, 200);
  assert.equal((await send(w, { path: '/health', from: '198.51.100.2' })).status, 200);
  assert.equal((await send(w, { path: '/health', from: '198.51.100.3' })).status, 429, 'a made-up header does not buy a new allowance');
});

test('per source: a flood of refused requests writes a few log lines, not one each', async () => {
  const w = await world((f) => (f.limits = { perSource: { requests: 2, seconds: 60 } }));
  const answers = await Promise.all(Array.from({ length: 200 }, () => send(w, { path: '/health' })));
  assert.equal(answers.filter((a) => a.status === 429).length, 198);
  // The refusals are picked by the words the proxy writes for one, not by the bare status: the line it writes at
  // start holds its port and the seller's address, both random here, and either can contain "429".
  const refusals = w.lines.filter((line) => line.includes(' 429 (rate limit per source)'));
  assert.ok(refusals.length >= 1 && refusals.length <= 2, `${refusals.length} lines`);
  for (const line of refusals) assert.doesNotMatch(line, /127\.0\.0\.1|::1/, 'a buyer\'s address on the network is not logged');
});

// --- Per buyer -------------------------------------------------------------

test('per buyer: past the limit a payment is answered 429 before the facilitator and the ledger, and other buyers go on', async () => {
  const w = await world((f) => (f.limits = { perSource: false, perBuyer: { requests: 2, seconds: 60 } }));
  const requirements = await required(w);
  const greedy = buyer();
  assert.equal((await send(w, { payment: await greedy.pay(requirements) })).status, 200);
  assert.equal((await send(w, { payment: await greedy.pay(requirements) })).status, 200);
  const third = await greedy.pay(requirements);
  const before = snapshot(w);
  const refused = await send(w, { payment: third });
  assert.equal(refused.status, 429);
  assert.match(refused.body, /buyer/);
  untouched(w, before);
  assert.equal((await send(w, { payment: await buyer().pay(requirements) })).status, 200, 'another buyer is not held back');
});

test('per buyer: a payment the limit refused is not used, and buys once when sent again later', async () => {
  // The limit is one payment a second, counted by the clock. On the machine's own clock the second payment is
  // refused only if it arrives within a second of the first, which a slow machine does not promise: it was let
  // through, 200 where 429, when that took longer. So the clock here is the test's. It is set before the proxy
  // starts, because the limit takes its clock when it is made, and it stands still until the test moves it on:
  // the second payment arrives in the same instant as the first, and the third 1.1 seconds later, exactly.
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const w = await world((f) => (f.limits = { perSource: false, perBuyer: { requests: 1, seconds: 1 } }));
    const requirements = await required(w);
    const payer = buyer();
    assert.equal((await send(w, { payment: await payer.pay(requirements) })).status, 200);
    const later = await payer.pay(requirements);
    assert.equal((await send(w, { payment: later })).status, 429);
    mock.timers.tick(1100);
    assert.equal((await send(w, { payment: later })).status, 200);
    assert.equal(sold(w), 2);
  } finally {
    mock.timers.reset();
  }
});

test('per buyer: only a signature proves a buyer, so forged payments and replays never use up a buyer\'s allowance', async () => {
  const w = await world((f) => (f.limits = { perSource: false, perBuyer: { requests: 2, seconds: 60 } }));
  const requirements = await required(w);
  const victim = buyer();
  const forger = buyer();
  // Payments that claim to be the victim's and are signed by someone else.
  for (let i = 0; i < 5; i++) {
    const forged = await victim.pay(requirements, { signer: forger.account });
    assert.equal((await send(w, { payment: forged })).status, 402);
  }
  const first = await victim.pay(requirements);
  assert.equal((await send(w, { payment: first })).status, 200);
  // The victim's own payment, replayed by anyone who saw it.
  for (let i = 0; i < 5; i++) assert.equal((await send(w, { payment: first })).status, 402);
  assert.equal((await send(w, { payment: await victim.pay(requirements) })).status, 200, 'the victim still has its second');
});

// --- The block list ----------------------------------------------------------

test('a blocked buyer is answered 403 before the facilitator and the ledger, however its address is written', async () => {
  const blocked = buyer();
  const w = await world((f) => (f.limits = { blockedBuyers: [blocked.address.toLowerCase()] }));
  const requirements = await required(w);
  const before = snapshot(w);
  const refused = await send(w, { payment: await blocked.pay(requirements) });
  assert.equal(refused.status, 403);
  assert.match(refused.body, /not taken here/);
  const shouted = await blocked.pay(requirements, { afterSigning: { from: `0x${blocked.address.slice(2).toUpperCase()}` } });
  assert.equal((await send(w, { payment: shouted })).status, 403);
  untouched(w, before);
  assert.equal((await send(w, { payment: await buyer().pay(requirements) })).status, 200, 'another buyer is served');
});

// --- Size and time ---------------------------------------------------------

test('a request body over the limit is answered 413 before the facilitator and the ledger, whether its size is declared or not', async () => {
  const w = await world((f) => (f.upstream.maxRequestBytes = 1000));
  const requirements = await required(w, '/v1/upload', 'POST');
  const header = await buyer().pay(requirements);
  const before = snapshot(w);
  assert.equal((await send(w, { path: '/v1/upload', method: 'POST', payment: header, body: 'x'.repeat(1001) })).status, 413);
  // Sent in pieces, with no Content-Length: counted as it arrives.
  const chunked = await new Promise<number>((resolve, reject) => {
    const url = new URL(`${w.seller.url}/v1/upload`);
    const req = httpRequest(url, { method: 'POST', headers: { 'payment-signature': header, 'transfer-encoding': 'chunked' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    for (let i = 0; i < 20; i++) req.write('y'.repeat(100));
    req.end();
  });
  assert.equal(chunked, 413);
  untouched(w, before);
  const fits = await send(w, { path: '/v1/upload', method: 'POST', payment: header, body: 'x'.repeat(1000) });
  assert.equal(fits.status, 200, 'the payment was not used: within the limit it buys once');
});

test('a request that arrives too slowly is cut off before anything is written', async () => {
  const w = await world(undefined, { limits: { settleMs: 3000, receiptMs: 1000, requestMs: 400 } });
  const requirements = await required(w, '/v1/upload', 'POST');
  const header = await buyer().pay(requirements);
  const before = snapshot(w);
  const status = await new Promise<number | 'closed'>((resolve) => {
    const req = httpRequest(new URL(`${w.seller.url}/v1/upload`), { method: 'POST', headers: { 'payment-signature': header, 'content-length': '100' } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', () => resolve('closed'));
    req.write('z'); // and the other 99 bytes never come
    setTimeout(() => {
      req.destroy();
      resolve('closed');
    }, 4000);
  });
  assert.ok(status === 408 || status === 'closed', `answered ${status}`);
  untouched(w, before);
});

test('an API slower than the limit on an authorization route: 504, cancelled before settle, nothing charged, its late answer never sent', async () => {
  const w = await world((f) => (f.upstream.timeoutSeconds = 1));
  w.api.answer = () => ({ status: 200, body: '{"late":true}', delayMs: 1500 });
  const header = await buyer().pay(await required(w));
  const answer = await send(w, { payment: header });
  assert.equal(answer.status, 504);
  assert.doesNotMatch(answer.body, /late/);
  assert.deepEqual(pathOf(saleOf(w, header)!), ['received', 'verified', 'cancelled']);
  assert.equal(w.facilitator.count('/settle'), 0, 'settle was never asked');
  assert.equal(w.facilitator.chain.executed.size, 0, 'no money moved');
});

test('an API slower than the limit on an upfront route: the money moved first, so it is paid and not delivered, and listed for refund', async () => {
  const w = await world((f) => (f.upstream.timeoutSeconds = 1));
  w.api.answer = () => ({ status: 200, body: '{"late":true}', delayMs: 1500 });
  const header = await buyer().pay(await required(w, '/v1/orders', 'POST'));
  const answer = await send(w, { path: '/v1/orders', method: 'POST', payment: header });
  assert.equal(answer.status, 504);
  const sale = saleOf(w, header)!;
  assert.deepEqual(pathOf(sale), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivery_failed']);
  assert.equal(sale.delivered, false, 'nothing delivered');
  assert.equal(w.facilitator.chain.executed.size, 1, 'the money moved, before the API was called');
});

test('the time limit is on the whole answer: an API that trickles is cut off at the limit, and its connection closed', async () => {
  // An API that starts answering at once, sends a byte every 100 ms, and never ends. So an answer can only come from the
  // limit, and no clock is read here: a slow machine is late with it, and that is no fault. A limit on the silence between
  // two bytes would never be reached.
  let closed = () => {};
  const closing = new Promise<true>((resolve) => (closed = () => resolve(true)));
  const slow = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    const timer = setInterval(() => res.write('.'), 100);
    res.on('close', () => {
      clearInterval(timer);
      closed();
    });
  });
  const within = async <T>(what: Promise<T>, why: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(why)), 30_000)));
    return Promise.race([what, late]).finally(() => clearTimeout(timer));
  };
  slow.listen(0, '127.0.0.1');
  await new Promise((resolve) => slow.once('listening', resolve));
  try {
    const w = await world((f) => {
      f.upstream.url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
      f.upstream.timeoutSeconds = 1;
    });
    const header = await buyer().pay(await required(w));
    assert.equal((await within(send(w, { payment: header }), 'the proxy is still reading an answer that never ends')).status, 504);
    assert.ok(await within(closing, 'the proxy answered, and left its connection to the API open'));
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});

// --- S2: a thousand replays at once ------------------------------------------

/** Payments sent a thousand times at once, the `i`th from `fromOf(i)`: every connection open first, then every request written in one turn. */
async function thousand(w: World, paymentOf: (i: number) => string, fromOf: (i: number) => string | undefined = () => undefined) {
  return burst(w.seller.url, '/v1/search', 1000, (i) => {
    const from = fromOf(i);
    return { 'payment-signature': paymentOf(i), ...(from !== undefined ? { 'x-forwarded-for': from } : {}) };
  });
}

/** One delivery, one call of the API, one /verify, one /settle, one transfer, one sale delivered once. */
function boughtOnce(w: World, header: string, answers: Array<{ status: number; body: string }>) {
  const delivered = answers.filter((a) => a.status === 200);
  assert.equal(delivered.length, 1, 'one delivery');
  assert.match(delivered[0]!.body, /"answer":42/);
  for (const a of answers.filter((a) => a.status !== 200)) {
    assert.ok(a.status === 402 || a.status === 429, `a copy was answered ${a.status}`);
    assert.doesNotMatch(a.body, /"answer":42/, 'no copy carried the answer');
  }
  assert.equal(sold(w), 1, 'the API was called once');
  assert.equal(w.facilitator.count('/verify'), 1, 'verified once');
  assert.equal(w.facilitator.count('/settle'), 1, 'settled once');
  assert.equal(w.facilitator.chain.executed.size, 1, 'one transfer');
  const all = sales(w);
  assert.equal(all.length, 1, 'one sale');
  const sale = saleOf(w, header)!;
  assert.equal(sale.facts.filter((fact) => fact === 'delivered').length, 1, 'delivered once');
  const lines = readFileSync(w.ledger, 'utf8').trim().split('\n');
  assert.ok(lines.length <= 8, `the ledger holds ${lines.length} lines: the copies wrote none`);
}

test('S2: a new payment replayed a thousand times at once, with no rate limit, buys one delivery', async () => {
  const w = await world((f) => (f.limits = NO_LIMITS));
  const header = await buyer().pay(await required(w));
  const answers = await thousand(w, () => header);
  boughtOnce(w, header, answers);
  assert.equal(answers.filter((a) => a.status === 402).length, 999);
});

test('S2: a thousand replays at once from a thousand sources, under the default limits, buy one delivery', async () => {
  const w = await world();
  const header = await buyer().pay(await required(w));
  const answers = await thousand(w, () => header, (i) => `198.51.${Math.floor(i / 250)}.${i % 250}`);
  boughtOnce(w, header, answers);
  assert.equal(answers.filter((a) => a.status === 429).length, 0, 'every source was within its own limit, and the buyer\'s was used once');
});

test('S2: a thousand replays at once from one source, under the default limits, buy one delivery, and most are turned away before anything', async () => {
  const w = await world();
  const header = await buyer().pay(await required(w));
  const started = Date.now();
  const answers = await thousand(w, () => header);
  // The source's bucket holds 120, one already spent on the 402, and refills two a second while the copies are handled.
  const allowance = 119 + Math.ceil(((Date.now() - started) / 1000) * 2);
  boughtOnce(w, header, answers);
  const letThrough = answers.filter((a) => a.status !== 429).length;
  assert.ok(letThrough <= allowance, `${letThrough} copies were let through, and the source's allowance was ${allowance}: the rest were turned away, 429`);
});

test('S2: a delivered payment replayed a thousand times at once, written a thousand ways, buys nothing more', async () => {
  const w = await world((f) => (f.limits = NO_LIMITS));
  const header = await buyer().pay(await required(w));
  assert.equal((await send(w, { payment: header })).status, 200);
  const payment = decodePaymentSignatureHeader(header) as any;
  const respelled = (i: number) => {
    const auth = { ...payment.payload.authorization };
    // The same authorisation: the nonce and the payer in other letter cases, or as it was.
    if (i % 3 === 1) auth.nonce = `0x${auth.nonce.slice(2).toUpperCase()}`;
    if (i % 3 === 2) auth.from = auth.from.toLowerCase();
    return encodePaymentSignatureHeader({ ...payment, payload: { ...payment.payload, authorization: auth } });
  };
  const answers = await thousand(w, respelled);
  assert.equal(answers.filter((a) => a.status === 200).length, 0, 'no second delivery');
  for (const a of answers) assert.equal(a.status, 402);
  assert.equal(sold(w), 1);
  assert.equal(w.facilitator.count('/verify'), 1);
  assert.equal(w.facilitator.count('/settle'), 1);
  assert.equal(sales(w).length, 1);
});
