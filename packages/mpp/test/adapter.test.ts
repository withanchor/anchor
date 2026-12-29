/**
 * The MPP adapter, driven through the engine, against a seller and a Tempo
 * chain in this process (see fakes.ts).
 *
 * Real in these tests: the adapter, the engine, the ledger, the HTTP
 * exchange, the three headers, the transaction's bytes and its signature.
 *
 * Faked: the seller and the chain. No network is touched. These tests say
 * nothing about how Tempo or a real seller behaves: one payment on the test
 * network showed that (see the fixture in transaction.test.ts).
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { Engine, Ledger, signPolicy, type Payment, type PaymentRequest, type SubmitRequest } from '@withanchor/core';
import {
  attributionMemo,
  bodyDigest,
  CLOCK_SKEW_SECONDS,
  MppAdapter,
  quoteMpp,
  readSignedTransfer,
  selfPaidFeeCeiling,
  signingHash,
  tempoChainReaderFor,
  tempoNonceFor,
  UnknownMppNetwork,
  type MppOptions,
  type TempoSigner,
  type TempoTransfer,
} from '../src/index.ts';
import { FakeTempo, IMPATIENT, MODERATO, NETWORK, OUSD, PATIENT, startMppSeller, type MppSeller, type PaidRoute } from './fakes.ts';

const PRICE = '10000'; // 0.01 OUSD
/** The most the network fee of one transaction can cost a wallet that pays it. */
const FEE = selfPaidFeeCeiling(MODERATO);
/** What a payment to a seller that does not pay the fee is counted at. */
const WITH_FEE = String(BigInt(PRICE) + FEE);

const buyer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const MEMO = `0x${'5e'.repeat(32)}`;

const route = (path: string, over: Partial<PaidRoute> = {}): PaidRoute => ({ path, amount: PRICE, recipient: seller, body: { report: 'the answer is 42' }, ...over });

let chain: FakeTempo;
let shop: MppSeller;
let url: string;
let httpCalls = 0;
const countingFetch: typeof fetch = (...args) => {
  httpCalls += 1;
  return fetch(...args);
};
/** Every transfer the signer was asked to sign. */
let asked: TempoTransfer[] = [];
const signerFor = (account = buyer, as: Hex = account.address): TempoSigner => ({
  address: as,
  signTempoTransfer: async (transfer) => {
    asked.push(transfer);
    return account.sign({ hash: signingHash(transfer) });
  },
});

before(async () => {
  chain = await new FakeTempo().start();
  shop = await startMppSeller(chain, [
    route('/report'),
    route('/post', { method: 'POST' }),
    route('/post-other-body', { method: 'POST', digest: bodyDigest(new TextEncoder().encode('another body')) }),
    route('/alternate', { alternateHeader: true }),
    route('/memo', { memo: MEMO }),
    route('/short', { expiresIn: 40 }),
    route('/no-expiry', { noExpiry: true }),
    route('/self-paid', { feePayer: false }),
    route('/other-chain', { chainId: 4217 }),
    route('/other-currency', { currency: `0x${'20c0'.padEnd(40, '1')}` }),
    route('/splits', { splits: [{ amount: '1000', recipient: `0x${'33'.repeat(20)}` }] }),
    route('/push-only', { supportedModes: ['push'] }),
    route('/pull-only', { supportedModes: ['pull'] }),
    route('/free', { amount: '0' }),
    route('/dear', { amount: '20000' }),
    route('/elsewhere', { recipient: stranger.address }),
    route('/expired', { expiresIn: -5 }),
    route('/closing', { expiresIn: 10 }),
    route('/other-header', { headerValue: 'X-Payment' }),
    route('/card-first', { before: ['Payment id="c1", realm="shop.anchor.test", method="card", intent="charge", request="e30"'] }),
    route('/card-only', { rawChallenge: 'Payment id="c1", realm="shop.anchor.test", method="card", intent="charge", request="e30"' }),
    route('/bearer', { rawChallenge: 'Bearer realm="shop"' }),
    // A challenge that is right in every value but its realm, which is empty.
    route('/empty-realm', {
      rawChallenge: `Payment id="e1", realm="", method="tempo", intent="charge", request="${Buffer.from(JSON.stringify({ amount: PRICE, currency: OUSD, recipient: seller, methodDetails: { chainId: MODERATO.chainId, feePayer: true } })).toString('base64url')}"`,
    }),
    route('/garbled', { rawChallenge: 'Payment id="g1", realm="shop.anchor.test", method="tempo", intent="charge", request="bm90IGpzb24"' }),
  ]);
  url = `${shop.origin}/report`;
});

after(() => {
  shop.close();
  chain.close();
});

beforeEach(() => {
  shop.mode = 'ok';
  shop.challenges = 0;
  shop.credentials = 0;
  shop.broadcasts = 0;
  shop.lastRefusal = undefined;
  shop.lastCredential = undefined;
  chain.now = Math.floor(Date.now() / 1000);
  chain.failing.clear();
  chain.honest();
  chain.requests.length = 0;
  chain.balances.clear();
  httpCalls = 0;
  asked = [];
});

const policy = () =>
  signPolicy(
    {
      id: 'pol_mpp',
      version: 1,
      agentId: 'agent_1',
      asset: 'OUSD',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [seller, stranger.address],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: seller,
  amount: PRICE,
  asset: 'OUSD',
  resource: url,
  ...over,
});

/** The time, in seconds, at which the ledger recorded the intent to pay. */
const intentOf = (payment: Payment) => Math.floor(Date.parse(payment.history.find((e) => e.to === 'submitting')!.at) / 1000);
const MARGIN = 30; // the adapter's default expiry margin
const VALIDITY = 60; // and its default validity

