/**
 * An MPP sale through the proxy, from challenge to delivery (docs/seller.md
 * section 11), on localhost: a Tempo chain in memory, the API behind the
 * proxy, and an x402 facilitator beside it, because one configuration
 * offers both protocols.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { checkSaleLedger } from '@withanchor/core';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { MPP_SETTLE_VALIDITY_SECONDS, parseReceipt, PROBLEM_BASE } from '../src/index.ts';
import { challengeOf, GET_ROUTE, linesOf, MPP_PAY_TO, mppWorld, payOverMpp, POST_ROUTE, X402_PAY_TO, type MppWorld } from './mpp-kit.ts';
import { chargeIn, offeredIn, OUSD, TEMPO, TempoBuyer } from './mpp-world.ts';
import { buyer as x402Buyer, NETWORK, type Requirements } from './world.ts';

let w: MppWorld;
before(async () => {
  w = await mppWorld();
});
after(async () => {
  await w.close();
});
beforeEach(() => {
  w.api.answer = undefined;
  w.api.requests.length = 0;
  w.tempo.mode = 'include';
  w.tempo.down = false;
  w.tempo.hideLatest = false;
  w.tempo.onSend = undefined;
});

const problemOf = async (response: Response) => {
  assert.equal(response.headers.get('content-type'), 'application/problem+json');
  const body = (await response.json()) as { type: string; status: number; detail: string; title: string };
  assert.ok(body.type.startsWith(PROBLEM_BASE));
  return { ...body, problem: body.type.slice(PROBLEM_BASE.length) };
};

test('one configuration offers both protocols: a 402 carries x402\'s terms and an MPP challenge', async () => {
  const response = await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(response.status, 402);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  // x402, as before.
  const x402 = decodePaymentRequiredHeader(response.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
  assert.equal(x402.network, NETWORK.id);
  assert.equal(x402.payTo, X402_PAY_TO);
  assert.equal(String((x402 as any).amount ?? (x402 as any).maxAmountRequired), '10000');
  // MPP, beside it.
  const offered = offeredIn(response);
  assert.equal(offered.method, 'tempo');
  assert.equal(offered.intent, 'charge');
  assert.equal(offered.realm, new URL(w.seller.url).host);
  assert.deepEqual(chargeIn(offered), { amount: '10000', currency: OUSD, methodDetails: { chainId: TEMPO.chainId, supportedModes: ['pull'] }, recipient: MPP_PAY_TO });
  const expires = Date.parse(offered.expires!) / 1000;
  assert.ok(Math.abs(expires - (Date.now() / 1000 + 300)) < 5, 'good for five minutes');
  assert.equal(offered.digest, undefined, 'a request with no body binds none');
  // The body tells a person, in plain words, of both.
  const body = (await response.json()) as { howToPay: string; mpp: { price: string; network: string; payTo: string }; type: string; status: number; title: string; error: string };
  assert.match(body.howToPay, /MPP/);
  // And an MPP client, of the problem: the fields are added to the body x402 clients already get, whose type stays as it is.
  assert.equal(body.type, `${PROBLEM_BASE}payment-required`);
  assert.equal(body.status, 402);
  assert.ok(body.title);
  assert.equal(body.error, 'payment required');
  assert.match(response.headers.get('content-type')!, /^application\/json/);
  assert.deepEqual(body.mpp, { price: '0.01 OUSD', network: 'tempo-moderato (tempo:42431), a test network', payTo: MPP_PAY_TO });
});

test('each 402 is a fresh challenge, and a request with a body gets one bound to that body', async () => {
  const first = await challengeOf(w);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const second = await challengeOf(w);
  assert.notEqual(first.id, second.id);
  const withBody = await challengeOf(w, POST_ROUTE.path, { method: 'POST', body: '{"item":7}' });
  assert.match(withBody.digest!, /^sha-256=:[A-Za-z0-9+/]{43}=:$/);
  assert.equal(chargeIn(withBody).amount, '250000');
  const other = await challengeOf(w, POST_ROUTE.path, { method: 'POST', body: '{"item":8}' });
  assert.notEqual(other.digest, withBody.digest);
});

test('a paid request is delivered once the proxy has read the transfer from the chain, with a receipt', async () => {
  const buyer = new TempoBuyer();
  const sentBefore = w.tempo.sends;
  const { response, paid } = await payOverMpp(w, buyer);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: 42, path: GET_ROUTE.path });
  // The receipt names the transaction the buyer signed.
  const receipt = parseReceipt(response.headers.get('payment-receipt')!)!;
  assert.equal(receipt.method, 'tempo');
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.reference, paid.hash);
  assert.ok(Math.abs(Date.parse(receipt.timestamp) - Date.now()) < 10_000);
  assert.equal(response.headers.get('cache-control'), 'private');
  assert.equal(response.headers.get('www-authenticate'), null);
  // The chain was sent the buyer's bytes, exactly as they came, once.
  assert.equal(w.tempo.sends, sentBefore + 1);
  assert.equal(w.tempo.sent.at(-1), paid.raw);
  assert.ok(w.tempo.includes(paid.hash));
  // The API was called once, and never saw the credential.
  assert.equal(w.api.requests.length, 1);
  const seen = w.api.requests[0]!;
  assert.equal(seen.headers.authorization, undefined);
  assert.equal(seen.headers['payment-authorization'], undefined);
  const sale = w.sales().find((one) => one.request.payer === buyer.address)!;
  assert.equal(seen.headers['anchor-sale'], sale.id);
  // The ledger: each line, in the order the design gives.
  assert.deepEqual(linesOf(sale), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  assert.deepEqual(sale.history.map((event) => event.source), ['proxy', 'facilitator', 'proxy', 'facilitator', 'chain', 'proxy']);
  assert.equal(sale.state, 'claimed');
  assert.equal(sale.transaction, paid.hash);
  assert.equal(sale.delivered, true);
  assert.equal(sale.request.payTo, MPP_PAY_TO);
  assert.equal(sale.request.asset, OUSD);
  assert.equal(sale.request.authorised, '10000');
  assert.equal(sale.request.delivery, 'included');
  assert.equal(sale.request.facilitator, 'tempo-rpc:rpc.moderato.tempo.xyz');
  assert.equal(sale.request.key, `${TEMPO.id}|${OUSD}|${buyer.address}|${paid.signedHash}|${paid.hash}`);
});

test('an MPP sale is in the Tempo ledger and nowhere else; an x402 sale is in the other', async () => {
  const before = { mpp: w.sales().length, x402: w.x402Sales().length };
  assert.equal((await payOverMpp(w, new TempoBuyer())).response.status, 200);
  assert.equal(w.sales().length, before.mpp + 1);
  assert.equal(w.x402Sales().length, before.x402);
  // The same route, the same proxy, paid with x402.
  const payer = x402Buyer();
  const unpaid = await fetch(w.seller.url + GET_ROUTE.path);
  const requirements = decodePaymentRequiredHeader(unpaid.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { 'payment-signature': await payer.pay(requirements) } });
  assert.equal(response.status, 200);
  assert.equal(w.sales().length, before.mpp + 1);
  assert.equal(w.x402Sales().length, before.x402 + 1);
  // Each file is sound, and bound to its own network and address (S5).
  assert.deepEqual(checkSaleLedger(w.mppLedger, { network: TEMPO.id, payTo: MPP_PAY_TO }).findings, []);
  assert.deepEqual(checkSaleLedger(w.ledger, { network: NETWORK.id, payTo: X402_PAY_TO }).findings, []);
  assert.notDeepEqual(checkSaleLedger(w.mppLedger, { network: NETWORK.id, payTo: X402_PAY_TO }).findings, [], 'the Tempo ledger is not a Base Sepolia one');
});

test('an upfront route sends the transaction before the API is called, and binds the body', async () => {
  const buyer = new TempoBuyer();
  const order: string[] = [];
  w.tempo.onSend = () => void order.push('sent');
  w.api.answer = () => {
    order.push('api');
    return undefined;
  };
  const init = { method: 'POST', body: '{"item":7}', headers: { 'content-type': 'application/json' } };
  const { response, paid } = await payOverMpp(w, buyer, POST_ROUTE.path, init);
  assert.equal(response.status, 200);
  assert.deepEqual(order, ['sent', 'api']);
  assert.equal(w.api.requests[0]!.body.toString(), '{"item":7}');
  assert.equal(parseReceipt(response.headers.get('payment-receipt')!)!.reference, paid.hash);
  const sale = w.sales().find((one) => one.request.payer === buyer.address)!;
  assert.deepEqual(linesOf(sale), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  assert.equal(sale.request.flow, 'upfront');
  assert.equal(sale.request.authorised, '250000');
});

test('a credential for one body does not pay for another', async () => {
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w, POST_ROUTE.path, { method: 'POST', body: '{"item":7}' });
  const paid = await buyer.pay(offered);
  const sentBefore = w.tempo.sends;
  const response = await fetch(w.seller.url + POST_ROUTE.path, { method: 'POST', body: '{"item":"the dear one"}', headers: { authorization: paid.authorization } });
  assert.equal(response.status, 402);
  assert.equal((await problemOf(response)).problem, 'invalid-challenge');
  assert.equal(w.tempo.sends, sentBefore);
  assert.equal(w.api.requests.length, 0);
});

test('a credential the checks refuse is answered 402 with the problem and a fresh challenge, and costs the seller nothing', async () => {
  const buyer = new TempoBuyer();
  const asked = w.tempo.asked.length;
  const sales = w.sales().length;
  const { response, offered } = await payOverMpp(w, buyer, GET_ROUTE.path, {}, { transfer: { value: 1n } });
  assert.equal(response.status, 402);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const problem = await problemOf(response);
  assert.equal(problem.problem, 'verification-failed');
  assert.equal(problem.status, 402);
  assert.match(problem.detail, /amount/);
  // A fresh challenge: nothing was sent, so it is safe to pay again.
  const fresh = offeredIn(response);
  assert.notEqual(fresh.id, offered.id);
  // Nothing written, nobody asked, the API not called.
  assert.equal(w.sales().length, sales);
  assert.equal(w.tempo.asked.length, asked);
  assert.equal(w.api.requests.length, 0);
});

test('a request with both an x402 payment and an MPP credential is refused: one request, one payment', async () => {
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w));
  const sentBefore = w.tempo.sends;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization, 'payment-signature': 'e30=' } });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { error: string }).error, /one payment/);
  assert.equal(w.tempo.sends, sentBefore);
  assert.equal(w.api.requests.length, 0);
});

test('a free route passes through as before, and an MPP credential sent to it never reaches the API', async () => {
  const response = await fetch(`${w.seller.url}/health`, { headers: { authorization: 'Payment eyJhIjoxfQ' } });
  assert.equal(response.status, 200);
  assert.equal(w.api.requests[0]!.headers.authorization, undefined);
  const other = await fetch(`${w.seller.url}/health`, { headers: { authorization: 'Bearer the-callers-own' } });
  assert.equal(other.status, 200);
  assert.equal(w.api.requests[1]!.headers.authorization, 'Bearer the-callers-own');
});

test('the secret is made beside the ledgers at the first start, and no line the proxy logs holds it', () => {
  assert.ok(existsSync(w.secret));
  const secret = readFileSync(w.secret, 'utf8').trim();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.ok(w.lines.some((line) => line.includes('made the secret that binds MPP challenges')));
  for (const line of w.lines) assert.ok(!line.includes(secret) && !line.toLowerCase().includes(secret.slice(0, 16)));
});

test('the API fails on an API-first route: the sale is cancelled and the transaction is never sent', async () => {
  const buyer = new TempoBuyer();
  w.api.answer = () => ({ status: 500, body: 'broken' });
  const sentBefore = w.tempo.sends;
  const { response, paid } = await payOverMpp(w, buyer);
  assert.equal(response.status, 500);
  assert.equal(await response.text(), 'broken');
  assert.equal(response.headers.get('payment-receipt'), null);
  assert.equal(w.tempo.sends, sentBefore, 'never sent');
  assert.ok(!w.tempo.includes(paid.hash));
  const sale = w.sales().find((one) => one.request.payer === buyer.address)!;
  assert.deepEqual(linesOf(sale), ['received', 'verified', 'cancelled']);
});

test('the confirmer confirms a delivered sale from the chain, and earnings count it only then', async () => {
  const buyer = new TempoBuyer();
  const { paid } = await payOverMpp(w, buyer);
  const find = () => w.sales().find((one) => one.request.payer === buyer.address)!;
  assert.equal(find().state, 'claimed');
  // Not final yet: the confirmer leaves it.
  await w.seller.confirm();
  assert.equal(find().state, 'claimed');
  w.tempo.finalise();
  await w.seller.confirm();
  const sale = find();
  assert.equal(sale.state, 'confirmed');
  const confirmed = sale.history.at(-1)!;
  assert.equal(confirmed.source, 'chain');
  assert.equal(confirmed.finalised, true);
  assert.equal(confirmed.transaction, paid.hash);
  assert.equal(confirmed.settled, '10000');
  assert.ok(!sale.facts.includes('delivery_failed'));
  assert.equal(MPP_SETTLE_VALIDITY_SECONDS, 12);
});
