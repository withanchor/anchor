/**
 * The seller's sales ledger and the confirmation of each settlement from a
 * finalised read (PLAN-4 task 4.6.3, docs/seller.md sections 4 and 5).
 *
 * Every state and every fact the proxy writes, each reached through the
 * proxy itself; a kill at each point of a sale, after which the ledger
 * reopens and says what happened; the facilitator that says "settled" with
 * no transfer, which ends `unconfirmed`, is reported and stops the priced
 * routes until a person starts the proxy again.
 *
 * A kill is the proxy closed while a sale is at a point: its ledger is
 * closed with it, so whatever the sale's work does next writes nothing,
 * which is where a killed process would have stopped too. Then a new proxy
 * opens the same ledger.
 *
 * All offline: the facilitator, the chain and the chain read at its
 * finalised block are the fakes in world.ts.
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { checkSaleLedger, SaleLedger, TORN_SUFFIX, type Sale } from '@withanchor/core';
import { saleKey } from '@withanchor/x402';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseSellerConfig, SellerStartRefused, startSeller, type RunningSeller, type SellerConfig, type StartOptions } from '../src/index.ts';
import { buyer, FinalisedChain, NETWORK, startApi, startFacilitator, until, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

const SELLER = privateKeyToAccount(generatePrivateKey()).address;

function configFor(apiUrl: string, edit: (file: any) => void = () => {}): SellerConfig {
  const file: any = {
    version: 1,
    upstream: { url: apiUrl },
    listen: { port: 0 },
    payTo: SELLER,
    routes: [
      { method: 'GET', path: '/v1/search', price: '0.01' },
      { method: 'POST', path: '/v1/orders', price: '0.25', flow: 'upfront' },
      { method: 'GET', path: '/health', free: true },
    ],
    refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
  };
  edit(file);
  return parseSellerConfig(JSON.stringify(file), {});
}

interface World {
  api: Api;
  facilitator: Facilitator;
  final: FinalisedChain;
  ledger: string;
  lines: string[];
  sellers: RunningSeller[];
  config: SellerConfig;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) {
    for (const seller of world.sellers) await seller.close();
    world.api.close();
    world.facilitator.close();
  }
});

async function world(edit?: (file: any) => void): Promise<World> {
  const api = await startApi();
  const facilitator = await startFacilitator();
  const w: World = {
    api,
    facilitator,
    final: new FinalisedChain(facilitator.chain),
    ledger: join(mkdtempSync(join(tmpdir(), 'seller-ledger-')), 'sales.ledger.jsonl'),
    lines: [],
    sellers: [],
    config: configFor(api.url, edit),
  };
  worlds.push(w);
  return w;
}

async function start(w: World, extra: Partial<StartOptions> = {}): Promise<RunningSeller> {
  const seller = await startSeller(w.config, {
    env: {},
    ledger: w.ledger,
    facilitatorUrl: w.facilitator.url,
    chain: w.facilitator.chain,
    finalised: w.final,
    confirmEveryMs: 0,
    log: (line) => w.lines.push(line),
    limits: { settleMs: 3000, receiptMs: 1000 },
    ...extra,
  });
  w.sellers.push(seller);
  return seller;
}

async function required(seller: RunningSeller, path = '/v1/search', method = 'GET'): Promise<Requirements> {
  const response = await fetch(seller.url + path, { method });
  await response.arrayBuffer();
  assert.equal(response.status, 402);
  return decodePaymentRequiredHeader(response.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
}

async function send(seller: RunningSeller, header: string, path = '/v1/search', method = 'GET') {
  const response = await fetch(seller.url + path, { method, headers: { 'payment-signature': header } });
  return { status: response.status, body: await response.text() };
}

const bindingOf = (w: World) => ({ network: { id: NETWORK.id, realFunds: false }, payTo: SELLER });
const keyOf = (header: string) => {
  const auth = (decodePaymentSignatureHeader(header) as any).payload.authorization;
  return saleKey(NETWORK.id, USDC, auth.from, auth.nonce);
};
/** The sale for a payment, as the ledger on disk says now. */
const saleOf = (w: World, header: string): Sale => {
  const sale = SaleLedger.read(w.ledger, bindingOf(w)).find((s) => s.request.key === keyOf(header));
  assert.ok(sale, 'the sale is in the ledger');
  return sale;
};
/** The states a sale went through, and its facts, in the order written. */
const pathOf = (sale: Sale) => sale.history.map((event) => (event.kind ? `+${event.kind}` : event.to));
const clean = (w: World) => assert.deepEqual(checkSaleLedger(w.ledger, { network: NETWORK.id, payTo: SELLER }).findings, []);
const sold = (w: World) => w.api.requests.filter((r) => r.url.startsWith('/v1/')).length;
/** Past the authorisation's validity, in chain time. */
const expire = (w: World) => {
  w.facilitator.chain.now += 3600;
};

