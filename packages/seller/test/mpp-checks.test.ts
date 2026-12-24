/**
 * The checks on an MPP credential (docs/seller.md section 11, checks 1 to
 * 7): every way a credential can lie, refused before anything is written
 * or sent, each with the specification's problem type.
 *
 * Nothing here starts a proxy or asks a chain: the checks are a function of
 * the credential, the route's terms as they stand, the secret and the time.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { attributionMemo } from '@withanchor/mpp';
import { challengeFor, checkCredential, CHALLENGE_SECONDS, MPP_SETTLE_VALIDITY_SECONDS, mppSaleKey, mppSaleKeyParts, realmOf, type MppTerms } from '../src/mpp-checks.ts';
import { bodyDigest, challengeHeader, credentialHeader, parseChallenges, type MppProblem } from '../src/mpp-wire.ts';
import { OUSD, TEMPO, TempoBuyer, transferInput, transferWithMemoInput, type Offered, type PayOptions } from './mpp-buyer.ts';

const SECRET = randomBytes(32);
const PAY_TO = '0x2222222222222222222222222222222222222222';
const NOW = 1_800_000_000;
const terms = (more: Partial<MppTerms> = {}): MppTerms => ({ network: TEMPO, payTo: PAY_TO, amount: '10000', realm: 'api.example.com', route: 'GET /v1/search', ...more });
/** A challenge as the proxy hands it out, read back as a buyer reads it. */
const offer = (t: MppTerms = terms(), now = NOW, secret = SECRET): Offered => parseChallenges(challengeHeader(challengeFor(secret, t, now)))[0]!;
const NEED = MPP_SETTLE_VALIDITY_SECONDS;

async function check(options: PayOptions = {}, more: { terms?: MppTerms; offered?: Offered; now?: number; need?: number; buyer?: TempoBuyer } = {}) {
  const buyer = more.buyer ?? new TempoBuyer();
  const paid = await buyer.pay(more.offered ?? offer(more.terms), { now: NOW, ...options });
  return { buyer, paid, result: await checkCredential(paid.authorization, more.terms ?? terms(), SECRET, more.now ?? NOW, more.need ?? NEED) };
}
async function refused(problem: MppProblem, detail: RegExp, options: PayOptions = {}, more: Parameters<typeof check>[1] = {}) {
  const { result } = await check(options, more);
  assert.equal(result.ok, false, 'it should have been refused');
  if (result.ok) return;
  assert.equal(result.problem, problem, result.detail);
  assert.match(result.detail, detail);
}

test('an honest credential passes, and the payer is whoever signed', async () => {
  const { buyer, paid, result } = await check();
  assert.ok(result.ok, result.ok ? '' : result.detail);
  assert.equal(result.payer, buyer.address);
  assert.equal(result.transaction, paid.hash);
  assert.equal(result.signedHash, paid.signedHash);
  assert.equal(result.raw, paid.raw);
  assert.equal(result.validBefore, NOW + 60);
  assert.equal(result.key, mppSaleKey(TEMPO.id, OUSD, buyer.address, paid.signedHash, paid.hash));
});

test('the sale key holds the network, the token, the payer, what was signed and the transaction', () => {
  const key = mppSaleKey('tempo:42431', OUSD.toUpperCase().replace('0X', '0x'), '0xAAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', `0x${'1F'.repeat(32)}`, `0x${'2e'.repeat(32)}`);
  assert.equal(key, `tempo:42431|${OUSD}|0x${'a'.repeat(40)}|0x${'1f'.repeat(32)}|0x${'2e'.repeat(32)}`);
  assert.deepEqual(mppSaleKeyParts(key), { network: 'tempo:42431', token: OUSD, payer: `0x${'a'.repeat(40)}`, signedHash: `0x${'1f'.repeat(32)}`, transaction: `0x${'2e'.repeat(32)}` });
  assert.equal(mppSaleKeyParts('eip155:84532|0xtoken|0xpayer|0xnonce'), undefined, 'an x402 key is not one');
});

