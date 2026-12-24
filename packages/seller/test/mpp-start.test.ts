/**
 * When the proxy offers MPP and when it does not (docs/seller.md section
 * 11): what it needs to start, which protocol a 402 offers while only one
 * can be settled, what stops both, and that a seller with no `mpp` in its
 * configuration is as it was.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { PROBLEM_BASE, SellerStartRefused, startSeller } from '../src/index.ts';
import { challengeOf, GET_ROUTE, linesOf, mppConfig, mppWorld, payOverMpp } from './mpp-kit.ts';
import { offeredIn, TempoBuyer } from './mpp-world.ts';
import { buyer as x402Buyer, FinalisedChain, type Requirements } from './world.ts';

/** Ask for the priced route until its 402 carries an MPP challenge. */
const offersMpp = async (url: string): Promise<void> => {
  for (let i = 0; i < 300; i += 1) {
    if ((await fetch(url + GET_ROUTE.path)).headers.get('www-authenticate') !== null) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('the 402 never offered MPP');
};

const x402Payment = async (url: string): Promise<string> => {
  const unpaid = await fetch(url + GET_ROUTE.path);
  const requirements = decodePaymentRequiredHeader(unpaid.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
  return x402Buyer().pay(requirements);
};

test('a configuration with `mpp` does not start without a ledger and a secret for it, or on a ledger that is not its own', async () => {
  const w = await mppWorld();
  await w.stop();
  const base = {
    env: {},
    facilitatorUrl: w.facilitator.url,
    chain: w.facilitator.chain,
    finalised: new FinalisedChain(w.facilitator.chain),
    confirmEveryMs: 0,
    log: () => {},
  };
  const config = mppConfig(w.api.url);
  const folder = mkdtempSync(join(tmpdir(), 'seller-mpp-start-'));
  // Nothing said about where the MPP side keeps its own.
  await assert.rejects(startSeller(config, { ...base, ledger: join(folder, 'a.jsonl') }), (error: Error) => error instanceof SellerStartRefused && /"mpp"/.test(error.message));
  // One file for both: a sales ledger belongs to one network (S5).
  const one = join(folder, 'b.jsonl');
  await assert.rejects(
    startSeller(config, { ...base, ledger: one, mpp: { ledger: one, secret: join(folder, 'b.secret'), reader: w.tempo.reader } }),
    (error: Error) => error instanceof SellerStartRefused && /tempo-moderato/.test(error.message),
  );
  // The x402 ledger of an earlier run, given as the MPP one.
  await assert.rejects(
    startSeller(config, { ...base, ledger: join(folder, 'c.jsonl'), mpp: { ledger: w.ledger, secret: w.secret, reader: w.tempo.reader } }),
    (error: Error) => error instanceof SellerStartRefused && /tempo-moderato/.test(error.message),
  );
  // The Tempo ledger, for another receiving address than the one it was made for.
  const other = mppConfig(w.api.url, (file) => {
    file.mpp.payTo = privateKeyToAccount(generatePrivateKey()).address;
  });
  await assert.rejects(
    startSeller(other, { ...base, ledger: w.ledger, mpp: { ledger: w.mppLedger, secret: w.secret, reader: w.tempo.reader } }),
    (error: Error) => error instanceof SellerStartRefused && /tempo-moderato/.test(error.message),
  );
  // A secret file that is not one. Its content is never quoted.
  const bad = join(folder, 'bad.secret');
  writeFileSync(bad, 'not-a-secret-but-private-all-the-same\n');
  await assert.rejects(
    startSeller(config, { ...base, ledger: join(folder, 'd.jsonl'), mpp: { ledger: join(folder, 'd-tempo.jsonl'), secret: bad, reader: w.tempo.reader } }),
    (error: Error) => error instanceof SellerStartRefused && !error.message.includes('not-a-secret'),
  );
  assert.equal(readFileSync(bad, 'utf8'), 'not-a-secret-but-private-all-the-same\n', 'never rewritten');
  // After every refusal the files are free: the same world starts again.
  await w.start();
  assert.equal((await payOverMpp(w, new TempoBuyer())).response.status, 200);
  await w.close();
});

test('an endpoint for another chain is never used: no MPP challenge is offered, and x402 is as it was', async () => {
  const w = await mppWorld({
    prepare: ({ tempo }) => {
      tempo.chainIdAnswer = 4217;
    },
  });
  assert.equal(w.seller.ready(), true);
  assert.equal(w.seller.mppReady(), false);
  assert.ok(w.lines.some((line) => /answered for chain 4217, and tempo-moderato is chain 42431; no MPP payment is taken/.test(line)));
  const unpaid = await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.headers.get('www-authenticate'), null);
  assert.ok(unpaid.headers.get('payment-required'));
  // x402 still sells.
  const paid = await fetch(w.seller.url + GET_ROUTE.path, { headers: { 'payment-signature': await x402Payment(w.seller.url) } });
  assert.equal(paid.status, 200);
  assert.equal(w.tempo.sends, 0);
  await w.close();
});

test('the Tempo endpoint is down at the start: x402 only, an MPP credential gets 503, and MPP is offered once the endpoint answers', async () => {
  const w = await mppWorld({
    prepare: ({ tempo }) => {
      tempo.down = true;
    },
  });
  assert.equal(w.seller.mppReady(), false);
  const askedWhichChain = () => w.tempo.asked.filter((what) => what === 'chainId').length;
  assert.equal(askedWhichChain(), 1, 'asked once, at the start');
  for (let i = 0; i < 5; i += 1) assert.equal((await fetch(w.seller.url + GET_ROUTE.path)).headers.get('www-authenticate'), null);
  assert.equal(askedWhichChain(), 1, 'a request does not make the proxy ask again within two seconds');
  // A credential, from a seller that was up: 503, nothing sent, nothing written.
  const elsewhere = await mppWorld();
  const paid = await new TempoBuyer().pay(await challengeOf(elsewhere));
  await elsewhere.close();
  const refused = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(refused.status, 503);
  assert.match(((await refused.json()) as { error: string }).error, /Tempo endpoint is not answering\. Nothing was charged/);
  assert.equal(w.sales().length, 0);
  // It comes back. The proxy asks again at most every two seconds, behind a request and not in front of it:
  // the request that starts the try is answered as things stood, and the 402 offers MPP once the endpoint has answered.
  w.tempo.down = false;
  await new Promise((resolve) => setTimeout(resolve, 2100));
  await offersMpp(w.seller.url);
  assert.equal(w.seller.mppReady(), true);
  assert.equal(askedWhichChain(), 2);
  assert.equal((await payOverMpp(w, new TempoBuyer())).response.status, 200);
  await w.close();
});

test('an MPP credential does wait for the endpoint: one signed before a restart is sold to as soon as the endpoint answers again', async () => {
  const w = await mppWorld();
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w));
  const port = new URL(w.seller.url).port;
  await w.stop();
  w.tempo.down = true;
  await w.start((file) => {
    file.listen.port = Number(port);
  });
  assert.equal(w.seller.mppReady(), false);
  // The endpoint is back, and the two seconds since the try that failed have passed. Nobody has asked for a 402 since.
  w.tempo.down = false;
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(response.status, 200, 'the request that needs Tempo waits for the try it starts');
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  await w.close();
});

