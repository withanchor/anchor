/**
 * Every way an MPP credential can lie, sent to a running proxy (PLAN-4
 * task 4.11.3, piece 9). The checks themselves are tested one by one in
 * mpp-checks.test.ts; here each lie goes the whole way, and what is
 * asserted is what it must never get:
 *
 *   - the buyer's transaction is not sent to the chain
 *   - the API is not called
 *   - nothing is delivered
 *   - no sale is left that could ever be delivered for
 *
 * and that the answer is a 402 with the specification's problem and a
 * fresh challenge, so an honest buyer with a broken client can try again.
 * A last group is the attacks that are not lies in the credential: the same
 * payment offered twice, one payment for two sellers, and a payment sent to
 * the chain behind the seller's back.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { checkSaleLedger } from '@withanchor/core';
import { attributionMemo } from '@withanchor/mpp';
import { generatePrivateKey, privateKeyToAccount, setSignEntropy } from 'viem/accounts';
import { credentialHeader, PROBLEM_BASE, type MppProblem } from '../src/index.ts';
import { challengeOf, GET_ROUTE, linesOf, MPP_PAY_TO, mppWorld, POST_ROUTE, type MppWorld } from './mpp-kit.ts';
import { offeredIn, OUSD, TEMPO, TempoBuyer, transferInput, transferWithMemoInput, type Offered, type PayOptions } from './mpp-world.ts';

type Hex = `0x${string}`;
const SOMEONE = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Hex;
/** Another TIP-20 token on the same chain: pathUSD. */
const OTHER_TOKEN = '0x20c0000000000000000000000000000000000000' as Hex;
const LOOKUP = '/v1/lookup';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** Another spelling of a challenge's id: the same 32 bytes to a reader that is not strict. */
const twinOf = (id: string) => `${id.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(id.at(-1)!) ^ 1]}`;

let w: MppWorld;
/** A second seller with its own secret, its own ledger and its own Tempo endpoint, paid at the same address and asking the same prices. */
let other: MppWorld;
let skew = 0;
const clock = () => Math.floor(Date.now() / 1000) + skew;
before(async () => {
  w = await mppWorld({
    extra: { now: clock },
    limits: { sendMs: 400, receiptMs: 400 },
    // Two more routes at the cheap route's price: another path, and the cheap path under another method.
    edit: (file) => {
      file.routes.push({ method: 'GET', path: LOOKUP, price: GET_ROUTE.price }, { method: 'POST', path: GET_ROUTE.path, price: GET_ROUTE.price });
      // This file sends more than 120 requests a minute from one address, and is not about that limit (see protect.test.ts and mpp-start.test.ts).
      file.limits = { perSource: false };
    },
  });
  other = await mppWorld();
});
after(async () => {
  assert.deepEqual(checkSaleLedger(w.mppLedger, { network: TEMPO.id, payTo: MPP_PAY_TO }).findings, []);
  await w.close();
  await other.close();
});
beforeEach(() => {
  skew = 0;
  w.api.requests.length = 0;
  w.api.answer = undefined;
  w.tempo.mode = 'include';
});

/** Send a credential built with `options`, and hold the proxy to what a lie must never get. */
async function lie(what: string, expected: MppProblem, options: PayOptions | ((offered: Offered, buyer: TempoBuyer) => Promise<PayOptions> | PayOptions), path: string = GET_ROUTE.path, init: RequestInit = {}) {
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w, path, init);
  const chosen = typeof options === 'function' ? await options(offered, buyer) : options;
  const paid = await buyer.pay(offered, { now: clock(), ...chosen });
  const before = { sends: w.tempo.sends, sales: w.sales().length, asked: w.tempo.asked.length };
  const response = await fetch(w.seller.url + path, { ...init, headers: { authorization: paid.authorization } });
  assert.equal(response.status, 402, what);
  assert.equal(response.headers.get('content-type'), 'application/problem+json', what);
  assert.equal(response.headers.get('payment-receipt'), null, what);
  const body = (await response.json()) as { type: string; detail: string };
  assert.equal(body.type, `${PROBLEM_BASE}${expected}`, `${what}: ${body.detail}`);
  assert.notEqual(offeredIn(response).id, offered.id, `${what}: a fresh challenge`);
  assert.equal(w.tempo.sends, before.sends, `${what}: nothing sent`);
  assert.equal(w.tempo.sent.includes(paid.raw), false, what);
  assert.equal(w.tempo.asked.length, before.asked, `${what}: the chain is asked nothing`);
  assert.equal(w.api.requests.length, 0, `${what}: the API is not called`);
  assert.equal(w.sales().length, before.sales, `${what}: nothing is written`);
  return { body, paid, buyer };
}

