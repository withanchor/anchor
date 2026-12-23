/**
 * Redelivery on the seller (docs/redelivery.md, sections 1 to 3).
 *
 * A buyer sends an identifier with its payment, in x402's own
 * `payment-identifier` extension. The proxy keeps the paid answer on its
 * disk, and a buyer that lost the answer asks again with the identifier and
 * no signature. The proxy sends the kept answer and charges nothing: a
 * request with a known identifier is never verified or settled.
 *
 * Held here:
 *
 *   the 402          declares the extension in the standard form, and says
 *                    how long answers are kept
 *   the identifier   is checked for form, recorded only as its SHA-256, and
 *                    taken out of the payment before a facilitator sees it
 *   the kept answer  is on disk before settle is asked, whole or not at
 *                    all, checked against its SHA-256 before it is sent, and
 *                    removed when its time is up
 *   a re-ask         is answered from the table in section 3: the answer,
 *                    409, 503, 410 or 402, and at most five times in all
 *   a full folder    no promise is made, and nothing is lost
 *
 * Real: the proxy, the official x402 packages inside it and the SDK's own
 * client helper for the extension, EIP-712 signing, HTTP, the sales ledger
 * and the kept answers on disk. Faked: the facilitator and the chain. No
 * network is touched.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkSaleLedger, SaleLedger, type Sale } from '@withanchor/core';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { appendPaymentIdentifierToExtensions, declarePaymentIdentifierExtension } from '@x402/extensions/payment-identifier';
import { answersFolderFor, MAX_REDELIVERIES, parseSellerConfig, startSeller, type RunningSeller } from '../src/index.ts';
import { burst, buyer, FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, until, type Api, type Facilitator, type Requirements } from './world.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const TERMS = 'Refunded in full if nothing was delivered.';
const REFUNDS = { terms: TERMS, contact: 'mailto:payments@example.com', windowDays: 7 };
const EXTENSION = 'payment-identifier';
const WHAT_WAS_PAID_FOR = JSON.stringify({ posts: ['what was paid for'] });

interface World {
  api: Api;
  facilitator: Facilitator;
  seller: RunningSeller;
  salesFile: string;
  /** The folder of kept answers, beside the sales ledger. */
  folder: string;
  lines: string[];
  /** The proxy's clock runs this many seconds ahead of this machine's. */
  clock: { ahead: number };
  edit?: (file: any) => void;
  payer: ReturnType<typeof buyer>;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.seller.close();
    w.api.close();
    w.facilitator.close();
  }
});

/**
 * A proxy in front of an API, with an `authorization` route, an `upfront`
 * route and a POST route. `edit` changes the configuration file before it
 * is read. `from` starts the proxy again on another world's ledger, kept
 * answers, API, facilitator and clock: a restart.
 */
async function world(edit?: (file: any) => void, from?: World): Promise<World> {
  const api = from?.api ?? (await startApi());
  const facilitator = from?.facilitator ?? (await startFacilitator());
  if (!from) api.answer = () => ({ status: 200, headers: { 'content-type': 'application/json', 'x-report': 'kept with the answer' }, body: WHAT_WAS_PAID_FOR });
  const file: any = {
    version: 1,
    upstream: { url: api.url },
    listen: { port: 0 },
    payTo: PAY_TO,
    facilitator: { use: 'payai' },
    routes: [
      { method: 'GET', path: '/v1/search', price: '0.01' },
      { method: 'GET', path: '/v1/first', price: '0.01', flow: 'upfront' },
      { method: 'POST', path: '/v1/orders', price: '0.01' },
    ],
    refunds: REFUNDS,
    // The tests ask often, and a thousand times at once.
    limits: { perSource: false, perBuyer: false },
  };
  edit?.(file);
  const salesFile = from?.salesFile ?? freshLedger();
  const lines: string[] = [];
  const clock = from?.clock ?? { ahead: 0 };
  let seller: RunningSeller;
  try {
    seller = await startSeller(parseSellerConfig(JSON.stringify(file), {}), {
      env: {},
      ledger: salesFile,
      facilitatorUrl: facilitator.url,
      chain: facilitator.chain,
      finalised: new FinalisedChain(facilitator.chain),
      confirmEveryMs: 0,
      log: (line) => lines.push(line),
      now: () => Math.floor(Date.now() / 1000) + clock.ahead,
    });
  } catch (error) {
    // Nothing started is left listening, or the run would never end.
    api.close();
    facilitator.close();
    if (from) worlds.splice(worlds.indexOf(from), 1);
    throw error;
  }
  const w: World = { api, facilitator, seller, salesFile, folder: answersFolderFor(salesFile), lines, clock, ...(edit ? { edit } : {}), payer: from?.payer ?? buyer() };
  if (from) worlds.splice(worlds.indexOf(from), 1);
  worlds.push(w);
  return w;
}

