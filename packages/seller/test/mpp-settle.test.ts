/**
 * What the proxy does with every way the send of an MPP sale can go
 * (docs/seller.md section 11), and what its confirmer then reads from the
 * chain.
 *
 * The rules under test: the transaction is sent once and never again; a
 * timeout or an error after the send is `unknown`, never a failure and
 * never a retry; nothing is delivered unless the proxy's own read of the
 * receipt showed the transfer (S1); after the send no answer carries a
 * fresh challenge; and only a read at the finalised block decides what the
 * money did (S4).
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { checkSaleLedger, type Sale } from '@withanchor/core';
import { PROBLEM_BASE } from '../src/index.ts';
import { challengeOf, GET_ROUTE, linesOf, MPP_PAY_TO, mppWorld, payOverMpp, POST_ROUTE, type MppWorld } from './mpp-kit.ts';
import { RpcRefused, tempoRpcReader, type TempoReader } from '../src/tempo-rpc.ts';
import { offeredIn, serveTempo, TEMPO, TempoBuyer, type SendMode } from './mpp-world.ts';
import { setSignEntropy } from 'viem/accounts';
import { until } from './world.ts';

let w: MppWorld;
before(async () => {
  w = await mppWorld({ limits: { sendMs: 400, receiptMs: 400 } });
});
after(async () => {
  // Every line every test wrote is one the ledger allows, for this network and this address.
  assert.deepEqual(checkSaleLedger(w.mppLedger, { network: TEMPO.id, payTo: MPP_PAY_TO }).findings, []);
  await w.close();
});
beforeEach(() => {
  w.api.answer = undefined;
  w.api.requests.length = 0;
  w.tempo.mode = 'include';
  w.tempo.down = false;
  w.tempo.hideLatest = false;
  w.tempo.onSend = undefined;
  w.tempo.onAsk = undefined;
  w.tempo.ahead = 0;
});

const problemOf = async (response: Response): Promise<string> => {
  assert.equal(response.status, 402);
  assert.equal(response.headers.get('content-type'), 'application/problem+json');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = (await response.json()) as { type: string };
  return body.type.slice(PROBLEM_BASE.length);
};

/** The answer for a send whose outcome is not known: the problem, no fresh challenge, no receipt, nothing of the API's. */
const outcomeUnknown = async (response: Response) => {
  assert.equal(await problemOf(response), 'payment-outcome-unknown');
  assert.equal(response.headers.get('www-authenticate'), null, 'no fresh challenge: a buyer that paid one would pay twice');
  assert.equal(response.headers.get('payment-receipt'), null);
};

/** One purchase with the chain in `mode`. */
const buy = async (mode: SendMode, path: string = GET_ROUTE.path, init: RequestInit = {}) => {
  const buyer = new TempoBuyer();
  w.tempo.mode = mode;
  const sentBefore = w.tempo.sends;
  const { response, paid, offered } = await payOverMpp(w, buyer, path, init);
  return { buyer, response, paid, offered, sent: w.tempo.sends - sentBefore, sale: (): Sale => w.saleOf(buyer) };
};
/** Every block is final, the chain's time is well past every deadline, and the confirmer has run. */
const settleAll = async (pastDeadlines = true) => {
  w.tempo.mode = 'include';
  w.tempo.finalise();
  if (pastDeadlines) w.tempo.ahead = 1000;
  await w.seller.confirm();
};
const lastOf = (sale: Sale) => sale.history.at(-1)!;