test('a paid request: received, verified, settling, claimed, seen, delivered; confirmed only once the chain is final', async () => {
  const w = await world();
  w.final.behind = 10_000;
  const seller = await start(w);
  const header = await buyer().pay(await required(seller));
  const answer = await send(seller, header);
  assert.equal(answer.status, 200);
  const sale = saleOf(w, header);
  assert.deepEqual(pathOf(sale), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivered']);
  const transaction = [...w.facilitator.chain.executed.keys()][0]!;
  assert.equal(sale.transaction, transaction);
  assert.equal(sale.delivery?.bytes, Buffer.byteLength(answer.body));
  assert.equal(sale.request.authorised, '10000');
  assert.equal(sale.request.payTo, SELLER);
  assert.match(sale.request.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(sale.history.find((e) => e.kind === 'seen')?.finalised, false);

  await seller.confirm();
  assert.equal(saleOf(w, header).state, 'claimed', 'not final yet: still a claim');
  w.final.behind = 0;
  await seller.confirm();
  const confirmed = saleOf(w, header);
  assert.equal(confirmed.state, 'confirmed');
  assert.deepEqual(confirmed.amounts, { authorised: '10000', settled: '10000', refunded: '0' });
  const line = confirmed.history.at(-1)!;
  assert.equal(line.source, 'chain');
  assert.equal(line.finalised, true);
  assert.equal(line.transaction, transaction);
  assert.equal(confirmed.facts.includes('delivery_failed'), false);
  clean(w);
});

test('refused by the facilitator: received, refused; settle never asked; once expired, expired_unused', async () => {
  const w = await world();
  const seller = await start(w);
  w.facilitator.facilitator.mode = 'refuse';
  const header = await buyer().pay(await required(seller));
  assert.equal((await send(seller, header)).status, 402);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'refused']);
  assert.equal(w.facilitator.count('/settle'), 0);
  assert.equal(sold(w), 0);
  await seller.confirm();
  assert.deepEqual(saleOf(w, header).facts, [], 'not closed before it expires');
  expire(w);
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'refused', '+expired_unused']);
  clean(w);
});

test('the API fails: verified, cancelled, nothing charged; an authorisation used anyway is a late payment', async () => {
  const w = await world();
  const seller = await start(w);
  w.api.answer = () => ({ status: 500, body: 'broken' });
  const header = await buyer().pay(await required(seller));
  const answer = await send(seller, header);
  assert.equal(answer.status, 500, 'the API\'s own failure, passed back');
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'cancelled']);
  assert.equal(w.facilitator.count('/settle'), 0);
  // A facilitator settles it all the same, without being asked.
  w.facilitator.chain.execute((decodePaymentSignatureHeader(header) as any).payload.authorization);
  expire(w);
  await seller.confirm();
  const sale = saleOf(w, header);
  assert.deepEqual(pathOf(sale), ['received', 'verified', 'cancelled', '+late_payment']);
  assert.equal(sale.history.at(-1)!.amount, '10000');
  clean(w);
});

test('/verify never answered: cancelled, 503, nothing charged, and the authorisation is not taken again', async () => {
  const w = await world();
  const seller = await start(w);
  const header = await buyer().pay(await required(seller));
  w.facilitator.down = true;
  assert.equal((await send(seller, header)).status, 503);
  w.facilitator.down = false;
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'cancelled']);
  assert.equal((await send(seller, header)).status, 402, 'one authorisation is one sale, whatever became of it');
  assert.equal(sold(w), 0);
  clean(w);
});

test('a settle that fails after moving the money: unknown, no delivery; then confirmed by the chain alone, and listed as paid and not delivered', async () => {
  const w = await world();
  w.final.behind = 10_000;
  const seller = await start(w);
  w.facilitator.settleThenFail = true;
  const header = await buyer().pay(await required(seller));
  assert.equal((await send(seller, header)).status, 402);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'unknown']);
  assert.equal(w.facilitator.chain.executed.size, 1, 'the money moved');
  await seller.confirm();
  assert.equal(saleOf(w, header).state, 'unknown', 'not until the chain is final');
  w.final.behind = 0;
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'unknown', 'confirmed', '+delivery_failed']);
  assert.equal(seller.stopped(), undefined, 'a settle that failed is not a false claim');
  clean(w);
});