test('a Tempo endpoint that hangs holds up nobody but an MPP buyer: a 402 and an x402 sale do not wait on it', async () => {
  let hangs = true;
  let asked = 0;
  const w = await mppWorld({
    // The start waits for the endpoint once, for this long at most.
    limits: { sendMs: 2500, receiptMs: 400 },
    reader: (honest) => ({
      ...honest,
      chainId: () => {
        asked += 1;
        return hangs ? new Promise<number>(() => {}) : honest.chainId();
      },
    }),
  });
  assert.equal(w.seller.mppReady(), false);
  assert.equal(asked, 1, 'asked once, at the start');
  const timed = async <T>(what: () => Promise<T>): Promise<{ result: T; ms: number }> => {
    const from = Date.now();
    const result = await what();
    return { result, ms: Date.now() - from };
  };
  // An unpaid request is told x402's terms at once. The endpoint is asked again behind it, by nobody's request.
  const unpaid = await timed(() => fetch(w.seller.url + GET_ROUTE.path));
  assert.equal(unpaid.result.status, 402);
  assert.ok(unpaid.result.headers.get('payment-required'));
  assert.equal(unpaid.result.headers.get('www-authenticate'), null);
  assert.ok(unpaid.ms < 1500, `a 402 took ${unpaid.ms} ms while the Tempo endpoint hung`);
  // An x402 buyer pays and is delivered to, without waiting on Tempo.
  const payment = await x402Payment(w.seller.url);
  const sold = await timed(() => fetch(w.seller.url + GET_ROUTE.path, { headers: { 'payment-signature': payment } }));
  assert.equal(sold.result.status, 200);
  assert.ok(sold.ms < 1500, `an x402 sale took ${sold.ms} ms while the Tempo endpoint hung`);
  assert.equal(w.x402Sales().length, 1);
  assert.equal(asked, 1, 'and for two seconds after the try that failed, no request starts another');
  // After the pause a request starts a try, and is answered without waiting for it. However many come, one try is under way.
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const starts = await timed(() => fetch(w.seller.url + GET_ROUTE.path));
  assert.equal(starts.result.status, 402);
  assert.ok(starts.ms < 1500, `the 402 that started a try took ${starts.ms} ms`);
  for (let i = 0; i < 5; i += 1) await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(asked, 2);
  // That try hangs and gives up. The two seconds count from when it gave up, not from when it began.
  await new Promise((resolve) => setTimeout(resolve, 2700));
  for (let i = 0; i < 5; i += 1) await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(asked, 2, 'no new try within two seconds of one that failed');
  // The endpoint answers again: after the pause a request starts a try, and the 402 offers MPP once it has answered.
  hangs = false;
  await new Promise((resolve) => setTimeout(resolve, 2100));
  await offersMpp(w.seller.url);
  assert.equal(w.seller.mppReady(), true);
  assert.equal(asked, 3);
  assert.equal((await payOverMpp(w, new TempoBuyer())).response.status, 200);
  await w.close();
});