// What the chain shows decides, for each way the send can go wrong after the bytes left.
const lostAnswers: Array<[SendMode, string]> = [
  ['include-then-unreachable', 'the answer to the send is lost'],
  ['include-then-hang', 'the endpoint never answers the send'],
  ['wrong-hash', 'the endpoint names another transaction'],
];
for (const [mode, what] of lostAnswers) {
  test(`${what}, and the transaction was included: unknown, nothing delivered, then confirmed from the chain and owed back`, async () => {
    const { response, paid, sent, sale } = await buy(mode);
    await outcomeUnknown(response);
    assert.equal(sent, 1);
    assert.deepEqual(linesOf(sale()), ['received', 'verified', 'settling', 'unknown']);
    assert.equal(sale().delivered, false);
    // The chain has it. Only the finalised read says so.
    assert.ok(w.tempo.includes(paid.hash));
    await w.seller.confirm();
    assert.equal(sale().state, 'unknown', 'not final yet');
    await settleAll(false);
    assert.equal(sale().state, 'confirmed');
    assert.equal(lastOf(sale()).kind, 'delivery_failed', 'paid, nothing delivered: listed as owed back');
    assert.equal(sale().delivered, false);
    assert.equal(w.tempo.sends >= 1 && w.tempo.sent.filter((raw) => raw === paid.raw).length, 1, 'sent once, never again');
  });
}

test('the receipt is not shown in time: unknown, nothing delivered, though the transfer was made', async () => {
  w.tempo.hideLatest = true;
  const { response, sale, paid } = await buy('include');
  await outcomeUnknown(response);
  assert.deepEqual(linesOf(sale()), ['received', 'verified', 'settling', 'unknown']);
  assert.match(lastOf(sale()).note!, /no receipt/);
  w.tempo.hideLatest = false;
  await settleAll(false);
  assert.equal(sale().state, 'confirmed');
  assert.equal(sale().transaction, paid.hash);
  assert.ok(sale().facts.includes('delivery_failed'));
});

test('the transaction is included and fails: unknown, nothing delivered, then failed from the chain', async () => {
  const { response, sale } = await buy('include-failed');
  await outcomeUnknown(response);
  assert.deepEqual(linesOf(sale()), ['received', 'verified', 'settling', 'unknown']);
  assert.match(lastOf(sale()).note!, /failed/);
  // A signed transaction is included at most once: its receipt without the transfer is final, with no wait for the deadline.
  await settleAll(false);
  assert.equal(sale().state, 'failed');
  assert.equal(lastOf(sale()).source, 'chain');
  assert.equal(lastOf(sale()).finalised, true);
  assert.ok(!sale().facts.includes('delivery_failed'), 'nothing was paid, so nothing is owed');
});

test('the receipt shows a transfer to another address: unknown, nothing delivered, then failed', async () => {
  const { response, sale } = await buy('include-elsewhere');
  await outcomeUnknown(response);
  assert.match(lastOf(sale()).note!, /does not show the transfer to the seller/);
  await settleAll(false);
  assert.equal(sale().state, 'failed');
});

for (const [mode, what] of [['reject', 'the endpoint refuses the transaction'], ['unreachable', 'the endpoint cannot be reached for the send'], ['accept-only', 'the transaction is taken into the pool and never included']] as Array<[SendMode, string]>) {
  test(`${what}: unknown, never a failure and never sent again; failed only once its deadline has passed on the chain`, async () => {
    const { response, sale, sent, paid } = await buy(mode);
    await outcomeUnknown(response);
    assert.equal(sent, 1);
    assert.deepEqual(linesOf(sale()), ['received', 'verified', 'settling', 'unknown']);
    assert.equal(lastOf(sale()).source, 'proxy');
    // Before its deadline nobody can say it will never be included.
    w.tempo.mode = 'include';
    w.tempo.finalise();
    await w.seller.confirm();
    assert.equal(sale().state, 'unknown');
    await settleAll();
    assert.equal(sale().state, 'failed');
    assert.match(lastOf(sale()).note!, /never included, and its deadline has passed/);
    assert.equal(w.tempo.sent.filter((raw) => raw === paid.raw).length, 1);
  });
}

