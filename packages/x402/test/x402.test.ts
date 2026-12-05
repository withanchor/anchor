/**
 * The x402 adapter, driven through the engine, against the OFFICIAL seller
 * middleware (@x402/express) running on localhost.
 *
 * Real in these tests: the adapter, the engine, the ledger, the HTTP exchange,
 * the official seller SDK's parsing and header handling, EIP-712 signing and
 * signature verification.
 *
 * Faked: the facilitator and the chain. No network is touched. These tests say
 * nothing about how x402.org or Base Sepolia actually behave.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware } from '@x402/express';
import express from 'express';
import { verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AUTHORIZATION_TYPES, nonceFor, X402Adapter, type ChainReader, type X402Options } from '../src/index.ts';
import { Engine, Ledger, paidNotDelivered, signPolicy, type Payment, type PaymentRequest } from '@withanchor/core';

const NETWORK = 'eip155:84532';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PRICE = '10000'; // 0.01 USDC

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

type Auth = { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };

/** Stands in for the token contract: one use per nonce, nothing after expiry. */
class FakeChain implements ChainReader {
  now = Math.floor(Date.now() / 1000);
  readonly used = new Set<string>();
  /** nonce key -> the transaction that used it, and the chain time it landed. */
  readonly settlements = new Map<string, { hash: string; at: number }>();
  transfers = 0;
  logLookups = 0;
  logLookupFails = false;
  private key = (authorizer: string, nonce: string) => `${authorizer.toLowerCase()}:${nonce.toLowerCase()}`;

  execute(auth: Auth): string {
    if (this.used.has(this.key(auth.from, auth.nonce))) throw new Error('authorization is used');
    if (this.now >= Number(auth.validBefore)) throw new Error('authorization is expired');
    this.used.add(this.key(auth.from, auth.nonce));
    this.transfers += 1;
    const hash = `0x${this.transfers.toString(16).padStart(64, 'c')}`;
    this.settlements.set(this.key(auth.from, auth.nonce), { hash, at: this.now });
    return hash;
  }
  async findAuthorizationUse(_token: string, authorizer: string, nonce: string, fromTime: number, toTime: number) {
    this.logLookups += 1;
    if (this.logLookupFails) throw new Error('rpc: eth_getLogs unavailable');
    const found = this.settlements.get(this.key(authorizer, nonce));
    return found && found.at >= fromTime && found.at <= toTime ? (found.hash as `0x${string}`) : undefined;
  }
  async authorizationUsed(_token: string, authorizer: string, nonce: string) {
    return this.used.has(this.key(authorizer, nonce));
  }
  async latestBlockTime() {
    return this.now;
  }
}

type Mode = 'ok' | 'hang_after_execute' | 'hang_before_execute' | 'pending' | 'refuse' | 'settle_fails';

/** Stands in for x402.org. Checks the signature for real; settles on the fake chain. */
class FakeFacilitator {
  mode: Mode = 'ok';
  verifyCalls = 0;
  settleCalls = 0;
  lastPayload?: { payload: { signature: string; authorization: Auth } };
  private readonly chain: FakeChain;
  constructor(chain: FakeChain) {
    this.chain = chain;
  }

  async getSupported() {
    return { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: {} };
  }
  /** What `refuse` mode tells the seller. The real facilitator refused an empty wallet at this step. */
  refuseReason = 'insufficient_funds';

  async verify(payload: any, requirements: any) {
    this.verifyCalls += 1;
    this.lastPayload = payload;
    if (this.mode === 'refuse') return { isValid: false, invalidReason: this.refuseReason, payer: payload.payload.authorization.from };
    const { signature, authorization } = payload.payload;
    const isValid = await verifyTypedData({
      address: authorization.from,
      domain: { name: requirements.extra.name, version: requirements.extra.version, chainId: 84532, verifyingContract: requirements.asset },
      types: AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: {
        from: authorization.from,
        to: authorization.to,
        value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter),
        validBefore: BigInt(authorization.validBefore),
        nonce: authorization.nonce,
      },
      signature,
    });
    const matches = authorization.to.toLowerCase() === requirements.payTo.toLowerCase() && authorization.value === requirements.amount;
    return isValid && matches ? { isValid: true, payer: authorization.from } : { isValid: false, invalidReason: 'invalid_signature' };
  }
  async settle(payload: any) {
    this.settleCalls += 1;
    this.lastPayload = payload;
    const auth: Auth = payload.payload.authorization;
    if (this.mode === 'hang_before_execute') return new Promise<never>(() => {});
    if (this.mode === 'settle_fails') {
      return { success: false, errorReason: 'insufficient_funds', errorMessage: 'transfer amount exceeds balance', transaction: '', network: NETWORK, payer: auth.from };
    }
    const transaction = this.chain.execute(auth);
    if (this.mode === 'hang_after_execute') return new Promise<never>(() => {});
    if (this.mode === 'pending') {
      return { success: false, errorReason: 'settlement_pending', transaction, network: NETWORK, payer: auth.from };
    }
    return { success: true, transaction, network: NETWORK, payer: auth.from };
  }
}