test('a challenge lasts five minutes and binds the request body when there is one', () => {
  const plain = challengeFor(SECRET, terms(), NOW);
  assert.equal(plain.expires, new Date((NOW + CHALLENGE_SECONDS) * 1000).toISOString());
  assert.equal(plain.digest, undefined);
  assert.equal(plain.method, 'tempo');
  assert.equal(plain.intent, 'charge');
  assert.deepEqual(JSON.parse(Buffer.from(plain.request, 'base64url').toString()), { amount: '10000', currency: OUSD, methodDetails: { chainId: 42431, supportedModes: ['pull'] }, recipient: PAY_TO });
  const withBody = challengeFor(SECRET, terms({ digest: bodyDigest(Buffer.from('{"q":1}')) }), NOW);
  assert.equal(withBody.digest, bodyDigest(Buffer.from('{"q":1}')));
  assert.notEqual(withBody.id, plain.id);
});

test('the realm is the request\'s host, and never something a header cannot hold', () => {
  assert.equal(realmOf('api.example.com', 'fallback:1'), 'api.example.com');
  assert.equal(realmOf('API.Example.com:8443', 'fallback:1'), 'api.example.com:8443');
  assert.equal(realmOf('[::1]:4021', 'fallback:1'), '[::1]:4021');
  for (const bad of [undefined, '', 'a b', 'x"y', 'x\\y', 'é.example', 'a,b', `${'a'.repeat(300)}.com`]) assert.equal(realmOf(bad, 'fallback:1'), 'fallback:1', String(bad));
});

// ---- 1. the credential's shape ------------------------------------------------------------

test('a credential that is not base64url JSON with a challenge and a payload is malformed', async () => {
  for (const value of ['Payment !!!', 'Payment e30', `Payment ${Buffer.from('[1]').toString('base64url')}`, `Payment ${Buffer.from('{"challenge":{}}').toString('base64url')}`, 'Bearer abc', `Payment ${'A'.repeat(20_000)}`]) {
    const result = await checkCredential(value, terms(), SECRET, NOW, NEED);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.problem, 'malformed-credential', value.slice(0, 30));
  }
});

// ---- 2. the challenge is this proxy's -----------------------------------------------------

test('a challenge made with another secret is not this proxy\'s', async () => {
  await refused('invalid-challenge', /not one this seller handed out/, {}, { offered: offer(terms(), NOW, randomBytes(32)) });
});

test('a term changed after the challenge was issued breaks its id', async () => {
  const cheaper = Buffer.from(JSON.stringify({ amount: '1', currency: OUSD, methodDetails: { chainId: 42431, supportedModes: ['pull'] }, recipient: PAY_TO })).toString('base64url');
  const changes: Array<(c: Offered) => Record<string, unknown>> = [
    (c) => ({ ...c, request: cheaper }),
    (c) => ({ ...c, expires: new Date((NOW + 86_400) * 1000).toISOString() }),
    (c) => ({ ...c, realm: 'other.example.com' }),
    (c) => ({ ...c, digest: bodyDigest(Buffer.from('x')) }),
    (c) => ({ ...c, id: `${c.id!.slice(0, -2)}AA` }),
    (c) => ({ ...c, id: 'short' }),
  ];
  for (const echo of changes) await refused('invalid-challenge', /not one this seller handed out/, { echo });
});

test('no two challenges are the same, even for the same terms in the same second', () => {
  const a = challengeFor(SECRET, terms(), NOW);
  const b = challengeFor(SECRET, terms(), NOW);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.opaque, b.opaque);
  assert.equal(a.expires, b.expires);
  // The opaque value is a flat object of strings in canonical JSON, as the specification asks: the random value, and the route.
  const held = JSON.parse(Buffer.from(a.opaque!, 'base64url').toString());
  assert.deepEqual(Object.keys(held), ['nonce', 'route']);
  assert.equal(held.route, 'GET /v1/search');
  assert.equal(a.opaque, Buffer.from(JSON.stringify(held)).toString('base64url'));
});

