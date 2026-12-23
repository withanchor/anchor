/**
 * Redelivery on the buyer, in the adapter (docs/redelivery.md, sections 1
 * and 4).
 *
 * A payment carries an identifier, in x402's own `payment-identifier`
 * extension, to a seller whose 402 declares that extension and to no other.
 * The identifier is made from the payment's reference and a secret of 32
 * random bytes that the ledger holds on the payment's `submitting` line. A
 * buyer that lost its answer asks again with `redeliver`: the same request,
 * with the identifier and an empty payment. That function is given no
 * signer, so it cannot pay.
 *
 * The seller here is a small local server that states its terms and records
 * every request it is sent. Faked: the chain (see fakes.ts). No network is
 * touched and nothing settles.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy, type QuotedPaymentRequest } from '@withanchor/core';
import { askSaleStatus, nonceFor, paymentIdentifierFor, redeliver, TransferAdapter, X402Adapter, type TypedDataSigner } from '../src/index.ts';
import { FakeChain, NETWORK, PATIENT, USDC } from './fakes.ts';

const PRICE = '10000';
const wallet = privateKeyToAccount(generatePrivateKey());
const payTo = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const chain = new FakeChain();
const EXTENSION = 'payment-identifier';
/** The extension as x402's own package declares it (`declarePaymentIdentifierExtension`). */
const STANDARD_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: { required: { type: 'boolean' }, id: { type: 'string', minLength: 16, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' } },
  required: ['required'],
};
const declared = (required = false) => ({ info: { required }, schema: STANDARD_SCHEMA });

/** How often the wallet was asked to sign. */
let signatures = 0;
const signer: TypedDataSigner = {
  address: wallet.address,
  signTypedData: (args) => {
    signatures += 1;
    return wallet.signTypedData(args as never);
  },
};

/** What the seller's 402 says for a path. */
interface Terms {
  extensions?: Record<string, unknown>;
  price?: string;
}
const routes: Record<string, Terms> = {
  '/declares': { extensions: { [EXTENSION]: declared(), anchor: { info: { redelivery: { keptHours: 48, limit: 5 } }, schema: { type: 'object' } } } },
  '/requires': { extensions: { [EXTENSION]: declared(true) } },
  '/plain': {},
  '/other-extension': { extensions: { anchor: { info: { redelivery: { keptHours: 48, limit: 5 } }, schema: { type: 'object' } } } },
  '/dearer': { extensions: { [EXTENSION]: declared() }, price: '20000' },
  '/keeps-for-ever': { extensions: { [EXTENSION]: declared(), anchor: { info: { redelivery: { keptHours: 1_000_000, limit: 5 } } } } },
};

interface Seen {
  path: string;
  /** The decoded PAYMENT-SIGNATURE header, when the request had one. */
  payment?: any;
  /** The header as it was sent. */
  header?: string;
}
let seen: Seen[] = [];
/** How the seller answers a request that carries an empty payment: a re-ask. */
let reask: (res: import('node:http').ServerResponse) => void;

let server: Server;
let origin: string;

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://seller').pathname;
    const terms = routes[path];
    if (!terms) return void res.writeHead(404).end();
    const header = typeof req.headers['payment-signature'] === 'string' ? req.headers['payment-signature'] : undefined;
    if (header === undefined) {
      seen.push({ path });
      const required = {
        x402Version: 2,
        resource: { url: origin + path, description: 'A report', mimeType: 'application/json' },
        accepts: [{ scheme: 'exact', network: NETWORK, asset: USDC, amount: terms.price ?? PRICE, payTo, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }],
        ...(terms.extensions ? { extensions: terms.extensions } : {}),
      };
      return void res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') }).end();
    }
    const payment = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    seen.push({ path, payment, header });
    // An empty payment is a re-ask. Anything else is taken as paid: this seller checks nothing.
    if (payment.payload && Object.keys(payment.payload).length === 0) return void reask(res);
    const settled = { success: true, transaction: `0x${'ab'.repeat(32)}`, network: NETWORK };
    res.writeHead(200, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(settled)).toString('base64') }).end('{"report":42}');
  });
  server.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  seen = [];
  signatures = 0;
  reask = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"report":42}');
});

