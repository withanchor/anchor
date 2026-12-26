/**
 * The buyer's wait and the seller's time (docs/seller.md section 5, "Time").
 *
 * Anchor's seller may call the API for up to `upstream.timeoutSeconds`, then
 * settle for up to `SETTLE_SECONDS`, then read the receipt for up to
 * `RECEIPT_SECONDS`. A buyer may stop waiting before all that is done. What
 * the proxy does about it:
 *
 *   1. Before `settling` is written: a buyer whose connection has closed is
 *      not charged. The sale is `cancelled` and settle is never asked.
 *   2. At the same point, on an `authorization` route: when less of the
 *      authorisation's validity is left than settle, the receipt read and
 *      the margin need (`SETTLE_VALIDITY_SECONDS`, 35), the same. This is
 *      what covers a slow `/verify`.
 *   3. When the answer is to be sent and the connection has closed:
 *      `delivery_failed` is recorded, never `delivered`.
 *
 * Real here: the proxy, Anchor's x402 adapter, the engine, both ledgers,
 * HTTP, EIP-712 signing. Faked: the facilitator and the chain. No network is
 * touched. The buyer's wait is scaled down to 400 ms, and the API answers
 * when the test lets it: once the buyer has gone.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkSaleLedger, Engine, Ledger, SaleLedger, signPolicy, type Sale } from '@withanchor/core';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { DEFAULT_HTTP_TIMEOUT_MS, DEFAULT_MAX_VALIDITY_SECONDS, fetchOnNewConnection, X402Adapter } from '@withanchor/x402';
import {
  BUYER_VALIDITY_SECONDS,
  DEFAULT_UPSTREAM_LIMITS,
  MARGIN_SECONDS,
  parseSellerConfig,
  RECEIPT_SECONDS,
  SETTLE_SECONDS,
  SETTLE_VALIDITY_SECONDS,
  startSeller,
  type RunningSeller,
  type SellerConfig,
} from '../src/index.ts';
import { buyer, FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, until, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const wallet = privateKeyToAccount(generatePrivateKey());
const developer = generateKeyPairSync('ed25519');
const PRICE = '10000'; // 0.01 USDC

/**
 * The buyer's wait, scaled down. This buyer is given a limit of its own, as a caller may, and so leaves while its
 * authorisation can still be used. Left to itself, Anchor's buyer waits until the authorisation expires.
 */
const BUYER_WAITS_MS = 400;

const file = (timeoutSeconds?: number) => ({
  version: 1,
  upstream: { url: 'http://127.0.0.1:1', ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) },
  listen: { port: 0 },
  payTo: PAY_TO,
  facilitator: { use: 'payai' },
  routes: [{ method: 'GET', path: '/v1/slow', price: '0.01' }],
  refunds: { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:payments@example.com', windowDays: 7 },
});

test('the limits, paired: the seller sends its answer before the authorisation expires or does not charge, and the buyer waits until it expires', () => {
  assert.equal(BUYER_VALIDITY_SECONDS, DEFAULT_MAX_VALIDITY_SECONDS, 'the seller is held to the validity the buyer signs for');
  const validity = DEFAULT_MAX_VALIDITY_SECONDS;
  assert.equal(validity, 60);

  // The most the file may give the API: whatever fits the authorisation's validity.
  const longest = BUYER_VALIDITY_SECONDS - SETTLE_SECONDS - RECEIPT_SECONDS - MARGIN_SECONDS - 1;
  assert.equal(longest, 24);
  assert.equal(parseSellerConfig(JSON.stringify(file(longest)), {}).upstream.timeoutSeconds, longest);
  assert.throws(() => parseSellerConfig(JSON.stringify(file(longest + 1)), {}), /no buyer that signs for 60 seconds could pay/);

  // The seller's side. Settle is asked only while this much validity is left,
  // whatever came before it (the API, and a /verify that is in no sum):
  assert.equal(SETTLE_VALIDITY_SECONDS, SETTLE_SECONDS + RECEIPT_SECONDS + MARGIN_SECONDS);
  // so the answer is sent at least the margin before the authorisation expires.
  const sentBeforeExpiry = SETTLE_VALIDITY_SECONDS - SETTLE_SECONDS - RECEIPT_SECONDS;
  assert.equal(sentBeforeExpiry, MARGIN_SECONDS);
  assert.ok(sentBeforeExpiry > 0, 'an answer the seller charges for is sent before the authorisation expires');

  // The buyer's side. Anchor's buyer waits for a paid answer until the
  // authorisation expires (packages/x402/test/wait.test.ts holds it to that),
  // so the two agree, up to the margin's worth of difference between clocks.
  const answerSentBy = (upstream: number) => upstream + SETTLE_SECONDS + RECEIPT_SECONDS;
  assert.equal(answerSentBy(longest), 54);
  assert.ok(answerSentBy(longest) < validity, 'at the longest limit, the answer is sent while the buyer still waits');
  assert.equal(answerSentBy(DEFAULT_UPSTREAM_LIMITS.timeoutSeconds), 45);

  // What is left: a buyer that waits less than the validity. Anchor's buyers
  // before this change waited 30 seconds, which is what reading a price is
  // still given. Such a buyer is not charged if it has gone before settle is
  // asked; if it leaves while settle is in flight it is charged, and the sale
  // records `delivery_failed` (the last test of this file).
  const olderBuyerWaits = DEFAULT_HTTP_TIMEOUT_MS / 1000;
  assert.equal(olderBuyerWaits, 30);
  assert.ok(answerSentBy(DEFAULT_UPSTREAM_LIMITS.timeoutSeconds) > olderBuyerWaits, 'an older buyer can still have gone when the answer is ready');
});