test('the echoed id is this challenge\'s id to the letter: another spelling of the same bytes is not it', async () => {
  const offered = offer();
  const id = offered.id!;
  assert.match(id, /^[A-Za-z0-9_-]{43}$/);
  // 43 characters hold 258 bits and the id is 256: a reader that is not strict ignores the last two.
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = `${id.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(id.at(-1)!) ^ 1]}`;
  assert.notEqual(twin, id);
  assert.deepEqual(Buffer.from(twin, 'base64url'), Buffer.from(id, 'base64url'), 'the same 32 bytes to a reader that is not strict');
  for (const spelled of [twin, `${id}=`, `${id}==`, `${id} `, `${id}\n`, ` ${id}`, `${id}A`]) {
    // The buyer's memo names the id as it is echoed, so nothing but the id's spelling is wrong.
    await refused('invalid-challenge', /not one this seller handed out/, { echo: (c) => ({ ...c, id: spelled }), transfer: { memo: attributionMemo(offered.realm!, spelled) } }, { offered });
  }
  assert.ok((await check({}, { offered })).result.ok, 'and the id as it was handed out is taken');
});

test('a challenge for another method or intent, or one that echoes a header, or leaves out or changes the opaque value, is refused', async () => {
  await refused('invalid-challenge', /tempo charge/, { echo: (c) => ({ ...c, method: 'stripe' }) });
  await refused('invalid-challenge', /tempo charge/, { echo: (c) => ({ ...c, intent: 'session' }) });
  await refused('invalid-challenge', /not one this seller handed out/, { echo: (c) => ({ ...c, opaque: 'e30' }) });
  await refused('invalid-challenge', /does not echo the opaque value/, { echo: ({ opaque: _gone, ...c }) => c });
  await refused('invalid-challenge', /never hands out/, { echo: (c) => ({ ...c, header: 'Payment-Authorization' }) });
});

test('a challenge handed out under another host is not for this request', async () => {
  await refused('invalid-challenge', /another host/, {}, { offered: offer(terms({ realm: 'other.example.com' })) });
});

// ---- 3. not expired -------------------------------------------------------------------

test('an expired challenge is refused as expired, to the second', async () => {
  const offered = offer(terms(), NOW - CHALLENGE_SECONDS);
  await refused('payment-expired', /expired/, { now: NOW - 100 }, { offered, now: NOW });
  await refused('payment-expired', /expired/, { now: NOW - 100 }, { offered, now: NOW + 1 });
  const { result } = await check({ now: NOW - 30, validity: 29 }, { offered, now: NOW - 13 });
  assert.ok(result.ok, 'one second before it expires it is still good');
});

test('a challenge with no expiry, or one that is not a time, is refused even when its id is right', async () => {
  // Made with the proxy's own secret, as only a proxy with a fault could: still refused.
  const { challengeId } = await import('../src/mpp-wire.ts');
  const base = offer();
  for (const expires of ['', 'tomorrow']) {
    const forged = { ...base, expires, id: challengeId(SECRET, { realm: base.realm!, method: 'tempo', intent: 'charge', request: base.request!, expires, opaque: base.opaque! }) };
    const buyer = new TempoBuyer();
    const paid = await buyer.pay(base, { now: NOW, echo: () => (expires === '' ? (({ expires: _gone, ...rest }) => rest)(forged) : forged) });
    const result = await checkCredential(paid.authorization, terms(), SECRET, NOW, NEED);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.problem, 'invalid-challenge', result.detail);
  }
});

// ---- 4. the terms are the route's, now ----------------------------------------------------

test('a challenge issued for another price, another address or another token is refused though its id is right', async () => {
  await refused('invalid-challenge', /terms this route asks now/, {}, { offered: offer(terms({ amount: '1' })) });
  await refused('invalid-challenge', /terms this route asks now/, {}, { offered: offer(terms({ payTo: '0x3333333333333333333333333333333333333333' })) });
});

