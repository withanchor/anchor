/**
 * The balance check: before a payment is signed, the adapter asks what the
 * wallet holds, and a wallet that cannot cover the price is told so at once.
 *
 * What these tests hold it to:
 *
 *   - a wallet that is short is declined before anything is signed or sent,
 *     which is a certain "no money moved": the payment ends `failed`;
 *   - it only ever stops a payment on a balance that was read and is too
 *     low. A reader that cannot say, one that fails and one that is slow
 *     leave the payment exactly as it was before the question existed;
 *   - the real reader asks at the latest block, also where outcomes are
 *     read at the finalised one, and never from an endpoint of another chain.
 *
 * Real and faked as in x402.test.ts: the official seller middleware on
 * localhost, a fake facilitator and a fake chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy, type PaymentRequest } from '@withanchor/core';
import { chainReaderFor, fetchOnNewConnection, networkNamed, X402Adapter, type ChainReader, type TypedDataSigner, type X402Options } from '../src/index.ts';
import { FakeChain, FakeFacilitator, FakeRpc, NETWORK, PATIENT, startSeller, USDC, type Seller } from './fakes.ts';

const PRICE = 10_000n; // 0.01 USDC

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let url: string;
let signatures = 0;
let paidRequests = 0;

/** The buyer's key, counting how often it is used. */
const countingSigner: TypedDataSigner = {
  address: buyer.address,
  signTypedData: (args) => {
    signatures += 1;
    return buyer.signTypedData(args as never);
  },
};
/**
 * Counts the requests that carry a payment, and sends each as the adapter does when it is given no `fetch`: on a
 * connection of its own. The global `fetch` keeps connections and uses them again, and one the seller is closing
 * for being idle at that moment fails the request, which for the first, unpaid one is a payment declined.
 */
const countingFetch: typeof fetch = (input, init) => {
  if (new Headers(init?.headers).has('PAYMENT-SIGNATURE')) paidRequests += 1;
  return fetchOnNewConnection(input, init);
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  url = `${shop.origin}/report`;
});

after(() => shop.close());

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.verifyCalls = 0;
  chain.transfers = 0;
  chain.balance = 10n ** 30n;
  chain.balanceReads = 0;
  chain.balanceRead = 'ok';
  chain.now = Math.floor(Date.now() / 1000);
  signatures = 0;
  paidRequests = 0;
});

const policy = () =>
  signPolicy(
    {
      id: 'pol_balance',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

const request = (): PaymentRequest => ({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: seller, amount: PRICE.toString(), asset: 'USDC', resource: url });

function setup(options: Partial<X402Options> = {}) {
  const adapter = new X402Adapter({ signer: countingSigner, chain, network: NETWORK, asset: USDC, fetch: countingFetch, ...PATIENT, ...options });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'x402-balance-')), 'balance.ledger.jsonl'));
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
  return { engine, ledger };
}

test('a wallet that holds less than the price is declined before anything is signed or sent', async () => {
  chain.balance = PRICE - 1n;
  const { engine } = setup();
  const { payment, reason } = await engine.pay(request(), policy());

  assert.equal(payment.state, 'failed', 'nothing was signed, so it is certain that no money moved');
  assert.equal(payment.history.at(-1)!.source, 'reported');
  assert.match(reason!, new RegExp(`the wallet ${buyer.address} holds 0\\.009999 USDC on base-sepolia, less than the price of 0\\.01 USDC\\. Nothing was signed`));
  assert.equal(signatures, 0, 'the key was not used');
  assert.equal(paidRequests, 0, 'the seller was sent no payment');
  assert.equal(facilitator.verifyCalls, 0);
  assert.equal(chain.transfers, 0);

  // Final, and it stays so: there is nothing for recovery to ask about.
  await engine.recover();
  assert.equal(payment.state, 'failed');
});

test('an empty wallet is said to hold 0', async () => {
  chain.balance = 0n;
  const { engine } = setup();
  const { payment, reason } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'failed');
  assert.match(reason!, /holds 0 USDC on base-sepolia, less than the price of 0\.01 USDC/);
  assert.equal(signatures, 0);
});

test('a wallet that holds exactly the price pays', async () => {
  chain.balance = PRICE;
  const { engine } = setup();
  const { payment, reason } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted', reason);
  assert.equal(chain.balanceReads, 1, 'asked once, before signing');
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
});

test('a balance that cannot be read stops nothing: the payment goes on as before', async () => {
  chain.balanceRead = 'fails';
  const { engine } = setup();
  const { payment, reason } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted', reason);
  assert.equal(chain.balanceReads, 1);
  assert.equal(chain.transfers, 1);
});

test('a balance that does not come in time is not waited for', async () => {
  chain.balanceRead = 'hangs';
  const { engine } = setup({ balanceTimeoutMs: 50 });
  const started = Date.now();
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted', 'a slow endpoint is not a reason to call the outcome unknown, or to refuse');
  assert.ok(Date.now() - started < 5000, 'it gave up on the balance, not on the payment');
  assert.equal(chain.transfers, 1);
});

test('a reader that cannot say what a wallet holds is not asked', async () => {
  const without: ChainReader = {
    authorizationUsed: (...args) => chain.authorizationUsed(...args),
    latestBlockTime: () => chain.latestBlockTime(),
    findAuthorizationUse: (...args) => chain.findAuthorizationUse(...args),
    authorizationUseIn: (...args) => chain.authorizationUseIn(...args),
  };
  chain.balance = 0n; // would refuse, if it were asked
  const { engine } = setup({ chain: without });
  const { payment } = await engine.pay(request(), policy());
  assert.equal(payment.state, 'submitted');
  assert.equal(chain.balanceReads, 0);
});

test('a price the rule refused is refused by the rule, and the balance is never asked', async () => {
  chain.balance = 0n;
  const { engine } = setup();
  const { payment } = await engine.pay({ ...request(), amount: '60000' }, policy());
  assert.equal(payment.state, 'rejected');
  assert.equal(chain.balanceReads, 0, 'nothing is asked of the chain for a payment the rule turned down');
});

test('the real reader asks at the latest block, even where outcomes are read at the finalised one', async () => {
  const rpc = await new FakeRpc().start();
  rpc.chainId = 8453;
  try {
    const mainnet = networkNamed('base-mainnet');
    const wallet = buyer.address;
    rpc.balances.set(wallet.toLowerCase(), 4_790_000n);
    const reader = chainReaderFor(mainnet, rpc.url);
    assert.equal(await reader.balanceOf!(mainnet.token.address, wallet), 4_790_000n);
    assert.equal(await reader.balanceOf!(mainnet.token.address, seller), 0n, 'a wallet that holds nothing holds 0');
    const calls = rpc.requests.filter((asked) => asked.method === 'eth_call');
    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal(call.params[1], 'latest', 'what the wallet can pay with now, not a quarter of an hour ago');
  } finally {
    rpc.close();
  }
});

test('the real reader gives no balance from an endpoint of another chain', async () => {
  const rpc = await new FakeRpc().start(); // answers as Base Sepolia
  try {
    const mainnet = networkNamed('base-mainnet');
    rpc.balances.set(buyer.address.toLowerCase(), 1n);
    await assert.rejects(chainReaderFor(mainnet, rpc.url).balanceOf!(mainnet.token.address, buyer.address), /answers for chain 84532/);
    assert.equal(rpc.requests.filter((asked) => asked.method === 'eth_call').length, 0);
  } finally {
    rpc.close();
  }
});