interface World {
  api: Api;
  facilitator: Facilitator;
  seller: RunningSeller;
  salesFile: string;
  lines: string[];
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.seller.close();
    w.api.close();
    w.facilitator.close();
  }
});

/** A proxy in front of an API, with one `authorization` route and one `upfront` route. `now` is the proxy's clock, in seconds. */
async function world(now?: () => number): Promise<World> {
  const api = await startApi();
  const facilitator = await startFacilitator();
  const config: SellerConfig = parseSellerConfig(
    JSON.stringify({ ...file(), upstream: { url: api.url }, routes: [{ method: 'GET', path: '/v1/slow', price: '0.01' }, { method: 'GET', path: '/v1/first', price: '0.01', flow: 'upfront' }] }),
    {},
  );
  const salesFile = freshLedger();
  const lines: string[] = [];
  const seller = await startSeller(config, {
    env: {},
    ledger: salesFile,
    facilitatorUrl: facilitator.url,
    chain: facilitator.chain,
    finalised: new FinalisedChain(facilitator.chain),
    confirmEveryMs: 0,
    log: (line) => lines.push(line),
    ...(now ? { now } : {}),
  });
  const w = { api, facilitator, seller, salesFile, lines };
  worlds.push(w);
  return w;
}

const sales = (w: World) => SaleLedger.read(w.salesFile, { network: { id: NETWORK.id, realFunds: false }, payTo: PAY_TO });
/** The states a sale went through, and its facts, in the order written. */
const pathOf = (sale: Sale) => sale.history.map((event) => (event.kind ? `+${event.kind}` : event.to));
const WHAT_WAS_PAID_FOR = { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ posts: ['what was paid for'] }) };
/** How many connections to the proxy are open. A connection counts until the proxy's end of it has closed. */
const openConnections = (w: World) => new Promise<number>((resolve, reject) => w.seller.server.getConnections((error, count) => (error ? reject(error) : resolve(count))));