const rule = () =>
  signPolicy(
    {
      id: 'pol_redelivery',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [payTo],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

const request = (path: string): QuotedPaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: origin + path, maxAmount: '50000' });

function setup() {
  const adapter = new X402Adapter({ signer, chain, network: NETWORK, asset: USDC, ...PATIENT });
  const path = join(mkdtempSync(join(tmpdir(), 'x402-redelivery-')), 'buyer.ledger.jsonl');
  const ledger = new Ledger(path);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey });
  return { adapter, ledger, engine, path };
}

/** Pay for a path through the engine, and say what the seller was sent with the payment. */
async function pay(path: string) {
  const world = setup();
  const { payment } = await world.engine.payUpTo(request(path), rule());
  assert.equal(payment!.state, 'submitted');
  const sent = seen.find((entry) => entry.payment !== undefined)!;
  return { ...world, payment: payment!, sent };
}

const reading = { network: NETWORK, asset: USDC, ...PATIENT };
const secretOf = (payment: { providerContext?: Readonly<Record<string, unknown>> }) => String(payment.providerContext!.deliverySecret);

// ---------------------------------------------------------------------------
// The identifier
// ---------------------------------------------------------------------------

test('the identifier is ap_ and the SHA-256 of a fixed prefix, the reference and the secret: 67 characters, for ever', () => {
  const reference = 'pay_0123456789abcdef';
  const secret = '11'.repeat(32);
  const identifier = paymentIdentifierFor(reference, secret);
  // The prefix is permanent, like the one in `nonceFor`: an answer kept by a seller is found again by this text and no other.
  assert.equal(identifier, `ap_${createHash('sha256').update(`anchor/x402/payment-identifier/v1/${reference}/${secret}`).digest('hex')}`);
  // The same text, worked out once and written down. If this changes, every answer a seller keeps for an open payment is lost.
  assert.equal(identifier, 'ap_14f47f76f1052899f51032bbb101d33d060043ad43b566099e3eab51ac712e7b');
  assert.equal(identifier.length, 67);
  assert.match(identifier, /^ap_[0-9a-f]{64}$/);
  assert.match(identifier, /^[a-zA-Z0-9_-]{16,128}$/, 'in the form the extension asks for');
  // Another secret, another identifier: the reference alone gives nothing away.
  assert.notEqual(paymentIdentifierFor(reference, '22'.repeat(32)), identifier);
  assert.notEqual(paymentIdentifierFor('pay_0123456789abcdee', secret), identifier);
  // And it is not the nonce, which is public once the payment settles.
  assert.notEqual(identifier.slice(3), nonceFor(reference).slice(2));
});

test('the delivery secret is 32 random bytes, new for each payment, and the transfer adapter has none', () => {
  const adapter = new X402Adapter({ signer, chain, network: NETWORK, asset: USDC });
  const [one, two] = [adapter.recoveryContext(), adapter.recoveryContext()];
  assert.match(String(one.deliverySecret), /^[0-9a-f]{64}$/);
  assert.notEqual(one.deliverySecret, two.deliverySecret, 'made for each payment');
  assert.deepEqual({ ...one, deliverySecret: undefined }, { maxValiditySeconds: 60, payer: wallet.address, deliverySecret: undefined }, 'beside what recovery already needs');
  // A transfer delivers nothing, so it has nothing to fetch again.
  const transfer = new TransferAdapter({ signer, chain, network: NETWORK, asset: USDC, facilitatorUrl: 'http://127.0.0.1:1' });
  assert.equal('deliverySecret' in transfer.recoveryContext(), false);
});

