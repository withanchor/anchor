/**
 * Compatibility, both ways, against the official x402 packages
 * (docs/plan4/compatibility.md, phase 3).
 *
 *   Anchor's buyer    pays a seller built with the official seller package
 *                     (`@x402/express` with `@x402/core` and `@x402/evm`),
 *                     which declares how it is called with the official
 *                     `@x402/extensions/bazaar`: a GET and a POST
 *   the official      (`x402Client` and `x402HTTPClient` of `@x402/core`,
 *   buyer client      with the `exact` scheme of `@x402/evm`) pays an Anchor
 *                     seller: a GET and a POST
 *   any buyer         that ignores every extension the Anchor seller
 *                     declares, `anchor` included, is still served
 *   Anchor to Anchor  the same GET and POST, for the whole table
 *
 * Anchor's buyer is the payment server's own service, which the fetch
 * wrapper and the command line use too, with the x402 adapter and the
 * engine. Anchor's seller is the proxy, in front of an API.
 *
 * Real: both official packages, Anchor's buyer and seller, EIP-712 signing
 * and verification, HTTP, both ledgers. Faked: the chain and the
 * facilitator (packages/x402/test/fakes.ts), which verify signatures and
 * balances with the same EIP-712 rules and refuse a nonce used twice.
 *
 * This is the offline proof. What ran on a live network, and when, is in
 * docs/evidence/compatibility.json.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, SaleLedger, signPolicy, type Sale } from '@withanchor/core';
import { PaymentService } from '@withanchor/mcp';
import { startSeller as startOfficialSeller, type Seller as OfficialSeller } from '@withanchor/x402/testing';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { declareDiscoveryExtension, validateDiscoveryExtension } from '@x402/extensions/bazaar';
import { parseSellerConfig, startSeller, type RunningSeller } from '../src/index.ts';
import { buyer as plainBuyer, FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

/** The address the official seller is paid at, and the one the Anchor seller is. */
const OFFICIAL_PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
const ANCHOR_PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
/** Anchor's buyer's wallet, and the key its rule is signed with. Both made for this run. */
const wallet = privateKeyToAccount(generatePrivateKey());
const developer = generateKeyPairSync('ed25519');

const QUESTION = '{"query":"the weather in Addis Ababa"}';
const OTHER_QUESTION = '{"query":"the weather in Bahir Dar"}';
const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