function setup(path = join(mkdtempSync(join(tmpdir(), 'mpp-')), 'mpp.ledger.jsonl'), adapterOptions: Partial<MppOptions> = {}) {
  const delivered: string[] = [];
  const adapter = new MppAdapter({
    signer: signerFor(),
    chain: tempoChainReaderFor(MODERATO, chain.url),
    network: NETWORK,
    asset: OUSD,
    fetch: countingFetch,
    ...PATIENT,
    onDelivered: async (_ref, response) => void delivered.push(await response.text()),
    ...adapterOptions,
  });
  const ledger = new Ledger(path);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  return { adapter, ledger, engine, delivered, path };
}

// ---- A payment that goes well ----------------------------------------------------------

test('the seller takes the payment and answers; the chain then confirms it', async () => {
  const { engine, delivered } = setup();
  const { payment } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'submitted', 'the seller sent a receipt; that is not yet proof');
  assert.equal(payment.history.at(-1)!.source, 'reported');
  assert.equal(payment.provider, 'mpp');
  assert.equal(payment.providerRef, chain.included.at(-1)!.hash);
  assert.match(delivered[0], /42/);
  assert.equal(payment.delivered, true);
  assert.equal(payment.history.find((e) => e.kind === 'delivery')!.source, 'reported');
  assert.deepEqual([shop.challenges, shop.credentials, shop.broadcasts], [1, 1, 1]);
  assert.equal(asked.length, 1, 'one signature');

  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(payment.verifiedRef, chain.included.at(-1)!.hash);
  assert.equal(shop.credentials, 1, 'recovery sends nothing');
  assert.equal(asked.length, 1);
  // Exactly the price left the wallet: the seller paid the fee.
  assert.equal(chain.held(buyer.address), chain.balance - BigInt(PRICE));
});

test('what is signed and sent: every value comes from the payment\'s reference, its intent time and the challenge', async () => {
  const { engine } = setup();
  const { payment } = await engine.pay(request(), policy());
  const intent = intentOf(payment);

  // The one transfer the signer was asked for.
  const [transfer] = asked;
  assert.equal(transfer.network, MODERATO);
  assert.equal(transfer.form, 'sponsored', 'the seller pays the fee, so the wallet signs the form that is no transaction without a fee payer');
  assert.equal(transfer.to.toLowerCase(), seller.toLowerCase());
  assert.equal(transfer.value, BigInt(PRICE));
  assert.equal(transfer.nonce, tempoNonceFor(payment.id));
  assert.equal(transfer.validAfter, intent - CLOCK_SKEW_SECONDS);
  assert.equal(transfer.validBefore, intent + VALIDITY);

  // The credential, as the seller received it.
  const credential = shop.lastCredential!;
  assert.deepEqual(Object.keys(credential).sort(), ['challenge', 'payload', 'source']);
  assert.deepEqual(Object.keys(credential.challenge).sort(), ['expires', 'id', 'intent', 'method', 'realm', 'request']);
  assert.equal(credential.payload.type, 'transaction');
  assert.equal(credential.source, `did:pkh:eip155:42431:${buyer.address}`);
  assert.match(String(shop.lastHeaders!.authorization), /^Payment [A-Za-z0-9_-]+$/);
  assert.equal(shop.lastHeaders!['payment-authorization'], undefined);
  assert.equal(transfer.memo, attributionMemo(shop.realm, credential.challenge.id), 'the attribution memo for this challenge');

  // The bytes sent are that transfer, signed by the wallet.
  const sent = await readSignedTransfer(MODERATO, credential.payload.signature);
  assert.equal(sent.from.toLowerCase(), buyer.address.toLowerCase());
  assert.deepEqual([sent.to.toLowerCase(), sent.value, sent.memo, sent.nonce, sent.validBefore, sent.validAfter, sent.form], [seller.toLowerCase(), transfer.value, transfer.memo, transfer.nonce, transfer.validBefore, transfer.validAfter, 'sponsored']);

  // What the ledger holds for recovery: the validity and the wallet, written before anything was sent.
  assert.deepEqual(payment.providerContext, { maxValiditySeconds: VALIDITY, payer: buyer.address });
});

test('the seller\'s own memo, the other header, a challenge with no expiry and one that expires soon', async () => {
  const { engine } = setup();

  const memo = (await engine.pay(request({ resource: `${shop.origin}/memo` }), policy())).payment;
  assert.equal(memo.state, 'submitted');
  assert.equal(asked.at(-1)!.memo, MEMO, 'a memo the seller sets is the one signed');

  const alternate = (await engine.pay(request({ resource: `${shop.origin}/alternate` }), policy())).payment;
  assert.equal(alternate.state, 'submitted');
  assert.match(String(shop.lastHeaders!['payment-authorization']), /^Payment /);
  assert.equal(shop.lastHeaders!.authorization, undefined, 'the credential goes in the field the challenge selects and in no other');
  assert.equal(shop.lastCredential!.challenge.header, 'Payment-Authorization');

  const open = (await engine.pay(request({ resource: `${shop.origin}/no-expiry` }), policy())).payment;
  assert.equal(open.state, 'submitted');
  assert.equal(asked.at(-1)!.validBefore, intentOf(open) + VALIDITY);

  // The challenge is good for 40 seconds: the transaction must not outlive it.
  const short = (await engine.pay(request({ resource: `${shop.origin}/short` }), policy())).payment;
  assert.equal(short.state, 'submitted');
  const expires = Math.floor(Date.parse(shop.lastCredential!.challenge.expires) / 1000);
  assert.equal(asked.at(-1)!.validBefore, expires);
  assert.ok(expires < intentOf(short) + VALIDITY);

  const pull = (await engine.pay(request({ resource: `${shop.origin}/pull-only` }), policy())).payment;
  assert.equal(pull.state, 'submitted');
  const first = (await engine.pay(request({ resource: `${shop.origin}/card-first` }), policy())).payment;
  assert.equal(first.state, 'submitted', 'the Tempo charge is picked from among the challenges');
});