test('the facilitator is down and Tempo is up: the route is on offer over MPP alone, and sells', async () => {
  const w = await mppWorld({
    prepare: ({ facilitator }) => {
      facilitator.down = true;
    },
  });
  assert.equal(w.seller.ready(), false);
  assert.equal(w.seller.mppReady(), true);
  const unpaid = await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.headers.get('payment-required'), null, 'no x402 terms: they could not be settled');
  assert.equal(unpaid.headers.get('content-type'), 'application/problem+json');
  assert.equal(unpaid.headers.get('cache-control'), 'no-store');
  assert.equal(offeredIn(unpaid).method, 'tempo');
  assert.equal(((await unpaid.json()) as { type: string }).type, `${PROBLEM_BASE}payment-required`);
  const buyer = new TempoBuyer();
  const { response } = await payOverMpp(w, buyer);
  assert.equal(response.status, 200);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  // An x402 payment has nowhere to be settled.
  const x402 = await fetch(w.seller.url + GET_ROUTE.path, { headers: { 'payment-signature': 'e30=' } });
  assert.equal(x402.status, 503);
  assert.equal(w.x402Sales().length, 0);
  await w.close();
});

test('neither the facilitator nor Tempo answers: 503, and a free route still passes', async () => {
  const w = await mppWorld({
    prepare: ({ facilitator, tempo }) => {
      facilitator.down = true;
      tempo.down = true;
    },
  });
  const unpaid = await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(unpaid.status, 503);
  assert.equal(unpaid.headers.get('www-authenticate'), null);
  assert.equal((await fetch(`${w.seller.url}/health`)).status, 200);
  await w.close();
});