test('a settle that fails and moved nothing: unknown, then failed once it has expired at the finalised block', async () => {
  const w = await world();
  const seller = await start(w);
  w.facilitator.settleFails = true;
  const header = await buyer().pay(await required(seller));
  assert.equal((await send(seller, header)).status, 402);
  await seller.confirm();
  assert.equal(saleOf(w, header).state, 'unknown', 'it can still be used: not decided');
  expire(w);
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'unknown', 'failed']);
  clean(w);
});

test('a facilitator says "settled" with no transfer: no delivery, unconfirmed (settlement_unconfirmed), reported, and priced routes stop until a restart', async () => {
  const w = await world();
  let seller = await start(w);
  const fake = `0x${'ee'.repeat(32)}`;
  w.facilitator.claimTransaction = fake;
  const requirements = await required(seller);
  const header = await buyer().pay(requirements);
  const answer = await send(seller, header);
  assert.equal(answer.status, 402);
  const calls = sold(w);
  assert.match(answer.body, /settlement_unconfirmed/);
  assert.equal(saleOf(w, header).state, 'claimed');
  assert.equal(saleOf(w, header).delivered, false);
  await seller.confirm();
  assert.equal(saleOf(w, header).state, 'claimed', 'it could still be settled before it expires');
  expire(w);
  await seller.confirm();
  const sale = saleOf(w, header);
  assert.deepEqual(pathOf(sale), ['received', 'verified', 'settling', 'claimed', 'unconfirmed']);
  assert.equal(sale.transaction, fake);
  assert.equal(sale.amounts.settled, undefined);

  // Reported: a line naming the sale, the facilitator (Base Sepolia's default, x402org) and the transaction, and the reason priced routes stopped.
  const report = w.lines.find((line) => line.includes('UNCONFIRMED'));
  assert.ok(report?.includes(sale.id) && report.includes('settlement_unconfirmed') && report.includes(fake) && report.includes('x402org'), report);
  assert.match(seller.stopped() ?? '', new RegExp(sale.id));

  // Stopped: a new payment is not taken and the API is not called; free routes go on.
  w.facilitator.claimTransaction = undefined;
  const next = await buyer().pay(requirements);
  const refused = await send(seller, next);
  assert.equal(refused.status, 503);
  assert.match(refused.body, /stopped taking payments/);
  assert.equal(sold(w), calls, 'the API is not called for it');
  assert.equal((await fetch(`${seller.url}/health`)).status, 200);

  // A person starts it again: priced routes open, and the sale is still reported.
  await seller.close();
  w.lines.length = 0;
  seller = await start(w);
  assert.equal(seller.stopped(), undefined);
  assert.ok(w.lines.some((line) => line.includes(sale.id) && line.includes('unconfirmed')), 'reported again at start');
  w.facilitator.chain.now -= 3600; // back to the wall clock, which the next buyer signs against
  assert.equal((await send(seller, await buyer().pay(await required(seller)))).status, 200);
  assert.equal(saleOf(w, header).state, 'unconfirmed');
  clean(w);
});

test('under "facilitator" delivery a false "settled" is delivered, and is still never confirmed: it ends unconfirmed and stops the proxy', async () => {
  const w = await world((file) => (file.delivery = 'facilitator'));
  const seller = await start(w);
  w.facilitator.claimTransaction = `0x${'ef'.repeat(32)}`;
  const header = await buyer().pay(await required(seller));
  assert.equal((await send(seller, header)).status, 200);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'claimed', '+delivered']);
  expire(w);
  await seller.confirm();
  assert.equal(saleOf(w, header).state, 'unconfirmed');
  assert.ok(seller.stopped());
  clean(w);
});

test('a transaction already counted for one sale pays for no other: no delivery, and the second ends unconfirmed', async () => {
  const w = await world();
  const seller = await start(w);
  const first = await buyer().pay(await required(seller));
  assert.equal((await send(seller, first)).status, 200);
  const transaction = saleOf(w, first).transaction!;
  w.facilitator.claimTransaction = transaction;
  const second = await buyer().pay(await required(seller));
  const answer = await send(seller, second);
  assert.equal(answer.status, 402);
  assert.match(answer.body, /another sale/);
  expire(w);
  await seller.confirm();
  assert.equal(saleOf(w, first).state, 'confirmed');
  assert.equal(saleOf(w, second).state, 'unconfirmed');
  clean(w);
});