/** Stop the proxy and start it again on the same ledger and the same kept answers. */
async function restart(w: World, edit: ((file: any) => void) | undefined = w.edit): Promise<World> {
  await w.seller.close();
  return world(edit, w);
}

const sales = (w: World) => SaleLedger.read(w.salesFile, { network: { id: NETWORK.id, realFunds: false }, payTo: PAY_TO });
const only = (w: World): Sale => {
  const all = sales(w);
  assert.equal(all.length, 1, 'one sale in the ledger');
  return all[0]!;
};
/** The states a sale went through, and its facts, in the order written. */
const pathOf = (sale: Sale) => sale.history.map((event) => (event.kind ? `+${event.kind}` : event.to));
const facts = (sale: Sale, kind: string) => sale.facts.filter((fact) => fact === kind).length;
/** What has been asked of the facilitator, the API and the chain so far. */
const asked = (w: World) => ({ verify: w.facilitator.count('/verify'), settle: w.facilitator.count('/settle'), api: w.api.requests.length, transfers: w.facilitator.chain.transfers });
const newId = () => `ap_${randomBytes(32).toString('hex')}`;
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
/** The kept answers in the folder: one entry for each sale. */
const kept = (w: World) => (existsSync(w.folder) ? readdirSync(w.folder).filter((name) => name.endsWith('.answer')) : []);

interface Offer {
  accepts: Requirements;
  extensions: Record<string, any> | undefined;
  resource: unknown;
}

/** What a route asks for: its 402 answer, decoded. */
async function offer(w: World, path: string, init: RequestInit = {}): Promise<Offer> {
  const response = await fetch(w.seller.url + path, { method: init.method ?? 'GET' });
  await response.arrayBuffer();
  assert.equal(response.status, 402);
  const required = decodePaymentRequiredHeader(response.headers.get('payment-required')!);
  return { accepts: required.accepts[0] as unknown as Requirements, extensions: required.extensions as Record<string, any> | undefined, resource: required.resource };
}

/**
 * The 402's extensions as a client echoes them, with the identifier added
 * by the SDK's own helper. `evenIfNotDeclared`: a client that read an
 * earlier 402, which did declare the extension.
 */
function echoed(extensions: Record<string, any> | undefined, id: string, evenIfNotDeclared = false): Record<string, unknown> {
  const copy: Record<string, unknown> = structuredClone(extensions ?? {});
  if (evenIfNotDeclared && !(EXTENSION in copy)) copy[EXTENSION] = declarePaymentIdentifierExtension(false);
  return appendPaymentIdentifierToExtensions(copy, id);
}

/** A signed payment for `path`, carrying `id` when one is given. */
async function payment(w: World, path: string, id?: string, init: RequestInit = {}, evenIfNotDeclared = false): Promise<string> {
  const o = await offer(w, path, init);
  return w.payer.pay(o.accepts, id === undefined ? {} : { extensions: echoed(o.extensions, id, evenIfNotDeclared) });
}

const send = (w: World, path: string, header: string, init: RequestInit = {}) =>
  fetch(w.seller.url + path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), 'payment-signature': header } });

/** Pay for `path`, with an identifier when one is given, and take the answer. */
const pay = async (w: World, path: string, id?: string, init: RequestInit = {}) => send(w, path, await payment(w, path, id, init), init);

/**
 * The re-ask (docs/redelivery.md section 4): the paid request again, with
 * the identifier and an empty payment. No authorisation, no signature.
 */
async function reaskHeader(w: World, path: string, id: string, init: RequestInit = {}): Promise<string> {
  const o = await offer(w, path, init);
  return encodePaymentSignatureHeader({ x402Version: 2, resource: o.resource, accepted: o.accepts, payload: {}, extensions: echoed(o.extensions, id, true) } as any);
}
const reask = async (w: World, path: string, id: string, init: RequestInit = {}) => send(w, path, await reaskHeader(w, path, id, init), init);

/** Pay with an identifier and leave while the payment settles: the money moves and the answer is lost. */
async function payAndLoseTheAnswer(w: World, path: string, id: string): Promise<void> {
  const header = await payment(w, path, id);
  const before = w.facilitator.count('/settle');
  w.facilitator.settleDelayMs = 300;
  const leaving = new AbortController();
  const gone = send(w, path, header, { signal: leaving.signal }).then(
    () => assert.fail('the buyer was answered, and the test needs it to have left'),
    () => undefined,
  );
  await until(() => w.facilitator.count('/settle') === before + 1);
  leaving.abort();
  await gone;
  await until(() => sales(w).some((sale) => sale.facts.includes('delivery_failed')));
  w.facilitator.settleDelayMs = 0;
}