test('the wrong amount: a unit less, a unit more, nothing at all', async () => {
  await lie('a unit less', 'verification-failed', { transfer: { value: 9_999n } });
  await lie('a unit more', 'verification-failed', { transfer: { value: 10_001n } });
  // The honest builder signs no transfer of nothing, so this one is written by hand.
  await lie('nothing', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [[OUSD, '0x', transferInput(MPP_PAY_TO, 0n)]] }) });
  // The dear route's price paid with the cheap route's amount.
  await lie('the cheap price for the dear route', 'verification-failed', { transfer: { value: 10_000n } }, POST_ROUTE.path, { method: 'POST', body: '{"item":7}' });
});

test('the wrong recipient: the buyer itself, someone else, the token', async () => {
  await lie('to the buyer itself', 'verification-failed', (_, buyer) => ({ transfer: { to: buyer.address } }));
  await lie('to someone else', 'verification-failed', { transfer: { to: SOMEONE } });
  await lie('to the token', 'verification-failed', { transfer: { to: OUSD } });
});

test('the wrong token, and the wrong chain', async () => {
  const { body } = await lie('another token', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [[OTHER_TOKEN, '0x', honest.calls[0]![2]]] }) });
  assert.doesNotMatch(body.detail, /0x[0-9a-f]{64}/i, 'the answer does not hand the transaction back');
  await lie('the same token\'s address on another chain', 'verification-failed', { byHand: (honest) => ({ ...honest, chainId: 4217 }) });
});

test('more than the one transfer: a second transfer, a second call to anything, no call at all', async () => {
  await lie('the transfer, then one back to the buyer', 'verification-failed', (_, buyer) => ({
    byHand: (honest) => ({ ...honest, calls: [honest.calls[0]!, [OUSD, '0x', transferInput(buyer.address, 10_000n)]] }),
  }));
  // A split: the price in two parts, most of it to someone else.
  await lie('the price split between the seller and someone else', 'verification-failed', {
    byHand: (honest) => ({ ...honest, calls: [[OUSD, '0x', transferInput(MPP_PAY_TO, 1n)], [OUSD, '0x', transferInput(SOMEONE, 9_999n)]] }),
  });
  await lie('the transfer twice', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [honest.calls[0]!, honest.calls[0]!] }) });
  await lie('a call to another contract after it', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [honest.calls[0]!, [SOMEONE, '0x', '0x']] }) });
  await lie('no call', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [] }) });
  await lie('an approval in place of the transfer', 'verification-failed', {
    byHand: (honest) => ({ ...honest, calls: [[OUSD, '0x', `0x095ea7b3${honest.calls[0]![2].slice(10, 138)}` as Hex]] }),
  });
});

test('a transaction that asks the seller for more than it pays: a fee payer, an access key, a transfer of value', async () => {
  const sponsored = await lie('waits for a fee payer', 'verification-failed', { transfer: { form: 'sponsored' } });
  assert.match(sponsored.body.detail, /pays no fee/);
  await lie('carries a fee payer\'s signature', 'verification-failed', { byHand: (honest) => ({ ...honest, feePayer: ['0x', `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`] }) });
  await lie('names no fee token', 'verification-failed', { byHand: (honest) => ({ ...honest, feeToken: '0x' }) });
  await lie('hands out an access key', 'verification-failed', { byHand: (honest) => ({ ...honest, keyAuthorization: ['0x01'] }) });
  await lie('sends value with the call', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [[honest.calls[0]![0], '0x01', honest.calls[0]![2]]] }) });
  await lie('a nonce that does not expire', 'verification-failed', { byHand: (honest) => ({ ...honest, nonceKey: 0n }) });
});