test('the secret is on the payment\'s submitting line, on disk before anything is sent', async () => {
  const { payment, path } = await pay('/declares');
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const submitting = lines.find((line) => line.to === 'submitting' && line.kind === undefined);
  assert.match(submitting.providerContext.deliverySecret, /^[0-9a-f]{64}$/);
  assert.equal(submitting.providerContext.deliverySecret, secretOf(payment));
  // The identifier itself is written nowhere: it is worked out from what the ledger holds.
  assert.equal(readFileSync(path, 'utf8').includes(paymentIdentifierFor(payment.id, secretOf(payment))), false);
});

// ---------------------------------------------------------------------------
// With a payment
// ---------------------------------------------------------------------------

test('a seller that declares the extension is sent the identifier with the payment, in the extension\'s own form', async () => {
  const { payment, sent } = await pay('/declares');
  const identifier = paymentIdentifierFor(payment.id, secretOf(payment));
  assert.deepEqual(sent.payment.extensions, { [EXTENSION]: { info: { required: false, id: identifier }, schema: STANDARD_SCHEMA } });
  // The payment itself is as it was: an authorisation and a signature.
  assert.match(sent.payment.payload.signature, /^0x[0-9a-f]+$/);
  assert.equal(sent.payment.payload.authorization.nonce, nonceFor(payment.id));
  assert.equal(signatures, 1);
});

test('a seller that requires an identifier is sent one', async () => {
  const { payment, sent } = await pay('/requires');
  assert.deepEqual(sent.payment.extensions[EXTENSION].info, { required: true, id: paymentIdentifierFor(payment.id, secretOf(payment)) });
});

test('a seller that does not declare the extension is never sent an identifier', async () => {
  for (const path of ['/plain', '/other-extension']) {
    seen = [];
    const { payment, sent } = await pay(path);
    assert.equal(sent.payment.extensions, undefined, `${path}: nothing is sent under the extension's name`);
    const identifier = paymentIdentifierFor(payment.id, secretOf(payment));
    for (const entry of seen) {
      assert.equal(entry.header?.includes(identifier) ?? false, false);
      assert.equal(JSON.stringify(entry.payment ?? {}).includes(identifier), false, 'not anywhere in what was sent');
      assert.equal(JSON.stringify(entry.payment ?? {}).includes(secretOf(payment)), false, 'and never the secret');
    }
  }
});

test('the secret itself is never sent to any seller', async () => {
  const { payment } = await pay('/declares');
  for (const entry of seen) assert.equal(JSON.stringify(entry.payment ?? {}).includes(secretOf(payment)), false);
});

test('a payment whose ledger line has no secret, from before this, has no identifier', async () => {
  const adapter = new X402Adapter({ signer, chain, network: NETWORK, asset: USDC, ...PATIENT });
  const result = await adapter.submit({
    idempotencyKey: randomUUID(),
    agentId: 'agent_1',
    destination: payTo,
    amount: PRICE,
    asset: 'USDC',
    resource: `${origin}/declares`,
    reference: 'pay_from_before_0001',
    intentAt: new Date().toISOString(),
    context: { maxValiditySeconds: 60, payer: wallet.address },
    markDelivered: () => {},
  });
  assert.equal(result.outcome, 'accepted');
  assert.equal(seen.find((entry) => entry.payment !== undefined)!.payment.extensions, undefined);
  // And there is nothing to ask again with.
  const again = await redeliver(`${origin}/declares`, { ...reading, reference: 'pay_from_before_0001', context: { maxValiditySeconds: 60, payer: wallet.address } });
  assert.equal(again.outcome, 'cannot');
});

// ---------------------------------------------------------------------------
// Asking again
// ---------------------------------------------------------------------------

