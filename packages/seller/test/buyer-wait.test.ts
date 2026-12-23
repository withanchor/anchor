/**
 * A known gap, written down as it is today: Anchor's buyer stops waiting for
 * a paid request before Anchor's seller is done with it.
 *
 * The buyer's adapter gives a paid request `DEFAULT_HTTP_TIMEOUT_MS` (30
 * seconds). The seller may call the API for up to `upstream.timeoutSeconds`,
 * then settle for up to `SETTLE_SECONDS`, then read the receipt for up to
 * `RECEIPT_SECONDS`, and the configuration is only held to the 60 seconds
 * the buyer's authorisation is valid. Nothing holds it to the 30 seconds the
 * buyer waits. A buyer that has gone is not noticed: the proxy settles, and
 * writes `delivered` for an answer nobody received.
 *
 * No invariant is broken. The buyer records `unknown`, sends nothing again,
 * and learns from the chain that it paid. But money moved and nothing was
 * delivered, and the seller's ledger says the opposite.
 *
 * These tests pass while the gap is open. They show it; they do not say it
 * is right. A fix changes the assertions marked "the gap", and which of
 * them depends on the fix: a buyer that waits as long as its authorisation
 * is valid changes the first test, and a seller that does not settle for a
 * buyer that has gone changes the second.
 *
 * Real here: the proxy, Anchor's x402 adapter, the engine, both ledgers,
 * HTTP, EIP-712 signing. Faked: the facilitator and the chain. No network is
 * touched. The times are scaled down: the buyer waits 400 ms where it waits
 * 30 seconds by default, and the API takes 1.2 seconds.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, paidNotDelivered, SaleLedger, signPolicy } from '@withanchor/core';
import { DEFAULT_HTTP_TIMEOUT_MS, DEFAULT_MAX_VALIDITY_SECONDS, X402Adapter } from '@withanchor/x402';
import {
  BUYER_VALIDITY_SECONDS,
  DEFAULT_UPSTREAM_LIMITS,
  MARGIN_SECONDS,
  parseSellerConfig,
  RECEIPT_SECONDS,
  SETTLE_SECONDS,
  startSeller,
  type RunningSeller,
  type SellerConfig,
} from '../src/index.ts';
import { FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, until, USDC, type Api, type Facilitator } from './world.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const wallet = privateKeyToAccount(generatePrivateKey());
const developer = generateKeyPairSync('ed25519');
const PRICE = '10000'; // 0.01 USDC

/** The buyer's wait and the API's time, scaled down. In production: 30 seconds, and an API within its limit. */
const BUYER_WAITS_MS = 400;
const API_TAKES_MS = 1200;

const file = (timeoutSeconds?: number) => ({
  version: 1,
  upstream: { url: 'http://127.0.0.1:1', ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) },
  listen: { port: 0 },
  payTo: PAY_TO,
  facilitator: { use: 'payai' },
  routes: [{ method: 'GET', path: '/v1/slow', price: '0.01' }],
  refunds: { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:payments@example.com', windowDays: 7 },
});

test('the gap, in the limits: a configuration the seller accepts can take longer than the buyer waits', () => {
  const buyerWaits = DEFAULT_HTTP_TIMEOUT_MS / 1000;
  assert.equal(buyerWaits, 30);
  assert.equal(BUYER_VALIDITY_SECONDS, DEFAULT_MAX_VALIDITY_SECONDS, 'the seller is held to the validity the buyer signs for');

  // The most the file may give the API: whatever fits the authorisation's validity.
  const longest = BUYER_VALIDITY_SECONDS - SETTLE_SECONDS - RECEIPT_SECONDS - MARGIN_SECONDS - 1;
  assert.equal(longest, 24);
  assert.equal(parseSellerConfig(JSON.stringify(file(longest)), {}).upstream.timeoutSeconds, longest);
  assert.throws(() => parseSellerConfig(JSON.stringify(file(longest + 1)), {}), /no buyer that signs for 60 seconds could pay/);

  // The gap: the answer may be sent this long after the paid request arrived, and that is past the buyer's wait.
  // The facilitator's /verify (up to SETTLE_SECONDS more) comes before the API and is in neither sum.
  const settleAskedBy = (upstream: number) => upstream;
  const answerSentBy = (upstream: number) => upstream + SETTLE_SECONDS + RECEIPT_SECONDS;
  assert.ok(settleAskedBy(longest) < buyerWaits, 'settle can be asked while the buyer still waits');
  assert.equal(answerSentBy(longest), 54);
  assert.ok(answerSentBy(longest) > buyerWaits, 'the gap: at the longest limit, the answer can be sent after the buyer has gone');
  // Not only at the longest: the default leaves the same gap.
  assert.equal(answerSentBy(DEFAULT_UPSTREAM_LIMITS.timeoutSeconds), 45);
  assert.ok(answerSentBy(DEFAULT_UPSTREAM_LIMITS.timeoutSeconds) > buyerWaits, 'the gap: with the default limit too');
  // The longest limit under which the seller's own limits fit the buyer's wait leaves the API no time at all.
  assert.ok(buyerWaits - SETTLE_SECONDS - RECEIPT_SECONDS <= 0);
});