test('expired: the transaction, and the challenge', async () => {
  await lie('a transaction whose time has passed', 'verification-failed', { now: clock() - 100, validity: 60 });
  await lie('a transaction not valid yet', 'verification-failed', { transfer: { validAfter: clock() + 30 } });
  await lie('a transaction good for longer than its challenge', 'verification-failed', { validity: 400 });
  // The challenge: five minutes, to the second, by the proxy's clock.
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w);
  const paid = await buyer.pay(offered, { now: clock() + 301, validity: 60, transfer: { validBefore: clock() + 299 } });
  skew = 301;
  const sends = w.tempo.sends;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}payment-expired`);
  assert.ok(offeredIn(response).id);
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 0);
});

test('a challenge that was changed, made up, or is another seller\'s', async () => {
  const cheaper = (challenge: Offered) => {
    const request = JSON.parse(Buffer.from(challenge.request!, 'base64url').toString());
    return { ...challenge, request: Buffer.from(JSON.stringify({ ...request, amount: '1' })).toString('base64url') };
  };
  // The price lowered in the echoed challenge, and the transaction made to match it.
  await lie('a lower price written into the challenge', 'invalid-challenge', { echo: cheaper, transfer: { value: 1n } });
  await lie('a later expiry written into the challenge', 'invalid-challenge', { echo: (challenge) => ({ ...challenge, expires: '2099-01-01T00:00:00Z' }) });
  await lie('an id of the buyer\'s own', 'invalid-challenge', { echo: (challenge) => ({ ...challenge, id: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }) });
  await lie('another method', 'invalid-challenge', { echo: (challenge) => ({ ...challenge, method: 'stripe' }) });
  // Another seller's challenge, for the same route at the same price: its id is not this proxy's.
  const theirs = await challengeOf(other);
  await lie('another seller\'s challenge', 'invalid-challenge', { echo: () => theirs, transfer: { memo: attributionMemo(theirs.realm!, theirs.id!) } });
  // This seller's challenge for the cheap route, on the dear one.
  const cheap = await challengeOf(w);
  await lie('the cheap route\'s challenge on the dear route', 'invalid-challenge', { echo: () => cheap, transfer: { value: 10_000n, memo: attributionMemo(cheap.realm!, cheap.id!) } }, POST_ROUTE.path, { method: 'POST', body: '{"item":7}' });
  // And with no body, so that nothing but the price tells the two challenges apart.
  const bare = await challengeOf(w);
  await lie('the cheap route\'s challenge on the dear route, with no body', 'invalid-challenge', { echo: () => bare, transfer: { value: 10_000n, memo: attributionMemo(bare.realm!, bare.id!) } }, POST_ROUTE.path, { method: 'POST' });
});

test('a challenge for one body does not pay for another body', async () => {
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w, POST_ROUTE.path, { method: 'POST', body: '{"item":"the cheap one"}' });
  const paid = await buyer.pay(offered, { now: clock() });
  const sends = w.tempo.sends;
  const response = await fetch(w.seller.url + POST_ROUTE.path, { method: 'POST', body: '{"item":"the dear one"}', headers: { authorization: paid.authorization } });
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}invalid-challenge`);
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 0);
});