test('the same credential again after an unknown outcome: the same answer, nothing sent, the API not called', async () => {
  const { response, paid, sale } = await buy('include-then-unreachable');
  await outcomeUnknown(response);
  const sends = w.tempo.sends;
  const calls = w.api.requests.length;
  for (let i = 0; i < 3; i += 1) {
    await outcomeUnknown(await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } }));
  }
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, calls);
  assert.equal(w.sales().filter((one) => one.request.payer === sale().request.payer).length, 1, 'still one sale');
});

test('the same credential again after its answer was delivered: refused with a fresh challenge, never delivered twice', async () => {
  const { response, paid, sale, offered } = await buy('include');
  assert.equal(response.status, 200);
  const sends = w.tempo.sends;
  const again = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(await problemOf(again), 'invalid-challenge');
  assert.notEqual(offeredIn(again).id, offered.id);
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 1, 'the API was called for the first only');
  assert.deepEqual(linesOf(sale()), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  // The same transaction under another header's spelling is the same transaction.
  const respelt = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization.replace(/^Payment /, 'payment  ') } });
  assert.equal(await problemOf(respelt), 'invalid-challenge');
  assert.equal(w.tempo.sends, sends);
});

test('the same credential twice at once: one sale, one send, one delivery, and the other is told to wait', async () => {
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w));
  w.api.answer = () => ({ status: 200, body: 'once', delayMs: 150 });
  const sends = w.tempo.sends;
  const answers = await Promise.all([0, 1, 2].map(() => fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } })));
  assert.deepEqual(answers.map((one) => one.status).sort(), [200, 402, 402]);
  for (const one of answers.filter((answer) => answer.status === 402)) await outcomeUnknown(one);
  assert.equal(w.tempo.sends, sends + 1);
  assert.equal(w.api.requests.length, 1);
  assert.equal(w.saleOf(buyer).delivered, true);
});

test('one challenge is one payment: a second transaction under it is refused before anything is written', async () => {
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w);
  const first = await buyer.pay(offered);
  const second = await buyer.pay(offered);
  assert.notEqual(first.hash, second.hash);
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: first.authorization } })).status, 200);
  const sends = w.tempo.sends;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: second.authorization } });
  assert.equal(await problemOf(response), 'invalid-challenge');
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.sales().filter((sale) => sale.request.payer === buyer.address).length, 1);
});

test('a transaction that is on the chain already is refused and never delivered for; if it paid the seller it is recorded as owed back', async () => {
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w));
  // Someone else sent the buyer's transaction: the buyer itself, or anyone who saw the bytes.
  await w.tempo.includeDirectly(paid.raw);
  const sends = w.tempo.sends;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(await problemOf(response), 'invalid-challenge');
  assert.equal(w.tempo.sends, sends, 'this proxy sends nothing it did not see leave');
  assert.equal(w.api.requests.length, 0);
  const sale = () => w.saleOf(buyer);
  assert.deepEqual(linesOf(sale()), ['received', 'refused']);
  assert.equal(lastOf(sale()).source, 'facilitator');
  // Not before its deadline; then the chain's final word, as a fact.
  w.tempo.finalise();
  await w.seller.confirm();
  assert.deepEqual(sale().facts, []);
  await settleAll();
  assert.deepEqual(linesOf(sale()), ['received', 'refused', 'late_payment']);
  assert.equal(lastOf(sale()).amount, '10000');
  assert.equal(lastOf(sale()).transaction, paid.hash);
  assert.equal(sale().delivered, false);
});

test('a transfer the chain says would fail is refused: nothing sent, the API not called, closed once its deadline has passed', async () => {
  const buyer = new TempoBuyer();
  w.tempo.poor.add(buyer.address);
  const sends = w.tempo.sends;
  const { response } = await payOverMpp(w, buyer);
  assert.equal(await problemOf(response), 'verification-failed');
  assert.ok(offeredIn(response).id, 'nothing was sent, so a fresh challenge is safe');
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 0);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'refused']);
  await settleAll();
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'refused', 'expired_unused']);
});