let api: Api;
let facilitator: Facilitator;
let seller: RunningSeller;
let config: SellerConfig;
let salesFile: string;

before(async () => {
  api = await startApi();
  facilitator = await startFacilitator();
  // The default limit for the API, 15 seconds: the API below answers well within it.
  config = parseSellerConfig(JSON.stringify({ ...file(), upstream: { url: api.url } }), {});
  salesFile = freshLedger();
  seller = await startSeller(config, {
    env: {},
    ledger: salesFile,
    facilitatorUrl: facilitator.url,
    chain: facilitator.chain,
    finalised: new FinalisedChain(facilitator.chain),
    confirmEveryMs: 0,
    log: () => {},
  });
});

after(async () => {
  await seller.close();
  api.close();
  facilitator.close();
});

const sales = () => SaleLedger.read(salesFile, { network: { id: NETWORK.id, realFunds: false }, payTo: PAY_TO });

test('the gap, end to end: the buyer stops waiting, the seller settles and records a delivery, and the buyer has paid for nothing', async () => {
  api.answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ posts: ['what was paid for'] }), delayMs: API_TAKES_MS });

  const received: string[] = [];
  const adapter = new X402Adapter({
    signer: wallet,
    chain: facilitator.chain,
    network: NETWORK.id,
    asset: USDC,
    httpTimeoutMs: BUYER_WAITS_MS,
    onDelivered: async (_reference, response) => void received.push(await response.text()),
  });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'buyer-wait-')), 'buyer.ledger.jsonl'));
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  const rule = signPolicy(
    { id: 'pol_buyer_wait', version: 1, agentId: 'agent_1', asset: 'USDC', maxPerPayment: PRICE, maxTotal: PRICE, allowedDestinations: [PAY_TO], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' },
    developer.privateKey,
  );

  const started = Date.now();
  const { payment } = await engine.pay({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: PAY_TO, amount: PRICE, asset: 'USDC', resource: `${seller.url}/v1/slow` }, rule);
  const waited = Date.now() - started;

  // The buyer: it gave up, and says it does not know. That is the rule, and it holds.
  assert.equal(payment.state, 'unknown');
  assert.equal(payment.submissions, 1);
  assert.ok(waited < API_TAKES_MS, `the buyer had gone (${waited} ms) before the API answered (${API_TAKES_MS} ms)`);
  assert.equal(facilitator.chain.transfers, 0, 'nothing had moved when the buyer gave up');
  assert.equal(facilitator.count('/settle'), 0, 'settle had not been asked when the buyer gave up');

  // The seller: it goes on. The gap: it settles for a buyer that is no longer there.
  await until(() => sales().some((sale) => sale.delivered));
  const [sale] = sales();
  assert.equal(sales().length, 1);
  assert.equal(api.requests.length, 1, 'the API was called once');
  assert.equal(facilitator.count('/settle'), 1, 'the gap: settle was asked after the buyer had gone');
  assert.equal(facilitator.chain.transfers, 1, 'the gap: the money moved');
  // The gap: the seller's ledger says the answer was delivered, whole. Nobody received it.
  assert.equal(sale!.state, 'claimed');
  assert.equal(sale!.delivered, true);
  assert.equal(sale!.delivery?.complete, true);
  assert.ok(!sale!.facts.includes('delivery_failed'), 'the seller does not list the sale for redelivery or refund');
  assert.deepEqual(received, [], 'the buyer received nothing');

  // The buyer again: recovery asks the chain, sends nothing, and finds it paid.
  const asked = api.requests.length;
  await engine.recover();
  const after = ledger.get(payment.id)!;
  assert.equal(after.state, 'completed');
  assert.equal(after.submissions, 1, 'I3: it was sent once');
  assert.equal(api.requests.length, asked, 'recovery sent the seller nothing');
  assert.equal(after.delivered, false);
  assert.ok(paidNotDelivered(after), 'the gap: paid, and nothing delivered');
  ledger.close();
});