test('a POST is paid for with its body: the same body asked and paid, bound by the challenge\'s digest', async () => {
  const { adapter } = setup();
  const body = new TextEncoder().encode('{"question":"what is six times seven"}');
  const call = { method: 'POST', body, contentType: 'application/json' } as const;
  let arrived = false;
  const submit = (resource: string, over: Partial<SubmitRequest> = {}): SubmitRequest => ({
    ...request({ resource }),
    reference: `pay_${randomUUID()}`,
    intentAt: new Date().toISOString(),
    context: adapter.recoveryContext(),
    call,
    markDelivered: () => void (arrived = true),
    ...over,
  });
  const paid = await adapter.submit(submit(`${shop.origin}/post`));
  assert.deepEqual(paid, { outcome: 'accepted', providerRef: chain.included.at(-1)!.hash });
  assert.equal(arrived, true);
  assert.equal(shop.lastCredential!.challenge.digest, bodyDigest(body));
  assert.deepEqual(new Uint8Array(shop.lastBody!), body);
  assert.equal(shop.lastHeaders!['content-type'], 'application/json');

  // A challenge bound to another body than the one that would be sent is not paid.
  const other = await adapter.submit(submit(`${shop.origin}/post-other-body`));
  assert.equal(other.outcome, 'declined');
  assert.match((other as { reason: string }).reason, /digest/);
  // A GET to a route that is called with POST is not a payment either, and no other method is sent.
  const get = await adapter.submit(submit(`${shop.origin}/post`, { call: undefined }));
  assert.equal(get.outcome, 'declined');
  const put = await adapter.submit(submit(`${shop.origin}/post`, { call: { method: 'PUT' } as unknown as SubmitRequest['call'] }));
  assert.equal(put.outcome, 'declined');
  assert.match((put as { reason: string }).reason, /GET and POST only/);
  assert.equal(shop.credentials, 1);
});

// ---- The answer is lost ------------------------------------------------------------------

test('a timeout after the seller broadcast: unknown, then completed from the chain, and nothing is sent again', async () => {
  const { engine, ledger } = setup(undefined, IMPATIENT);
  shop.mode = 'hang_after_broadcast';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(payment.verifiedRef, undefined);
  assert.equal(shop.broadcasts, 1);

  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(payment.verifiedRef, chain.included.at(-1)!.hash, 'the hash is read from the chain, since the seller never said one');
  assert.equal(shop.credentials, 1);
  assert.equal(asked.length, 1);
  assert.equal(payment.delivered, false, 'paid for, and the answer never arrived');

  // After a restart there is nothing left to do, and nothing is done.
  ledger.close();
  const again = setup(ledger.path);
  const calls = httpCalls;
  await again.engine.recover();
  assert.equal(again.ledger.get(payment.id)!.state, 'completed');
  assert.equal(httpCalls, calls);
  assert.equal(shop.credentials, 1);
});

test('a timeout before the seller broadcast: unknown until the chain\'s own time is past the deadline, then failed', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  shop.mode = 'hang_before_broadcast';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(shop.broadcasts, 0);
  const deadline = intentOf(payment) + VALIDITY;

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'it could still be included');
  chain.now = deadline + MARGIN;
  await engine.recover();
  assert.equal(payment.state, 'unknown', 'the margin has not passed');

  chain.now = deadline + MARGIN + 1;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.match(payment.history.at(-1)!.note!, /expired/);
  assert.deepEqual([shop.credentials, asked.length, chain.included.filter((entry) => entry.transfer.nonce === tempoNonceFor(payment.id)).length], [1, 1, 0]);
});

test('a payment that landed is not called failed because a node\'s logs came back empty', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  shop.mode = 'hang_after_broadcast';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  const landed = chain.included.at(-1)!;
  assert.equal(landed.transfer.nonce, tempoNonceFor(payment.id), 'the transfer is on the chain');
  // The node that answers the log search is behind the payment's block, or
  // keeps no logs: an empty list, and no error. The newest block is far past the deadline.
  chain.silentLogs = true;
  chain.now = intentOf(payment) + VALIDITY + MARGIN + 400;
  await engine.recover();
  assert.equal(payment.state, 'completed', 'the blocks of the window hold it');
  assert.deepEqual([payment.verifiedRef, payment.history.at(-1)!.source], [landed.hash, 'verified']);
});

test('"failed" rests on every block of the window, read whole; a node that cannot show them decides nothing', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  await engine.pay(request(), policy()); // another payment, so that the window holds a block with a transaction
  shop.mode = 'hang_before_broadcast';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  const from = intentOf(payment) - CLOCK_SKEW_SECONDS;
  const deadline = intentOf(payment) + VALIDITY;

  // Before the deadline has passed by the chain's time, no block is read whole: the log search is the quick way to find a payment.
  chain.requests.length = 0;
  await engine.recover();
  assert.deepEqual([payment.state, chain.wholeBlocksRead], ['unknown', 0]);

  chain.now = deadline + MARGIN + 1;
  // What the reader has read whole it keeps, so each of these is about blocks it has not read yet.
  const sick: Array<[string, () => void]> = [
    ['a node that is behind for whole blocks', () => (chain.wholeBlocksTo = chain.head - 500)],
    ['a block that cannot be read', () => chain.unreadableBlocks.add(chain.head - 400)],
    ['a block of another chain', () => chain.strays.add(chain.head - 300)],
    ['transactions given as hashes only', () => (chain.hashesOnly = true)],
    ['block times in milliseconds', () => (chain.millis = true)],
  ];
  for (const [what, make] of sick) {
    chain.honest();
    make();
    await engine.recover();
    assert.equal(payment.state, 'unknown', what);
  }
  chain.honest();
  chain.requests.length = 0;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.deepEqual([payment.history.at(-1)!.source, /expired/.test(payment.history.at(-1)!.note!)], ['verified', true]);
  // Every block stamped from the start of the window to its deadline, two a second, was read at some point; none after it.
  const read = new Set(chain.requests.filter((r) => r.method === 'eth_getBlockByNumber' && r.params[1] === true).map((r) => Number(BigInt(String(r.params[0])))));
  assert.ok([...read].every((number) => chain.timeOf(number) >= from && chain.timeOf(number) <= deadline), 'only blocks of the window');
});