describe('compatibility with the official x402 packages', () => {
  let facilitator: Facilitator;
  let official: OfficialSeller;
  /** Every body the official seller's paid POST handler was given: only a request it took payment for gets there. */
  const officialServed: Array<{ body: string; contentType?: string }> = [];
  let api: Api;
  let anchor: RunningSeller;
  let salesFile: string;
  let service: PaymentService;
  let buyerLedger: Ledger;
  let signatures = 0;
  const console0 = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  const quiet = () => {};

  const sales = (): Sale[] => SaleLedger.read(salesFile, { network: { id: NETWORK.id, realFunds: false }, payTo: ANCHOR_PAY_TO });
  const transfersTo = (address: string) => [...facilitator.chain.executed.values()].filter((transfer) => transfer.to.toLowerCase() === address.toLowerCase());
  /**
   * A payment the seller answered with the content is `submitted`: the
   * seller's word. It is `completed` once the chain shows the transfer,
   * which the next recovery pass reads. Here: that pass, and the payment.
   */
  const completed = async (url: string, method: 'GET' | 'POST' = 'GET', body = '') => {
    await service.recover();
    const found = buyerLedger.all().filter((one) => one.request.resource === url && (one.request.method ?? 'GET') === method && (method === 'GET' || one.request.bodySha256 === sha256(body)));
    assert.equal(found.length, 1, `one payment for ${method} ${url}`);
    assert.equal(found[0]!.state, 'completed');
    return found[0]!;
  };
  const officialClient = () => new x402HTTPClient(registerExactEvmScheme(new x402Client(), { signer: privateKeyToAccount(generatePrivateKey()) }));

  before(async () => {
    Object.assign(console, { log: quiet, warn: quiet, error: quiet, info: quiet, debug: quiet });
    facilitator = await startFacilitator();

    // A seller as the official packages' own documentation builds one, declaring each route with the official bazaar helper.
    official = await startOfficialSeller(facilitator.facilitator, [
      {
        path: '/report',
        price: '$0.01',
        payTo: OFFICIAL_PAY_TO,
        body: { report: 'the answer is 42' },
        extensions: declareDiscoveryExtension({ method: 'GET', output: { example: { report: 'text' } } } as never) as Record<string, unknown>,
      },
      {
        path: '/ask',
        method: 'POST',
        price: '$0.02',
        payTo: OFFICIAL_PAY_TO,
        body: {},
        extensions: declareDiscoveryExtension({ method: 'POST', bodyType: 'json', input: { query: 'what to ask' }, inputSchema: { properties: { query: { type: 'string' } }, required: ['query'] } } as never) as Record<string, unknown>,
        respond: (res, received) => {
          officialServed.push({ body: received!.body.toString('utf8'), ...(received!.contentType === undefined ? {} : { contentType: received!.contentType }) });
          res.json({ answer: `you asked ${received!.body.length} bytes` });
        },
      },
    ]);

    // An Anchor seller: the proxy, in front of an API that says what reached it.
    api = await startApi();
    api.answer = (request) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ method: request.method, url: request.url, received: request.body.toString('utf8') })) });
    salesFile = freshLedger();
    const file = {
      version: 1,
      upstream: { url: api.url },
      listen: { port: 0 },
      payTo: ANCHOR_PAY_TO,
      facilitator: { use: 'payai' },
      routes: [
        { method: 'GET', path: '/v1/search', price: '0.01', description: 'Search recent public posts' },
        { method: 'POST', path: '/v1/ask', price: '0.02' },
      ],
      refunds: { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:payments@example.com', windowDays: 7 },
      limits: { perSource: false, perBuyer: false },
    };
    anchor = await startSeller(parseSellerConfig(JSON.stringify(file), {}), { env: {}, ledger: salesFile, facilitatorUrl: facilitator.url, chain: facilitator.chain, finalised: new FinalisedChain(facilitator.chain), confirmEveryMs: 0, log: quiet });

    // Anchor's buyer, under a rule that allows both sellers' addresses.
    const root = mkdtempSync(join(tmpdir(), 'compatibility-buyer-'));
    buyerLedger = new Ledger(join(root, 'buyer.ledger.jsonl'));
    service = new PaymentService({
      signer: {
        address: wallet.address,
        signTypedData: (args) => {
          signatures += 1;
          return wallet.signTypedData(args as never);
        },
      },
      chain: facilitator.chain,
      ledger: buyerLedger,
      developerPublicKey: developer.publicKey,
      signedPolicy: signPolicy(
        { id: 'pol_compatibility', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '20000', maxTotal: '1000000', allowedDestinations: [OFFICIAL_PAY_TO, ANCHOR_PAY_TO], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' },
        developer.privateKey,
      ),
      network: NETWORK.id,
      asset: USDC,
      assetLabel: 'USDC',
      decimals: 6,
      httpTimeoutMs: 5000,
      submitTimeoutMs: 10_000,
      recoverEveryMs: 0,
      responsesDir: join(root, 'responses'),
      log: quiet,
      alerts: { send: quiet, deliver: async () => ({ delivered: true }) as never, flush: async () => {}, destination: 'a test' },
    });
  });
  after(async () => {
    service?.stop();
    await service?.recover().catch(() => {});
    buyerLedger?.close();
    await anchor?.close();
    api?.close();
    official?.close();
    facilitator?.close();
    Object.assign(console, console0);
  });

  test("Anchor's buyer pays a GET route of a seller built with the official seller package", async () => {
    const url = `${official.origin}/report`;
    const quoted = await service.quote(url);
    assert.equal(quoted.status, 'priced');
    assert.deepEqual(quoted.status === 'priced' && [quoted.price, quoted.amount_units, quoted.pay_to, quoted.x402_version], ['0.01', '10000', OFFICIAL_PAY_TO, 2]);

    const before = { transfers: transfersTo(OFFICIAL_PAY_TO).length, signatures };
    const paid = await service.pay(url, '0.01');
    assert.equal(paid.state, 'submitted', paid.reason);
    assert.equal(paid.delivered, true);
    assert.deepEqual(JSON.parse(paid.content!), { report: 'the answer is 42' });
    await completed(url);
    assert.equal(transfersTo(OFFICIAL_PAY_TO).length, before.transfers + 1, 'one transfer, on the chain');
    assert.equal(transfersTo(OFFICIAL_PAY_TO).at(-1)!.value, '10000');
    assert.equal(signatures, before.signatures + 1, 'one signature');
  });

  test("Anchor's buyer pays a POST route of a seller built with the official seller package, and the body arrives as it was given", async () => {
    const url = `${official.origin}/ask`;
    // The official seller declares, with the official helper, that the route is called with POST. A GET is not sent in its place.
    const asGet = await service.quote(url);
    assert.equal(asGet.status, 'unavailable');
    const signedBefore = signatures;
    const refused = await service.pay(url, '0.02');
    assert.equal(refused.state, 'not_paid');
    assert.equal(signatures, signedBefore, 'nothing was signed for the wrong method');

    const call = { method: 'POST' as const, body: bytes(QUESTION), contentType: 'application/json' };
    const quoted = await service.quote(url, call);
    assert.equal(quoted.status, 'priced', quoted.status === 'unavailable' ? quoted.reason : '');
    assert.deepEqual(quoted.status === 'priced' && [quoted.price, quoted.pay_to], ['0.02', OFFICIAL_PAY_TO]);
    assert.equal(officialServed.length, 0, 'asking the price reached no paid handler');

    const before = transfersTo(OFFICIAL_PAY_TO).length;
    const paid = await service.pay(url, '0.02', { ...call, intentId: 'compatibility-question-1' });
    assert.equal(paid.state, 'submitted', paid.reason);
    assert.equal(paid.delivered, true);
    assert.deepEqual(JSON.parse(paid.content!), { answer: `you asked ${QUESTION.length} bytes` });
    assert.deepEqual(officialServed, [{ body: QUESTION, contentType: 'application/json' }], 'the seller was given the body once, byte for byte');
    assert.equal(transfersTo(OFFICIAL_PAY_TO).length, before + 1);
    assert.equal(transfersTo(OFFICIAL_PAY_TO).at(-1)!.value, '20000');
    // The ledger records the request by the body's hash, and never the body.
    const payment = await completed(url, 'POST', QUESTION);
    assert.equal(payment.request.bodySha256, sha256(QUESTION));
    assert.equal(readFileSync(buyerLedger.path, 'utf8').includes('Addis Ababa'), false);

    // One intent id is one request: the same body again is the same purchase and is not paid for twice,
    // and another body under that id is refused. Another body of its own is another purchase.
    const again = await service.pay(url, '0.02', { ...call, intentId: 'compatibility-question-1' });
    assert.equal(again.replayed, true);
    assert.equal(transfersTo(OFFICIAL_PAY_TO).length, before + 1, 'the same purchase is not paid for twice');
    const wrong = await service.pay(url, '0.02', { ...call, body: bytes(OTHER_QUESTION), intentId: 'compatibility-question-1' });
    assert.equal(wrong.state, 'not_paid');
    assert.equal(transfersTo(OFFICIAL_PAY_TO).length, before + 1);
    assert.equal(officialServed.length, 1, 'and the seller was sent nothing more');
    const other = await service.pay(url, '0.02', { ...call, body: bytes(OTHER_QUESTION) });
    assert.equal(other.state, 'submitted', other.reason);
    assert.equal(transfersTo(OFFICIAL_PAY_TO).length, before + 2);
    assert.equal(officialServed.at(-1)!.body, OTHER_QUESTION);
    await completed(url, 'POST', OTHER_QUESTION);
  });

  test('the official buyer client pays a GET and a POST route of an Anchor seller, and each is a confirmed sale', async () => {
    const client = officialClient();
    const calls: Array<[string, RequestInit]> = [
      ['/v1/search?q=addis', {}],
      ['/v1/ask', { method: 'POST', body: QUESTION, headers: { 'content-type': 'application/json' } }],
    ];
    for (const [path, init] of calls) {
      const method = init.method ?? 'GET';
      const first = await fetch(anchor.url + path, init);
      assert.equal(first.status, 402, path);
      const required = client.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json());
      // What the official packages make of the Anchor seller's declaration: valid, and the right method.
      assert.deepEqual(validateDiscoveryExtension((required.extensions as any).bazaar), { valid: true });
      assert.equal((required.extensions as any).bazaar.info.input.method, method);

      const before = { api: api.requests.length, transfers: transfersTo(ANCHOR_PAY_TO).length, sales: sales().length };
      const response = await fetch(anchor.url + path, { ...init, headers: { ...(init.headers as Record<string, string>), ...client.encodePaymentSignatureHeader(await client.createPaymentPayload(required)) } });
      assert.equal(response.status, 200, path);
      const settled = client.getPaymentSettleResponse((name) => response.headers.get(name));
      assert.equal(settled.success, true);
      assert.deepEqual(await response.json(), { method, url: path, received: method === 'POST' ? QUESTION : '' }, 'the API was given the request as the buyer sent it');
      assert.equal(api.requests.length, before.api + 1, 'the API was called once');
      assert.equal(transfersTo(ANCHOR_PAY_TO).length, before.transfers + 1, 'one transfer, on the chain');
      assert.equal(sales().length, before.sales + 1);
    }
    await anchor.confirm();
    const recorded = sales().slice(-2);
    assert.deepEqual(recorded.map((sale) => [sale.request.route, sale.state, sale.delivered, sale.amounts.settled]), [
      ['GET /v1/search', 'confirmed', true, '10000'],
      ['POST /v1/ask', 'confirmed', true, '20000'],
    ]);
  });

  test("a buyer that ignores every extension of an Anchor seller, the anchor one included, is still served", async () => {
    // A buyer written from the x402 specification alone: it reads `accepts`, signs, and sends no extensions at all.
    const bare = plainBuyer();
    for (const [path, init] of [
      ['/v1/search?q=bare', {}],
      ['/v1/ask', { method: 'POST', body: QUESTION, headers: { 'content-type': 'application/json' } }],
    ] as Array<[string, RequestInit]>) {
      const first = await fetch(anchor.url + path, init);
      const required = decodePaymentRequiredHeader(first.headers.get('payment-required')!);
      assert.ok((required.extensions as any).anchor, 'the seller declares its own extension');
      const header = await bare.pay(required.accepts[0] as unknown as Requirements);
      const sent = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      assert.equal('extensions' in sent, false, 'this buyer sends no extensions');
      const before = { api: api.requests.length, sales: sales().length };
      const response = await fetch(anchor.url + path, { ...init, headers: { ...(init.headers as Record<string, string>), 'payment-signature': header } });
      assert.equal(response.status, 200, path);
      assert.equal(api.requests.length, before.api + 1);
      assert.equal(sales().length, before.sales + 1);
    }

    // The official client copies a seller's extensions into its payment. One that drops them, or sends them back changed, is served the same.
    const client = officialClient();
    for (const change of [
      (payment: any) => delete payment.extensions,
      (payment: any) => (payment.extensions = { anchor: { info: { anything: 'a buyer made this up' } } }),
      (payment: any) => (payment.extensions = { bazaar: payment.extensions.bazaar }),
    ]) {
      const first = await fetch(`${anchor.url}/v1/search?q=changed`);
      const required = client.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json());
      const payment = await client.createPaymentPayload(required);
      change(payment);
      const response = await fetch(`${anchor.url}/v1/search?q=changed`, { headers: client.encodePaymentSignatureHeader(payment) });
      assert.equal(response.status, 200);
      assert.equal(client.getPaymentSettleResponse((name) => response.headers.get(name)).success, true);
    }
    await anchor.confirm();
    assert.ok(sales().every((sale) => sale.state === 'confirmed'), 'every one of them is a sale the chain confirmed');
  });

  test("Anchor's buyer pays a GET and a POST route of an Anchor seller", async () => {
    const get = await service.pay(`${anchor.url}/v1/search?q=anchor`, '0.01');
    assert.equal(get.state, 'submitted', get.reason);
    assert.deepEqual(JSON.parse(get.content!), { method: 'GET', url: '/v1/search?q=anchor', received: '' });

    const url = `${anchor.url}/v1/ask`;
    assert.equal((await service.quote(url)).status, 'unavailable', 'the Anchor seller says the route is called with POST, and a GET is not sent');
    const before = transfersTo(ANCHOR_PAY_TO).length;
    const post = await service.pay(url, '0.02', { method: 'POST', body: bytes(QUESTION), contentType: 'application/json' });
    assert.equal(post.state, 'submitted', post.reason);
    assert.deepEqual(JSON.parse(post.content!), { method: 'POST', url: '/v1/ask', received: QUESTION });
    assert.equal(transfersTo(ANCHOR_PAY_TO).length, before + 1);
    await completed(`${anchor.url}/v1/search?q=anchor`);
    await completed(url, 'POST', QUESTION);
  });
});