/** What a route asks for, from its 402 answer. */
async function required(w: World, path: string): Promise<Requirements> {
  const response = await fetch(w.seller.url + path);
  await response.arrayBuffer();
  assert.equal(response.status, 402);
  return decodePaymentRequiredHeader(response.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
}

/** Send a paid request and close the connection once `when` holds, as a buyer that stops waiting does. */
async function sendAndLeave(w: World, path: string, header: string, when: () => boolean): Promise<void> {
  const leaving = new AbortController();
  const pending = fetch(w.seller.url + path, { headers: { 'payment-signature': header }, signal: leaving.signal }).then((response) => response.arrayBuffer()).catch(() => undefined);
  await until(when);
  leaving.abort();
  await pending;
}

test('end to end: Anchor\'s buyer stops waiting before the API has answered, and it is not charged', async () => {
  // Who is first, the buyer leaving or the API answering, is what this test is about, so it is not left to the
  // clock. It was: the API took 1.2 seconds and the buyer's whole payment (its ledger, reading the price, signing,
  // then the 400 ms wait) was timed against that, and on a slow machine the payment took 1.4 seconds with the wait
  // itself on time. Now the API holds its answer until the test lets it go, which it does once the buyer has given
  // up and the proxy's end of the buyer's connection has closed.
  const w = await world();
  let letTheApiAnswer!: () => void;
  const buyerHasGone = new Promise<void>((resolve) => (letTheApiAnswer = resolve));
  let apiAnswered = false;
  w.api.answer = async () => {
    await buyerHasGone;
    apiAnswered = true;
    return WHAT_WAS_PAID_FOR;
  };

  // The buyer reaches the seller as the adapter does by default, on a new connection for each request, with two
  // things kept from the clock. Its limit is the wait for the paid answer, so reading the price is not held to it:
  // a price read that took longer would end the payment before anything was sent. And when the limit ends the
  // wait, the buyer leaves once the API has the request: this is a buyer that did not wait for the API, not one
  // that left before the proxy had called it.
  const reach: typeof fetch = (input, init) => {
    if (!new Headers(init?.headers).has('PAYMENT-SIGNATURE')) return fetchOnNewConnection(input, { ...init, signal: null });
    const limit = init!.signal!;
    const leaving = new AbortController();
    const leave = () => leaving.abort(limit.reason);
    limit.addEventListener('abort', () => void until(() => w.api.requests.length === 1, 30_000).then(leave, leave), { once: true });
    return fetchOnNewConnection(input, { ...init, signal: leaving.signal });
  };

  const received: string[] = [];
  const adapter = new X402Adapter({
    signer: wallet,
    chain: w.facilitator.chain,
    network: NETWORK.id,
    asset: USDC,
    fetch: reach,
    httpTimeoutMs: BUYER_WAITS_MS,
    onDelivered: async (_reference, response) => void received.push(await response.text()),
  });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'buyer-wait-')), 'buyer.ledger.jsonl'));
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  const rule = signPolicy(
    { id: 'pol_buyer_wait', version: 1, agentId: 'agent_1', asset: 'USDC', maxPerPayment: PRICE, maxTotal: PRICE, allowedDestinations: [PAY_TO], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' },
    developer.privateKey,
  );

  const { payment } = await engine.pay({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: PAY_TO, amount: PRICE, asset: 'USDC', resource: `${w.seller.url}/v1/slow` }, rule);

  // The buyer: it gave up, and says it does not know. That is the rule, and it holds.
  assert.equal(payment.state, 'unknown');
  assert.equal(payment.submissions, 1);
  assert.equal(w.api.requests.length, 1, 'the API had the request when the buyer gave up');
  assert.equal(apiAnswered, false, 'the buyer had gone before the API answered');

  // The seller: its API answers, it finds the buyer gone, and it does not settle.
  // The buyer's was the only connection to the proxy: none is left once the proxy's end of it has closed.
  for (let pauses = 0; (await openConnections(w)) > 0; pauses += 1) {
    if (pauses === 6000) assert.fail("the proxy's end of the buyer's connection did not close");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  letTheApiAnswer();
  await until(() => sales(w).some((sale) => sale.state === 'cancelled'));
  const [sale] = sales(w);
  assert.equal(sales(w).length, 1);
  assert.deepEqual(pathOf(sale!), ['received', 'verified', 'cancelled']);
  assert.match(sale!.history.at(-1)!.note ?? '', /buyer.*closed.*settle was never asked/);
  assert.equal(w.api.requests.length, 1, 'the API was called once');
  assert.equal(w.facilitator.count('/settle'), 0, 'settle was never asked');
  assert.equal(w.facilitator.chain.transfers, 0, 'no money moved');
  assert.equal(sale!.delivered, false);
  assert.deepEqual(received, [], 'the buyer received nothing');
  assert.ok(w.lines.some((line) => /buyer had gone.*not settled, nothing charged/.test(line)), 'the proxy says so, once');

  // The buyer again: recovery asks the chain, sends nothing, and finds the authorisation expired unused.
  const asked = w.api.requests.length;
  await engine.recover();
  assert.equal(ledger.get(payment.id)!.state, 'unknown', 'not decided while the authorisation could still be used');
  w.facilitator.chain.now += 3600;
  await engine.recover();
  const after = ledger.get(payment.id)!;
  assert.equal(after.state, 'failed', 'no money moved, and the chain says so');
  assert.equal(after.submissions, 1, 'I3: it was sent once');
  assert.equal(w.api.requests.length, asked, 'recovery sent the seller nothing');
  ledger.close();
});