test('a chain reader that cannot read blocks whole never has a payment called failed', async () => {
  const whole = tempoChainReaderFor(MODERATO, chain.url);
  const logsOnly = { findTransfer: whole.findTransfer, transferIn: whole.transferIn };
  const { engine } = setup(undefined, { ...IMPATIENT, chain: logsOnly });
  shop.mode = 'hang_before_broadcast';
  const { payment } = await engine.pay(request(), policy());
  chain.now = intentOf(payment) + VALIDITY + MARGIN + 400;
  await engine.recover();
  assert.equal(payment.state, 'unknown');
});

test('the local clock decides nothing: a payment is failed only on the chain\'s time', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  shop.mode = 'hang_before_broadcast';
  const { payment } = await engine.pay(request(), policy());
  // The chain stands still, however late it is here.
  chain.now = intentOf(payment);
  await engine.recover();
  assert.equal(payment.state, 'unknown');
  // And a chain that cannot be read is no answer at all.
  chain.now = intentOf(payment) + VALIDITY + MARGIN + 100;
  for (const method of ['eth_getBlockByNumber', 'eth_getLogs']) {
    chain.failing.clear();
    chain.failing.add(method);
    await engine.recover();
    assert.equal(payment.state, 'unknown', method);
  }
  chain.failing.clear();
  await engine.recover();
  assert.equal(payment.state, 'failed');
});

test('a payment that landed just before its deadline is found, not failed, however late recovery runs', async () => {
  const { engine } = setup(undefined, IMPATIENT);
  shop.mode = 'hang_after_broadcast';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  chain.now += 7 * 86_400;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, chain.included.at(-1)!.hash);
});

test('nothing that goes wrong before the signer is asked is "unknown": no money can have moved, so it is declined', async () => {
  // Not a price that could be quoted and then not paid for.
  const { adapter } = setup();
  assert.equal((await adapter.quote(`${shop.origin}/empty-realm`)).status, 'unavailable');

  // Whatever throws while the payment is being prepared, the answer is a
  // certain "no": here a reference no nonce can be derived from, and a chain
  // reader that throws where it should answer.
  const submitted = (over: Partial<Parameters<MppAdapter['submit']>[0]>, using = adapter) =>
    using.submit({ ...request(), reference: 'pay_before_signing', intentAt: new Date().toISOString(), context: using.recoveryContext(), markDelivered: () => {}, ...over });
  const noNonce = await submitted({ reference: '' });
  assert.equal(noNonce.outcome, 'declined');
  assert.match((noNonce as { reason: string }).reason, /nothing was signed or sent/);
  const whole = tempoChainReaderFor(MODERATO, chain.url);
  const throwing = {
    findTransfer: whole.findTransfer,
    transferIn: whole.transferIn,
    get balanceOf(): never {
      throw new Error('the reader broke');
    },
  };
  const broken = await submitted({}, setup(undefined, { chain: throwing }).adapter);
  assert.deepEqual([broken.outcome, /the reader broke/.test((broken as { reason: string }).reason)], ['declined', true]);
  assert.deepEqual([asked.length, shop.credentials], [0, 0], 'the signer was never asked, and no credential was sent');

  // The same call, with nothing wrong, pays: the test's own values are not what was refused.
  assert.equal((await submitted({})).outcome, 'accepted');
});