test('an endpoint\'s error when asked whether the transfer would succeed is no answer: cancelled with a 503, not refused as a transfer that would fail', async () => {
  // This proxy reads the chain over HTTP with the reader a seller runs, so that an error is what an endpoint really sends.
  let overHttp: TempoReader | undefined;
  const world = await mppWorld({
    limits: { sendMs: 2000, receiptMs: 400 },
    reader: (honest) => new Proxy(honest, { get: (direct, name: keyof TempoReader) => (overHttp ?? direct)[name] }),
  });
  const methods: Record<string, (params: unknown[]) => unknown> = {};
  const endpoint = await serveTempo(world.tempo, methods);
  overHttp = tempoRpcReader(endpoint.url, { timeoutMs: 2000 });
  try {
    for (const [code, message] of [[-32005, 'rate limit exceeded'], [-32603, 'internal error']] as Array<[number, string]>) {
      methods.eth_call = () => {
        throw new RpcRefused(code, message);
      };
      const buyer = new TempoBuyer();
      const { response } = await payOverMpp(world, buyer);
      assert.equal(response.status, 503, message);
      assert.equal(response.headers.get('retry-after'), '10');
      assert.equal(response.headers.get('www-authenticate'), null, 'no fresh challenge: the transaction it has is still good');
      assert.match(((await response.json()) as { error: string }).error, /Nothing was charged/);
      assert.deepEqual(linesOf(world.saleOf(buyer)), ['received', 'cancelled'], message);
      assert.doesNotMatch(world.saleOf(buyer).history.at(-1)!.note ?? '', /would fail/);
    }
    assert.equal(world.tempo.sends, 0);
    assert.equal(world.api.requests.length, 0);
    // The endpoint ran the call and it reverted: that is an answer, and the buyer is told.
    methods.eth_call = () => {
      throw new RpcRefused(3, 'execution reverted');
    };
    const poor = new TempoBuyer();
    const refused = await payOverMpp(world, poor);
    assert.equal(await problemOf(refused.response), 'verification-failed');
    assert.deepEqual(linesOf(world.saleOf(poor)), ['received', 'refused']);
    // And with the endpoint answering, the same proxy sells.
    delete methods.eth_call;
    assert.equal((await payOverMpp(world, new TempoBuyer())).response.status, 200);
  } finally {
    await endpoint.close();
    await world.close();
  }
});

test('the endpoint does not answer before the send: cancelled, 503, nothing sent, the API not called', async () => {
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w);
  const paid = await buyer.pay(offered);
  w.tempo.down = true;
  const sends = w.tempo.sends;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '10');
  assert.match(((await response.json()) as { error: string }).error, /Nothing was charged/);
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 0);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'cancelled']);
  // The confirmer cannot read either: it decides nothing, and tries again.
  w.tempo.ahead = 1000;
  await w.seller.confirm();
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'cancelled']);
  w.tempo.down = false;
  await settleAll();
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'cancelled', 'expired_unused']);
});

test('the API answers an error on an API-first route: cancelled, the API\'s answer passed on, the transaction never sent', async () => {
  w.api.answer = () => ({ status: 404, body: 'no such thing', headers: { 'www-authenticate': 'Payment id="x", realm="api", method="tempo", intent="charge", request="e30"' } });
  const { response, sale, sent } = await buy('include');
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'no such thing');
  assert.equal(response.headers.get('www-authenticate'), null, 'the API cannot hand out a challenge of its own on a priced route');
  assert.equal(sent, 0);
  assert.deepEqual(linesOf(sale()), ['received', 'verified', 'cancelled']);
});