test('the 402 declares the payment-identifier extension in the standard form, and says how long answers are kept', async () => {
  const w = await world();
  for (const path of ['/v1/search', '/v1/first']) {
    const o = await offer(w, path);
    assert.deepEqual(o.extensions?.[EXTENSION], declarePaymentIdentifierExtension(false), 'as the SDK declares it: not required, with the standard schema');
    assert.deepEqual(o.extensions?.anchor?.info?.redelivery, { keptHours: 24, limit: MAX_REDELIVERIES });
  }
  assert.equal(MAX_REDELIVERIES, 5);
  // The same in a 402 that answers a payment.
  const refused = await send(w, '/v1/search', await w.payer.pay((await offer(w, '/v1/search')).accepts, { auth: { value: '1' } }));
  assert.equal(refused.status, 402);
  assert.deepEqual((decodePaymentRequiredHeader(refused.headers.get('payment-required')!).extensions as any)[EXTENSION], declarePaymentIdentifierExtension(false));
  // Said once at start, for a seller whose file does not mention it.
  assert.ok(w.lines.some((line) => /kept for 24 hours/.test(line) && /not encrypted/.test(line) && /"keepHours": 0/.test(line)), 'the proxy says at start that answers are kept, and how to turn that off');
});

test('a lost answer is delivered again, free: nothing is verified, settled or asked of the API a second time', async () => {
  const w = await world();
  const id = newId();
  await payAndLoseTheAnswer(w, '/v1/search?q=addis', id);
  assert.deepEqual(pathOf(only(w)), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivery_failed']);
  const before = asked(w);
  assert.deepEqual(before, { verify: 1, settle: 1, api: 1, transfers: 1 });

  const again = await reask(w, '/v1/search?q=addis', id);
  assert.equal(again.status, 200);
  assert.equal(again.headers.get('content-type'), 'application/json');
  assert.equal(again.headers.get('x-report'), 'kept with the answer', 'the headers the proxy passes on come back with the kept answer');
  assert.equal(await again.text(), WHAT_WAS_PAID_FOR);
  assert.deepEqual(asked(w), before, 'the re-ask reached no facilitator, no API and no chain');

  // Nothing had been sent before, so this is the sale's one delivery (S2).
  let sale = only(w);
  assert.deepEqual(pathOf(sale).slice(-2), ['+delivery_failed', '+delivered']);
  assert.equal(sale.delivered, true);
  assert.deepEqual(sale.delivery, { bytes: Buffer.byteLength(WHAT_WAS_PAID_FOR), sha256: sha256(WHAT_WAS_PAID_FOR), complete: true });

  // Asked once more: the same content, recorded as sent again.
  const third = await reask(w, '/v1/search?q=addis', id);
  assert.equal(third.status, 200);
  assert.equal(await third.text(), WHAT_WAS_PAID_FOR);
  sale = only(w);
  assert.equal(pathOf(sale).at(-1), '+redelivered');
  assert.equal(sale.history.at(-1)!.delivery!.sha256, sha256(WHAT_WAS_PAID_FOR));
  assert.deepEqual(asked(w), before);
  assert.deepEqual(checkSaleLedger(w.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);
});

test('the identifier is recorded only as its SHA-256, and the facilitator never sees it', async () => {
  const w = await world();
  const id = newId();
  const response = await pay(w, '/v1/search', id);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.equal(only(w).request.paymentIdentifier, `sha256:${sha256(id)}`);
  assert.ok(!readFileSync(w.salesFile, 'utf8').includes(id), 'the sales ledger does not hold the identifier');
  for (const name of readdirSync(w.folder)) assert.ok(!readFileSync(join(w.folder, name)).includes(id), `${name} does not hold the identifier`);
  assert.ok(!w.lines.join('\n').includes(id), 'no log line holds the identifier');

  const toFacilitator = w.facilitator.requests.filter((request) => request.path === '/verify' || request.path === '/settle');
  assert.equal(toFacilitator.length, 2);
  for (const request of toFacilitator) {
    assert.ok(!JSON.stringify(request.body).includes(id), `${request.path} was sent the identifier`);
    // What is left is the declaration, as a client that knows nothing of identifiers echoes it.
    assert.deepEqual(request.body.paymentPayload.extensions[EXTENSION], declarePaymentIdentifierExtension(false));
  }
  // A sale whose buyer sent none records none, and nothing is kept for it.
  const plain = await pay(w, '/v1/search');
  assert.equal(plain.status, 200);
  await plain.arrayBuffer();
  const [, second] = sales(w);
  assert.equal(second!.request.paymentIdentifier, undefined);
  assert.equal(kept(w).length, 1, 'only the sale whose buyer sent an identifier has a kept answer');
});

test('an identifier that is not in the extension\'s form is refused before anything is reserved', async () => {
  const w = await world();
  const o = await offer(w, '/v1/search');
  for (const bad of ['short', 'has spaces in it, which the form does not allow', 'x'.repeat(129), 42, null, { id: 'nested' }]) {
    const extensions = { ...structuredClone(o.extensions), [EXTENSION]: { info: { required: false, id: bad }, schema: o.extensions![EXTENSION].schema } };
    const response = await send(w, '/v1/search', await w.payer.pay(o.accepts, { extensions }));
    assert.equal(response.status, 400, `an identifier of ${JSON.stringify(bad).slice(0, 30)}`);
    assert.match((await response.json() as { error: string }).error, /^invalid_payment_identifier: /);
  }
  assert.equal(sales(w).length, 0);
  assert.deepEqual(asked(w), { verify: 0, settle: 0, api: 0, transfers: 0 });
});

test('the kept answer is on disk before settle is asked, and a crash between settling and sending does not lose it', async () => {
  const w = await world();
  const id = newId();
  const header = await payment(w, '/v1/search', id);
  // The facilitator moves the money as soon as it is asked, and is slow to say so.
  let keptWhenSettleWasAsked = -1;
  w.facilitator.onRequest = (path, body) => {
    if (path !== '/settle') return;
    keptWhenSettleWasAsked = kept(w).length;
    w.facilitator.chain.execute(body.paymentPayload.payload.authorization);
  };
  w.facilitator.settleDelayMs = 1200;
  const lost = send(w, '/v1/search', header).then(
    (response) => response.arrayBuffer().then(() => assert.fail('the buyer was answered, and the test needs the proxy to have stopped first')),
    () => undefined,
  );
  await until(() => w.facilitator.count('/settle') === 1);
  assert.equal(keptWhenSettleWasAsked, 1, 'the answer was on disk when settle was asked');
  // The proxy stops here: after the money moved, before `claimed` is written or a byte is sent.
  const again = await restart(w);
  await lost;
  w.facilitator.onRequest = undefined;
  w.facilitator.settleDelayMs = 0;
  assert.equal(only(again).state, 'settling');
  assert.equal(again.facilitator.chain.transfers, 1);

  // Not settled by the route's rule yet: only the chain can say (S1, S4). The buyer is told when to ask again.
  const early = await reask(again, '/v1/search', id);
  assert.equal(early.status, 503);
  assert.ok(Number(early.headers.get('retry-after')) > 0, 'a time to ask again');
  await early.arrayBuffer();

  await again.seller.confirm();
  assert.deepEqual(pathOf(only(again)).slice(-2), ['confirmed', '+delivery_failed']);
  const before = asked(again);
  const response = await reask(again, '/v1/search', id);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), WHAT_WAS_PAID_FOR);
  assert.deepEqual(pathOf(only(again)).slice(-3), ['confirmed', '+delivery_failed', '+delivered']);
  assert.deepEqual(asked(again), before);
  assert.equal(again.facilitator.chain.transfers, 1, 'paid once');
  assert.deepEqual(checkSaleLedger(again.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);
});

test('the same identifier with a different request is refused: 409, and nothing is sent', async () => {
  const w = await world();
  const id = newId();
  const order = { method: 'POST', body: JSON.stringify({ item: 'a report' }), headers: { 'content-type': 'application/json' } };
  const first = await pay(w, '/v1/orders?ref=1', id, order);
  assert.equal(first.status, 200);
  await first.arrayBuffer();
  const before = asked(w);
  const historyBefore = only(w).history.length;

  const different: Array<[string, string, RequestInit]> = [
    ['another query', '/v1/orders?ref=2', order],
    ['no query', '/v1/orders', order],
    ['another body', '/v1/orders?ref=1', { ...order, body: JSON.stringify({ item: 'another report' }) }],
    ['another path and method', '/v1/search', {}],
  ];
  for (const [what, path, init] of different) {
    const response = await reask(w, path, id, init);
    assert.equal(response.status, 409, what);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /^payment_identifier_conflict: /);
    assert.ok(!JSON.stringify(body).includes('what was paid for'), 'nothing of the answer is sent');
  }
  assert.equal(only(w).history.length, historyBefore, 'a refused re-ask writes nothing');
  assert.deepEqual(asked(w), before);

  // The very same request is answered.
  const same = await reask(w, '/v1/orders?ref=1', id, order);
  assert.equal(same.status, 200);
  assert.equal(await same.text(), WHAT_WAS_PAID_FOR);
});