test('a seller cannot keep the buyer reading: a body that never ends is let go of, and its connection closed', async () => {
  const closedSoon = async () => {
    for (let waited = 0; waited < 3000 && !shop.pourClosed; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
    return shop.pourClosed;
  };
  // The payment is signed for a minute, and the paid request may wait that long. Reading a refusal's reason may not.
  for (const mode of ['flood', 'trickle', 'flood_with_receipt'] as const) {
    const { engine } = setup();
    shop.mode = mode;
    const began = Date.now();
    const { payment } = await engine.pay(request(), policy());
    assert.equal(payment.state, mode === 'flood_with_receipt' ? 'submitted' : 'unknown', mode);
    assert.ok(Date.now() - began < 5000, `${mode}: answered after ${Date.now() - began} ms`);
    assert.equal(await closedSoon(), true, `${mode}: the connection was closed, not left to be read until the payment expires`);
    assert.ok(shop.poured < 16 * 1024 * 1024, `${mode}: the seller got to write ${shop.poured} bytes`);
    if (mode !== 'flood_with_receipt') assert.match(payment.history.at(-1)!.note ?? '', /HTTP 402 without a receipt/);
  }
  // What a seller's reason may be is still read: a short problem document, as before.
  const { engine } = setup();
  shop.mode = 'refuse';
  const { payment } = await engine.pay(request(), policy());
  assert.match(payment.history.at(-1)!.note ?? '', /seller's reason: .*the seller refuses this payment/);
});

test('every answer but success, after the credential was sent, leaves the payment unknown; none is paid again', async () => {
  for (const mode of ['refuse', 'unknown_after', 'error_after', 'drop_after_broadcast'] as const) {
    const { engine } = setup();
    shop.mode = mode;
    shop.challenges = 0;
    shop.credentials = 0;
    asked = [];
    const { payment } = await engine.pay(request(), policy());
    assert.equal(payment.state, 'unknown', `${mode}: a seller's word that it did not take the money is not proof`);
    assert.equal(payment.history.at(-1)!.source, 'reported');
    assert.deepEqual([shop.challenges, shop.credentials, asked.length], [1, 1, 1], `${mode}: the new challenge is not paid, and the credential is not sent again`);

    await engine.recover();
    if (mode === 'refuse') {
      assert.equal(payment.state, 'unknown');
      chain.now = intentOf(payment) + VALIDITY + MARGIN + 1;
      await engine.recover();
      assert.equal(payment.state, 'failed');
      chain.now = Math.floor(Date.now() / 1000);
    } else {
      assert.equal(payment.state, 'completed', mode);
    }
    assert.equal(shop.credentials, 1);
  }
});

test('what the seller says of a refusal is written down as what it said, cut short, and decides nothing', async () => {
  const { engine } = setup();
  shop.mode = 'refuse';
  const { payment } = await engine.pay(request(), policy());
  const note = payment.history.at(-1)!.note!;
  assert.match(note, /HTTP 402/);
  assert.match(note, /verification-failed/);
  assert.ok(note.length < 600);
});

test('a 200 with no receipt: the answer arrived, and the chain is still what says it was paid', async () => {
  const { engine, delivered } = setup();
  shop.mode = 'no_receipt';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(payment.delivered, true);
  assert.match(delivered[0], /42/);
  await engine.recover();
  assert.equal(payment.state, 'completed');
});

test('a receipt is a claim: one for a transaction that is not this payment\'s completes nothing', async () => {
  const { engine } = setup();
  shop.mode = 'lie';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted');
  assert.equal(payment.providerRef, `0x${'ab'.repeat(32)}`);

  await engine.recover();
  assert.notEqual(payment.state, 'completed');
  assert.equal(payment.verifiedRef, undefined);
  chain.now = intentOf(payment) + VALIDITY + MARGIN + 1;
  await engine.recover();
  assert.equal(payment.state, 'failed', 'nothing left the wallet, whatever the receipt said');
  assert.equal(chain.held(buyer.address), chain.balance);
});

test('a handler that fails does not cost the settlement: paid, not delivered', async () => {
  const { engine } = setup(undefined, {
    onDelivered: async () => {
      throw new Error('disk full');
    },
  });
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted');
  assert.equal(payment.delivered, false);
  await engine.recover();
  assert.equal(payment.state, 'completed');
});

// ---- One payment, once -------------------------------------------------------------------

test('the same request twice is one payment: one signature, one credential, one transfer', async () => {
  const { engine } = setup();
  const once = request();
  const first = await engine.pay(once, policy());
  const second = await engine.pay(once, policy());
  assert.equal(second.payment.id, first.payment.id);
  assert.deepEqual([asked.length, shop.credentials, shop.broadcasts], [1, 1, 1]);
});

test('a restart at each point: nothing is signed or sent again, and the chain decides', async () => {
  // Interrupted with the intent on disk and nothing known of what happened next.
  for (const mode of ['hang_after_broadcast', 'hang_before_broadcast'] as const) {
    const first = setup(undefined, IMPATIENT);
    shop.mode = mode;
    shop.credentials = 0;
    asked = [];
    const { payment } = await first.engine.pay(request(), policy());
    assert.equal(payment.state, 'unknown');
    first.ledger.close();

    // A new process: another adapter object, the same ledger.
    const second = setup(first.path, IMPATIENT);
    await second.engine.recover();
    const reloaded = second.ledger.get(payment.id)!;
    if (mode === 'hang_after_broadcast') {
      assert.equal(reloaded.state, 'completed');
      assert.equal(reloaded.verifiedRef, chain.included.at(-1)!.hash);
    } else {
      assert.equal(reloaded.state, 'unknown');
      chain.now = intentOf(reloaded) + VALIDITY + MARGIN + 1;
      await second.engine.recover();
      assert.equal(second.ledger.get(payment.id)!.state, 'failed');
      chain.now = Math.floor(Date.now() / 1000);
    }
    // The same request again is the same payment, in whatever state it is: not a second one.
    assert.deepEqual([shop.credentials, asked.length], [1, 1], mode);
  }
});

test('recovery asks about the wallet and the validity the ledger recorded, not the ones this adapter has now', async () => {
  const first = setup(undefined, { ...IMPATIENT, maxValiditySeconds: 120 });
  shop.mode = 'hang_after_broadcast';
  const { payment } = await first.engine.pay(request(), policy());
  assert.deepEqual(payment.providerContext, { maxValiditySeconds: 120, payer: buyer.address });
  assert.equal(asked[0].validBefore, intentOf(payment) + 120);
  first.ledger.close();

  // Restarted with another wallet and a shorter validity. Reading the chain needs no key.
  const second = setup(first.path, { ...IMPATIENT, signer: signerFor(stranger), maxValiditySeconds: 30 });
  await second.engine.recover();
  assert.equal(second.ledger.get(payment.id)!.state, 'completed');

  // And a payment that never landed is not failed at the shorter validity's deadline.
  const third = setup(undefined, { ...IMPATIENT, maxValiditySeconds: 120 });
  shop.mode = 'hang_before_broadcast';
  const lost = (await third.engine.pay(request(), policy())).payment;
  third.ledger.close();
  const fourth = setup(third.path, { ...IMPATIENT, maxValiditySeconds: 30 });
  chain.now = intentOf(lost) + 30 + MARGIN + 1;
  await fourth.engine.recover();
  assert.equal(fourth.ledger.get(lost.id)!.state, 'unknown', 'it was signed for 120 seconds');
  chain.now = intentOf(lost) + 120 + MARGIN + 1;
  await fourth.engine.recover();
  assert.equal(fourth.ledger.get(lost.id)!.state, 'failed');
});

test('the settlement reference is confirmed from the one transaction already found, with no second search', async () => {
  const { engine, adapter } = setup();
  const { payment } = await engine.pay(request(), policy());
  const reported = payment.providerRef!;
  chain.failing.add('eth_getLogs'); // an endpoint that refuses log searches
  await engine.recover();
  assert.equal(payment.state, 'submitted', 'without the search nothing is decided, either way');
  // The reported hash alone can still be checked: one transaction and its receipt, no logs.
  const intentAt = payment.history.find((e) => e.to === 'submitting')!.at;
  assert.equal(await adapter.findSettlement(payment.id, intentAt, payment.providerContext, reported), reported);
  await assert.rejects(adapter.findSettlement(payment.id, intentAt, payment.providerContext, `0x${'ab'.repeat(32)}`), 'a hash that is not this payment\'s falls back to the search, which fails here');
  await assert.rejects(adapter.getStatus(payment.id, intentAt, payment.providerContext));

  chain.failing.clear();
  chain.requests.length = 0;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, reported);
  assert.ok(chain.count('eth_getLogs') <= 2, 'one search of the window, by the status');
  assert.equal(chain.count('eth_getTransactionReceipt'), 2, 'and two receipts: one in the search, which says the transaction went through, and one for the reference');
  // Another payment's reference finds nothing of this one's.
  assert.equal(await adapter.findSettlement('pay_another', intentAt, payment.providerContext), undefined);
  assert.equal(await adapter.findSettlement('pay_another', intentAt, payment.providerContext, reported), undefined);
});

// ---- Refused before anything is signed ---------------------------------------------------

test('a challenge this adapter will not pay is refused before anything is signed or sent', async () => {
  const cases: Array<[string, RegExp]> = [
    ['/other-chain', /chain 4217/],
    ['/other-currency', /OUSD|currency/],
    ['/splits', /split/],
    ['/push-only', /pull/],
    ['/free', /zero/],
    ['/expired', /expired/],
    ['/closing', /time/],
    ['/other-header', /header/],
    ['/card-only', /tempo/i],
    ['/bearer', /Payment challenge/],
    ['/garbled', /request/],
    ['/empty-realm', /Payment challenge/],
    ['/nowhere', /did not ask for payment \(HTTP 404\)/],
  ];
  for (const [path, reason] of cases) {
    const { engine } = setup();
    const { payment } = await engine.pay(request({ resource: `${shop.origin}${path}` }), policy());
    assert.equal(payment.state, 'failed', path);
    assert.match(payment.history.at(-1)!.note!, reason, path);
  }
  assert.equal(asked.length, 0, 'the signer was never asked');
  assert.equal(shop.credentials, 0, 'no credential was sent');
});

test('the seller does not get to change the price or the recipient the rule allowed', async () => {
  const { engine } = setup();
  const dear = await engine.pay(request({ resource: `${shop.origin}/dear` }), policy());
  assert.equal(dear.payment.state, 'failed');
  assert.match(dear.payment.history.at(-1)!.note!, /asks for 20000, but 10000 was authorised/);
  const elsewhere = await engine.pay(request({ resource: `${shop.origin}/elsewhere` }), policy());
  assert.equal(elsewhere.payment.state, 'failed');
  assert.match(elsewhere.payment.history.at(-1)!.note!, /was authorised/);
  assert.deepEqual([asked.length, shop.credentials], [0, 0]);
});

// ---- A seller that does not pay the fee ---------------------------------------------------

test('a seller that does not pay the fee: the price says so, and counts the most the fee can cost', async () => {
  const { adapter } = setup();
  const priced = await adapter.quote(`${shop.origin}/self-paid`);
  assert.deepEqual(priced, { status: 'priced', url: `${shop.origin}/self-paid`, amount: WITH_FEE, feeCeiling: FEE.toString(), destination: seller, asset: OUSD, network: NETWORK, protocol: 'mpp', method: 'tempo', intent: 'charge' });
  // A seller that pays the fee has no such line, and its price is the price.
  const sponsored = await adapter.quote(url);
  assert.equal(sponsored.status === 'priced' && sponsored.amount, PRICE);
  assert.ok(!('feeCeiling' in sponsored));
  assert.equal(asked.length, 0);
});

test('the wallet pays the fee: one transaction that names the fee token, counted at the price and the fee\'s ceiling', async () => {
  const { engine, delivered } = setup();
  const { payment } = await engine.pay(request({ resource: `${shop.origin}/self-paid`, amount: WITH_FEE }), policy());
  assert.equal(payment.state, 'submitted', payment.history.at(-1)!.note);
  assert.equal(payment.request.amount, WITH_FEE, 'the ledger holds what could leave the wallet');
  assert.match(delivered[0], /42/);

  // What was signed: the transfer of the price, in the form whose fee the wallet pays.
  assert.equal(asked.length, 1);
  assert.equal(asked[0].form, 'self-paid');
  assert.equal(asked[0].value, BigInt(PRICE));
  const sent = await readSignedTransfer(MODERATO, shop.lastCredential!.payload.signature);
  assert.equal(sent.form, 'self-paid');
  assert.equal(sent.feeToken, OUSD.toLowerCase());
  assert.equal(sent.value, BigInt(PRICE));
  assert.equal(sent.gasLimit * sent.maxFeePerGas, MODERATO.gas.limit * MODERATO.gas.maxFeePerGasSelfPaid, 'the gas values are the list\'s');

  // The chain: the seller holds the price, no fee payer signed, and the wallet is down by no more than what was counted.
  const included = chain.included.at(-1)!;
  assert.equal(included.feePayer, undefined);
  assert.equal(included.transfer.value, BigInt(PRICE));
  const spent = chain.balance - chain.held(buyer.address);
  assert.ok(spent > BigInt(PRICE) && spent <= BigInt(WITH_FEE), `the wallet is down by ${spent}`);

  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, included.hash);
  assert.deepEqual([shop.credentials, asked.length], [1, 1]);
});

