/**
 * MPP on the wire (docs/seller.md section 11): the challenge's binding
 * against the specification's own test vectors, the header a challenge is
 * sent in, the credential a buyer sends back, the receipt, and the
 * attribution memo against the specification's example.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keccak256, toBytes } from 'viem';
import {
  bodyDigest, canonicalJson, challengeHeader, challengeId, challengeNonce, credentialHeader, encodeChargeRequest, isPaymentAuthorization, MAX_CREDENTIAL_CHARS, memoFor, opaqueValue,
  parseChallenges, parseCredential, parseReceipt, problemDetails, receiptHeader, verifyChallenge, type Challenge,
} from '../src/mpp-wire.ts';

const keccak = (text: string) => Buffer.from(keccak256(toBytes(text)).slice(2), 'hex');
const SECRET = Buffer.from('test-vector-secret', 'utf8');
const TERMS = { realm: 'api.example.com', method: 'tempo', intent: 'charge', request: 'eyJhbW91bnQiOiIxMDAwMDAwIn0', expires: '' };

test('the id of a challenge is the specification\'s HMAC, on its own test vector', () => {
  // draft-httpauth-payment-01, "HMAC-SHA256 Test Vectors": neither header nor opaque, no expires, no digest.
  assert.equal(challengeId(SECRET, TERMS), 'X6v1eo7fJ76gAxqY0xN9Jd__4lUyDDYmriryOM-5FO4');
});

test('a challenge verifies only with every term it was bound to', () => {
  const terms = { ...TERMS, expires: '2026-12-24T22:05:00Z', digest: bodyDigest(Buffer.from('{"q":1}')) };
  const challenge: Challenge = { ...terms, id: challengeId(SECRET, terms) };
  assert.equal(verifyChallenge(SECRET, challenge), true);
  for (const [name, value] of [['realm', 'evil.example'], ['method', 'evm'], ['intent', 'session'], ['request', 'eyJhbW91bnQiOiIxIn0'], ['expires', '2099-01-01T00:00:00Z'], ['digest', bodyDigest(Buffer.from('other'))]] as const) {
    assert.equal(verifyChallenge(SECRET, { ...challenge, [name]: value }), false, `${name} changed and the id still verified`);
  }
  const { digest: _digest, ...noDigest } = challenge;
  assert.equal(verifyChallenge(SECRET, noDigest as Challenge), false, 'the digest was dropped and the id still verified');
  assert.equal(verifyChallenge(Buffer.from('another-secret'), challenge), false);
  assert.equal(verifyChallenge(SECRET, { ...challenge, id: '' }), false);
  assert.equal(verifyChallenge(SECRET, { ...challenge, id: 'not base64url !!' }), false);
  assert.equal(verifyChallenge(SECRET, { ...challenge, id: challenge.id.slice(0, -2) }), false);
});

test('a charge request is canonical JSON: sorted keys, no spaces, the same bytes every time', () => {
  const request = encodeChargeRequest({ amount: '10000', currency: '0x20c0000000000000000000006a37da5c996874be', recipient: '0x1111111111111111111111111111111111111111', chainId: 42431 });
  const text = Buffer.from(request, 'base64url').toString('utf8');
  assert.equal(text, '{"amount":"10000","currency":"0x20c0000000000000000000006a37da5c996874be","methodDetails":{"chainId":42431,"supportedModes":["pull"]},"recipient":"0x1111111111111111111111111111111111111111"}');
  assert.doesNotMatch(request, /[=+/]/);
  // The specification's own example decodes to the same form.
  assert.equal(canonicalJson({ recipient: 'r', amount: '1', methodDetails: { supportedModes: ['pull'], chainId: 4217 }, currency: 'c' }), '{"amount":"1","currency":"c","methodDetails":{"chainId":4217,"supportedModes":["pull"]},"recipient":"r"}');
  assert.throws(() => canonicalJson({ a: 1.5 }));
});

test('a body\'s digest is RFC 9530\'s sha-256', () => {
  // RFC 9530 appendix: the SHA-256 of {"hello": "world"}.
  assert.equal(bodyDigest(Buffer.from('{"hello": "world"}')), 'sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:');
});

test('a challenge is one WWW-Authenticate value that reads back as it was written', () => {
  const terms = { ...TERMS, expires: '2026-12-24T22:05:00Z', digest: 'sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:' };
  const challenge: Challenge = { ...terms, id: challengeId(SECRET, terms) };
  const header = challengeHeader(challenge);
  assert.match(header, /^Payment id="[A-Za-z0-9_-]+", realm="api\.example\.com", method="tempo", intent="charge", request="[A-Za-z0-9_-]+", expires="2026-12-24T22:05:00Z", digest="sha-256=:[^"]+:"$/);
  assert.deepEqual(parseChallenges(header), [{ ...challenge }]);
  // With the seller's own value: written last, bound into the id, and read back.
  const withOpaque = { ...terms, opaque: challengeNonce() };
  const bound: Challenge = { ...withOpaque, id: challengeId(SECRET, withOpaque) };
  assert.match(challengeHeader(bound), /, opaque="[A-Za-z0-9_-]+"$/);
  assert.deepEqual(parseChallenges(challengeHeader(bound)), [{ ...bound }]);
  assert.notEqual(bound.id, challenge.id);
  assert.equal(verifyChallenge(SECRET, bound), true);
  assert.equal(verifyChallenge(SECRET, { ...bound, opaque: challengeNonce() }), false);
  assert.notEqual(challengeNonce(), challengeNonce());
  // Beside another scheme, with tokens for values and odd spacing, as RFC 9110 allows.
  const several = `Bearer realm="x", Payment id=abc ,realm = "a \\"b\\"", method=tempo, intent=charge, request=e30, Payment id="def", realm="r", method="tempo", intent="session", request="e30"`;
  assert.deepEqual(parseChallenges(several), [
    { id: 'abc', realm: 'a "b"', method: 'tempo', intent: 'charge', request: 'e30' },
    { id: 'def', realm: 'r', method: 'tempo', intent: 'session', request: 'e30' },
  ]);
  assert.deepEqual(parseChallenges('Basic realm="x"'), []);
  assert.throws(() => challengeHeader({ ...challenge, realm: 'bad\r\nrealm' }));
});

test('a credential is read from Authorization: Payment, and anything else is refused as malformed', () => {
  const challenge = { ...TERMS, expires: '2026-12-24T22:05:00Z', id: 'an-id' };
  const header = credentialHeader({ challenge, payload: { type: 'transaction', signature: '0x76' }, source: 'did:pkh:eip155:42431:0x1111111111111111111111111111111111111111' });
  const read = parseCredential(header);
  assert.equal(read.ok, true);
  if (read.ok) {
    assert.deepEqual(read.credential.challenge, challenge);
    assert.deepEqual(read.credential.payload, { type: 'transaction', signature: '0x76' });
    assert.equal(read.credential.source, 'did:pkh:eip155:42431:0x1111111111111111111111111111111111111111');
  }
  const encode = (value: unknown) => `Payment ${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
  const bad: Array<[string, string]> = [
    ['Bearer abc', 'another scheme'],
    ['Payment', 'no credential'],
    ['Payment a b', 'two words'],
    ['Payment !!!', 'not base64url'],
    [`Payment ${Buffer.from('not json').toString('base64url')}`, 'not JSON'],
    [encode([1, 2]), 'not an object'],
    [encode({ payload: {} }), 'no challenge'],
    [encode({ challenge }), 'no payload'],
    [encode({ challenge: { ...challenge, id: '' }, payload: {} }), 'an empty id'],
    [encode({ challenge: { ...challenge, request: 7 }, payload: {} }), 'a request that is not text'],
    [encode({ challenge: { ...challenge, expires: 7 }, payload: {} }), 'an expires that is not text'],
    [encode({ challenge, payload: {}, source: { a: 1 } }), 'a source that is not text'],
    [`Payment ${'A'.repeat(MAX_CREDENTIAL_CHARS + 1)}`, 'too long'],
  ];
  for (const [value, what] of bad) {
    const refused = parseCredential(value);
    assert.equal(refused.ok, false, what);
    if (!refused.ok) assert.equal(refused.problem, 'malformed-credential', what);
  }
});

test('only the Payment scheme is the proxy\'s: any other Authorization is the API\'s', () => {
  assert.equal(isPaymentAuthorization('Payment abc'), true);
  assert.equal(isPaymentAuthorization('payment abc'), true);
  assert.equal(isPaymentAuthorization('  PAYMENT abc'), true);
  assert.equal(isPaymentAuthorization('Bearer abc'), false);
  assert.equal(isPaymentAuthorization('Payments abc'), false);
  assert.equal(isPaymentAuthorization(undefined), false);
});

test('a receipt says the method, the transaction, success and when', () => {
  const header = receiptHeader({ reference: `0x${'ab'.repeat(32)}`, timestamp: '2026-12-24T22:00:01Z' });
  assert.match(header, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(parseReceipt(header), { method: 'tempo', reference: `0x${'ab'.repeat(32)}`, status: 'success', timestamp: '2026-12-24T22:00:01Z' });
  assert.equal(parseReceipt('!!'), undefined);
});

test('a problem is Problem Details with the specification\'s type', () => {
  assert.deepEqual(problemDetails('verification-failed', 'why'), { type: 'https://paymentauth.org/problems/verification-failed', title: 'Verification Failed', status: 402, detail: 'why' });
});

test('the opaque value holds the random bytes and what the proxy binds beside them, and gives back only text it holds', () => {
  const opaque = challengeNonce({ route: 'GET /v1/search' });
  assert.match(opaque, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(Object.keys(JSON.parse(Buffer.from(opaque, 'base64url').toString())), ['nonce', 'route'], 'keys in canonical order');
  assert.equal(opaqueValue(opaque, 'route'), 'GET /v1/search');
  assert.match(opaqueValue(opaque, 'nonce')!, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(opaqueValue(opaque, 'other'), undefined);
  assert.equal(opaqueValue(opaque, 'constructor'), undefined);
  assert.equal(opaqueValue(opaque, 'toString'), undefined);
  assert.equal(opaqueValue(undefined, 'route'), undefined);
  const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const bad of ['', 'not base64url!', encoded('GET /v1/search'), encoded(['GET /v1/search']), encoded(null), encoded({ route: 7 }), encoded({ route: { path: '/v1/search' } }), Buffer.from('{"route":').toString('base64url')]) {
    assert.equal(opaqueValue(bad, 'route'), undefined, bad);
  }
  assert.equal(opaqueValue(challengeNonce(), 'route'), undefined, 'a challenge of before the route was bound names none');
});

test('the id is compared as text: another spelling of the same bytes does not verify', () => {
  const terms = { realm: 'api.example.com', method: 'tempo', intent: 'charge', request: 'e30', expires: '2030-01-01T00:00:00.000Z', opaque: challengeNonce({ route: 'GET /v1/search' }) };
  const id = challengeId(SECRET, terms);
  assert.equal(verifyChallenge(SECRET, { ...terms, id }), true);
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = `${id.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(id.at(-1)!) ^ 1]}`;
  assert.deepEqual(Buffer.from(twin, 'base64url'), Buffer.from(id, 'base64url'));
  for (const spelled of [twin, `${id}=`, `${id} `, `${id}\n`, `\t${id}`, `${id}A`, id.slice(0, -1), '', id.toLowerCase()]) {
    assert.equal(verifyChallenge(SECRET, { ...terms, id: spelled }), false, JSON.stringify(spelled));
  }
  assert.equal(verifyChallenge(SECRET, { ...terms, id: 7 as unknown as string }), false);
});

test('an attribution memo is told apart: none, this challenge\'s, or another\'s', () => {
  // The charge specification's example: realm api.example.com, clientId my-app, challenge id kM9xPqWvT2nJrHsY4aDfEb.
  const memo = Buffer.from('ef1ed712011ece072f76bd8b82350e3a180fb9d0177aa2f3711128fb265e760d', 'hex');
  assert.equal(memoFor(memo, { realm: 'api.example.com', id: 'kM9xPqWvT2nJrHsY4aDfEb' }, keccak), 'this');
  assert.equal(memoFor(memo, { realm: 'api.example.com', id: 'another-challenge' }, keccak), 'other');
  assert.equal(memoFor(memo, { realm: 'other.example.com', id: 'kM9xPqWvT2nJrHsY4aDfEb' }, keccak), 'other');
  // Not in attribution format: another tag, a reserved version, a plain order number.
  assert.equal(memoFor(Buffer.concat([Buffer.from('00', 'hex'), memo.subarray(1)]), { realm: 'api.example.com', id: 'kM9xPqWvT2nJrHsY4aDfEb' }, keccak), 'none');
  assert.equal(memoFor(Buffer.concat([memo.subarray(0, 4), Buffer.from('02', 'hex'), memo.subarray(5)]), { realm: 'api.example.com', id: 'kM9xPqWvT2nJrHsY4aDfEb' }, keccak), 'none');
  assert.equal(memoFor(Buffer.alloc(32, 0), { realm: 'r', id: 'i' }, keccak), 'none');
  assert.equal(memoFor(Buffer.alloc(31, 1), { realm: 'r', id: 'i' }, keccak), 'none');
});

test('a credential longer than the limit is refused before it is decoded, even when it is well formed', () => {
  const challenge = { id: 'x', realm: 'r', method: 'tempo', intent: 'charge', request: 'e30' };
  const fits = credentialHeader({ challenge, payload: { type: 'transaction', signature: `0x${'ab'.repeat(1000)}` } });
  assert.equal(parseCredential(fits).ok, true);
  const tooLong = credentialHeader({ challenge, payload: { type: 'transaction', signature: `0x${'ab'.repeat(7000)}` } });
  const result = parseCredential(tooLong);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.detail, /longer than 16384 characters/);
});