test('a re-ask after the keep time is refused with 410, the buyer is told so, and the kept answer is removed', async () => {
  const w = await world();
  const id = newId();
  await (await pay(w, '/v1/search', id)).arrayBuffer();
  assert.equal(kept(w).length, 1);

  // An hour before the time is up it is still there.
  w.clock.ahead = 23 * 3600;
  const inTime = await reask(w, '/v1/search', id);
  assert.equal(inTime.status, 200);
  await inTime.arrayBuffer();

  w.clock.ahead = 24 * 3600 + 60;
  const before = asked(w);
  const late = await reask(w, '/v1/search', id);
  assert.equal(late.status, 410);
  const body = (await late.json()) as { error: string };
  assert.match(body.error, /^answer_expired: /);
  assert.match(body.error, /kept for 24 hours/);
  assert.match(body.error, /asking again will not help/i);
  assert.deepEqual(asked(w), before);

  // The confirmer's pass removes what is past its time.
  await w.seller.confirm();
  assert.equal(kept(w).length, 0);
  const gone = await reask(w, '/v1/search', id);
  assert.equal(gone.status, 410);
  await gone.arrayBuffer();
  // And so does a start.
  w.clock.ahead = 0;
  await (await pay(w, '/v1/search?n=2', newId())).arrayBuffer();
  assert.equal(kept(w).length, 1);
  w.clock.ahead = 49 * 3600;
  const again = await restart(w);
  assert.equal(kept(again).length, 0, 'a start removes kept answers whose time is up');
});