test('the amount authorised must be the price and the fee\'s ceiling together, or the price alone when the seller pays the fee', async () => {
  // The price alone, to a seller that does not pay the fee: the fee would leave the wallet uncounted.
  const bare = setup();
  const short = await bare.engine.pay(request({ resource: `${shop.origin}/self-paid` }), policy());
  assert.equal(short.payment.state, 'failed');
  assert.match(short.payment.history.at(-1)!.note!, /seller asks for 10000 and does not pay the network fee.*10576.*but 10000 was authorised/);

  // The price and a fee, to a seller that pays the fee itself: not what was authorised either.
  const padded = await bare.engine.pay(request({ amount: WITH_FEE }), policy());
  assert.equal(padded.payment.state, 'failed');
  assert.match(padded.payment.history.at(-1)!.note!, /seller asks for 10000, but 10576 was authorised/);
  assert.equal(asked.length, 0, 'the signer was never asked');
  assert.equal(shop.credentials, 0);
});

test('the wallet pays the fee: a balance that covers the price and not the fee is said before anything is signed', async () => {
  chain.balances.set(buyer.address.toLowerCase(), BigInt(WITH_FEE) - 1n);
  const { engine } = setup();
  const { payment } = await engine.pay(request({ resource: `${shop.origin}/self-paid`, amount: WITH_FEE }), policy());
  assert.equal(payment.state, 'failed');
  assert.match(payment.history.at(-1)!.note!, /holds 0\.010575 OUSD on tempo-moderato, less than the price and the most its network fee can cost, 0\.010576 OUSD\. Nothing was signed/);
  assert.equal(asked.length, 0);

  chain.balances.set(buyer.address.toLowerCase(), BigInt(WITH_FEE));
  const paid = await engine.pay(request({ resource: `${shop.origin}/self-paid`, amount: WITH_FEE }), policy());
  assert.equal(paid.payment.state, 'submitted');
});