test('a memo bound to another challenge: one transaction cannot answer two challenges', async () => {
  const elsewhere = await challengeOf(w);
  await lie('another challenge\'s memo', 'verification-failed', { transfer: { memo: attributionMemo(elsewhere.realm!, elsewhere.id!) } });
  await lie('a memo for this id under another realm', 'verification-failed', (offered) => ({ transfer: { memo: attributionMemo('evil.example', offered.id!) } }));
  // A transaction that names no challenge at all could answer any challenge of any seller paid at this address.
  await lie('a plain transfer, with no memo', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [[OUSD, '0x', transferInput(MPP_PAY_TO, 10_000n)]] }) });
  await lie('a memo of the buyer\'s own', 'verification-failed', { byHand: (honest) => ({ ...honest, calls: [[OUSD, '0x', transferWithMemoInput(MPP_PAY_TO, 10_000n, `0x${'11'.repeat(32)}`)]] }) });
});

test('a challenge from one route is not paid on another route at the same price, nor under another method', async () => {
  const elsewhere = await challengeOf(w);
  await lie('the search route\'s challenge on the lookup route', 'invalid-challenge', { echo: () => elsewhere, transfer: { memo: attributionMemo(elsewhere.realm!, elsewhere.id!) } }, LOOKUP);
  const got = await challengeOf(w);
  await lie('a GET challenge under POST on the same path', 'invalid-challenge', { echo: () => got, transfer: { memo: attributionMemo(got.realm!, got.id!) } }, GET_ROUTE.path, { method: 'POST' });
  // Each route's own challenge is paid on it.
  for (const [path, init] of [[LOOKUP, {}], [GET_ROUTE.path, { method: 'POST' }]] as Array<[string, RequestInit]>) {
    const buyer = new TempoBuyer();
    const paid = await buyer.pay(await challengeOf(w, path, init), { now: clock() });
    assert.equal((await fetch(w.seller.url + path, { ...init, headers: { authorization: paid.authorization } })).status, 200, path);
  }
});

test('a signature that is not the payer\'s own word: its other form, a named payer who did not sign, and bytes that are no transaction', async () => {
  await lie('the signature\'s other form', 'verification-failed', { highS: true });
  await lie('a source that is someone else', 'verification-failed', { source: `did:pkh:eip155:${TEMPO.chainId}:${SOMEONE}` });
  // The payer's own signature with its last byte written as 0 or 1 in place of 27 or 28: the same payer, other bytes, another hash.
  const { body: parity } = await lie('the signature\'s last byte as 0 or 1', 'verification-failed', async (offered, buyer) => {
    const honest = (await buyer.pay(offered, { now: clock() })).raw;
    return { payload: { type: 'transaction', signature: `${honest.slice(0, -2)}${honest.endsWith('1b') ? '00' : '01'}` } };
  });
  assert.match(parity.detail, /27 or 28/);
  await lie('a hash in place of the transaction', 'invalid-payload', { payload: { type: 'hash', hash: `0x${'ab'.repeat(32)}` } });
  // A payload that says it is a hash, or a proof, and carries an honest signed transaction all the same: the kind decides.
  for (const type of ['hash', 'proof']) {
    await lie(`a payload of type ${type} that holds a transaction`, 'invalid-payload', async (offered, buyer) => ({ payload: { type, signature: (await buyer.pay(offered, { now: clock() })).raw } }));
  }
  await lie('bytes that are no transaction', 'verification-failed', { payload: { type: 'transaction', signature: `0x76${'00'.repeat(40)}` } });
  await lie('an ordinary Ethereum transaction', 'verification-failed', { payload: { type: 'transaction', signature: `0x02${'c0'.repeat(20)}` } });
});