test('upfront: settled, then the API fails: paid and not delivered (delivery_failed), then confirmed', async () => {
  const w = await world();
  const seller = await start(w);
  w.api.answer = () => ({ status: 503, body: 'down' });
  const header = await buyer().pay(await required(seller, '/v1/orders', 'POST'));
  assert.equal((await send(seller, header, '/v1/orders', 'POST')).status, 503);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivery_failed']);
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)).slice(-1), ['confirmed']);
  assert.equal(saleOf(w, header).facts.filter((f) => f === 'delivery_failed').length, 1, 'listed once');
  clean(w);
});

test('the receipt cannot be read in time: claimed, no delivery; the confirmer confirms it and lists it as paid and not delivered', async () => {
  const w = await world();
  const seller = await start(w, { chain: { transferIn: async () => Promise.reject(new Error('rpc down')) } });
  const header = await buyer().pay(await required(seller));
  assert.equal((await send(seller, header)).status, 402);
  assert.equal(saleOf(w, header).state, 'claimed');
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'claimed', 'confirmed', '+delivery_failed']);
  clean(w);
});

test('the chain cannot be read at the finalised block: nothing is decided, and nothing is guessed', async () => {
  const w = await world();
  const seller = await start(w);
  w.facilitator.settleFails = true;
  const header = await buyer().pay(await required(seller));
  await send(seller, header);
  w.final.fails = true;
  expire(w);
  await seller.confirm();
  assert.equal(saleOf(w, header).state, 'unknown');
  w.final.fails = false;
  await seller.confirm();
  assert.equal(saleOf(w, header).state, 'failed');
});

test('check 7 is on the ledger: after a restart, an authorisation offered before is refused, and the API and settle are not asked again', async () => {
  const w = await world();
  let seller = await start(w);
  const header = await buyer().pay(await required(seller));
  assert.equal((await send(seller, header)).status, 200);
  await seller.close();
  seller = await start(w);
  const again = await send(seller, header);
  assert.equal(again.status, 402);
  assert.match(again.body, /already/);
  assert.equal(sold(w), 1);
  assert.equal(w.facilitator.count('/settle'), 1);
  assert.equal(w.facilitator.count('/verify'), 1);
});

/** Start a sale, stop the proxy once `at` says it has reached its point, and return what a new proxy on the same ledger finds. */
async function killedAt(w: World, at: () => boolean, extra: Partial<StartOptions> = {}): Promise<{ header: string; before: Buffer }> {
  const seller = await start(w, extra);
  const header = await buyer().pay(await required(seller));
  const pending = send(seller, header).catch(() => undefined);
  await until(at);
  await seller.close();
  await pending;
  return { header, before: readFileSync(w.ledger) };
}

/** What a restart must leave: the old lines as they were, every line legal. */
function tellsTheTruth(w: World, before: Buffer) {
  assert.ok(readFileSync(w.ledger).subarray(0, before.length).equals(before), 'nothing written before is changed');
  clean(w);
}

test('killed at /verify: the sale reopens received and is cancelled; nothing settled, the API not called; later expired_unused', async () => {
  const w = await world();
  w.facilitator.verifyDelayMs = 300;
  const { header, before } = await killedAt(w, () => w.facilitator.count('/verify') === 1);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received']);
  const seller = await start(w);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'cancelled']);
  assert.equal(w.facilitator.count('/settle'), 0);
  assert.equal(sold(w), 0);
  assert.equal((await send(seller, header)).status, 402);
  expire(w);
  await seller.confirm();
  assert.deepEqual(saleOf(w, header).facts, ['expired_unused']);
  tellsTheTruth(w, before);
});

test('killed while the API works: the sale reopens verified and is cancelled; settle was never asked', async () => {
  const w = await world();
  w.api.answer = () => ({ status: 200, body: '{}', delayMs: 300 });
  const { header, before } = await killedAt(w, () => w.api.requests.length === 1);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified']);
  await start(w);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'cancelled']);
  assert.equal(w.facilitator.count('/settle'), 0);
  tellsTheTruth(w, before);
});