test('the API fails after the payment on an upfront route: the payment stands, nothing is delivered, and it is owed back', async () => {
  w.api.answer = () => ({ status: 500, body: 'broken' });
  const { response, sale, sent, paid } = await buy('include', POST_ROUTE.path, { method: 'POST', body: '{"item":7}' });
  assert.equal(response.status, 500);
  assert.equal(sent, 1);
  assert.ok(response.headers.get('payment-receipt'), 'the payment was made, and the answer says so');
  assert.deepEqual(linesOf(sale()), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivery_failed']);
  await settleAll(false);
  assert.equal(sale().state, 'confirmed');
  assert.equal(sale().transaction, paid.hash);
  assert.equal(sale().delivered, false);
  assert.equal(sale().facts.filter((fact) => fact === 'delivery_failed').length, 1, 'recorded once');
});

test('the buyer leaves while the API works: cancelled, and the transaction is never sent', async () => {
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w));
  w.api.answer = () => ({ status: 200, body: 'late', delayMs: 300 });
  const sends = w.tempo.sends;
  const gone = new AbortController();
  const asked = fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization }, signal: gone.signal }).catch(() => undefined);
  await until(() => w.api.requests.length === 1);
  gone.abort();
  await asked;
  await until(() => w.sales().some((sale) => sale.request.payer === buyer.address && sale.state === 'cancelled'));
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'cancelled']);
  assert.equal(w.tempo.sends, sends);
});

test('time: a transaction must leave 12 seconds to be sent, and 3 more for the API on an API-first route', async () => {
  const init = { method: 'POST', body: '{"item":7}' };
  // upfront: 12 seconds.
  const short = await payOverMpp(w, new TempoBuyer(), POST_ROUTE.path, init, { validity: 11 });
  assert.equal(await problemOf(short.response), 'verification-failed');
  assert.equal((await payOverMpp(w, new TempoBuyer(), POST_ROUTE.path, init, { validity: 14 })).response.status, 200);
  // authorization: 15 seconds.
  const sales = w.sales().length;
  const tight = await payOverMpp(w, new TempoBuyer(), GET_ROUTE.path, {}, { validity: 14 });
  assert.equal(await problemOf(tight.response), 'verification-failed');
  assert.equal(w.sales().length, sales, 'refused by the proxy\'s own checks: nothing written');
  // What a reference client signs, 25 seconds, is enough on both.
  assert.equal((await payOverMpp(w, new TempoBuyer(), GET_ROUTE.path, {}, { validity: 25 })).response.status, 200);
});

test('time: the API is given only what the transaction leaves beyond the 12 seconds, and a slower one costs the buyer nothing', async () => {
  const buyer = new TempoBuyer();
  w.api.answer = () => ({ status: 200, body: 'too late', delayMs: 5500 });
  const sends = w.tempo.sends;
  const started = Date.now();
  const { response } = await payOverMpp(w, buyer, GET_ROUTE.path, {}, { validity: 16 });
  assert.equal(response.status, 504);
  assert.ok(Date.now() - started < 5000, 'cut off before the API answered');
  assert.equal(w.tempo.sends, sends);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'cancelled']);
});

test('the buyer leaves while the API works on an upfront route, after the payment: paid, not delivered, owed back', async () => {
  const buyer = new TempoBuyer();
  const init = { method: 'POST', body: '{"item":7}' };
  const paid = await buyer.pay(await challengeOf(w, POST_ROUTE.path, init));
  w.api.answer = () => ({ status: 200, body: 'late', delayMs: 300 });
  const gone = new AbortController();
  const asked = fetch(w.seller.url + POST_ROUTE.path, { ...init, headers: { authorization: paid.authorization }, signal: gone.signal }).catch(() => undefined);
  await until(() => w.api.requests.length === 1);
  gone.abort();
  await asked;
  await until(() => w.sales().some((sale) => sale.request.payer === buyer.address && sale.facts.includes('delivery_failed')));
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivery_failed']);
  assert.equal(w.saleOf(buyer).delivered, false);
  assert.equal(w.tempo.sent.filter((raw) => raw === paid.raw).length, 1);
});