test('the wallet pays the fee: a lost answer is unknown, then completed from the chain, and nothing is signed or sent again', async () => {
  const { engine, ledger } = setup(undefined, IMPATIENT);
  shop.mode = 'hang_after_broadcast';
  const { payment } = await engine.pay(request({ resource: `${shop.origin}/self-paid`, amount: WITH_FEE }), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(shop.broadcasts, 1);

  // The fee is itself a transfer from the wallet, in the same transaction. The payment is still found once.
  const included = chain.included.at(-1)!;
  assert.equal(included.logs.filter((log) => log.topics[1]?.toLowerCase().endsWith(buyer.address.slice(2).toLowerCase())).length, 3, 'the transfer, its memo event and the fee');
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, included.hash);

  ledger.close();
  const again = setup(ledger.path);
  await again.engine.recover();
  assert.equal(again.ledger.get(payment.id)!.state, 'completed');
  assert.deepEqual([shop.credentials, asked.length], [1, 1]);
});

test('the wallet pays the fee: a transaction that was included and reverted paid nobody, and is failed only at the deadline', async () => {
  const { engine, adapter } = setup(undefined, IMPATIENT);
  shop.mode = 'hang_after_broadcast';
  const { payment } = await engine.pay(request({ resource: `${shop.origin}/self-paid`, amount: WITH_FEE }), policy());
  assert.equal(payment.state, 'unknown');
  // The chain included it and the transfer reverted: the fee was taken, and its event is all the wallet shows.
  const included = chain.included.at(-1)!;
  included.reverted = true;
  included.logs.splice(0, included.logs.length - 1);
  assert.equal(included.logs.length, 1, 'the fee\'s own Transfer event');
  chain.balances.set(seller.toLowerCase(), chain.held(seller) - BigInt(PRICE));
  chain.balances.set(buyer.address.toLowerCase(), chain.held(buyer.address) + BigInt(PRICE));

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'the fee\'s event is not the payment');
  assert.equal(await adapter.findSettlement(payment.id, payment.history.find((e) => e.to === 'submitting')!.at, { payer: buyer.address, maxValiditySeconds: VALIDITY }, included.hash), undefined);

  chain.now = intentOf(payment) + VALIDITY + MARGIN + 1;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.verifiedRef, undefined);
  // The loss is the fee, and it is within what was counted for this payment.
  const lost = chain.balance - chain.held(buyer.address);
  assert.ok(lost > 0n && lost <= FEE, `the wallet is down by ${lost}`);
  assert.deepEqual([shop.credentials, asked.length], [1, 1]);
});

test('the wallet pays the fee: a signer that signs the other form is found out before anything is sent', async () => {
  // It is asked for the form whose fee the wallet pays, and signs the one that waits for a fee payer.
  const other: TempoSigner = {
    address: buyer.address,
    signTempoTransfer: async (transfer) => buyer.sign({ hash: signingHash({ ...transfer, form: 'sponsored' }) }),
  };
  const { engine } = setup(undefined, { signer: other });
  const { payment } = await engine.pay(request({ resource: `${shop.origin}/self-paid`, amount: WITH_FEE }), policy());
  assert.equal(payment.state, 'failed');
  assert.match(payment.history.at(-1)!.note!, /not signed by the wallet/);
  assert.equal(shop.credentials, 0);
});