test('a challenge issued for another request body is refused', async () => {
  const forBody = terms({ digest: bodyDigest(Buffer.from('{"q":"cheap"}')) });
  await refused('invalid-challenge', /another request body/, {}, { offered: offer(forBody), terms: terms({ digest: bodyDigest(Buffer.from('{"q":"dear"}')) }) });
  await refused('invalid-challenge', /another request body/, {}, { offered: offer(forBody), terms: terms() });
  await refused('invalid-challenge', /another request body/, {}, { offered: offer(terms()), terms: forBody });
  const { result } = await check({}, { offered: offer(forBody), terms: forBody });
  assert.ok(result.ok);
});

test('a challenge issued for another route, or for another method on the same path, is refused at the same price', async () => {
  const search = terms({ route: 'GET /v1/search' });
  await refused('invalid-challenge', /another route/, {}, { offered: offer(terms({ route: 'GET /v1/lookup' })), terms: search });
  await refused('invalid-challenge', /another route/, {}, { offered: offer(terms({ route: 'POST /v1/search' })), terms: search });
  await refused('invalid-challenge', /another route/, {}, { offered: offer(terms({ route: 'GET /v1/search/' })), terms: search });
  assert.ok((await check({}, { offered: offer(search), terms: search })).result.ok);
  // A route's name is the seller's own text and may hold anything a path can.
  const odd = terms({ route: 'GET /v1/sök/"a"|b\\c' });
  assert.ok((await check({}, { offered: offer(odd), terms: odd })).result.ok);
});

// ---- 5. the payload -------------------------------------------------------------------

test('only a signed transaction is taken: a hash, a proof or anything else is refused', async () => {
  await refused('invalid-payload', /type "transaction"/, { payload: { type: 'hash', hash: `0x${'ab'.repeat(32)}` } });
  await refused('invalid-payload', /type "transaction"/, { payload: { type: 'proof', signature: '0x00' } });
  await refused('invalid-payload', /type "transaction"/, { payload: {} });
  await refused('invalid-payload', /signed transaction/, { payload: { type: 'transaction' } });
  await refused('invalid-payload', /signed transaction/, { payload: { type: 'transaction', signature: 42 } });
});

// ---- 6. the transaction is the one transfer -----------------------------------------------

test('the wrong amount is refused, a unit less or a unit more', async () => {
  await refused('verification-failed', /amount/, { transfer: { value: 9_999n } });
  await refused('verification-failed', /amount/, { transfer: { value: 10_001n } });
  await refused('verification-failed', /amount/, { transfer: { value: 1n } });
});

test('the wrong recipient is refused', async () => {
  await refused('verification-failed', /recipient/, { transfer: { to: '0x4444444444444444444444444444444444444444' } });
});

test('the wrong token is refused', async () => {
  const other = '0x20c0000000000000000000000000000000000001';
  await refused('verification-failed', /not to OUSD/, { byHand: (h) => ({ ...h, calls: [[other, '0x', h.calls[0]![2]]] }) });
  // Paying the fee in another token is the buyer's own business; the transfer is still OUSD.
  const { result } = await check({ byHand: (h) => ({ ...h, feeToken: other }) });
  assert.ok(result.ok, result.ok ? '' : result.detail);
});

test('a transaction for another chain is refused', async () => {
  await refused('verification-failed', /another chain/, { byHand: (h) => ({ ...h, chainId: 4217 }) });
});

test('a transaction with more than the one transfer is refused', async () => {
  const again = (h: { calls: Array<[`0x${string}`, `0x${string}`, `0x${string}`]> }) => h.calls[0]!;
  await refused('verification-failed', /exactly one call/, { byHand: (h) => ({ ...h, calls: [again(h), again(h)] }) });
  await refused('verification-failed', /exactly one call/, { byHand: (h) => ({ ...h, calls: [again(h), [OUSD, '0x', transferInput('0x5555555555555555555555555555555555555555', 5n)]] }) });
  await refused('verification-failed', /exactly one call/, { byHand: (h) => ({ ...h, calls: [] }) });
});