test('a paid answer is kept out of shared caches, and an API that says more than that is left as it says', async () => {
  w.api.answer = () => ({ status: 200, body: 'a', headers: { 'cache-control': 'public, max-age=600' } });
  assert.equal((await buy('include')).response.headers.get('cache-control'), 'private');
  w.api.answer = () => ({ status: 200, body: 'a', headers: { 'cache-control': 'no-store' } });
  assert.equal((await buy('include')).response.headers.get('cache-control'), 'no-store');
  w.api.answer = () => ({ status: 200, body: 'a', headers: { 'cache-control': 'private, max-age=60' } });
  assert.equal((await buy('include')).response.headers.get('cache-control'), 'private, max-age=60');
});

test('the confirmer leaves a sale alone while a request is still working on it', async () => {
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w));
  // The transaction is in a final block before the send is answered, and the confirmer runs right then.
  w.tempo.onSend = async () => {
    w.tempo.onSend = undefined;
    w.tempo.finalise();
    await w.seller.confirm();
    assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'settling'], 'not the confirmer\'s to decide yet');
  };
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(response.status, 200);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  await w.seller.confirm();
  assert.equal(w.saleOf(buyer).state, 'confirmed');
  assert.ok(!w.saleOf(buyer).facts.includes('delivery_failed'));
});

// A world with a clock the test moves, an API limit of one second, and a reader the test can make lie.
let c: MppWorld;
let skew = 0;
let malformed = false;
// A test that counts seconds stops the clock first: otherwise a second that turns between the buyer's
// signing and the proxy's check makes a transaction good for exactly long enough one second too short.
let stopped: number | undefined;
const clock = () => (stopped ?? Math.floor(Date.now() / 1000)) + skew;
const stopClock = () => {
  stopped = Math.floor(Date.now() / 1000);
};
before(async () => {
  c = await mppWorld({
    edit: (file) => {
      file.upstream.timeoutSeconds = 1;
    },
    extra: { now: clock },
    limits: { sendMs: 400, receiptMs: 400 },
    reader: (honest) => ({
      ...honest,
      // A receipt no reader could have made: its logs are not a list.
      receipt: async (transaction, tag) => (malformed && tag === 'latest' ? ({ success: true, block: 1, logs: null } as never) : honest.receipt(transaction, tag)),
    }),
  });
});
after(async () => {
  assert.deepEqual(checkSaleLedger(c.mppLedger, { network: TEMPO.id, payTo: MPP_PAY_TO }).findings, []);
  await c.close();
});
beforeEach(() => {
  skew = 0;
  stopped = undefined;
  malformed = false;
  c.api.answer = undefined;
  c.api.requests.length = 0;
  c.tempo.mode = 'include';
  c.tempo.onSend = undefined;
  c.tempo.onAsk = undefined;
});

test('time: when the API has used up the transaction\'s validity, it is not sent: cancelled, with a fresh challenge', async () => {
  const buyer = new TempoBuyer();
  stopClock();
  // Ten seconds pass, by the proxy's clock, while the API works.
  c.api.answer = () => {
    skew += 10;
    return undefined;
  };
  const { response } = await payOverMpp(c, buyer, GET_ROUTE.path, {}, { now: clock(), validity: 20 });
  assert.equal(await problemOf(response), 'verification-failed');
  assert.ok(offeredIn(response).id, 'nothing was sent, so a fresh challenge is safe');
  assert.equal(c.tempo.sends, 0);
  assert.equal(c.api.requests.length, 1);
  assert.deepEqual(linesOf(c.saleOf(buyer)), ['received', 'verified', 'cancelled']);
  assert.match(c.saleOf(buyer).history.at(-1)!.note!, /too little validity was left to send the transaction \(10 of 12 seconds\)/);
});

