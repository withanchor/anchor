/**
 * `quote(url)`: read what a paid URL asks for, and do nothing else.
 *
 * The well-formed answers come from the OFFICIAL seller middleware
 * (@x402/express). The broken ones come from a bare HTTP server written here,
 * because the official seller cannot be made to misbehave.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger } from '@withanchor/core';
import { quote, X402Adapter, type Quote, type TypedDataSigner } from '../src/index.ts';
import { FakeChain, FakeFacilitator, NETWORK, OTHER_NETWORK, startSeller, USDC, type Seller } from './fakes.ts';

const recipient = privateKeyToAccount(generatePrivateKey()).address;
const options = { network: NETWORK, asset: USDC } as const;

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let broken: Server;
let brokenOrigin: string;

const header = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const offer = (over: Record<string, unknown> = {}) => ({
  scheme: 'exact',
  network: NETWORK,
  amount: '10000',
  asset: USDC,
  payTo: recipient,
  maxTimeoutSeconds: 300,
  extra: { name: 'USDC', version: '2' },
  ...over,
});
const required = (accepts: unknown, over: Record<string, unknown> = {}) => header({ x402Version: 2, accepts, ...over });

/** What each path of the broken seller puts in its PAYMENT-REQUIRED header. `null` means no header at all. */
const BROKEN: Record<string, string | null> = {
  '/no-header': null,
  '/not-base64-json': 'this is not a requirement',
  '/not-an-object': header('just a string'),
  '/no-accepts': header({ x402Version: 2 }),
  '/empty-accepts': required([]),
  '/float-amount': required([offer({ amount: '0.01' })]),
  '/negative-amount': required([offer({ amount: '-5' })]),
  '/bad-recipient': required([offer({ payTo: 'the seller' })]),
  '/other-asset': required([offer({ asset: '0x00000000000000000000000000000000000000A1' })]),
  '/other-scheme': required([offer({ scheme: 'upto' })]),
  '/version-1': header({ x402Version: 1, accepts: [offer()] }),
  '/noisy': required([offer({ scheme: 'line one\nline two\u0000' + 'x'.repeat(500), network: 'solana:mainnet' })]),
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: recipient, body: { report: 'the answer is 42' } },
    {
      path: '/report-with-id',
      price: '$0.25',
      payTo: recipient,
      body: { report: 'the answer is 42' },
      // What `declarePaymentIdentifierExtension()` from @x402/extensions produces.
      extensions: {
        'payment-identifier': {
          info: { required: false },
          schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { required: { type: 'boolean' } }, required: ['required'] },
        },
      },
    },
    { path: '/mainnet-only', price: '$0.01', payTo: recipient, body: {}, network: OTHER_NETWORK },
  ]);

  broken = createServer((req, res) => {
    const path = req.url ?? '';
    if (path === '/free') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('no charge');
    if (path === '/hang') return; // never answers
    if (path in BROKEN) {
      const value = BROKEN[path];
      return void res.writeHead(402, value === null ? {} : { 'PAYMENT-REQUIRED': value }).end('{}');
    }
    res.writeHead(404).end();
  });
  broken.listen(0);
  await new Promise((resolve) => broken.once('listening', resolve));
  brokenOrigin = `http://127.0.0.1:${(broken.address() as AddressInfo).port}`;
});

after(() => {
  shop.close();
  broken.closeAllConnections();
  broken.close();
});

const unavailable = (q: Quote) => {
  assert.equal(q.status, 'unavailable');
  return q as Extract<Quote, { status: 'unavailable' }>;
};

test('quote: the right price, recipient, network and version for the local seller', async () => {
  const q = await quote(`${shop.origin}/report`, options);
  assert.deepEqual(q, {
    status: 'priced',
    url: `${shop.origin}/report`,
    amount: '10000',
    destination: recipient,
    asset: USDC,
    network: NETWORK,
    scheme: 'exact',
    x402Version: 2,
    paymentIdentifier: false,
  });
});

test('quote: says when the seller declares the payment-identifier extension', async () => {
  const q = await quote(`${shop.origin}/report-with-id`, options);
  assert.equal(q.status, 'priced');
  assert.deepEqual([q.status === 'priced' && q.amount, q.status === 'priced' && q.paymentIdentifier], ['250000', true]);
});

test('quote: the signer is never called, and neither is the facilitator', async () => {
  let signatures = 0;
  const signer: TypedDataSigner = {
    address: privateKeyToAccount(generatePrivateKey()).address,
    signTypedData: async () => {
      signatures += 1;
      throw new Error('a quote must not sign');
    },
  };
  const adapter = new X402Adapter({ signer, chain, network: NETWORK, asset: USDC });
  const verifyBefore = facilitator.verifyCalls;
  const q = await adapter.quote(`${shop.origin}/report`);
  assert.equal(q.status, 'priced');
  await adapter.quote(`${brokenOrigin}/free`);
  await adapter.quote(`${brokenOrigin}/no-header`);
  assert.equal(signatures, 0);
  assert.equal(facilitator.verifyCalls, verifyBefore);
  assert.equal(facilitator.settleCalls, 0);
  assert.equal(chain.transfers, 0);
});