let chain: FakeChain;
let facilitator: FakeFacilitator;
let server: Server;
let url: string;
let httpCalls = 0;
const countingFetch: typeof fetch = (...args) => {
  httpCalls += 1;
  return fetch(...args);
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  const resourceServer = new x402ResourceServer(facilitator as any).register(NETWORK, new ExactEvmScheme());
  const app = express();
  app.use(
    paymentMiddleware(
      { 'GET /report': { accepts: [{ scheme: 'exact', price: '$0.01', network: NETWORK, payTo: seller }], description: 'A paid report' } },
      resourceServer,
    ),
  );
  app.get('/report', (_req, res) => res.json({ report: 'the answer is 42' }));
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/report`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.refuseReason = 'insufficient_funds';
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.logLookups = 0;
  chain.logLookupFails = false;
  chain.now = Math.floor(Date.now() / 1000);
  httpCalls = 0;
});

const policy = () =>
  signPolicy(
    {
      id: 'pol_x402',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [seller, '0x000000000000000000000000000000000000dEaD'],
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
  asset: 'USDC',
  resource: url,
  ...over,
});

/** Chain time, in seconds, at which the ledger recorded the intent to pay. */
const intentOf = (payment: Payment) => Math.floor(Date.parse(payment.history.find((e) => e.to === 'submitting')!.at) / 1000);
const MARGIN = 30; // the adapter's default expiry margin

function setup(path = join(mkdtempSync(join(tmpdir(), 'x402-')), 'x402.ledger.jsonl'), adapterOptions: Partial<X402Options> = {}) {
  const delivered: string[] = [];
  const adapter = new X402Adapter({
    signer: buyer,
    chain,
    network: NETWORK,
    asset: USDC,
    fetch: countingFetch,
    httpTimeoutMs: 250,
    onDelivered: async (_ref, response) => void delivered.push(await response.text()),
    ...adapterOptions,
  });
  const ledger = new Ledger(path);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 1000 });
  return { adapter, ledger, engine, delivered, path };
}

test('the official seller SDK accepts the payment; the chain then confirms it', async () => {
  const { engine, delivered } = setup();
  const { payment } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'submitted', 'the seller reported a transaction; that is not yet proof');
  assert.equal(payment.history.at(-1)!.source, 'reported');
  assert.match(payment.providerRef!, /^0x/);
  assert.match(delivered[0], /42/);
  assert.equal(payment.delivered, true);
  assert.equal(payment.history.find((e) => e.kind === 'delivery')!.source, 'reported');
  assert.equal(facilitator.verifyCalls, 1);
  assert.equal(chain.transfers, 1);

  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(chain.transfers, 1);
});

test('after recovery completes a payment, the transaction hash is read from the chain and stored as verified', async () => {
  const { engine, ledger } = setup();
  facilitator.mode = 'hang_after_execute'; // the buyer is never told a transaction hash
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(payment.verifiedRef, undefined);

  const callsBefore = httpCalls;
  await engine.recover();
  const onChain = [...chain.settlements.values()].at(-1)!.hash;
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, onChain);
  const last = payment.history.at(-1)!;
  assert.deepEqual([last.kind, last.source, last.from, last.to, last.providerRef], ['reference', 'verified', 'completed', 'completed', onChain]);
  assert.equal(httpCalls, callsBefore, 'the lookup reads the chain; it must not contact the seller');
  assert.equal(chain.transfers, 1);

  // It survives a restart and is not looked up again.
  const lookups = chain.logLookups;
  ledger.close();
  const again = setup(ledger.path);
  await again.engine.recover();
  assert.equal(again.ledger.get(payment.id)!.verifiedRef, onChain);
  assert.equal(chain.logLookups, lookups);
});

test('a failed transaction-hash lookup does not hold up completion, and is retried after a restart', async () => {
  const { engine, ledger } = setup();
  const { payment } = await engine.pay(request(), policy());
  chain.logLookupFails = true;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.verifiedRef, undefined);

  chain.logLookupFails = false;
  await engine.recover();
  assert.equal(payment.verifiedRef, undefined, 'one attempt per process');

  ledger.close();
  const restarted = setup(ledger.path);
  await restarted.engine.recover();
  const recovered = restarted.ledger.get(payment.id)!;
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.verifiedRef, [...chain.settlements.values()].at(-1)!.hash);
});

test('paid, not delivered: the payment settles but the paid response never reaches the buyer', async () => {
  const { engine, delivered } = setup();
  facilitator.mode = 'hang_after_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.delivered, false);

  const callsBefore = httpCalls;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.delivered, false);
  assert.equal(paidNotDelivered(payment), true);
  assert.deepEqual(delivered, []);
  assert.equal(httpCalls, callsBefore, 'no redelivery: recovery does not go back to the seller for the goods');
});

test('a delivery handler that fails means not delivered; it does not cost the settlement reference', async () => {
  const { engine } = setup(undefined, {
    onDelivered: () => {
      throw new Error('could not store the report');
    },
  });
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted', 'the transaction hash from the seller was kept');
  assert.match(payment.providerRef!, /^0x/);
  assert.equal(payment.delivered, false);

  await engine.recover();
  assert.equal(paidNotDelivered(payment), true);
  assert.equal(chain.transfers, 1);
});

test('duplicate request with the same key: no second payment', async () => {
  const { engine } = setup();
  const req = request();
  await engine.pay(req, policy());
  const again = await engine.pay(req, policy());
  assert.equal(again.replayed, true);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
});

test('facilitator times out AFTER broadcasting: unknown, then completed from the chain, paid once', async () => {
  const { engine } = setup();
  facilitator.mode = 'hang_after_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');

  const callsBefore = httpCalls;
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(httpCalls, callsBefore, 'recovery must not contact the seller');
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
});

test('facilitator times out BEFORE broadcasting: stays unknown until expiry, then failed', async () => {
  const { engine } = setup();
  facilitator.mode = 'hang_before_execute';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'a timeout with no transaction is not a failure while it could still settle');

  chain.now = intentOf(payment) + 60 + MARGIN; // the last moment it is still an open question, in chain time
  await engine.recover();
  assert.equal(payment.state, 'unknown');

  chain.now += 1; // past the default 60-second validity plus the margin
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(chain.transfers, 0);
});

test("the seller's refusal reason is recorded as a reported note, and does not decide the outcome", async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  const { payment, reason } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'unknown', 'a refusal after sending is not proof that nothing moved');
  const told = payment.history.at(-1)!;
  assert.equal(told.source, 'reported');
  assert.match(told.note!, /HTTP 402 without a settlement transaction; seller's reason: insufficient_funds/);
  assert.match(reason!, /insufficient_funds/);

  await engine.recover();
  assert.equal(payment.state, 'unknown', 'the reason must not be used to declare failure');

  chain.now = intentOf(payment) + 60 + MARGIN + 1;
  await engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(payment.history.at(-1)!.note, 'authorisation expired without being used');
  assert.equal(chain.transfers, 0);
});

test('a seller that claims a refusal while the payment in fact settles is not believed', async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  const { payment } = await engine.pay(request(), policy());
  assert.match(payment.history.at(-1)!.note!, /insufficient_funds/);

  // The signed authorisation reached the seller. Suppose it is broadcast anyway.
  chain.execute(facilitator.lastPayload!.payload.authorization);
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('a failed settlement reports its reason too, and stays unknown until the chain decides', async () => {
  const { engine } = setup();
  facilitator.mode = 'settle_fails';
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.match(payment.history.at(-1)!.note!, /seller's reason: insufficient_funds \(transfer amount exceeds balance\)/);
  await engine.recover();
  assert.equal(payment.state, 'unknown');
});

test("the seller's reason is untrusted text: it is kept printable, on one line and short", async () => {
  const { engine } = setup();
  facilitator.mode = 'refuse';
  facilitator.refuseReason = 'line one\nline two\u0000' + 'x'.repeat(500);
  const { payment } = await engine.pay(request(), policy());
  const note = payment.history.at(-1)!.note!;
  assert.match(note, /seller's reason: line one\?line two\?x+$/);
  assert.ok(!/[^\x20-\x7E]/.test(note));
  assert.ok(note.length < 300);
});

test('the authorisation is signed for the configured validity, 60 seconds unless told otherwise', async () => {
  const signedFor = async (adapterOptions: Partial<X402Options>) => {
    const { engine } = setup(undefined, adapterOptions);
    const { payment } = await engine.pay(request(), policy());
    const { validAfter, validBefore } = facilitator.lastPayload!.payload.authorization;
    assert.equal(Number(validAfter), intentOf(payment) - 600);
    return { seconds: Number(validBefore) - intentOf(payment), recorded: payment.providerContext };
  };
  assert.deepEqual(await signedFor({}), { seconds: 60, recorded: { maxValiditySeconds: 60, payer: buyer.address } });
  assert.deepEqual(await signedFor({ maxValiditySeconds: 120 }), { seconds: 120, recorded: { maxValiditySeconds: 120, payer: buyer.address } });
  // The seller's own limit (300 seconds in the official SDK) still caps it.
  assert.deepEqual(await signedFor({ maxValiditySeconds: 900 }), { seconds: 300, recorded: { maxValiditySeconds: 900, payer: buyer.address } });
  assert.throws(() => setup(undefined, { maxValiditySeconds: 0 }), /maxValiditySeconds/);
  assert.throws(() => setup(undefined, { maxValiditySeconds: 1.5 }), /maxValiditySeconds/);
});

test('recovery judges a payment by the validity recorded with its intent, not by the current setting', async () => {
  const first = setup(undefined, { maxValiditySeconds: 300 });
  facilitator.mode = 'hang_before_execute';
  const { payment } = await first.engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  first.ledger.close();

  // Restart with a much shorter setting while that payment is still open.
  const second = setup(first.path, { maxValiditySeconds: 60 });
  const reloaded = second.ledger.get(payment.id)!;
  assert.deepEqual(reloaded.providerContext, { maxValiditySeconds: 300, payer: buyer.address });

  chain.now = intentOf(reloaded) + 60 + MARGIN + 1; // the new setting would call this expired
  await second.engine.recover();
  assert.equal(reloaded.state, 'unknown', 'it was signed for 300 seconds and can still settle');

  chain.execute(facilitator.lastPayload!.payload.authorization); // and it does settle, late
  chain.now = intentOf(reloaded) + 300 + MARGIN + 1;
  await second.engine.recover();
  assert.equal(reloaded.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('a payment recorded before the validity was stored is given the old 300 seconds', async () => {
  const first = setup();
  const id = randomUUID();
  first.ledger.create(id, request());
  first.ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_x402', policyVersion: 1 });
  first.ledger.transition(id, 'submitting', 'reported', { provider: 'x402' }); // as older versions wrote it
  first.ledger.close();

  const second = setup(first.path); // today's default is 60
  const payment = second.ledger.get(id)!;
  assert.equal(payment.providerContext, undefined);

  chain.now = intentOf(payment) + 300 + MARGIN;
  await second.engine.recover();
  assert.equal(payment.state, 'unknown');

  chain.now += 1;
  await second.engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(httpCalls, 0);
});

test('recovery started with a different key still asks the chain about the wallet that paid', async () => {
  const first = setup();
  facilitator.mode = 'hang_after_execute'; // settled, and the buyer never heard
  const { payment } = await first.engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  assert.equal(chain.transfers, 1);
  first.ledger.close();

  // Restart holding another wallet's key, long after the authorisation expired.
  const other = privateKeyToAccount(generatePrivateKey());
  const second = setup(first.path, { signer: other });
  const reloaded = second.ledger.get(payment.id)!;
  chain.now = intentOf(reloaded) + 60 + MARGIN + 1;
  const callsBefore = httpCalls;
  await second.engine.recover();
  assert.equal(reloaded.state, 'completed', 'the other wallet never used this nonce; the recorded payer did');
  assert.equal(reloaded.verifiedRef, chain.settlements.get(`${buyer.address.toLowerCase()}:${nonceFor(payment.id)}`)!.hash);
  assert.equal(httpCalls, callsBefore);
  assert.equal(chain.transfers, 1);
});

test('recovery with a different key still fails a payment its recorded payer never made', async () => {
  const first = setup();
  facilitator.mode = 'hang_before_execute';
  const { payment } = await first.engine.pay(request(), policy());
  assert.equal(payment.state, 'unknown');
  first.ledger.close();

  const second = setup(first.path, { signer: privateKeyToAccount(generatePrivateKey()) });
  const reloaded = second.ledger.get(payment.id)!;
  chain.now = intentOf(reloaded) + 60 + MARGIN;
  await second.engine.recover();
  assert.equal(reloaded.state, 'unknown');
  chain.now += 1;
  await second.engine.recover();
  assert.equal(reloaded.state, 'failed');
  assert.equal(chain.transfers, 0);
});

test('the adapter will not sign as a wallet other than the one the ledger recorded', async () => {
  const { adapter } = setup();
  const recorded = privateKeyToAccount(generatePrivateKey()).address;
  const result = await adapter.submit({
    ...request(),
    reference: randomUUID(),
    intentAt: new Date().toISOString(),
    context: { maxValiditySeconds: 60, payer: recorded },
    markDelivered: () => assert.fail('nothing was delivered'),
  });
  assert.equal(result.outcome, 'declined');
  assert.match((result as { reason: string }).reason, /records .* as the payer/);
  assert.equal(httpCalls, 0, 'declined before the seller was even asked its price');
  assert.equal(facilitator.verifyCalls, 0);
});

test('a late settlement just before expiry is still found', async () => {
  const { engine } = setup();
  facilitator.mode = 'hang_before_execute';
  const { payment } = await engine.pay(request(), policy());
  chain.execute(facilitator.lastPayload!.payload.authorization); // the facilitator settles late
  chain.now += 1000;
  await engine.recover();
  assert.equal(payment.state, 'completed');
});

test('settlement_pending with a transaction hash is not treated as failure', async () => {
  const { engine } = setup();
  facilitator.mode = 'pending';
  const { payment } = await engine.pay(request(), policy());
  assert.notEqual(payment.state, 'failed');
  assert.notEqual(payment.state, 'completed');
  await engine.recover();
  assert.equal(payment.state, 'completed');
  assert.equal(chain.transfers, 1);
});

test('the same signed payment replayed to the chain cannot move money twice', async () => {
  const { engine } = setup();
  await engine.pay(request(), policy());
  assert.throws(() => chain.execute(facilitator.lastPayload!.payload.authorization), /used/);
  assert.equal(chain.transfers, 1);
});

test('one reference always yields one nonce', () => {
  const reference = randomUUID();
  assert.equal(nonceFor(reference), nonceFor(reference));
  assert.notEqual(nonceFor(reference), nonceFor(randomUUID()));
  assert.match(nonceFor(reference), /^0x[0-9a-f]{64}$/);
});

test('seller asks for a different recipient than the policy authorised: nothing is signed', async () => {
  const { engine } = setup();
  const { payment, reason } = await engine.pay(request({ destination: '0x000000000000000000000000000000000000dEaD' }), policy());
  assert.equal(payment.state, 'failed');
  assert.match(reason!, /authorised/);
  assert.equal(facilitator.verifyCalls, 0);
  assert.equal(chain.transfers, 0);
});

test('seller asks for a different amount than the policy authorised: nothing is signed', async () => {
  const { engine } = setup();
  const { payment } = await engine.pay(request({ amount: '9999' }), policy());
  assert.equal(payment.state, 'failed');
  assert.equal(facilitator.verifyCalls, 0);
});

test('seller unreachable before anything is signed: failed, not unknown', async () => {
  const { engine } = setup();
  const { payment } = await engine.pay(request({ resource: 'http://127.0.0.1:1/report' }), policy());
  assert.equal(payment.state, 'failed');
});

test('crash switch (test only): intent on disk, nothing signed or sent; recovery waits out the expiry, then failed', async () => {
  const first = setup();
  class Crash extends Error {}
  const engine = new Engine({
    ledger: first.ledger,
    provider: first.adapter,
    developerPublicKey: developer.publicKey,
    testCrashAfterIntent: () => {
      throw new Crash();
    },
  });
  const req = request();
  await assert.rejects(engine.pay(req, policy()), Crash);
  assert.equal(httpCalls, 0, 'the process died before it even asked the seller its price');
  assert.equal(facilitator.verifyCalls, 0);
  first.ledger.close();

  const second = setup(first.path);
  const payment = second.ledger.findByKey(req.idempotencyKey)!;
  assert.equal(payment.state, 'submitting');
  assert.deepEqual(payment.providerContext, { maxValiditySeconds: 60, payer: buyer.address });

  // The restarted process cannot know that nothing was sent. It asks the chain and waits.
  await second.engine.recover();
  assert.equal(payment.state, 'unknown');
  chain.now = intentOf(payment) + 60 + MARGIN + 1;
  await second.engine.recover();
  assert.equal(payment.state, 'failed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  assert.equal(httpCalls, 0);
  assert.equal(chain.transfers, 0);
});

test('restart mid-payment: recovered from the ledger and the chain, with no HTTP call', async () => {
  const first = setup();
  const id = randomUUID();
  first.ledger.create(id, request());
  first.ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_x402', policyVersion: 1 });
  first.ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  first.ledger.close(); // the process dies with the request in flight
  chain.used.add(`${buyer.address.toLowerCase()}:${nonceFor(id)}`); // ...and the payment did settle

  const second = setup(first.path);
  await second.engine.recover();
  assert.equal(second.ledger.get(id)!.state, 'completed');
  assert.equal(httpCalls, 0);
});
