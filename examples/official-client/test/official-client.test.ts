/**
 * The official x402 client (pay.ts) paying Anchor's seller in front of the
 * owner's sample API: the run of PLAN-4 task 4.6.8, offline. The proxy is
 * the real one; the facilitator and the chain are fakes on this machine, and
 * the wallet is made up for the test.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SaleLedger } from '@withanchor/core';
import { parseSellerConfig, startSeller, type RunningSeller } from '@withanchor/seller';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator } from '@withanchor/x402/testing';
import { startSampleApi } from '../../sample-api/server.ts';
import { NETWORK, payOnce, USDC } from '../pay.ts';

const SELLER = '0x1111111111111111111111111111111111111111';
const NET = networkNamed('base-sepolia');

let api: Server;
let facilitatorServer: Server;
let facilitatorUrl: string;
let seller: RunningSeller;
let ledger: string;
const chain = new FakeChain();
const facilitator = new FakeFacilitator(chain);
const asked: string[] = [];
const said: string[] = [];
const wallet = privateKeyToAccount(generatePrivateKey());

const listen = async (server: Server) => {
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

before(async () => {
  api = await startSampleApi(0);
  const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  facilitatorServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text === '' ? undefined : JSON.parse(text);
    const path = new URL(req.url ?? '/', 'http://facilitator.invalid').pathname;
    asked.push(`${req.method} ${path}`);
    const result =
      req.method === 'GET' && path === '/supported' ? await facilitator.getSupported()
      : req.method === 'POST' && path === '/verify' ? await facilitator.verify(body.paymentPayload, body.paymentRequirements)
      : req.method === 'POST' && path === '/settle' ? await facilitator.settle(body.paymentPayload)
      : undefined;
    res.writeHead(result === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ?? { errorMessage: 'not found' }));
  });
  facilitatorUrl = await listen(facilitatorServer);
  const config = parseSellerConfig(
    JSON.stringify({
      version: 1,
      upstream: { url: apiUrl },
      network: 'base-sepolia',
      payTo: SELLER,
      facilitator: { use: 'payai' },
      delivery: 'included',
      routes: [
        { method: 'GET', path: '/v1/fact', price: '0.01', description: 'A short fact about a topic' },
        { method: 'POST', path: '/v1/words', price: '0.01', description: 'Counts for a text' },
        { method: 'GET', path: '/health', free: true },
      ],
      refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:seller@example.com', windowDays: 7 },
    }),
    {},
  );
  ledger = join(mkdtempSync(join(tmpdir(), 'official-client-')), 'sales.ledger.jsonl');
  seller = await startSeller({ ...config, listen: { ...config.listen, port: 0 } }, { env: {}, ledger, facilitatorUrl, chain, finalised: chain, confirmEveryMs: 0, log: (line) => said.push(line) });
});

after(async () => {
  await seller.close();
  await new Promise<void>((resolve) => facilitatorServer.close(() => resolve()));
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

test('the official client pays the proxy once, gets the fact, and the sale is confirmed from the chain', async () => {
  const before = { verify: facilitator.verifyCalls, settle: facilitator.settleCalls };
  const outcome = await payOnce(`${seller.url}/v1/fact?topic=usdc`, wallet, { maxUnits: 10000n });
  assert.equal(outcome.result, 'delivered', outcome.reason);
  assert.equal(outcome.status, 200);
  assert.match(JSON.parse(outcome.body!).fact, /six decimal places/);
  assert.deepEqual(outcome.accepted && { network: outcome.accepted.network, asset: outcome.accepted.asset.toLowerCase(), amount: outcome.accepted.amount, payTo: outcome.accepted.payTo.toLowerCase() }, { network: NETWORK, asset: USDC.toLowerCase(), amount: '10000', payTo: SELLER });
  assert.equal(outcome.authorization!.from.toLowerCase(), wallet.address.toLowerCase());
  assert.equal(outcome.settlement?.success, true);
  assert.match(outcome.settlement!.transaction!, /^0x[0-9a-f]{64}$/);
  assert.equal(facilitator.verifyCalls, before.verify + 1, 'verified once');
  assert.equal(facilitator.settleCalls, before.settle + 1, 'settled once');
  assert.doesNotMatch(JSON.stringify(outcome), /signature/i, 'the signed authorisation is never in the record');

  await seller.confirm();
  const sales = SaleLedger.read(ledger, { network: NET, payTo: SELLER });
  assert.equal(sales.length, 1);
  const [sale] = sales;
  assert.equal(sale!.state, 'confirmed');
  assert.equal(sale!.transaction?.toLowerCase(), outcome.settlement!.transaction!.toLowerCase());
  assert.ok(said.some((line) => line.includes(`delivered ${sale!.id}`)));
  assert.ok(said.some((line) => line.includes(`${sale!.id} confirmed at the finalised block`)));
});

test('the official client pays for a POST: the same body is sent to ask the price and to pay, and the API is given it once', async () => {
  const before = { settle: facilitator.settleCalls, sales: SaleLedger.read(ledger, { network: NET, payTo: SELLER }).length };
  const text = 'Anchor pays once. It never pays twice.';
  const sent: Array<{ method: string; body?: string; contentType?: string | null; paid: boolean }> = [];
  const watching: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({ method: init?.method ?? 'GET', ...(typeof init?.body === 'string' ? { body: init.body } : {}), contentType: headers.get('content-type'), paid: headers.has('payment-signature') });
    return fetch(input, init);
  };
  const outcome = await payOnce(`${seller.url}/v1/words`, wallet, { maxUnits: 10000n, method: 'POST', body: JSON.stringify({ text }), fetch: watching });
  assert.equal(outcome.result, 'delivered', outcome.reason);
  assert.equal(outcome.method, 'POST');
  assert.deepEqual(sent, [
    { method: 'POST', body: JSON.stringify({ text }), contentType: 'application/json', paid: false },
    { method: 'POST', body: JSON.stringify({ text }), contentType: 'application/json', paid: true },
  ]);
  const answer = JSON.parse(outcome.body!);
  assert.equal(answer.words, 7);
  assert.equal(answer.sentences, 2);
  assert.equal(outcome.settlement?.success, true);
  assert.equal(facilitator.settleCalls, before.settle + 1, 'settled once');
  await seller.confirm();
  const sales = SaleLedger.read(ledger, { network: NET, payTo: SELLER });
  assert.equal(sales.length, before.sales + 1);
  assert.equal(sales.at(-1)!.request.route, 'POST /v1/words');
  assert.equal(sales.at(-1)!.state, 'confirmed');
  // The record of what happened holds the body's size and hash, and neither the body nor anything signed.
  assert.equal(outcome.bodyBytes, Buffer.byteLength(JSON.stringify({ text })));
  assert.doesNotMatch(JSON.stringify({ ...outcome, body: undefined }), /never pays twice|signature/i);

  // A GET to the POST route is not paid: the seller does not serve it.
  const asGet = await payOnce(`${seller.url}/v1/words`, wallet, { maxUnits: 10000n });
  assert.equal(asGet.result, 'not_paid');
  assert.equal(facilitator.settleCalls, before.settle + 1);
});

test('it signs nothing for a price above --max', async () => {
  const before = facilitator.verifyCalls;
  const outcome = await payOnce(`${seller.url}/v1/fact?topic=base`, wallet, { maxUnits: 9999n });
  assert.equal(outcome.result, 'not_paid');
  assert.match(outcome.reason!, /at most 9999 units/);
  assert.equal(outcome.authorization, undefined);
  assert.equal(facilitator.verifyCalls, before);
});

test('it signs nothing for an offer on another network or token', async () => {
  for (const offer of [
    { network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
    { network: NETWORK, asset: '0x2222222222222222222222222222222222222222' },
  ]) {
    const required = { x402Version: 2, error: 'Payment required', resource: { url: 'http://seller.invalid/x' }, accepts: [{ scheme: 'exact', amount: '10000', payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' }, ...offer }] };
    let paidRequests = 0;
    const stub: typeof fetch = async (_url, init) => {
      if ((init?.headers as Record<string, string> | undefined)?.['PAYMENT-SIGNATURE'] || (init?.headers as Record<string, string> | undefined)?.['payment-signature']) paidRequests += 1;
      return new Response(JSON.stringify({}), { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify(required)).toString('base64') } });
    };
    const outcome = await payOnce('http://seller.invalid/x', wallet, { maxUnits: 10000n, fetch: stub });
    assert.equal(outcome.result, 'not_paid', offer.network);
    assert.equal(paidRequests, 0);
  }
});

test('a free route is not paid', async () => {
  const outcome = await payOnce(`${seller.url}/health`, wallet, { maxUnits: 10000n });
  assert.equal(outcome.result, 'not_paid');
  assert.equal(outcome.status, 200);
});

test('a payment sent and not answered with the content is reported as sent, and not tried again', async () => {
  facilitator.mode = 'settle_fails';
  try {
    const settles = facilitator.settleCalls;
    const outcome = await payOnce(`${seller.url}/v1/fact?topic=nonce`, wallet, { maxUnits: 10000n });
    assert.equal(outcome.result, 'sent');
    assert.match(outcome.reason!, /money may have moved/);
    assert.equal(facilitator.settleCalls, settles + 1, 'one settle, never a second');
  } finally {
    facilitator.mode = 'ok';
  }
});