test('a call that is not a transfer, or carries more than a transfer\'s arguments, or sends value, is refused', async () => {
  const approve = `0x095ea7b3${'0'.repeat(24)}${PAY_TO.slice(2)}${'f'.repeat(64)}` as const;
  await refused('verification-failed', /not a transfer/, { byHand: (h) => ({ ...h, calls: [[OUSD, '0x', approve]] }) });
  await refused('verification-failed', /wrong length/, { byHand: (h) => ({ ...h, calls: [[OUSD, '0x', `${h.calls[0]![2]}00`]] }) });
  await refused('verification-failed', /sends value/, { byHand: (h) => ({ ...h, calls: [[OUSD, '0x01', h.calls[0]![2]]] }) });
});

test('a transaction that hands out anything else is refused: an access list, an authorisation list, an access key', async () => {
  await refused('verification-failed', /access list/, { byHand: (h) => ({ ...h, accessList: [[OUSD, []]] }) });
  await refused('verification-failed', /authorisation list/, { byHand: (h) => ({ ...h, authorizationList: [['0x01']] }) });
  await refused('verification-failed', /access key/, { byHand: (h) => ({ ...h, keyAuthorization: '0x01' }) });
});

test('a transaction that is not an expiring one is refused', async () => {
  await refused('verification-failed', /not an expiring one/, { byHand: (h) => ({ ...h, nonceKey: 0n }) });
  await refused('verification-failed', /not an expiring one/, { byHand: (h) => ({ ...h, nonceKey: 7n }) });
  await refused('verification-failed', /no deadline/, { byHand: (h) => ({ ...h, validBefore: 0 }) });
});

test('the buyer pays its own fee: a transaction that waits for a fee payer, or carries one, is refused', async () => {
  await refused('verification-failed', /pays no fee/, { transfer: { form: 'sponsored' } });
  await refused('verification-failed', /fee payer/, { byHand: (h) => ({ ...h, feePayer: ['0x', `0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`] }) });
  await refused('verification-failed', /fee token/, { byHand: (h) => ({ ...h, feeToken: '0x' }) });
});

test('a transaction not valid yet is refused', async () => {
  await refused('verification-failed', /not valid yet/, { transfer: { validAfter: NOW + 5 } });
  const { result } = await check({ transfer: { validAfter: NOW } });
  assert.ok(result.ok, 'valid from this second on is valid');
});

test('a transaction good for longer than its challenge is refused', async () => {
  await refused('verification-failed', /later than the challenge/, { validity: CHALLENGE_SECONDS + 1 });
  const { result } = await check({ validity: CHALLENGE_SECONDS });
  assert.ok(result.ok, 'to the challenge\'s last second is allowed');
});

test('a transaction with too little time left is refused, and told how much is needed', async () => {
  await refused('verification-failed', /12 seconds/, { validity: 11 });
  assert.ok((await check({ validity: 12 })).result.ok);
  // An API-first route asks for the API's share on top.
  await refused('verification-failed', /15 seconds/, { validity: 14 }, { need: 15 });
  assert.ok((await check({ validity: 15 }, { need: 15 })).result.ok);
  // Signed a while ago: what counts is what is left when it arrives.
  await refused('verification-failed', /12 seconds/, { now: NOW - 50, validity: 60 });
});