test('an MPP sale that ends unconfirmed stops priced routes on both protocols, and free routes go on', async () => {
  const w = await mppWorld();
  const buyer = new TempoBuyer();
  // A second credential, signed while the proxy still sells, for after it has stopped.
  const later = await new TempoBuyer().pay(await challengeOf(w));
  const { response, paid } = await payOverMpp(w, buyer);
  assert.equal(response.status, 200);
  // The block the transaction was in is replaced before it was final, and its deadline passes.
  w.tempo.forget(paid.hash);
  w.tempo.finalise();
  w.tempo.ahead = 1000;
  await w.seller.confirm();
  const sale = w.saleOf(buyer);
  assert.equal(sale.state, 'unconfirmed');
  assert.equal(sale.history.at(-1)!.source, 'chain');
  assert.equal(sale.history.at(-1)!.finalised, true);
  assert.match(w.seller.stopped() ?? '', new RegExp(`Sale ${sale.id} ended unconfirmed`));
  assert.ok(w.lines.some((line) => line.includes('ended UNCONFIRMED (settlement_unconfirmed)')));
  // Both protocols are closed, with or without a payment.
  w.tempo.ahead = 0;
  const sends = w.tempo.sends;
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path)).status, 503);
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: later.authorization } })).status, 503);
  assert.equal(w.sales().length, 1, 'nothing is written for it');
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { 'payment-signature': 'e30=' } })).status, 503);
  assert.equal(w.tempo.sends, sends);
  assert.equal((await fetch(`${w.seller.url}/health`)).status, 200);
  // A person starts it again: it sells, and says what it found.
  await w.stop();
  await w.start();
  assert.equal(w.seller.stopped(), undefined);
  assert.ok(w.lines.filter((line) => line.includes(`${sale.id} ended unconfirmed`)).length >= 1);
  assert.equal((await payOverMpp(w, new TempoBuyer())).response.status, 200);
  await w.close();
});

test('a blocked buyer is refused before anything is written, and a buyer over its limit is told when to come back', async () => {
  const blocked = new TempoBuyer();
  const w = await mppWorld({
    edit: (file) => {
      file.limits = { blockedBuyers: [blocked.address], perBuyer: { requests: 2, seconds: 60 } };
    },
  });
  const refused = await payOverMpp(w, blocked);
  assert.equal(refused.response.status, 403);
  assert.equal(w.sales().length, 0);
  assert.equal(w.tempo.sends, 0);
  // Two payments from one address, then the third is not taken.
  const buyer = new TempoBuyer();
  assert.equal((await payOverMpp(w, buyer)).response.status, 200);
  assert.equal((await payOverMpp(w, buyer)).response.status, 200);
  const third = await payOverMpp(w, buyer);
  assert.equal(third.response.status, 429);
  assert.ok(Number(third.response.headers.get('retry-after')) > 0);
  assert.match(((await third.response.json()) as { error: string }).error, /Nothing was charged/);
  assert.equal(w.sales().length, 2);
  assert.equal(w.tempo.sends, 2);
  assert.equal(w.tempo.sent.includes(third.paid.raw), false);
  await w.close();
});

test('a seller with no `mpp` in its configuration is as it was: no challenge, and an MPP credential is no payment', async () => {
  const w = await mppWorld({
    edit: (file) => {
      delete file.mpp;
    },
  });
  assert.equal(w.seller.mppReady(), false);
  assert.equal(w.tempo.asked.length, 0, 'Tempo is never asked anything');
  const unpaid = await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.headers.get('www-authenticate'), null);
  const body = (await unpaid.json()) as { howToPay?: string; mpp?: unknown };
  assert.equal(body.mpp, undefined);
  assert.doesNotMatch(body.howToPay ?? '', /MPP/);
  const withCredential = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: 'Payment eyJhIjoxfQ' } });
  assert.equal(withCredential.status, 402);
  assert.ok(withCredential.headers.get('payment-required'));
  assert.equal(w.api.requests.length, 0);
  assert.equal(w.tempo.asked.length, 0);
  await w.close();
});