test('a signer that refuses, fails or signs as another wallet: declined, and nothing leaves this machine', async () => {
  const refusing: TempoSigner = {
    address: buyer.address,
    signTempoTransfer: async () => {
      throw new Error('signer refused: the rule does not allow this recipient');
    },
  };
  const garbled: TempoSigner = { address: buyer.address, signTempoTransfer: async () => '0x1234' };
  // It says it is the buyer's wallet and signs with another key.
  const impostor = signerFor(stranger, buyer.address);
  for (const [signer, reason] of [
    [refusing, /could not sign the transaction: signer refused: the rule does not allow this recipient/],
    [garbled, /could not sign|signature/],
    [impostor, /not signed by the wallet/],
  ] as Array<[TempoSigner, RegExp]>) {
    const { engine } = setup(undefined, { signer });
    const { payment } = await engine.pay(request(), policy());
    assert.equal(payment.state, 'failed');
    assert.match(payment.history.at(-1)!.note!, reason);
  }
  assert.equal(shop.credentials, 0);
});

test('never signs as a wallet other than the one the ledger recorded', async () => {
  const { adapter } = setup();
  let delivered = false;
  const submit: SubmitRequest = {
    ...request(),
    reference: 'pay_recorded_elsewhere',
    intentAt: new Date().toISOString(),
    context: { maxValiditySeconds: 60, payer: stranger.address },
    markDelivered: () => void (delivered = true),
  };
  const result = await adapter.submit(submit);
  assert.equal(result.outcome, 'declined');
  assert.match((result as { reason: string }).reason, /records .* as the payer/);
  assert.deepEqual([httpCalls, asked.length, delivered], [0, 0, false]);

  // And a request with no resource is declined as fast.
  const bare = await adapter.submit({ ...submit, resource: undefined, context: undefined });
  assert.equal(bare.outcome, 'declined');
});

test('a wallet that cannot cover the price is told so before anything is signed; a balance that cannot be read stops nothing', async () => {
  chain.balances.set(buyer.address.toLowerCase(), 9_999n);
  const { engine } = setup();
  const short = await engine.pay(request(), policy());
  assert.equal(short.payment.state, 'failed');
  assert.match(short.payment.history.at(-1)!.note!, /holds 0\.009999 OUSD on tempo-moderato, less than the price of 0\.01 OUSD\. Nothing was signed/);
  assert.equal(asked.length, 0);

  chain.balances.clear();
  chain.failing.add('eth_call');
  const paid = await engine.pay(request(), policy());
  assert.equal(paid.payment.state, 'submitted');
});

test('the engine\'s own time limit, hit while the seller holds the request: unknown, never failed', async () => {
  const { adapter, ledger } = setup();
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 300 });
  shop.mode = 'hang_after_broadcast';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  await engine.recover();
  assert.equal(payment.state, 'completed');
});

// ---- The adapter itself -----------------------------------------------------------------

test('an adapter exists only for a network on the MPP list, paying in that network\'s token', () => {
  const build = (over: Partial<MppOptions>) => new MppAdapter({ signer: signerFor(), chain: tempoChainReaderFor(MODERATO, chain.url), network: NETWORK, asset: OUSD, ...over });
  const adapter = build({});
  assert.equal(adapter.name, 'mpp');
  assert.equal(adapter.network, MODERATO);
  assert.deepEqual(adapter.capabilities, { idempotentSubmit: true, authoritativeStatus: false });
  assert.throws(() => build({ network: 'tempo:4217' }), UnknownMppNetwork);
  assert.throws(() => build({ network: 'eip155:84532' }), UnknownMppNetwork);
  assert.throws(() => build({ asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }), /is not the OUSD contract on tempo-moderato/);
  for (const maxValiditySeconds of [0, -1, 1.5, 241, Number.NaN]) assert.throws(() => build({ maxValiditySeconds }), /maxValiditySeconds/, String(maxValiditySeconds));
  for (const expiryMarginSeconds of [Number.NaN, -1, Number.POSITIVE_INFINITY]) assert.throws(() => build({ expiryMarginSeconds }), /expiryMarginSeconds/, String(expiryMarginSeconds));
  assert.equal(build({ maxValiditySeconds: 240 }).recoveryContext().maxValiditySeconds, 240);
});

test('a price is read without signing anything, and what cannot be paid says why', async () => {
  const { adapter } = setup();
  const priced = await adapter.quote(url);
  assert.deepEqual(priced, { status: 'priced', url, amount: PRICE, destination: seller, asset: OUSD, network: NETWORK, protocol: 'mpp', method: 'tempo', intent: 'charge' });
  assert.equal(asked.length, 0);
  assert.equal(shop.credentials, 0);

  const options = { network: NETWORK, asset: OUSD, ...PATIENT };
  const causes: Array<[string, string]> = [
    ['/other-chain', 'unsupported'],
    ['/card-only', 'unsupported'],
    ['/splits', 'unsupported'],
    ['/garbled', 'error'],
    ['/bearer', 'error'],
    ['/nowhere', 'not_payable'],
  ];
  for (const [path, cause] of causes) {
    const quote = await quoteMpp(`${shop.origin}${path}`, options);
    assert.equal(quote.status, 'unavailable', path);
    assert.equal(quote.status === 'unavailable' && quote.cause, cause, path);
  }
  const other = await quoteMpp(`${shop.origin}/other-chain`, options);
  assert.deepEqual(other.status === 'unavailable' && other.offered, [{ method: 'tempo', intent: 'charge', network: 'tempo:4217', asset: OUSD, amount: PRICE }]);
  for (const bad of ['ftp://example.com/x', 'not a url']) {
    const quote = await quoteMpp(bad, options);
    assert.equal(quote.status === 'unavailable' && quote.cause, 'error');
  }
  const silent = await quoteMpp('http://127.0.0.1:1/x', { ...options, httpTimeoutMs: 1000 });
  assert.equal(silent.status === 'unavailable' && silent.cause, 'error');
});
