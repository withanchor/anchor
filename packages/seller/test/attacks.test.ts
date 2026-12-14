/**
 * The attacks in the facilitator study (docs/plan4/evidence.md item 3,
 * docs/seller.md section 6), against the proxy.
 *
 * The facilitator here is lenient: it answers "valid" to anything and
 * settles whatever it is asked to, as 14 of the 15 in the study accepted
 * something they should not have. So each refusal below is the proxy's own,
 * made before any facilitator is asked: a forged, underpriced, expired or
 * misdirected payment never reaches the API, and the facilitator never sees
 * it.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseSellerConfig, startSeller, type RunningSeller } from '../src/index.ts';
import { buyer, FinalisedChain, freshLedger, startApi, startFacilitator, NETWORK, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

const SELLER = privateKeyToAccount(generatePrivateKey()).address;
const ELSEWHERE = privateKeyToAccount(generatePrivateKey()).address;

let api: Api;
let facilitator: Facilitator;
let seller: RunningSeller;
const payer = buyer();

before(async () => {
  api = await startApi();
  facilitator = await startFacilitator();
  const config = parseSellerConfig(
    JSON.stringify({
      version: 1,
      upstream: { url: api.url },
      listen: { port: 0 },
      payTo: SELLER,
      routes: [
        { method: 'GET', path: '/cheap', price: '0.01' },
        { method: 'GET', path: '/dear', price: '0.05' },
      ],
      refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
    }),
    {},
  );
  seller = await startSeller(config, { env: {}, ledger: freshLedger(), facilitatorUrl: facilitator.url, chain: facilitator.chain, finalised: new FinalisedChain(facilitator.chain), confirmEveryMs: 0, log: () => {} });
});

after(async () => {
  await seller.close();
  api.close();
  facilitator.close();
});

beforeEach(() => {
  facilitator.lenient = true;
});

async function requirementsFor(path: string): Promise<Requirements> {
  const response = await fetch(seller.url + path);
  assert.equal(response.status, 402);
  return decodePaymentRequiredHeader(response.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
}

/** Send one payment and expect the proxy to refuse it before anyone else sees it. */
async function refusedBeforeTheFacilitator(path: string, header: string, reason: RegExp) {
  const apiBefore = api.requests.length;
  const facilitatorBefore = facilitator.requests.filter((r) => r.path !== '/supported').length;
  const response = await fetch(seller.url + path, { headers: { 'payment-signature': header } });
  const body = await response.json();
  assert.equal(response.status, 402, 'payment required, again');
  assert.match(String(body.error), reason);
  const required = decodePaymentRequiredHeader(response.headers.get('payment-required')!);
  assert.match(String(required.error), reason, 'the reason is in the 402 answer the official client reads');
  assert.equal(api.requests.length, apiBefore, 'the API was never called');
  assert.equal(facilitator.requests.filter((r) => r.path !== '/supported').length, facilitatorBefore, 'no facilitator was asked to verify or settle');
}

test('forged: a signature that is not the payer\'s never reaches the API', async () => {
  const requirements = await requirementsFor('/cheap');
  const forger = privateKeyToAccount(generatePrivateKey());
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { signer: forger }), /signature/);
  // Signed honestly, then changed: the signature no longer covers what is sent.
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { afterSigning: { validBefore: String(Math.floor(Date.now() / 1000) + 59) } }), /signature/);
  // Signed over another token's domain, or another chain's.
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { domain: { name: 'USD Coin' } }), /signature/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { domain: { chainId: 8453 } }), /signature/);
});

test('forged: a contract-wallet signature (ERC-6492 wrapped, or any length but 65 bytes) is refused', async () => {
  const requirements = await requirementsFor('/cheap');
  const erc6492 = `0x${'ab'.repeat(200)}${'6492'.repeat(16)}`;
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { signature: erc6492 }), /65 bytes|contract/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { signature: `0x${'ab'.repeat(64)}` }), /65 bytes/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { signature: 'not hex' }), /65 bytes|signature/);
});