test('a sale still being settled or confirmed: 503 with a time to ask again, and never a second payment', async () => {
  const w = await world();
  const id = newId();
  const header = await payment(w, '/v1/search', id);
  w.facilitator.settleDelayMs = 400;
  const first = send(w, '/v1/search', header);
  await until(() => w.facilitator.count('/settle') === 1);
  // While the first is settling, a second payment arrives under the same identifier, with its own valid signature.
  const second = await send(w, '/v1/search', await payment(w, '/v1/search', id));
  assert.equal(second.status, 503);
  assert.ok(Number(second.headers.get('retry-after')) > 0);
  assert.match(((await second.json()) as { error: string }).error, /^sale_in_progress: /);
  const answered = await first;
  assert.equal(answered.status, 200);
  await answered.arrayBuffer();
  w.facilitator.settleDelayMs = 0;
  assert.equal(sales(w).length, 1, 'the second payment made no sale');
  assert.deepEqual(asked(w), { verify: 1, settle: 1, api: 1, transfers: 1 });

  // A settlement whose outcome nobody knows yet: the confirmer decides, and until then the buyer is asked to wait.
  const unknownId = newId();
  w.facilitator.settleThenFail = true;
  const unknown = await pay(w, '/v1/search?q=unknown', unknownId);
  assert.equal(unknown.status, 402);
  await unknown.arrayBuffer();
  w.facilitator.settleThenFail = false;
  const waiting = await reask(w, '/v1/search?q=unknown', unknownId);
  assert.equal(waiting.status, 503);
  assert.ok(Number(waiting.headers.get('retry-after')) > 0);
  await waiting.arrayBuffer();
  await w.seller.confirm();
  const after = await reask(w, '/v1/search?q=unknown', unknownId);
  assert.equal(after.status, 200, 'the chain shows it paid, and the answer kept before settling is sent');
  assert.equal(await after.text(), WHAT_WAS_PAID_FOR);
  assert.deepEqual(checkSaleLedger(w.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);
});

test('a thousand re-asks at once: one delivered line, at most five sent again, and no second charge', async () => {
  const w = await world();
  const id = newId();
  await payAndLoseTheAnswer(w, '/v1/search', id);
  const before = asked(w);
  const header = await reaskHeader(w, '/v1/search', id);
  const answers = await burst(w.seller.url, '/v1/search', 1000, () => ({ 'payment-signature': header }));
  const byStatus = new Map<number, number>();
  for (const answer of answers) byStatus.set(answer.status, (byStatus.get(answer.status) ?? 0) + 1);
  assert.equal(byStatus.get(200), 1 + MAX_REDELIVERIES, 'the one delivery, and five sent again');
  assert.equal(byStatus.get(410), 1000 - 1 - MAX_REDELIVERIES, 'every other is told there is no more to fetch');
  for (const answer of answers) if (answer.status === 200) assert.equal(answer.body, WHAT_WAS_PAID_FOR);
  const sale = only(w);
  assert.equal(facts(sale, 'delivered'), 1);
  assert.equal(facts(sale, 'redelivered'), MAX_REDELIVERIES);
  assert.deepEqual(asked(w), before, 'nothing was verified, settled, asked of the API or moved');
  assert.deepEqual(checkSaleLedger(w.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);
});

test('a sixth redelivery of one sale is refused', async () => {
  const w = await world();
  const id = newId();
  // Delivered when it was sold: every re-ask after that is a redelivery.
  await (await pay(w, '/v1/search', id)).arrayBuffer();
  for (let i = 1; i <= MAX_REDELIVERIES; i++) {
    const response = await reask(w, '/v1/search', id);
    assert.equal(response.status, 200, `redelivery ${i}`);
    await response.arrayBuffer();
  }
  const sixth = await reask(w, '/v1/search', id);
  assert.equal(sixth.status, 410);
  const body = (await sixth.json()) as { error: string };
  assert.match(body.error, /^redelivery_limit: /);
  assert.match(body.error, /5 times/);
  const sale = only(w);
  assert.equal(facts(sale, 'delivered'), 1);
  assert.equal(facts(sale, 'redelivered'), MAX_REDELIVERIES);
  // A restart does not start the count again: it is in the ledger.
  const again = await restart(w);
  const seventh = await reask(again, '/v1/search', id);
  assert.equal(seventh.status, 410);
  await seventh.arrayBuffer();
});

test('a re-ask that carries a new valid signature is not charged', async () => {
  const w = await world();
  const id = newId();
  await (await pay(w, '/v1/search', id)).arrayBuffer();
  const before = asked(w);
  // A whole new payment: a new authorisation, a new nonce, a good signature. Only the identifier is the same.
  const response = await pay(w, '/v1/search', id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('payment-response'), null, 'nothing was settled, so there is no settlement to report');
  assert.equal(await response.text(), WHAT_WAS_PAID_FOR);
  assert.deepEqual(asked(w), before, 'the new signature was never verified or settled');
  assert.equal(sales(w).length, 1, 'and it made no sale');
  assert.equal(pathOf(only(w)).at(-1), '+redelivered');
});

test('an answer cannot be fetched without the identifier: not with the sale\'s id, its hash, another identifier or none', async () => {
  const w = await world();
  const id = newId();
  await (await pay(w, '/v1/search', id)).arrayBuffer();
  const sale = only(w);
  const before = asked(w);
  // What someone could know without the identifier: the sale's id, the payer, and what the ledger records of the identifier.
  const guesses = [newId(), sale.id.replace(/^sale_/, 'ap_'), `ap_${sha256(sale.id)}`, sha256(id), `ap_${sha256(id)}`, sale.request.paymentIdentifier!.replace(':', '_'), id.toUpperCase()];
  for (const guess of guesses) {
    const response = await reask(w, '/v1/search', guess);
    assert.equal(response.status, 402, `a re-ask with ${guess.slice(0, 20)}...`);
    assert.ok(!(await response.text()).includes('what was paid for'));
  }
  const none = await send(w, '/v1/search', encodePaymentSignatureHeader({ x402Version: 2, accepted: (await offer(w, '/v1/search')).accepts, payload: {} } as any));
  assert.equal(none.status, 402);
  await none.arrayBuffer();
  assert.deepEqual(asked(w), before);
  assert.equal(only(w).history.length, sale.history.length, 'nothing was sent again');
});

test('a sale for which no money moved has nothing to fetch: 402, as for any request without a good payment', async () => {
  const w = await world();
  const id = newId();
  // The API fails on an `authorization` route: the sale is cancelled and settle is never asked.
  w.api.answer = () => ({ status: 500, body: 'the API broke' });
  const failed = await pay(w, '/v1/search', id);
  assert.equal(failed.status, 500);
  await failed.arrayBuffer();
  assert.equal(only(w).state, 'cancelled');
  assert.equal(kept(w).length, 0, 'an answer that was not sold is not kept');
  const before = asked(w);
  const response = await reask(w, '/v1/search', id);
  assert.equal(response.status, 402);
  assert.ok(response.headers.get('payment-required'), 'with what the route asks for, as any 402');
  assert.match(((await response.json()) as { error: string }).error, /^payment_identifier_not_paid: /);
  // Not with a new signature either: a known identifier is never verified or settled.
  const withSignature = await pay(w, '/v1/search', id);
  assert.equal(withSignature.status, 402);
  await withSignature.arrayBuffer();
  assert.deepEqual(asked(w), before);
  assert.equal(sales(w).length, 1);
});

test('the API failed after settling on an upfront route: 410 with the refund terms', async () => {
  const w = await world();
  const id = newId();
  w.api.answer = () => ({ status: 500, body: 'the API broke' });
  const failed = await pay(w, '/v1/first', id);
  assert.equal(failed.status, 500);
  await failed.arrayBuffer();
  assert.deepEqual(pathOf(only(w)).slice(-3), ['claimed', '+seen', '+delivery_failed']);
  assert.equal(kept(w).length, 0, 'the API\'s failure is not kept as the answer');
  const before = asked(w);
  const response = await reask(w, '/v1/first', id);
  assert.equal(response.status, 410);
  const body = (await response.json()) as { error: string; refunds: unknown };
  assert.match(body.error, /^answer_unavailable: /);
  assert.deepEqual(body.refunds, REFUNDS);
  assert.deepEqual(asked(w), before, 'the API is not called again');
  // On an upfront route that works, the answer is kept as soon as the API has given it.
  w.api.answer = undefined;
  const other = newId();
  await (await pay(w, '/v1/first?n=2', other)).arrayBuffer();
  assert.equal(kept(w).length, 1);
  const again = await reask(w, '/v1/first?n=2', other);
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { answer: 42, path: '/v1/first?n=2' });
});

test('a refund started or made: 410 with the refund\'s transaction, and the kept answer is removed once it is refunded', async () => {
  const w = await world();
  const id = newId();
  await (await pay(w, '/v1/search', id)).arrayBuffer();
  await w.seller.confirm();
  const sale = only(w);
  assert.equal(sale.state, 'confirmed');
  await w.seller.close();
  // What a refund writes (docs/refunds.md): `refund_sent` by the seller's own command, then `refunded` from the chain.
  const refund = `0x${'cd'.repeat(32)}`;
  const binding = { network: { id: NETWORK.id, realFunds: false }, payTo: PAY_TO };
  let ledger = new SaleLedger(w.salesFile, binding);
  ledger.record(sale.id, 'refund_sent', 'proxy', { transaction: refund, amount: sale.amounts.settled! });
  ledger.close();
  let again = await world(w.edit, w);
  const started = await reask(again, '/v1/search', id);
  assert.equal(started.status, 410);
  const body = (await started.json()) as { error: string; refund: { transaction: string }; refunds: unknown };
  assert.match(body.error, /^refunded: /);
  assert.equal(body.refund.transaction, refund);
  assert.deepEqual(body.refunds, REFUNDS);
  assert.equal(kept(again).length, 1, 'a refund that is only sent does not remove the answer yet');

  await again.seller.close();
  ledger = new SaleLedger(w.salesFile, binding);
  ledger.record(sale.id, 'refunded', 'chain', { transaction: refund, amount: sale.amounts.settled!, finalised: true, block: 9 });
  ledger.close();
  again = await world(w.edit, again);
  assert.equal(kept(again).length, 0, 'a refunded sale\'s answer is removed');
  const made = await reask(again, '/v1/search', id);
  assert.equal(made.status, 410);
  assert.match(((await made.json()) as { error: string }).error, /^refunded: /);
});

test('a full folder: the 402 makes no promise, sales go on, and nothing kept is lost', async () => {
  // Room for one answer of this size, and not for a second.
  const big = JSON.stringify({ report: 'x'.repeat(1500) });
  const w = await world((file) => {
    file.upstream.maxResponseBytes = 2000;
    file.redelivery = { maxTotalBytes: 3000 };
  });
  w.api.answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: big });
  const promised = await offer(w, '/v1/search');
  assert.ok(promised.extensions?.[EXTENSION], 'there is room, so the promise is made');
  const first = newId();
  await (await pay(w, '/v1/search', first)).arrayBuffer();
  assert.equal(kept(w).length, 1);

  // Full: the next answer might not fit, so no 402 promises to keep one.
  for (const path of ['/v1/search', '/v1/first']) {
    const o = await offer(w, path);
    assert.equal(o.extensions?.[EXTENSION], undefined, 'no promise');
    assert.equal(o.extensions?.anchor?.info?.redelivery, undefined);
    assert.ok(o.extensions?.anchor?.info?.refunds, 'the rest of the 402 is as before');
  }
  // Sales go on without it.
  const plain = await pay(w, '/v1/search?n=2');
  assert.equal(plain.status, 200);
  assert.equal(await plain.text(), big);

  // A buyer that was promised earlier and pays now, on an `authorization` route: there is no room
  // for the answer it was promised, so the sale is cancelled before settling and nothing is charged.
  const before = asked(w);
  const late = newId();
  const o = await offer(w, '/v1/search?n=3');
  const cancelled = await send(w, '/v1/search?n=3', await w.payer.pay(o.accepts, { extensions: echoed(promised.extensions, late) }));
  assert.equal(cancelled.status, 402);
  assert.match(((await cancelled.json()) as { error: string }).error, /^answer_cannot_be_kept: .*Nothing was charged/);
  const third = sales(w).at(-1)!;
  assert.deepEqual(pathOf(third), ['received', 'verified', 'cancelled']);
  assert.equal(asked(w).settle, before.settle, 'settle was never asked');
  assert.equal(asked(w).transfers, before.transfers);

  // On an `upfront` route the money has moved by then: the answer is sent, and not kept.
  const upfront = newId();
  const o2 = await offer(w, '/v1/first');
  const sent = await send(w, '/v1/first', await w.payer.pay(o2.accepts, { extensions: echoed(promised.extensions, upfront) }));
  assert.equal(sent.status, 200);
  assert.equal(await sent.text(), big);
  assert.equal(kept(w).length, 1, 'not kept');
  const notKept = await reask(w, '/v1/first', upfront);
  assert.equal(notKept.status, 410);
  assert.match(((await notKept.json()) as { error: string }).error, /^answer_unavailable: /);

  // Nothing is lost: the answer that was kept is still fetched.
  const still = await reask(w, '/v1/search', first);
  assert.equal(still.status, 200);
  assert.equal(await still.text(), big);

  // Once its time is up there is room again, and the promise is made again.
  w.clock.ahead = 25 * 3600;
  await w.seller.confirm();
  assert.equal(kept(w).length, 0);
  assert.ok((await offer(w, '/v1/search')).extensions?.[EXTENSION]);
  assert.deepEqual(checkSaleLedger(w.salesFile, { network: NETWORK.id, payTo: PAY_TO }).findings, []);
});