test('redeliver sends the paid request with the identifier and an empty payment: no authorisation and no signature', async () => {
  const { payment } = await pay('/declares');
  seen = [];
  signatures = 0;
  const result = await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.equal(result.outcome, 'answer');
  assert.equal(result.outcome === 'answer' && (await result.response.text()), '{"report":42}');
  assert.equal(result.keptHours, 48, 'what the seller states of how long it keeps answers');

  // The price was read, and then one request was made.
  assert.deepEqual(seen.map((entry) => entry.payment !== undefined), [false, true]);
  const sent = seen[1]!.payment;
  assert.deepEqual(Object.keys(sent).sort(), ['accepted', 'extensions', 'payload', 'resource', 'x402Version']);
  assert.deepEqual(sent.payload, {}, 'an empty payment');
  assert.equal(sent.x402Version, 2);
  assert.equal(sent.accepted.payTo, payTo);
  assert.deepEqual(sent.extensions, { [EXTENSION]: { info: { required: false, id: paymentIdentifierFor(payment.id, secretOf(payment)) }, schema: STANDARD_SCHEMA } });
  assert.doesNotMatch(JSON.stringify(sent), /signature|authorization|validBefore|nonce/);
  assert.equal(signatures, 0, 'the wallet was not asked for anything');
});

test('redeliver is given no signer and no chain: it cannot pay', () => {
  // Its options are how the seller is read and which payment is meant. There is nothing to sign with.
  const options: Parameters<typeof redeliver>[1] = { ...reading, reference: 'pay_0123456789abcdef', context: { deliverySecret: 'aa'.repeat(32) } };
  assert.deepEqual(Object.keys(options).sort(), ['asset', 'context', 'httpTimeoutMs', 'network', 'reference']);
  // @ts-expect-error a signer is not one of its options
  const withSigner: Parameters<typeof redeliver>[1] = { ...options, signer };
  assert.ok(withSigner);
});

test('a seller that does not declare the extension is not asked again: the identifier is not sent', async () => {
  const { payment } = await pay('/plain');
  seen = [];
  const result = await redeliver(`${origin}/plain`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.equal(result.outcome, 'cannot');
  assert.match(result.outcome === 'cannot' ? result.reason : '', /does not declare/);
  assert.deepEqual(seen.map((entry) => entry.payment !== undefined), [false], 'only its price was read');
});

test('410: the seller no longer has the answer, and says why in its own words, cut short', async () => {
  const { payment } = await pay('/declares');
  reask = (res) => res.writeHead(410, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `answer_expired: kept for 24 hours\u0007\n${'x'.repeat(5000)}` }));
  const result = await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.equal(result.outcome, 'gone');
  const reason = result.outcome === 'gone' ? result.reason : '';
  assert.match(reason, /^answer_expired: kept for 24 hours\?\?x+$/, 'printable, on one line');
  assert.ok(reason.length <= 200, 'and short: it is the seller\'s text');
});

test('503: still being settled, ask later, with the seller\'s Retry-After when it is a sane number', async () => {
  const { payment } = await pay('/declares');
  reask = (res) => res.writeHead(503, { 'retry-after': '7', 'content-type': 'application/json' }).end('{"error":"sale_in_progress: ask again"}');
  const later = await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.equal(later.outcome, 'later');
  assert.equal(later.outcome === 'later' && later.retryAfterSeconds, 7);
  reask = (res) => res.writeHead(503, { 'retry-after': 'tomorrow' }).end();
  const unsaid = await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.equal(unsaid.outcome === 'later' && unsaid.retryAfterSeconds, undefined);
});

test('402 and 409: the seller will not send it, and nothing is paid to change that', async () => {
  const { payment } = await pay('/declares');
  signatures = 0;
  for (const status of [402, 409]) {
    reask = (res) => res.writeHead(status, { 'content-type': 'application/json' }).end('{"error":"payment_identifier_not_paid: no money moved"}');
    const result = await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
    assert.equal(result.outcome, 'refused', `HTTP ${status}`);
  }
  assert.equal(signatures, 0, 'a 402 to a re-ask is never answered with a payment');
});

test('a seller that cannot be reached, or answers something else, is asked later', async () => {
  const { payment } = await pay('/declares');
  reask = (res) => res.writeHead(500).end('broken');
  assert.equal((await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext })).outcome, 'later');
  reask = (res) => res.destroy();
  assert.equal((await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext })).outcome, 'later');
  const nowhere = await redeliver('http://127.0.0.1:1/declares', { ...reading, httpTimeoutMs: 500, reference: payment.id, context: payment.providerContext });
  assert.equal(nowhere.outcome, 'later');
});