test('killed at /settle, and the money moved: it reopens settling, is never settled again by any facilitator, and the chain confirms it', async () => {
  const w = await world();
  w.facilitator.settleDelayMs = 300;
  const { header, before } = await killedAt(w, () => w.facilitator.count('/settle') === 1);
  await until(() => w.facilitator.chain.executed.size === 1);
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling']);
  // A torn line, as a kill in the middle of a write leaves.
  appendFileSync(w.ledger, '{"seq":99,"at":"2026-12-14T');
  // The next start uses another facilitator, on the same chain.
  const other = await startFacilitator({ chain: w.facilitator.chain });
  const seller = await start(w, { facilitatorUrl: other.url });
  try {
    assert.equal((await send(seller, header)).status, 402);
    await seller.confirm();
    assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'confirmed', '+delivery_failed']);
    assert.equal(other.count('/settle'), 0, 'never handed to another facilitator');
    assert.equal(other.count('/verify'), 0);
    assert.equal(w.facilitator.count('/settle'), 1, 'settled once');
    assert.ok(existsSync(w.ledger + TORN_SUFFIX), 'the torn line was moved aside');
    tellsTheTruth(w, before.subarray(0, before.length));
  } finally {
    other.close();
  }
});

test('killed at /settle, and nothing moved: it reopens settling and fails once it has expired at the finalised block', async () => {
  const w = await world();
  w.facilitator.settleDelayMs = 300;
  const { header, before } = await killedAt(w, () => {
    if (w.facilitator.count('/settle') !== 1) return false;
    w.facilitator.settleFails = true;
    return true;
  });
  const seller = await start(w);
  assert.equal(saleOf(w, header).state, 'settling');
  expire(w);
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'failed']);
  assert.equal(w.facilitator.chain.executed.size, 0);
  tellsTheTruth(w, before);
});

test('killed while the receipt is read: it reopens claimed, and the confirmer confirms it and lists it as not delivered', async () => {
  const w = await world();
  let reading = false;
  const slow = { transferIn: async (...args: Parameters<NonNullable<typeof w.facilitator.chain.transferIn>>) => {
    reading = true;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return w.facilitator.chain.transferIn(...args);
  } };
  const { header, before } = await killedAt(w, () => reading, { chain: slow });
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'claimed']);
  const seller = await start(w);
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'claimed', 'confirmed', '+delivery_failed']);
  tellsTheTruth(w, before);
});

test('killed after the answer was recorded as delivered: the restart adds nothing, and the confirmer confirms it', async () => {
  const w = await world();
  let seller = await start(w);
  const header = await buyer().pay(await required(seller));
  assert.equal((await send(seller, header)).status, 200);
  await seller.close();
  const before = readFileSync(w.ledger);
  seller = await start(w);
  assert.equal(readFileSync(w.ledger, 'utf8'), before.toString('utf8'), 'nothing to cancel or list');
  await seller.confirm();
  assert.deepEqual(pathOf(saleOf(w, header)), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivered', 'confirmed']);
  tellsTheTruth(w, before);
});

test('the confirmer on its timer: it runs once at start, for what a restart left open, and then on its own', async () => {
  const w = await world();
  w.final.behind = 10_000;
  let seller = await start(w);
  const first = await buyer().pay(await required(seller));
  assert.equal((await send(seller, first)).status, 200);
  await seller.close();
  w.final.behind = 0;
  seller = await start(w, { confirmEveryMs: 50 });
  await until(() => saleOf(w, first).state === 'confirmed');
  w.final.behind = 10_000;
  const second = await buyer().pay(await required(seller));
  assert.equal((await send(seller, second)).status, 200);
  assert.equal(saleOf(w, second).state, 'claimed');
  w.final.behind = 0;
  await until(() => saleOf(w, second).state === 'confirmed');
  clean(w);
});

test('one writer, one receiving address, and a damaged line: each stops a proxy from starting, and nothing is written', async () => {
  const w = await world();
  const seller = await start(w);
  assert.equal((await send(seller, await buyer().pay(await required(seller)))).status, 200);
  await assert.rejects(start(w), (error: Error) => error instanceof SellerStartRefused && /another writer/.test(error.message));
  await seller.close();
  const before = readFileSync(w.ledger);
  const elsewhere = privateKeyToAccount(generatePrivateKey()).address;
  await assert.rejects(start({ ...w, config: configFor(w.api.url, (file) => (file.payTo = elsewhere)) }), (error: Error) => error instanceof SellerStartRefused && /receiving address/.test(error.message));
  const lines = before.toString('utf8').split('\n').filter(Boolean);
  writeFileSync(w.ledger, [lines[0], 'not json', ...lines.slice(1)].map((line) => line + '\n').join(''));
  await assert.rejects(start(w), (error: Error) => error instanceof SellerStartRefused && /line 2/.test(error.message));
  assert.equal(readFileSync(w.ledger, 'utf8').split('\n').filter(Boolean).length, lines.length + 1);
});