test('what is not a credential at all is refused without a word to the chain', async () => {
  const sends = w.tempo.sends;
  const asked = w.tempo.asked.length;
  for (const authorization of ['Payment', 'Payment ', 'Payment !!!', `Payment ${Buffer.from('[]').toString('base64url')}`, `Payment ${Buffer.from('{"challenge":1}').toString('base64url')}`, `Payment ${'A'.repeat(12_000)}`]) {
    const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization } });
    assert.equal(response.status, 402, authorization.slice(0, 30));
    assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}malformed-credential`, authorization.slice(0, 30));
  }
  // Longer than Node takes in a request's headers: it is turned away before the proxy sees it.
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: `Payment ${'A'.repeat(20_000)}` } })).status, 431);
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.tempo.asked.length, asked);
  assert.equal(w.api.requests.length, 0);
});

test('replayed: the same credential, a second transaction under a used challenge, and the same transaction under a new challenge or a second signature', async () => {
  const buyer = new TempoBuyer();
  const offered = await challengeOf(w);
  const options: PayOptions = { now: clock(), nonce: 424_242n };
  const paid = await buyer.pay(offered, options);
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } })).status, 200);
  assert.equal(w.api.requests.length, 1);
  const sends = w.tempo.sends;
  const asked = w.tempo.asked.length;
  const refused = async (authorization: string, what: string, problem: MppProblem = 'invalid-challenge') => {
    const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization } });
    assert.equal(response.status, 402, what);
    assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}${problem}`, what);
    assert.equal(w.tempo.sends, sends, what);
    assert.equal(w.tempo.asked.length, asked, `${what}: the proxy knows it without asking the chain`);
    assert.equal(w.api.requests.length, 1, `${what}: delivered once only`);
  };
  await refused(paid.authorization, 'the same credential');
  // Another transaction under the challenge that was paid under: one challenge is for one payment.
  const second = await buyer.pay(offered, { ...options, nonce: 424_243n });
  assert.notEqual(second.raw, paid.raw);
  await refused(second.authorization, 'a second transaction under the used challenge');
  // The used challenge with its id spelled another way, and a transaction whose memo names that spelling.
  for (const [spelled, nonce] of [[twinOf(offered.id!), 424_244n], [`${offered.id!}=`, 424_245n], [`${offered.id!} `, 424_246n]] as Array<[string, bigint]>) {
    const respelled = await buyer.pay(offered, { ...options, nonce, echo: (c) => ({ ...c, id: spelled }), transfer: { memo: attributionMemo(offered.realm!, spelled) } });
    await refused(respelled.authorization, `the used challenge with its id spelled ${JSON.stringify(spelled)}`);
  }
  // The same signed bytes under a fresh challenge of this seller: known by its hash, before anything is checked.
  const fresh = await challengeOf(w);
  await refused(credentialHeader({ challenge: fresh, payload: { type: 'transaction', signature: paid.raw } }), 'the same transaction under a new challenge');
  await refused(credentialHeader({ challenge: fresh, payload: { type: 'transaction', signature: paid.raw.toUpperCase().replace('0X', '0x') } }), 'the same transaction in other letter case');
  // The same transaction signed a second time: other bytes and another hash, and the same payment. Tempo would include it once.
  setSignEntropy(true);
  const resigned = await buyer.pay(offered, options);
  assert.equal(resigned.signedHash, paid.signedHash);
  assert.notEqual(resigned.raw, paid.raw);
  await refused(resigned.authorization, 'the same transaction under a second signature');
  // And that second signature under a fresh challenge: what was signed names the challenge it was made for, and that is not this one.
  await refused(credentialHeader({ challenge: await challengeOf(w), payload: { type: 'transaction', signature: resigned.raw } }), 'a second signature under a new challenge', 'verification-failed');
  assert.equal(w.sales().filter((sale) => sale.request.payer === buyer.address).length, 1);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
});