test('keeping turned off: no promise, an identifier is ignored, and what was kept before is removed', async () => {
  const on = await world();
  const id = newId();
  await (await pay(on, '/v1/search', id)).arrayBuffer();
  assert.equal(kept(on).length, 1);

  const off = await restart(on, (file) => {
    file.redelivery = { keepHours: 0 };
  });
  assert.equal(kept(off).length, 0, 'turned off, nothing stays on disk');
  const o = await offer(off, '/v1/search');
  assert.equal(o.extensions?.[EXTENSION], undefined);
  assert.equal(o.extensions?.anchor?.info?.redelivery, undefined);
  assert.ok(off.lines.some((line) => /answers are not kept/.test(line)));
  // A payment that carries an identifier all the same is an ordinary sale.
  const other = newId();
  const sold = await send(off, '/v1/search?n=2', await off.payer.pay(o.accepts, { extensions: echoed(o.extensions, other, true) }));
  assert.equal(sold.status, 200);
  await sold.arrayBuffer();
  assert.equal(kept(off).length, 0);
  assert.equal(sales(off).at(-1)!.request.paymentIdentifier, undefined);
  // And a re-ask is a request without a good payment.
  const again = await reask(off, '/v1/search?n=2', other);
  assert.equal(again.status, 402);
  await again.arrayBuffer();
});