test('asked only of a seller that still asks the same recipient and price, when the caller says so', async () => {
  const { payment } = await pay('/declares');
  seen = [];
  const same = await redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext, expect: { destination: payTo, amount: PRICE } });
  assert.equal(same.outcome, 'answer');
  if (same.outcome === 'answer') await same.response.arrayBuffer();
  seen = [];
  const dearer = await redeliver(`${origin}/dearer`, { ...reading, reference: payment.id, context: payment.providerContext, expect: { destination: payTo, amount: PRICE } });
  assert.equal(dearer.outcome, 'cannot');
  assert.deepEqual(seen.map((entry) => entry.payment !== undefined), [false], 'its price was read, and nothing more was sent');
});

test('how long a seller says it keeps answers is its own word: a whole number of hours, and never more than a week', async () => {
  const { payment } = await pay('/keeps-for-ever');
  const result = await redeliver(`${origin}/keeps-for-ever`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.equal(result.keptHours, 168);
  if (result.outcome === 'answer') await result.response.arrayBuffer();
  const unsaid = await redeliver(`${origin}/requires`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.equal(unsaid.keptHours, undefined, 'a seller that states none');
  if (unsaid.outcome === 'answer') await unsaid.response.arrayBuffer();
});

// ---------------------------------------------------------------------------
// A refund the seller speaks of (docs/refunds.md section 6)
// ---------------------------------------------------------------------------

const REFUND_TX = `0x${'5e'.repeat(32)}`;

test('410 with a refund: what the seller says of it is passed on as a pointer, only in the form each part has', async () => {
  const { payment } = await pay('/declares');
  const ask = () => redeliver(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
  const gone = (body: unknown) => (reask = (res) => res.writeHead(410, { 'content-type': 'application/json' }).end(JSON.stringify(body)));

  gone({ error: 'refunded: this sale was refunded, so its answer is not sent again', refund: { transaction: REFUND_TX.toUpperCase().replace('0X', '0x'), amount: PRICE, confirmed: true, note: 'x'.repeat(2000) }, refunds: { terms: 'In full.' } });
  const made = await ask();
  assert.equal(made.outcome, 'gone');
  assert.ok(made.outcome === 'gone');
  assert.match(made.reason, /^refunded: /);
  assert.deepEqual(made.refund, { transaction: REFUND_TX, amount: PRICE, confirmed: true }, 'the transaction, the amount and the seller\'s claim, and nothing else it added');

  // Started, and no transaction yet.
  gone({ error: 'refunded: this sale is being refunded', refund: { amount: PRICE, confirmed: false } });
  const started = await ask();
  assert.deepEqual(started.outcome === 'gone' && started.refund, { amount: PRICE, confirmed: false });

  // What is not in form is dropped: a pointer is looked up on the chain, so it is never free text.
  gone({ error: 'refunded', refund: { transaction: 'look at https://example.com/refund', amount: 'all of it', confirmed: 'yes' } });
  const loose = await ask();
  assert.deepEqual(loose.outcome === 'gone' && loose.refund, {});

  // Gone for another reason: no pointer at all.
  gone({ error: 'answer_expired: kept for 24 hours' });
  const expired = await ask();
  assert.ok(expired.outcome === 'gone');
  assert.equal('refund' in expired, false);

  // Only a 410 carries one: a seller that will not send the answer says nothing of a refund that is passed on.
  reask = (res) => res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'payment_identifier_conflict', refund: { transaction: REFUND_TX, amount: PRICE } }));
  const refused = await ask();
  assert.equal(refused.outcome, 'refused');
  assert.equal('refund' in refused, false);

  // A refusal is read up to 16 KiB and no further: a pointer in a longer one is not read.
  gone({ error: 'x'.repeat(20_000), refund: { transaction: REFUND_TX, amount: PRICE } });
  const long = await ask();
  assert.ok(long.outcome === 'gone');
  assert.equal('refund' in long, false);
  assert.equal(signatures, 1, 'the one signature is the payment\'s own: nothing was signed to ask');
});