test('time: when asking the chain has used up what the API would need, the API is not called', async () => {
  const buyer = new TempoBuyer();
  stopClock();
  // Good for the 15 seconds the route asks, to the second. Three pass while the chain is asked: 12 are left, and none for the API.
  c.tempo.onAsk = (what) => {
    if (what === 'receipt@latest') skew += 3;
  };
  const { response } = await payOverMpp(c, buyer, GET_ROUTE.path, {}, { now: clock(), validity: 15 });
  assert.equal(await problemOf(response), 'verification-failed');
  assert.equal(c.api.requests.length, 0);
  assert.equal(c.tempo.sends, 0);
  assert.deepEqual(linesOf(c.saleOf(buyer)), ['received', 'verified', 'cancelled']);
});

test('the API does not answer in time after the payment on an upfront route: 504 with the receipt, paid, not delivered', async () => {
  const buyer = new TempoBuyer();
  c.api.answer = () => ({ status: 200, body: 'too late', delayMs: 1600 });
  const { response, paid } = await payOverMpp(c, buyer, POST_ROUTE.path, { method: 'POST', body: '{"item":7}' }, { now: clock() });
  assert.equal(response.status, 504);
  assert.ok(response.headers.get('payment-receipt'));
  assert.ok(c.tempo.includes(paid.hash));
  assert.deepEqual(linesOf(c.saleOf(buyer)), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivery_failed']);
});

test('a failure inside the proxy after the send is never answered "nothing was charged": the outcome is unknown, and the chain decides', async () => {
  const buyer = new TempoBuyer();
  c.tempo.onSend = () => {
    malformed = true;
  };
  const { response, paid } = await payOverMpp(c, buyer, GET_ROUTE.path, {}, { now: clock() });
  await outcomeUnknown(response);
  assert.equal(c.api.requests.length, 1);
  assert.deepEqual(linesOf(c.saleOf(buyer)), ['received', 'verified', 'settling']);
  assert.ok(c.lines.some((line) => /failed inside the proxy after the transaction was sent \(TypeError\); nothing was delivered/.test(line)));
  malformed = false;
  // The same credential: still unknown. Then the chain says it was paid.
  await outcomeUnknown(await fetch(c.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } }));
  c.tempo.finalise();
  await c.seller.confirm();
  assert.deepEqual(linesOf(c.saleOf(buyer)), ['received', 'verified', 'settling', 'confirmed', 'delivery_failed']);
  assert.equal(c.tempo.sent.filter((raw) => raw === paid.raw).length, 1);
});

test('one signed transaction under two signatures is one payment: the second is refused, and the API is called once', async () => {
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w);
  const at = Math.floor(Date.now() / 1000);
  const first = await buyer.pay(offered, { nonce: 987_654n, now: at });
  // The same key signs the same bytes again with fresh randomness: another signature, so another transaction hash.
  setSignEntropy(true);
  const second = await buyer.pay(offered, { nonce: 987_654n, now: at });
  assert.equal(second.signedHash, first.signedHash);
  assert.notEqual(second.hash, first.hash);
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: first.authorization } })).status, 200);
  const sends = w.tempo.sends;
  const again = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: second.authorization } });
  assert.equal(await problemOf(again), 'invalid-challenge');
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 1);
  assert.equal(w.sales().filter((sale) => sale.request.payer === buyer.address).length, 1);
  // After a restart the proxy no longer knows the challenge was used: mpp-restart.test.ts shows the ledger still refuses it.
  // And at the same moment, with a third signature and a fresh pair: one sale, one send.
  const pair = new TempoBuyer();
  const fresh = await challengeOf(w);
  const [a, b] = [await pair.pay(fresh, { nonce: 987_655n, now: at }), await pair.pay(fresh, { nonce: 987_655n, now: at })];
  assert.notEqual(a.hash, b.hash);
  const both = await Promise.all([a, b].map((one) => fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: one.authorization } })));
  assert.deepEqual(both.map((one) => one.status).sort(), [200, 402]);
  assert.equal(w.tempo.sends, sends + 1);
  assert.equal(w.sales().filter((sale) => sale.request.payer === pair.address).length, 1);
});