test('a kept answer is whole or not there: a half-written one is never sent, and a changed one is not sent as the answer', async () => {
  const w = await world();
  const id = newId();
  await (await pay(w, '/v1/search', id)).arrayBuffer();
  const [name] = kept(w);
  const path = join(w.folder, name!);
  assert.ok(readFileSync(join(w.folder, '.gitignore'), 'utf8').includes('*'), 'the folder ignores itself, so it is never committed');
  assert.deepEqual(readdirSync(w.folder).sort(), ['.gitignore', name].sort(), 'no temporary file is left behind');
  if (process.platform !== 'win32') {
    assert.equal(statSync(w.folder).mode & 0o077, 0, 'only the seller\'s own user can open the folder');
    assert.equal(statSync(path).mode & 0o077, 0, 'or read an answer');
  }
  // A write that was cut off leaves only a temporary name. A start removes it, and it is never an answer.
  writeFileSync(join(w.folder, `${only(w).id}.answer.tmp-123`), 'half an ans');
  let again = await restart(w);
  assert.deepEqual(readdirSync(again.folder).sort(), ['.gitignore', name].sort());

  // The file changed on disk: its SHA-256 no longer matches, and it is not sent.
  const whole = readFileSync(path);
  writeFileSync(path, Buffer.concat([whole.subarray(0, whole.length - 3), Buffer.from('!!!')]));
  const changed = await reask(again, '/v1/search', id);
  assert.equal(changed.status, 410);
  const body = (await changed.json()) as { error: string; refunds: unknown };
  assert.match(body.error, /^answer_unavailable: /);
  assert.deepEqual(body.refunds, REFUNDS);
  assert.equal(facts(only(again), 'redelivered'), 0, 'nothing was recorded as sent');

  // Put back as it was, it is the answer again.
  writeFileSync(path, whole);
  again = await restart(again);
  const good = await reask(again, '/v1/search', id);
  assert.equal(good.status, 200);
  assert.equal(await good.text(), WHAT_WAS_PAID_FOR);
});

test('a sale that ended without settling: its kept answer is removed once its authorisation can no longer be used', async () => {
  const w = await world();
  const id = newId();
  // The facilitator refuses to settle and nothing moves: the sale is `unknown`, with its answer already kept.
  w.facilitator.settleFails = true;
  const refused = await pay(w, '/v1/search', id);
  assert.equal(refused.status, 402);
  await refused.arrayBuffer();
  w.facilitator.settleFails = false;
  assert.equal(only(w).state, 'unknown');
  assert.equal(kept(w).length, 1, 'kept before settle was asked, and still there: the money may have moved');

  // The authorisation expires unused: the chain says so, and the answer is not kept any longer.
  w.clock.ahead = 3600;
  w.facilitator.chain.now += 3600;
  await w.seller.confirm();
  assert.equal(only(w).state, 'failed');
  await w.seller.confirm();
  assert.equal(kept(w).length, 0);
  const response = await reask(w, '/v1/search', id);
  assert.equal(response.status, 402);
  await response.arrayBuffer();
});