test('the memo: this challenge\'s is taken; another challenge\'s, one that is not MPP\'s and none at all are refused', async () => {
  const offered = offer();
  assert.ok((await check({}, { offered })).result.ok, 'the attribution memo of this challenge');
  await refused('verification-failed', /another challenge/, { transfer: { memo: attributionMemo('api.example.com', 'some-other-id') } });
  await refused('verification-failed', /another challenge/, { transfer: { memo: attributionMemo('other.example.com', offered.id!) } }, { offered });
  // A transaction that does not name the challenge it answers could answer any challenge of any seller paid at this address.
  await refused('verification-failed', /does not name this challenge/, { transfer: { memo: `0x${'00'.repeat(32)}` } });
  await refused('verification-failed', /does not name this challenge/, { transfer: { memo: `0x${'ab'.repeat(32)}` } });
  await refused('verification-failed', /does not name this challenge/, { byHand: (h) => ({ ...h, calls: [[OUSD, '0x', transferInput(PAY_TO, 10_000n)]] }) });
  // A client that names itself: its ten bytes are its own and are not compared.
  const named = `${attributionMemo('api.example.com', offered.id!).slice(0, 32)}${'cd'.repeat(10)}${attributionMemo('api.example.com', offered.id!).slice(52)}` as `0x${string}`;
  assert.ok((await check({ transfer: { memo: named } }, { offered })).result.ok);
  void transferWithMemoInput;
});

// ---- 7. the signature -----------------------------------------------------------------

test('a signature in its other form is refused: one transaction has one signature', async () => {
  await refused('verification-failed', /canonical/, { highS: true });
});

test('a signature whose last byte is not 27 or 28 is refused: the chain could know the transaction under another hash', async () => {
  const buyer = new TempoBuyer();
  const offered = offer();
  const paid = await buyer.pay(offered, { now: NOW });
  const last = paid.raw.slice(-2);
  assert.match(last, /^1[bc]$/, 'an honest signature ends in 27 or 28');
  const withLast = (byte: string) =>
    checkCredential(credentialHeader({ challenge: offered, payload: { type: 'transaction', signature: `${paid.raw.slice(0, -2)}${byte}` }, source: `did:pkh:eip155:${TEMPO.chainId}:${buyer.address}` }), terms(), SECRET, NOW, NEED);
  // The same signature with its recovery value written as 0 or 1: it recovers the same payer, and its bytes hash to another transaction hash.
  const parity = last === '1b' ? '00' : '01';
  for (const byte of [parity, parity === '00' ? '01' : '00', '02', '1a', '1d', '23', 'ff']) {
    const result = await withLast(byte);
    assert.equal(result.ok, false, `a last byte of ${byte}`);
    if (!result.ok) assert.equal(result.problem, 'verification-failed', byte);
  }
  const same = await withLast(parity);
  assert.match(same.ok ? '' : same.detail, /27 or 28/);
  assert.ok((await withLast(last)).ok, 'and the signature as it was signed is taken');
});

test('a credential that names another payer than the one who signed is refused', async () => {
  await refused('verification-failed', /source/, { source: `did:pkh:eip155:42431:0x${'9'.repeat(40)}` });
  await refused('verification-failed', /source/, { source: 'someone' });
  const buyer = new TempoBuyer();
  // The right address on another chain is another payer.
  await refused('verification-failed', /source/, { source: `did:pkh:eip155:4217:${buyer.address}` }, { buyer });
  assert.ok((await check({ source: null }, { buyer })).result.ok, 'no source at all is allowed');
  assert.ok((await check({ source: `did:pkh:eip155:42431:${buyer.address.toUpperCase().replace('0X', '0x')}` }, { buyer })).result.ok, 'in any case');
});

test('bytes that are not a signed Tempo transaction are refused, whatever they are', async () => {
  for (const signature of ['0x', '0x76', '0x02f8', `0x76${'ff'.repeat(40)}`, `0x${'00'.repeat(2000)}`, 'not hex', `0x76c0`]) {
    await refused(signature === 'not hex' || signature === '0x' ? 'verification-failed' : 'verification-failed', /./, { payload: { type: 'transaction', signature } });
  }
});

test('a credential is refused for the same reason every time: the checks keep no state', async () => {
  const buyer = new TempoBuyer();
  const paid = await buyer.pay(offer(), { now: NOW });
  const first = await checkCredential(paid.authorization, terms(), SECRET, NOW, NEED);
  const second = await checkCredential(paid.authorization, terms(), SECRET, NOW, NEED);
  assert.deepEqual(first, second);
  void credentialHeader;
});