test('one payment for two sellers: a transaction made for one seller buys nothing from another', async () => {
  const buyer = new TempoBuyer();
  // Paid to the first seller, honestly.
  const first = await buyer.pay(await challengeOf(w), { now: clock() });
  assert.equal((await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: first.authorization } })).status, 200);
  // The same transaction, wrapped in the other seller's own challenge. It pays the first seller, not this one.
  const theirs = await challengeOf(other);
  const sends = other.tempo.sends;
  const response = await fetch(other.seller.url + GET_ROUTE.path, { headers: { authorization: credentialHeader({ challenge: theirs, payload: { type: 'transaction', signature: first.raw } }) } });
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}verification-failed`);
  assert.equal(other.tempo.sends, sends);
  assert.equal(other.api.requests.length, 0);
  assert.equal(other.sales().length, 0);
});

test('sent behind the seller\'s back: a transaction already on the chain is never delivered for, and what it paid is recorded as owed back', async () => {
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w), { now: clock() });
  await w.tempo.includeDirectly(paid.raw);
  const sends = w.tempo.sends;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}invalid-challenge`);
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 0);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'refused']);
  w.tempo.finalise();
  w.tempo.ahead = 1000;
  await w.seller.confirm();
  w.tempo.ahead = 0;
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'refused', 'late_payment']);
  assert.equal(w.saleOf(buyer).delivered, false);
});

test('a held payment: the chain includes the transaction and the transfer does not reach the seller, so nothing is delivered and nothing is counted', async () => {
  // As a recipient's transfer policy does on Tempo: the tokens go to a guard, not to the address the transfer names.
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(await challengeOf(w), { now: clock() });
  w.tempo.mode = 'include-elsewhere';
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  w.tempo.mode = 'include';
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}payment-outcome-unknown`);
  assert.equal(response.headers.get('www-authenticate'), null, 'no fresh challenge while the outcome is not known');
  assert.equal(response.headers.get('payment-receipt'), null);
  assert.equal(w.saleOf(buyer).delivered, false);
  // The chain decides: the transaction ran and did not pay this seller. One signed transaction is included once, so it never will.
  w.tempo.finalise();
  await w.seller.confirm();
  const sale = w.saleOf(buyer);
  assert.equal(sale.state, 'failed');
  assert.equal(sale.delivered, false);
  // And the same credential again buys nothing.
  const again = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(again.status, 402);
  assert.equal(w.tempo.sent.filter((raw) => raw === paid.raw).length, 1);
});

test('a wallet that cannot pay: the chain says the transfer would fail, so the API is never called for it', async () => {
  const buyer = new TempoBuyer();
  w.tempo.poor.add(buyer.address);
  const paid = await buyer.pay(await challengeOf(w), { now: clock() });
  const sends = w.tempo.sends;
  const response = await fetch(w.seller.url + GET_ROUTE.path, { headers: { authorization: paid.authorization } });
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}verification-failed`);
  assert.equal(w.tempo.sends, sends);
  assert.equal(w.api.requests.length, 0);
  assert.deepEqual(linesOf(w.saleOf(buyer)), ['received', 'refused']);
});

test('one transaction, two proxies with one address: a transfer that names no challenge is taken by neither', async () => {
  // Both sellers are paid at one address and ask one price for this route, and each has its own Tempo endpoint,
  // so the second would not know the first had sent the transaction.
  for (const calls of [
    [[OUSD, '0x', transferInput(MPP_PAY_TO, 10_000n)]],
    [[OUSD, '0x', transferWithMemoInput(MPP_PAY_TO, 10_000n, `0x${'11'.repeat(32)}`)]],
  ] as Array<Array<[Hex, Hex, Hex]>>) {
    const buyer = new TempoBuyer();
    const signed = (await buyer.pay(await challengeOf(w), { now: clock(), byHand: (honest) => ({ ...honest, calls }) })).raw;
    other.api.requests.length = 0;
    const before = { mine: w.tempo.sends, theirs: other.tempo.sends, sales: w.sales().length + other.sales().length };
    for (const seller of [w, other]) {
      const response = await fetch(seller.seller.url + GET_ROUTE.path, { headers: { authorization: credentialHeader({ challenge: await challengeOf(seller), payload: { type: 'transaction', signature: signed } }) } });
      assert.equal(response.status, 402);
      assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}verification-failed`);
    }
    assert.deepEqual({ mine: w.tempo.sends, theirs: other.tempo.sends, sales: w.sales().length + other.sales().length }, before, 'sent by neither, and no sale at either');
    assert.equal(w.api.requests.length + other.api.requests.length, 0, 'and delivered by neither');
  }
});
