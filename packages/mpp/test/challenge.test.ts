/**
 * Reading a seller's challenge, writing the credential, reading the
 * receipt: the three headers of an MPP charge, by Anchor's own code.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bodyDigest, credentialFor, parseChallenges, readChargeRequest, readReceipt, type PaymentChallenge } from '../src/index.ts';

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const REQUEST = b64url({ amount: '10000', currency: '0x20c0000000000000000000006a37da5c996874be', recipient: `0x${'8e'.repeat(20)}`, methodDetails: { chainId: 42431, feePayer: true } });

test('the specification\'s example challenge is read, parameter by parameter', () => {
  const header =
    'Payment id="x7Tg2pLqR9mKvNwY3hBcZa", realm="api.example.com", method="example", intent="charge", expires="2025-01-15T12:05:00Z", ' +
    'request="eyJhbW91bnQiOiIxMDAwIiwiY3VycmVuY3kiOiJ1c2QiLCJyZWNpcGllbnQiOiJhY2N0XzEyMyJ9"';
  assert.deepEqual(parseChallenges(header), [
    {
      id: 'x7Tg2pLqR9mKvNwY3hBcZa',
      realm: 'api.example.com',
      method: 'example',
      intent: 'charge',
      expires: '2025-01-15T12:05:00Z',
      request: 'eyJhbW91bnQiOiIxMDAwIiwiY3VycmVuY3kiOiJ1c2QiLCJyZWNpcGllbnQiOiJhY2N0XzEyMyJ9',
    },
  ]);
});

test('several challenges in one header, other schemes between them, and parameters this code does not know', () => {
  const header = [
    'Bearer realm="api", error="invalid_token"',
    `Payment id="one", realm="shop", method="card", intent="charge", request="${REQUEST}"`,
    'Basic dXNlcjpwYXNz',
    `payment ID = "two" ,realm=shop,METHOD="tempo",intent=charge,request="${REQUEST}",colour="green", digest="sha-256=:abc=:", opaque="e30", description="a \\"quoted\\" thing, with a comma", header="Payment-Authorization"`,
  ].join(', ');
  const found = parseChallenges(header);
  assert.deepEqual(
    found.map((challenge) => [challenge.id, challenge.method]),
    [
      ['one', 'card'],
      ['two', 'tempo'],
    ],
  );
  assert.deepEqual(found[1], {
    id: 'two',
    realm: 'shop',
    method: 'tempo',
    intent: 'charge',
    request: REQUEST,
    digest: 'sha-256=:abc=:',
    opaque: 'e30',
    description: 'a "quoted" thing, with a comma',
    header: 'Payment-Authorization',
  });
  assert.ok(!('colour' in found[1]), 'a parameter this code does not know is not kept');
});

test('a challenge that is missing a required parameter, or says one twice, is not a challenge', () => {
  const full = { id: 'a', realm: 'r', method: 'tempo', intent: 'charge', request: REQUEST };
  const write = (params: Record<string, string>) => `Payment ${Object.entries(params).map(([name, value]) => `${name}="${value}"`).join(', ')}`;
  assert.equal(parseChallenges(write(full)).length, 1);
  for (const name of Object.keys(full)) {
    const without: Record<string, string> = { ...full };
    delete without[name];
    assert.deepEqual(parseChallenges(write(without)), [], `without ${name}`);
  }
  assert.deepEqual(parseChallenges(write({ ...full, id: '' })), [], 'an empty id');
  // An empty realm is no realm: the memo that ties a transfer to its challenge is made from it.
  for (const name of Object.keys(full)) assert.deepEqual(parseChallenges(write({ ...full, [name]: '' })), [], `an empty ${name}`);
  assert.deepEqual(parseChallenges(`${write(full)}, id="b"`), [], 'an id given twice');
  assert.deepEqual(parseChallenges(write({ ...full, method: 'Tempo Two' })), [], 'a method that is not a lower-case name');
  // One broken challenge does not hide a good one beside it.
  assert.deepEqual(
    parseChallenges(`${write({ ...full, id: '' })}, ${write({ ...full, id: 'good' })}`).map((challenge) => challenge.id),
    ['good'],
  );
});

test('what is not a header of challenges gives none, and never throws', () => {
  for (const header of ['', 'Payment', 'Payment ,,,', 'nonsense', 'Payment id="unterminated', '="x"', 'Payment id=="x"', `Payment ${'x'.repeat(70_000)}`, 'Bearer abc', '\u0000\u0001']) {
    assert.deepEqual(parseChallenges(header), [], JSON.stringify(header.slice(0, 30)));
  }
  // No more are read than a seller could reasonably offer.
  const many = Array.from({ length: 40 }, (_, index) => `Payment id="${index}", realm="r", method="tempo", intent="charge", request="${REQUEST}"`).join(', ');
  assert.ok(parseChallenges(many).length <= 16);
});

test('the request of a Tempo charge: its fields, and the specification\'s defaults', () => {
  assert.deepEqual(readChargeRequest(REQUEST), {
    amount: '10000',
    currency: '0x20c0000000000000000000006a37da5c996874be',
    recipient: `0x${'8e'.repeat(20)}`,
    chainId: 42431,
    feePayer: true,
    splits: false,
  });
  // No method details: the test network, and the buyer pays the fee.
  const bare = readChargeRequest(b64url({ amount: '1', currency: `0x${'11'.repeat(20)}`, recipient: `0x${'22'.repeat(20)}` }));
  assert.deepEqual(bare, { amount: '1', currency: `0x${'11'.repeat(20)}`, recipient: `0x${'22'.repeat(20)}`, chainId: 42431, feePayer: false, splits: false });
  const more = readChargeRequest(
    b64url({ amount: '5', currency: `0x${'11'.repeat(20)}`, recipient: `0x${'22'.repeat(20)}`, methodDetails: { chainId: 4217, memo: `0x${'AB'.repeat(32)}`, splits: [{ amount: '1', recipient: `0x${'33'.repeat(20)}` }], supportedModes: ['pull', 'push'] }, externalId: 'order-7' }),
  );
  assert.deepEqual(more, { amount: '5', currency: `0x${'11'.repeat(20)}`, recipient: `0x${'22'.repeat(20)}`, chainId: 4217, feePayer: false, memo: `0x${'ab'.repeat(32)}`, splits: true, modes: ['pull', 'push'] });
});

test('a request that cannot be read says what is wrong with it', () => {
  const good = { amount: '10000', currency: `0x${'11'.repeat(20)}`, recipient: `0x${'22'.repeat(20)}` };
  const bad: Array<[string, RegExp]> = [
    ['not base64url!', /base64url/],
    [`${REQUEST}=`, /base64url/],
    [Buffer.from('not json').toString('base64url'), /JSON/],
    [b64url([good]), /object/],
    [b64url({ ...good, amount: 10000 }), /amount/],
    [b64url({ ...good, amount: '1.5' }), /amount/],
    [b64url({ ...good, amount: '-1' }), /amount/],
    [b64url({ ...good, amount: '01' }), /amount/],
    [b64url({ ...good, amount: '1'.repeat(80) }), /amount/],
    [b64url({ ...good, currency: 'usd' }), /currency/],
    [b64url({ ...good, recipient: '0x1234' }), /recipient/],
    [b64url({ ...good, methodDetails: 'x' }), /methodDetails/],
    [b64url({ ...good, methodDetails: { chainId: '42431' } }), /chainId/],
    [b64url({ ...good, methodDetails: { feePayer: 'yes' } }), /feePayer/],
    [b64url({ ...good, methodDetails: { memo: '0x1234' } }), /memo/],
    [b64url({ ...good, methodDetails: { supportedModes: 'pull' } }), /supportedModes/],
    [b64url({ ...good, methodDetails: { supportedModes: [] } }), /supportedModes/],
    ['x'.repeat(20_000), /long/],
  ];
  for (const [request, expected] of bad) {
    const read = readChargeRequest(request);
    assert.ok('problem' in read && expected.test(read.problem), `${request.slice(0, 40)}: ${JSON.stringify(read)}`);
  }
});

test('the credential: base64url JSON with the challenge as it came, the transaction, and the wallet as a did', () => {
  const challenge: PaymentChallenge = { id: 'abc', realm: 'shop', method: 'tempo', intent: 'charge', request: REQUEST, expires: '2026-12-24T20:00:00Z' };
  const wallet = '0x1ea654a4aD3B6457905e2c2b0acD75A9b6Fb38Af';
  const written = credentialFor(challenge, '0x76f8', wallet, 42431);
  assert.match(written, /^[A-Za-z0-9_-]+$/, 'base64url with no padding');
  assert.deepEqual(JSON.parse(Buffer.from(written, 'base64url').toString('utf8')), {
    challenge,
    payload: { type: 'transaction', signature: '0x76f8' },
    source: `did:pkh:eip155:42431:${wallet}`,
  });
  // Every optional parameter the challenge had is echoed, and `header` only when the challenge had one.
  const full: PaymentChallenge = { ...challenge, digest: 'sha-256=:abc=:', opaque: 'e30', description: 'a thing', header: 'Payment-Authorization' };
  assert.deepEqual(JSON.parse(Buffer.from(credentialFor(full, '0x76', wallet, 42431), 'base64url').toString('utf8')).challenge, full);
  assert.ok(!('header' in JSON.parse(Buffer.from(written, 'base64url').toString('utf8')).challenge));
});

test('the receipt: the transaction it names, and nothing it does not understand', () => {
  const reference = `0x${'B6'.repeat(32)}`;
  const header = b64url({ method: 'tempo', status: 'success', timestamp: '2026-12-24T19:30:20.608Z', reference, fundingCurrency: '0x20c0' });
  assert.deepEqual(readReceipt(header), { reference: reference.toLowerCase() });
  for (const other of [null, '', 'not base64url!', Buffer.from('nope').toString('base64url'), b64url([reference]), b64url({ reference: 7 }), b64url({ reference: '0x1234' }), b64url({ status: 'success' }), 'x'.repeat(10_000)]) {
    assert.deepEqual(readReceipt(other), {}, String(other).slice(0, 30));
  }
});

test('the digest of a body, as RFC 9530 writes one', () => {
  assert.equal(bodyDigest(new TextEncoder().encode('{"hello": "world"}')), 'sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:');
  assert.equal(bodyDigest(undefined), bodyDigest(new Uint8Array()));
});