test('underpriced: less than the price, however it is dressed up, never reaches the API', async () => {
  const requirements = await requirementsFor('/cheap');
  const less = String(BigInt(requirements.amount) - 1n);
  // The authorisation and the requirements it claims both say less.
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { value: less }, accepted: { amount: less } }), /amount|price/);
  // The requirements are untouched; the authorisation says less.
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { value: less } }), /amount|price/);
  // More is refused too: exact means exact.
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { value: String(BigInt(requirements.amount) + 1n) } }), /amount|price/);
});

test('underpriced: a payment made out for the cheaper route does not buy the dearer one', async () => {
  const cheap = await requirementsFor('/cheap');
  await refusedBeforeTheFacilitator('/dear', await payer.pay(cheap), /amount|price/);
});

test('expired: past its validBefore, not yet valid, or with too little time left to settle, it never reaches the API', async () => {
  const requirements = await requirementsFor('/cheap');
  const now = Math.floor(Date.now() / 1000);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { validBefore: String(now - 1) } }), /expire|valid/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { validBefore: String(now + 10) } }), /expire|valid|time/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { validAfter: String(now + 30) } }), /not.*valid yet|validAfter/);
});

test('misdirected: paid to another address, in the authorisation or in the requirements it claims, never reaches the API', async () => {
  const requirements = await requirementsFor('/cheap');
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { to: ELSEWHERE }, accepted: { payTo: ELSEWHERE } }), /pay|address|recipient/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { auth: { to: ELSEWHERE } }), /pay|address|recipient/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { accepted: { payTo: ELSEWHERE } }), /pay|address|recipient/);
});

test('another network, another token, another scheme or version 1 is refused', async () => {
  const requirements = await requirementsFor('/cheap');
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { accepted: { network: 'eip155:8453' } }), /network/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { accepted: { asset: '0x000000000000000000000000000000000000dEaD' } }), /asset|token/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { accepted: { scheme: 'upto' } }), /scheme/);
  await refusedBeforeTheFacilitator('/cheap', await payer.pay(requirements, { x402Version: 1 }), /version/);
  assert.equal(requirements.network, NETWORK.id);
  assert.equal(requirements.asset, USDC);
});

test('a payment header that is not a payment is refused, and is not an error', async () => {
  await refusedBeforeTheFacilitator('/cheap', 'not base64 json', /payment/);
  await refusedBeforeTheFacilitator('/cheap', Buffer.from('{"x402Version":2}').toString('base64'), /payment/);
});

test('replayed: one payment sent again, or many times at once, buys one call of the API and one settlement', async () => {
  const requirements = await requirementsFor('/cheap');
  const header = await payer.pay(requirements);
  const apiBefore = api.requests.length;
  const settlesBefore = facilitator.count('/settle');

  const first = await fetch(seller.url + '/cheap', { headers: { 'payment-signature': header } });
  assert.equal(first.status, 200);
  await first.arrayBuffer();
  await refusedBeforeTheFacilitator('/cheap', header, /already/);

  const copies = await Promise.all(Array.from({ length: 10 }, () => fetch(seller.url + '/cheap', { headers: { 'payment-signature': header } })));
  for (const copy of copies) assert.equal(copy.status, 402);
  assert.equal(api.requests.length, apiBefore + 1, 'the API was called once');
  assert.equal(facilitator.count('/settle'), settlesBefore + 1, 'settled once');

  // A fresh payment, sent many times at once: exactly one goes through.
  const fresh = await payer.pay(requirements);
  const racing = await Promise.all(Array.from({ length: 10 }, () => fetch(seller.url + '/cheap', { headers: { 'payment-signature': fresh } })));
  assert.deepEqual(racing.map((r) => r.status).sort(), [200, ...Array(9).fill(402)]);
  assert.equal(api.requests.length, apiBefore + 2);
  assert.equal(facilitator.count('/settle'), settlesBefore + 2);
});

test('a version 1 header (X-PAYMENT) is not a payment here, and is never passed to the API', async () => {
  const requirements = await requirementsFor('/cheap');
  const before = api.requests.length;
  const response = await fetch(seller.url + '/cheap', { headers: { 'x-payment': await payer.pay(requirements) } });
  assert.equal(response.status, 402);
  assert.equal(api.requests.length, before);
});