test('an upfront route too: a buyer that leaves before settle is asked is not charged, and the API is not called', async () => {
  const w = await world();
  w.facilitator.verifyDelayMs = 400;
  const header = await buyer().pay(await required(w, '/v1/first'));
  await sendAndLeave(w, '/v1/first', header, () => w.facilitator.count('/verify') === 1);
  await until(() => sales(w).some((sale) => sale.state === 'cancelled'));
  assert.deepEqual(pathOf(sales(w)[0]!), ['received', 'verified', 'cancelled']);
  assert.equal(w.facilitator.count('/settle'), 0, 'settle was never asked');
  assert.equal(w.facilitator.chain.transfers, 0);
  assert.equal(w.api.requests.length, 0, 'the API was not called');
});

test('too little validity left when settle would be asked: cancelled, 402, nothing charged; with enough left it is sold', async () => {
  // The proxy's clock, which a test can move: a slow /verify, without the wait.
  let ahead = 0;
  const w = await world(() => Math.floor(Date.now() / 1000) + ahead);
  assert.equal(SETTLE_VALIDITY_SECONDS, SETTLE_SECONDS + RECEIPT_SECONDS + MARGIN_SECONDS);
  assert.equal(SETTLE_VALIDITY_SECONDS, 35);
  const requirements = await required(w, '/v1/slow');
  const pay = async (verifyTakes: number) => {
    ahead = 0;
    w.facilitator.onRequest = (path) => {
      if (path === '/verify') ahead = verifyTakes;
    };
    // Signed for 60 seconds, so 60 are left on arrival: more than the 50 the default configuration asks.
    const response = await fetch(`${w.seller.url}/v1/slow`, { headers: { 'payment-signature': await buyer().pay(requirements) } });
    return { status: response.status, reason: response.headers.get('payment-required') ? String(decodePaymentRequiredHeader(response.headers.get('payment-required')!).error) : '', body: await response.text() };
  };

  // 60 - 28 = 32 seconds left: less than the 35 that settle, the receipt read and the margin need.
  const late = await pay(28);
  assert.equal(late.status, 402);
  assert.match(late.reason, /^authorization_expires_too_soon: .*35 seconds.*Nothing was charged/);
  assert.deepEqual(pathOf(sales(w)[0]!), ['received', 'verified', 'cancelled']);
  assert.match(sales(w)[0]!.history.at(-1)!.note ?? '', /validity.*settle was never asked/);
  assert.equal(w.facilitator.count('/settle'), 0, 'settle was never asked');
  assert.equal(w.facilitator.chain.transfers, 0);

  // 60 - 20 = 40 seconds left: enough.
  const inTime = await pay(20);
  assert.equal(inTime.status, 200);
  assert.match(inTime.body, /"answer":42/);
  assert.equal(w.facilitator.count('/settle'), 1);
  assert.equal(sales(w)[1]!.delivered, true);
});

test('the buyer leaves while settle is in flight: the money moved, and the sale records delivery_failed, never delivered', async () => {
  const w = await world();
  w.facilitator.settleDelayMs = 500;
  const header = await buyer().pay(await required(w, '/v1/slow'));
  await sendAndLeave(w, '/v1/slow', header, () => w.facilitator.count('/settle') === 1);
  await until(() => sales(w).some((sale) => sale.facts.includes('delivery_failed') || sale.delivered));
  const [sale] = sales(w);
  assert.deepEqual(pathOf(sale!), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivery_failed']);
  assert.equal(sale!.delivered, false, 'nothing is recorded as delivered');
  assert.match(sale!.history.at(-1)!.note ?? '', /buyer.*closed/);
  assert.equal(w.facilitator.chain.transfers, 1, 'the money moved: settle was already asked when the buyer left');
  assert.ok(w.lines.some((line) => /paid and not delivered/.test(line)), 'the proxy lists it');
  assert.deepEqual(checkSaleLedger(w.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);
});