test('askSaleStatus asks an Anchor seller for the sale\'s status only: the identifier, an empty payment, and a mark that no content is wanted', async () => {

  const { payment } = await pay('/declares');
  seen = [];
  signatures = 0;
  // An Anchor seller answers a status question with no content when there is no refund to speak of.
  reask = (res) => res.writeHead(204).end();
  const none = await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.deepEqual(none, { outcome: 'none' });

  // The price was read, and then one request was made.
  assert.deepEqual(seen.map((entry) => entry.payment !== undefined), [false, true]);
  const sent = seen[1]!.payment;
  assert.deepEqual(sent.payload, {}, 'an empty payment: nothing in it can pay');
  assert.deepEqual(sent.extensions, {
    [EXTENSION]: { info: { required: false, id: paymentIdentifierFor(payment.id, secretOf(payment)) }, schema: STANDARD_SCHEMA },
    anchor: { info: { ask: 'status' } },
  });
  assert.doesNotMatch(JSON.stringify(sent), /signature|authorization|validBefore|nonce/);
  assert.equal(signatures, 0, 'the wallet was not asked for anything');

  // A refund: the seller's pointer, to be checked on the chain by whoever asked.
  reask = (res) => res.writeHead(410, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'refunded: this sale was refunded', refund: { transaction: REFUND_TX, amount: PRICE, confirmed: true } }));
  const refunded = await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.deepEqual(refunded, { outcome: 'refund', refund: { transaction: REFUND_TX, amount: PRICE, confirmed: true }, reason: 'refunded: this sale was refunded' });

  // A seller that sends the content after all: none of it is handed on, and that is not a refund.
  reask = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"report":42}');
  assert.deepEqual(await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext }), { outcome: 'none' });

  // Anything else says nothing of a refund.
  reask = (res) => res.writeHead(410, { 'content-type': 'application/json' }).end('{"error":"answer_expired: kept for 24 hours"}');
  assert.deepEqual(await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext }), { outcome: 'refused', reason: 'answer_expired: kept for 24 hours' });
  reask = (res) => res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"payment_identifier_conflict"}');
  assert.equal((await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext })).outcome, 'refused');
  reask = (res) => res.writeHead(503, { 'retry-after': '5' }).end();
  assert.equal((await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext })).outcome, 'later');
  assert.equal(signatures, 0);
});

test('a seller that is not Anchor\'s is not asked for a status: it would send the content', async () => {

  const { payment } = await pay('/declares');
  reask = () => assert.fail('a seller that does not say it is Anchor\'s was asked');
  // It takes identifiers, and does not say it is an Anchor seller that keeps answers.
  for (const path of ['/requires', '/dearer', '/plain', '/other-extension']) {
    seen = [];
    const status = await askSaleStatus(`${origin}${path}`, { ...reading, reference: payment.id, context: payment.providerContext });
    assert.equal(status.outcome, 'cannot', path);
    assert.deepEqual(seen.map((entry) => entry.payment !== undefined), [false], `${path}: only its price was read`);
  }
  const notAnchor = await askSaleStatus(`${origin}/requires`, { ...reading, reference: payment.id, context: payment.providerContext });
  assert.match(notAnchor.outcome === 'cannot' ? notAnchor.reason : '', /does not say it is an Anchor seller/);
  // A payment with no identifier has nothing to ask with.
  seen = [];
  const old = await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: { maxValiditySeconds: 60 } });
  assert.equal(old.outcome, 'cannot');
  assert.deepEqual(seen, [], 'nothing was sent at all');
  // And one whose seller now asks another price is not asked, when the caller says what was paid.
  reask = (res) => res.writeHead(204).end();
  seen = [];
  const moved = await askSaleStatus(`${origin}/declares`, { ...reading, reference: payment.id, context: payment.providerContext, expect: { destination: payTo, amount: '20000' } });
  assert.equal(moved.outcome, 'cannot');
  assert.deepEqual(seen.map((entry) => entry.payment !== undefined), [false]);
});