test('quote: no ledger entry is created', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'quote-')), 'quote.ledger.jsonl');
  const ledger = new Ledger(path);
  const adapter = new X402Adapter({ signer: privateKeyToAccount(generatePrivateKey()), chain, network: NETWORK, asset: USDC });
  // An engine exists and shares the adapter, as it does in a payment server.
  new Engine({ ledger, provider: adapter, developerPublicKey: generateKeyPairSync('ed25519').publicKey });
  assert.equal((await adapter.quote(`${shop.origin}/report`)).status, 'priced');
  assert.equal((await adapter.quote(`${brokenOrigin}/free`)).status, 'unavailable');
  assert.deepEqual(ledger.all(), []);
  assert.equal(readFileSync(path, 'utf8'), '');
  ledger.close();
});

test('quote: a URL that answers 200 is not payable', async () => {
  const q = unavailable(await quote(`${brokenOrigin}/free`, options));
  assert.equal(q.cause, 'not_payable');
  assert.match(q.reason, /did not ask for payment \(HTTP 200\)/);
});

test('quote: a 402 with no requirement header is a clear error', async () => {
  const q = unavailable(await quote(`${brokenOrigin}/no-header`, options));
  assert.equal(q.cause, 'error');
  assert.match(q.reason, /no PAYMENT-REQUIRED header/);
});

test('quote: a 402 with a malformed requirement header is a clear error', async () => {
  const expecting: Array<[path: string, reason: RegExp]> = [
    ['/not-base64-json', /PAYMENT-REQUIRED header is not valid/],
    ['/not-an-object', /PAYMENT-REQUIRED header is not valid/],
    ['/no-accepts', /lists no payment options/],
    ['/empty-accepts', /lists no payment options/],
    ['/float-amount', /amount .* is not a whole number of smallest units/],
    ['/negative-amount', /amount .* is not a whole number of smallest units/],
    ['/bad-recipient', /recipient .* is not an address/],
  ];
  for (const [path, reason] of expecting) {
    const q = unavailable(await quote(`${brokenOrigin}${path}`, options));
    assert.equal(q.cause, 'error', path);
    assert.match(q.reason, reason, path);
  }
});

test('quote: a seller that only offers another network is reported as unsupported', async () => {
  const q = unavailable(await quote(`${shop.origin}/mainnet-only`, options));
  assert.equal(q.cause, 'unsupported');
  assert.match(q.reason, /does not accept exact payments in this asset on eip155:84532/);
  assert.equal(q.x402Version, 2);
  assert.equal(q.offered!.length, 1);
  assert.deepEqual([q.offered![0].scheme, q.offered![0].network, q.offered![0].amount], ['exact', OTHER_NETWORK, '10000']);
});

test('quote: a seller that only offers another asset, scheme or protocol version is reported as unsupported', async () => {
  const asset = unavailable(await quote(`${brokenOrigin}/other-asset`, options));
  assert.equal(asset.cause, 'unsupported');
  assert.equal(asset.offered![0].asset, '0x00000000000000000000000000000000000000A1');

  const scheme = unavailable(await quote(`${brokenOrigin}/other-scheme`, options));
  assert.equal(scheme.cause, 'unsupported');
  assert.equal(scheme.offered![0].scheme, 'upto');

  const version = unavailable(await quote(`${brokenOrigin}/version-1`, options));
  assert.equal(version.cause, 'unsupported');
  assert.equal(version.x402Version, 1);
  assert.match(version.reason, /unsupported x402 version 1/);
});

test('quote: a seller that does not answer within the timeout is an error', async () => {
  const started = Date.now();
  const q = unavailable(await quote(`${brokenOrigin}/hang`, { ...options, httpTimeoutMs: 150 }));
  assert.equal(q.cause, 'error');
  assert.match(q.reason, /no answer within 150 ms/);
  assert.ok(Date.now() - started < 2000);
});

test('quote: an unreachable seller and a URL that is not http are errors, not exceptions', async () => {
  // A port that was listening a moment ago and no longer is.
  const gone = createServer().listen(0);
  await new Promise((resolve) => gone.once('listening', resolve));
  const closedPort = (gone.address() as AddressInfo).port;
  await new Promise((resolve) => gone.close(resolve));
  const down = unavailable(await quote(`http://127.0.0.1:${closedPort}/report`, options));
  assert.equal(down.cause, 'error');
  assert.match(down.reason, /could not read payment requirements/);
  for (const bad of ['file:///etc/passwd', 'not a url', '']) {
    const q = unavailable(await quote(bad, options));
    assert.equal(q.cause, 'error', bad);
    assert.match(q.reason, /http or https URL/, bad);
  }
});

test("quote: what the seller offers is untrusted text and is kept printable, on one line and short", async () => {
  const q = unavailable(await quote(`${brokenOrigin}/noisy`, options));
  assert.equal(q.cause, 'unsupported');
  const text = JSON.stringify(q);
  assert.ok(!/[^\x20-\x7E]/.test(text));
  assert.ok(q.offered![0].scheme.length <= 200);
  assert.match(q.offered![0].scheme, /^line one\?line two\?x+$/);
});

test('paying: a malformed amount in the seller requirements is declined before anything is signed', async () => {
  const adapter = new X402Adapter({ signer: privateKeyToAccount(generatePrivateKey()), chain, network: NETWORK, asset: USDC });
  const result = await adapter.submit({
    idempotencyKey: 'k',
    agentId: 'a',
    destination: recipient,
    amount: '10000',
    asset: 'USDC',
    resource: `${brokenOrigin}/float-amount`,
    reference: 'ref',
    intentAt: new Date().toISOString(),
    context: adapter.recoveryContext(),
    markDelivered: () => assert.fail('nothing was delivered'),
  });
  assert.equal(result.outcome, 'declined', 'nothing was signed, so this is a certain "no money moved", not an unknown');
});
