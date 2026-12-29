/**
 * The proxy, end to end on localhost (PLAN-4 task 4.6.2): an unpaid
 * request gets 402 at the set price, a paid one reaches the API exactly
 * once, an invalid one never does, a free route passes untouched, and the
 * proxy holds no key.
 *
 * The whole suite runs twice: with PayAI selected and with Coinbase
 * selected, each against a fake facilitator at a local address. The
 * Coinbase fake refuses any call without a bearer token made from the CDP
 * key, so passing as Coinbase shows the switch sends it. The key is made up
 * for the test, and the suite checks that neither it nor the API's
 * credential appears in any line the proxy or the packages print.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { saleIdFor } from '@withanchor/core';
import { saleKey } from '@withanchor/x402';
import { parseSellerConfig, SellerStartRefused, startSeller, type RunningSeller, type SellerConfig } from '../src/index.ts';
import { buyer, FinalisedChain, freshLedger, madeUpCdpKey, NETWORK, startApi, startFacilitator, type Api, type Facilitator, type Requirements } from './world.ts';

const SELLER = privateKeyToAccount(generatePrivateKey()).address;
const API_CREDENTIAL = 'made-up-upstream-credential-4f1c';
const TERMS = 'Refunded in full if the API fails after payment.';

function configFor(apiUrl: string, use: 'payai' | 'coinbase', edit: (file: any) => void = () => {}): SellerConfig {
  const file: any = {
    version: 1,
    upstream: { url: apiUrl, headersFromEnv: { 'X-Partner-Key': 'PARTNER_KEY' } },
    listen: { port: 0 },
    payTo: SELLER,
    facilitator: { use },
    routes: [
      { method: 'GET', path: '/v1/search', price: '0.01', description: 'Search recent public posts', mimeType: 'application/json' },
      { method: 'POST', path: '/v1/orders', price: '0.25', flow: 'upfront' },
      { method: 'GET', path: '/v1/reports/*', price: '0.05' },
      { method: 'GET', path: '/health', free: true },
      { method: 'POST', path: '/echo', free: true },
    ],
    refunds: { terms: TERMS, contact: 'mailto:payments@example.com', windowDays: 7 },
  };
  edit(file);
  return parseSellerConfig(JSON.stringify(file), envFor(use));
}

const cdp = madeUpCdpKey();
const envFor = (use: 'payai' | 'coinbase'): Record<string, string> => ({
  PARTNER_KEY: API_CREDENTIAL,
  ...(use === 'coinbase' ? { CDP_API_KEY_ID: cdp.id, CDP_API_KEY_SECRET: cdp.secret } : {}),
});

/** Every line printed while the suite runs: the proxy's, and anything the packages write to the console. */
const printed: string[] = [];
const keep = (...args: unknown[]) => printed.push(args.map(String).join(' '));
const console0 = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };

for (const use of ['payai', 'coinbase'] as const) {
  describe(`with ${use} selected`, () => {
    let api: Api;
    let facilitator: Facilitator;
    let seller: RunningSeller;
    const payer = buyer();

    /** Every sales ledger a proxy in this suite wrote. */
    const ledgers: string[] = [];
    const ledgerFor = () => {
      const path = freshLedger();
      ledgers.push(path);
      return path;
    };
    const start = (config: SellerConfig, extra: Partial<Parameters<typeof startSeller>[1]> = {}) =>
      startSeller(config, { env: envFor(use), ledger: ledgerFor(), facilitatorUrl: facilitator.url, chain: facilitator.chain, finalised: new FinalisedChain(facilitator.chain), confirmEveryMs: 0, log: keep, ...extra });

    before(async () => {
      Object.assign(console, { log: keep, warn: keep, error: keep, info: keep, debug: keep });
      api = await startApi();
      facilitator = await startFacilitator(use === 'coinbase' ? { cdpKey: cdp } : {});
      seller = await start(configFor(api.url, use));
    });
    after(async () => {
      await seller.close();
      api.close();
      facilitator.close();
      Object.assign(console, console0);
    });
    beforeEach(() => {
      api.answer = undefined;
      facilitator.lenient = false;
      facilitator.down = false;
      facilitator.claimTransaction = undefined;
      facilitator.settleFails = false;
      facilitator.facilitator.mode = 'ok';
    });

    const requirementsFor = async (path: string, method = 'GET'): Promise<Requirements> => {
      const response = await fetch(seller.url + path, { method });
      assert.equal(response.status, 402);
      return decodePaymentRequiredHeader(response.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
    };
    const paid = async (path: string, init: RequestInit = {}, tamper = {}) => {
      const requirements = await requirementsFor(path, init.method ?? 'GET');
      const header = await payer.pay(requirements, tamper);
      return fetch(seller.url + path, { ...init, headers: { ...(init.headers as Record<string, string>), 'payment-signature': header } });
    };

    test('an unpaid request gets 402 at the configured price, in the official format, with the refund terms', async () => {
      const before = api.requests.length;
      const response = await fetch(`${seller.url}/v1/search?q=addis`);
      assert.equal(response.status, 402);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const required = decodePaymentRequiredHeader(response.headers.get('payment-required')!);
      assert.equal(required.x402Version, 2);
      assert.equal(required.accepts.length, 1);
      const [offer] = required.accepts;
      assert.deepEqual(
        { scheme: offer!.scheme, network: offer!.network, amount: offer!.amount, asset: offer!.asset, payTo: offer!.payTo, maxTimeoutSeconds: offer!.maxTimeoutSeconds },
        { scheme: 'exact', network: NETWORK.id, amount: '10000', asset: NETWORK.token.address, payTo: SELLER, maxTimeoutSeconds: 60 },
      );
      assert.deepEqual(offer!.extra, { name: 'USDC', version: '2' }, 'the token\'s own signing domain, and no payment flow named: authorization is the default');
      assert.match(String(required.resource?.description), /Search recent public posts/);
      assert.match(String(required.resource?.description), new RegExp(TERMS));
      // An x402 version 2 extension: its data under `info`, described by `schema`.
      assert.deepEqual((required.extensions as any)?.anchor?.info, {
        refunds: { terms: TERMS, contact: 'mailto:payments@example.com', windowDays: 7 },
        delivery: 'included',
        flow: 'authorization',
        // Answers are kept by default, for a buyer that sends a payment identifier (redelivery.test.ts).
        redelivery: { keptHours: 24, limit: 5 },
      });
      assert.equal((required.extensions as any)?.anchor?.schema?.type, 'object');
      assert.equal(api.requests.length, before, 'the API is not called for an unpaid request');

      const upfront = decodePaymentRequiredHeader((await fetch(`${seller.url}/v1/orders`, { method: 'POST' })).headers.get('payment-required')!).accepts[0]!;
      assert.equal(upfront.amount, '250000');
      assert.equal(upfront.extra.paymentFlow, 'upfront');
      const report = decodePaymentRequiredHeader((await fetch(`${seller.url}/v1/reports/2026-12-14`)).headers.get('payment-required')!).accepts[0]!;
      assert.equal(report.amount, '50000');
    });

    test('a paid request reaches the API exactly once, with the sale named and the payment removed, and the answer comes back', async () => {
      const before = api.requests.length;
      const settles = facilitator.count('/settle');
      const requirements = await requirementsFor('/v1/search');
      const header = await payer.pay(requirements);
      const response = await fetch(`${seller.url}/v1/search?q=addis`, { headers: { 'payment-signature': header, 'x-trace': 'abc', 'anchor-sale': 'made-up-by-the-buyer' } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { answer: 42, path: '/v1/search?q=addis' });
      assert.equal(api.requests.length, before + 1, 'exactly once');
      assert.equal(facilitator.count('/settle'), settles + 1, 'settled once');
      const reached = api.requests.at(-1)!;
      assert.equal(reached.url, '/v1/search?q=addis');
      assert.equal(reached.headers['payment-signature'], undefined, 'a signed authorisation is never passed to the API');
      assert.equal(reached.headers['x-trace'], 'abc');
      assert.equal(reached.headers['x-partner-key'], API_CREDENTIAL, 'the API\'s credential, added by the proxy from the environment');
      const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
      const key = saleKey(NETWORK.id, NETWORK.token.address, payer.address, decoded.payload.authorization.nonce);
      assert.equal(reached.headers['anchor-sale'], saleIdFor(key), 'the sale id, never the buyer\'s own');
      const settlement = decodePaymentResponseHeader(response.headers.get('payment-response')!);
      assert.equal(settlement.success, true);
      assert.equal(facilitator.chain.executed.get(settlement.transaction.toLowerCase())?.to.toLowerCase(), SELLER.toLowerCase());
    });

    test('the official x402 client pays the proxy, unchanged', async () => {
      const client = new x402HTTPClient(registerExactEvmScheme(new x402Client(), { signer: privateKeyToAccount(generatePrivateKey()) }));
      const first = await fetch(`${seller.url}/v1/reports/daily`);
      const required = client.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json());
      const headers = client.encodePaymentSignatureHeader(await client.createPaymentPayload(required));
      const before = api.requests.length;
      const response = await fetch(`${seller.url}/v1/reports/daily`, { headers });
      assert.equal(response.status, 200);
      assert.equal(client.getPaymentSettleResponse((name) => response.headers.get(name)).success, true);
      assert.equal(api.requests.length, before + 1);
    });

    test('an invalid payment never reaches the API, and is never settled', async () => {
      facilitator.facilitator.mode = 'refuse';
      const before = api.requests.length;
      const settles = facilitator.count('/settle');
      const response = await paid('/v1/search');
      assert.equal(response.status, 402);
      assert.match((await response.json()).error, /insufficient_funds/);
      assert.equal(api.requests.length, before);
      assert.equal(facilitator.count('/settle'), settles);
    });

    test('a free route passes through untouched: method, path, query, body, status, headers and bytes', async () => {
      const before = facilitator.requests.length;
      api.answer = (request) => ({ status: 201, headers: { 'content-type': 'application/octet-stream', 'x-api': 'kept' }, body: Buffer.concat([request.body, Buffer.from([0, 255])]) });
      const sent = Buffer.from([1, 2, 3, 250]);
      const response = await fetch(`${seller.url}/echo?a=1&b=two`, { method: 'POST', body: sent, headers: { 'content-type': 'application/octet-stream', 'x-mine': 'yes' } });
      assert.equal(response.status, 201);
      assert.equal(response.headers.get('x-api'), 'kept');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([sent, Buffer.from([0, 255])]));
      const reached = api.requests.at(-1)!;
      assert.deepEqual([reached.method, reached.url, reached.headers['x-mine']], ['POST', '/echo?a=1&b=two', 'yes']);
      assert.deepEqual(reached.body, sent);
      assert.equal(reached.headers['anchor-sale'], undefined);
      assert.equal(facilitator.requests.length, before, 'no facilitator is asked about a free route');
    });

    test('a path not listed is answered 404 by the proxy, and so is a listed path under another method; the API never sees either', async () => {
      const before = api.requests.length;
      for (const [method, path] of [['GET', '/admin'], ['GET', '/v1/search/extra'], ['DELETE', '/v1/search'], ['GET', '/v1/reports']]) {
        const response = await fetch(seller.url + path, { method });
        assert.equal(response.status, 404, `${method} ${path}`);
      }
      for (const path of ['/health/../admin', '/v1/reports/%2e%2e/secret', '/v1/reports/x%2fy', '//health']) {
        const response = await fetch(seller.url + path);
        assert.ok([400, 404].includes(response.status), `${path}: ${response.status}`);
      }
      // A dot segment with a path parameter behind it, which some servers read as "..": a free route's
      // pattern would match it, and such an API would then serve another path.
      for (const path of ['/health/..;/v1/search', '/health/..;x=1/v1/search', '/health/.;/admin']) {
        const response = await fetch(seller.url + path);
        assert.equal(response.status, 400, path);
      }
      assert.equal(api.requests.length, before);
    });

    test('the API\'s failed answer is passed back with its status and body, and the buyer is not charged', async () => {
      api.answer = () => ({ status: 503, headers: { 'content-type': 'application/json' }, body: '{"error":"busy"}' });
      const settles = facilitator.count('/settle');
      const response = await paid('/v1/search');
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 'busy' });
      assert.equal(response.headers.get('payment-response'), null);
      assert.equal(facilitator.count('/settle'), settles, 'settle is never asked');
    });

    test('an answer larger than the limit is not settled, and not sent', async () => {
      const small = await start(configFor(api.url, use, (f) => (f.upstream.maxResponseBytes = 10)));
      try {
        api.answer = () => ({ status: 200, body: 'x'.repeat(11) });
        const settles = facilitator.count('/settle');
        const requirements = decodePaymentRequiredHeader((await fetch(`${small.url}/v1/search`)).headers.get('payment-required')!).accepts[0] as unknown as Requirements;
        const response = await fetch(`${small.url}/v1/search`, { headers: { 'payment-signature': await payer.pay(requirements) } });
        assert.equal(response.status, 502);
        assert.equal(facilitator.count('/settle'), settles);
      } finally {
        await small.close();
      }
    });

    test('upfront: settled before the API is called, then the API is called once', async () => {
      let settledWhenCalled = -1;
      const settles = facilitator.count('/settle');
      api.answer = () => {
        settledWhenCalled = facilitator.count('/settle') - settles;
        return { status: 200, body: 'ordered' };
      };
      const before = api.requests.length;
      const response = await paid('/v1/orders', { method: 'POST', body: '{"item":1}' });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), 'ordered');
      assert.equal(settledWhenCalled, 1, 'the payment had settled when the API was called');
      assert.equal(api.requests.length, before + 1);
      assert.ok(response.headers.get('payment-response'));
    });

    test('upfront: a payment that does not settle never reaches the API', async () => {
      facilitator.settleFails = true;
      const before = api.requests.length;
      const response = await paid('/v1/orders', { method: 'POST' });
      assert.equal(response.status, 402);
      assert.equal(api.requests.length, before);
    });

    test('included: a facilitator that says "settled" with no transfer gets no delivery', async () => {
      facilitator.claimTransaction = `0x${'e'.repeat(64)}`;
      const response = await paid('/v1/search');
      assert.equal(response.status, 402);
      const body = await response.json();
      assert.match(body.error, /settlement_unconfirmed/);
      assert.equal(JSON.stringify(body).includes('answer'), false, 'the API\'s answer was held back and not sent');
    });

    test('included: a transaction already counted for another sale does not pay for this one', async () => {
      const first = await paid('/v1/search');
      assert.equal(first.status, 200);
      const transaction = decodePaymentResponseHeader(first.headers.get('payment-response')!).transaction;
      facilitator.claimTransaction = transaction;
      const second = await paid('/v1/search');
      assert.equal(second.status, 402);
      assert.match((await second.json()).error, /settlement_unconfirmed/);
    });

    test('included: a receipt that cannot be read in time means no delivery', async () => {
      const slow = await start(configFor(api.url, use), { limits: { receiptMs: 50 }, chain: { transferIn: () => new Promise(() => {}) } });
      try {
        const requirements = decodePaymentRequiredHeader((await fetch(`${slow.url}/v1/search`)).headers.get('payment-required')!).accepts[0] as unknown as Requirements;
        const response = await fetch(`${slow.url}/v1/search`, { headers: { 'payment-signature': await payer.pay(requirements) } });
        assert.equal(response.status, 402);
        assert.match((await response.json()).error, /settlement_unconfirmed/);
      } finally {
        await slow.close();
      }
    });

    /**
     * Pay `/v1/search` through a proxy started with `chain` as its latest-block reader, and time the answer.
     * `meanwhile` runs once the paid request has been sent, and is told whether its answer has come.
     */
    const payThrough = async (
      chain: { transferIn: (...args: Parameters<typeof facilitator.chain.transferIn>) => Promise<Awaited<ReturnType<typeof facilitator.chain.transferIn>> | 'no_receipt'> },
      receiptMs: number,
      meanwhile?: (answered: () => boolean) => Promise<void>,
    ) => {
      const other = await start(configFor(api.url, use), { limits: { receiptMs }, chain });
      try {
        const requirements = decodePaymentRequiredHeader((await fetch(`${other.url}/v1/search`)).headers.get('payment-required')!).accepts[0] as unknown as Requirements;
        const header = await payer.pay(requirements);
        const began = Date.now();
        let answered = false;
        const paying = fetch(`${other.url}/v1/search`, { headers: { 'payment-signature': header } }).then((response) => ((answered = true), response));
        // If `meanwhile` throws, the proxy is closed with this request still open: that is not a second failure.
        paying.catch(() => {});
        await meanwhile?.(() => answered);
        const response = await paying;
        return { response, body: await response.text(), ms: Date.now() - began };
      } finally {
        await other.close();
      }
    };

    test('included: a transaction the facilitator names before it is mined is waited for, and the answer is sent once its receipt shows the transfer', async () => {
      // As on Base on 16 December 2026: /settle answered with the hash half a second before its block.
      let reads = 0;
      const late = { transferIn: async (...args: Parameters<typeof facilitator.chain.transferIn>) => (++reads <= 2 ? ('no_receipt' as const) : facilitator.chain.transferIn(...args)) };
      const { response, body } = await payThrough(late, 2000);
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(body), { answer: 42, path: '/v1/search' });
      assert.equal(reads, 3, 'asked again while the chain had no receipt, and not after it showed the transfer');
      assert.equal(decodePaymentResponseHeader(response.headers.get('payment-response')!).success, true);
    });

    test('included: a receipt the chain never shows within the time limit means no delivery', async () => {
      // The limit is 400 ms on the proxy's clock. Timed on the machine's clock, the whole request (verify, the
      // API, settle, the wait, the answer) had to end within 2 seconds, and on a slow machine everything but the
      // wait took most of that: it failed at 2343 ms with the wait itself on time. So the clock here is the
      // test's. It stands still while the proxy asks the chain, and no answer may come; then it is moved on by
      // the limit exactly, and the proxy has to give up: it may ask once more, the read its pause was leading to.
      let reads = 0;
      let readsAtLimit: number | undefined;
      const never = {
        transferIn: async () => {
          reads += 1;
          // A proxy that went on asking past its limit would never answer. This makes that a failure and not a test that hangs.
          if (readsAtLimit !== undefined && reads > readsAtLimit + 1) throw new Error('asked again after the limit had passed');
          return 'no_receipt' as const;
        },
      };
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      try {
        const { response, body } = await payThrough(never, 400, async (answered) => {
          // Short real pauses, counted, until the proxy has asked three times: only the date is the test's, and a wait that read it would never end.
          for (let pauses = 0; reads < 3 && !answered() && pauses < 6000; pauses += 1) await new Promise((resolve) => setTimeout(resolve, 10));
          assert.ok(reads > 1, `asked more than once (${reads})`);
          assert.equal(answered(), false, 'within the limit it goes on asking, and gives no answer');
          readsAtLimit = reads;
          mock.timers.tick(400);
        });
        assert.equal(response.status, 402);
        assert.match(JSON.parse(body).error, /^settlement_unconfirmed: the chain showed no receipt/);
        assert.equal(body.includes('answer'), false, 'the API\'s answer was held back and not sent');
        assert.ok(reads <= readsAtLimit! + 1, `gave up at the limit (asked ${reads - readsAtLimit!} more times after it)`);
      } finally {
        mock.timers.reset();
      }
    });

    test('included: a receipt that does not show the transfer means no delivery at once, with no second read', async () => {
      // "At once" is: without waiting out the receipt limit. The limit here is a minute, so an answer that comes
      // before it says just that, however slow the machine is. With a limit of 5 seconds and 2.5 allowed for the
      // whole request, a slow machine came to 2.3 seconds with no waiting by the proxy at all.
      const limitMs = 60_000;
      let reads = 0;
      const without = { transferIn: async () => (reads++, undefined) };
      const { response, body, ms } = await payThrough(without, limitMs);
      assert.equal(response.status, 402);
      assert.match(JSON.parse(body).error, /^settlement_unconfirmed: the transaction does not show this payment reaching the seller/);
      assert.equal(body.includes('answer'), false, 'the API\'s answer was held back and not sent');
      assert.equal(reads, 1);
      assert.ok(ms < limitMs, `answered without waiting out the limit (${ms} ms)`);
    });

    test('delivery "facilitator": the facilitator\'s word is enough, as that setting says', async () => {
      const trusting = await start(configFor(api.url, use, (f) => (f.delivery = 'facilitator')));
      try {
        facilitator.claimTransaction = `0x${'e'.repeat(64)}`;
        const requirements = decodePaymentRequiredHeader((await fetch(`${trusting.url}/v1/search`)).headers.get('payment-required')!).accepts[0] as unknown as Requirements;
        const response = await fetch(`${trusting.url}/v1/search`, { headers: { 'payment-signature': await payer.pay(requirements) } });
        assert.equal(response.status, 200);
      } finally {
        await trusting.close();
      }
    });

    test('a settlement that fails, or that is not answered in time, delivers nothing', async () => {
      facilitator.settleFails = true;
      const failed = await paid('/v1/search');
      assert.equal(failed.status, 402);
      assert.match((await failed.json()).error, /insufficient_funds/);

      facilitator.settleFails = false;
      const hurried = await start(configFor(api.url, use), { limits: { settleMs: 100 } });
      try {
        facilitator.settleDelayMs = 1000;
        const requirements = decodePaymentRequiredHeader((await fetch(`${hurried.url}/v1/search`)).headers.get('payment-required')!).accepts[0] as unknown as Requirements;
        const response = await fetch(`${hurried.url}/v1/search`, { headers: { 'payment-signature': await payer.pay(requirements) } });
        assert.equal(response.status, 402);
        assert.match((await response.json()).error, /settlement_unknown/);
      } finally {
        facilitator.settleDelayMs = 0;
        await hurried.close();
      }
    });

    test('a facilitator that is down: priced routes answer 503 and nothing reaches the API; free routes keep working', async () => {
      facilitator.down = true;
      const before = api.requests.length;
      const response = await paid('/v1/search').catch(() => undefined);
      // The 402 itself needs nothing from the facilitator once it has answered at start; the payment does.
      assert.equal(response?.status, 503);
      assert.match((await response!.json()).error, /payment unavailable/);
      assert.equal(api.requests.length, before);
      assert.equal((await fetch(`${seller.url}/health`)).status, 200);
      assert.equal(api.requests.length, before + 1);
    });

    // With Coinbase's, a facilitator that does not answer at start stops the start: the key must be checked first (below).
    if (use !== 'coinbase') test('a facilitator that is down at start: the proxy starts, priced routes answer 503, and open once it answers', async () => {
      facilitator.down = true;
      const late = await start(configFor(api.url, use));
      try {
        assert.equal(late.ready(), false);
        assert.equal((await fetch(`${late.url}/v1/search`)).status, 503);
        assert.equal((await fetch(`${late.url}/health`)).status, 200);
        facilitator.down = false;
        await new Promise((resolve) => setTimeout(resolve, 2100));
        assert.equal((await fetch(`${late.url}/v1/search`)).status, 402);
        assert.equal(late.ready(), true);
      } finally {
        await late.close();
      }
    });

    test('the proxy starts with no key in its environment, and refuses EVM_PRIVATE_KEY and EVM_PRIVATE_KEY_MAINNET', async () => {
      for (const name of ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET']) {
        const value = `0x${'7'.repeat(64)}`;
        await assert.rejects(start(configFor(api.url, use), { env: { ...envFor(use), [name]: value } }), (error: unknown) => {
          assert.ok(error instanceof SellerStartRefused);
          assert.match((error as Error).message, new RegExp(name));
          assert.equal((error as Error).message.includes(value), false);
          return true;
        });
        // Even empty: the name alone is refused.
        await assert.rejects(start(configFor(api.url, use), { env: { ...envFor(use), [name]: '' } }), SellerStartRefused);
      }
      assert.equal(Object.keys(envFor(use)).some((name) => /PRIVATE/.test(name)), false, 'the suite\'s own proxy started with no key');
    });

    if (use === 'coinbase') {
      test('coinbase: every call carried a bearer token made from the CDP key and bound to that call', () => {
        assert.ok(facilitator.requests.length > 0);
        assert.equal(facilitator.authFailures, 0);
        for (const request of facilitator.requests) assert.match(String(request.headers.authorization), /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      });

      test('coinbase: with no credential the proxy does not start, and names what is missing', async () => {
        for (const missing of ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET']) {
          const env: Record<string, string> = { ...envFor('coinbase') };
          delete env[missing];
          await assert.rejects(start(configFor(api.url, 'coinbase'), { env }), (error: unknown) => {
            assert.ok(error instanceof SellerStartRefused);
            assert.match((error as Error).message, new RegExp(`${missing} is not set`));
            for (const value of Object.values(env)) assert.equal((error as Error).message.includes(value), false);
            return true;
          });
        }
      });

      test('coinbase: a secret that cannot sign stops the start, and is not quoted', async () => {
        const bad = 'made-up-not-a-key-9c2e';
        await assert.rejects(start(configFor(api.url, 'coinbase'), { env: { ...envFor('coinbase'), CDP_API_KEY_SECRET: bad } }), (error: unknown) => {
          assert.ok(error instanceof SellerStartRefused);
          assert.match((error as Error).message, /CDP_API_KEY_SECRET could not sign/);
          assert.equal((error as Error).message.includes(bad), false);
          return true;
        });
      });

      test('coinbase: a key the facilitator does not accept stops the start, before any request is taken, and says what to fix', async () => {
        const other = madeUpCdpKey(); // signs, and is not the key this facilitator knows
        const asked = facilitator.requests.length;
        const failures = facilitator.authFailures;
        const lines: string[] = [];
        await assert.rejects(start(configFor(api.url, 'coinbase'), { env: { ...envFor('coinbase'), CDP_API_KEY_ID: other.id, CDP_API_KEY_SECRET: other.secret }, log: (line) => lines.push(line) }), (error: unknown) => {
          assert.ok(error instanceof SellerStartRefused);
          const message = (error as Error).message;
          assert.match(message, /Coinbase's facilitator refused the CDP API key \(HTTP 401\)/);
          assert.match(message, /CDP_API_KEY_ID and CDP_API_KEY_SECRET/);
          assert.match(message, /portal\.cdp\.coinbase\.com/);
          for (const secret of [other.id, other.secret, cdp.secret]) assert.equal(message.includes(secret), false, 'no credential is quoted');
          return true;
        });
        // One read, of the list of what it supports, and nothing else: no payment was verified or settled.
        assert.deepEqual(facilitator.requests.slice(asked).map((r) => `${r.method} ${r.path}`), ['GET /supported']);
        facilitator.authFailures = failures;
        assert.equal(lines.some((line) => line.includes('listening')), false, 'it never listened');
      });

      test('coinbase: a facilitator that does not answer the check stops the start, and says so', async () => {
        facilitator.down = true;
        try {
          await assert.rejects(start(configFor(api.url, 'coinbase')), (error: unknown) => {
            assert.ok(error instanceof SellerStartRefused);
            assert.match((error as Error).message, /Coinbase's facilitator did not answer.*not known to work/);
            return true;
          });
        } finally {
          facilitator.down = false;
        }
      });
    } else {
      test('payai: no credential is sent to the facilitator', () => {
        assert.ok(facilitator.requests.length > 0);
        for (const request of facilitator.requests) assert.equal(request.headers.authorization, undefined);
      });
    }

    test('no credential appears in any sales ledger the suite wrote', () => {
      const written = ledgers.filter((path) => existsSync(path)).map((path) => readFileSync(path, 'utf8'));
      assert.ok(written.some((text) => text.includes('"to":"confirmed"') || text.includes('"claimed"')), 'the ledgers hold sales');
      for (const text of written) {
        for (const secret of [API_CREDENTIAL, cdp.secret, cdp.id, cdp.secret.slice(0, 43)]) assert.equal(text.includes(secret), false, 'a credential was written to a ledger');
        assert.doesNotMatch(text, /Bearer|eyJ[\w-]{20,}/, 'a bearer token was written to a ledger');
      }
    });

    test('no credential, and no signed payment, appears in anything printed', () => {
      assert.ok(printed.length > 0, 'the proxy printed its lines');
      const secrets = [API_CREDENTIAL, cdp.secret, cdp.id, 'made-up-not-a-key-9c2e'];
      for (const line of printed) {
        for (const secret of secrets) assert.equal(line.includes(secret), false, `a credential was printed: ${line.slice(0, 80)}`);
        assert.doesNotMatch(line, /eyJ[\w-]{20,}/, 'a bearer token or an encoded payment was printed');
        assert.doesNotMatch(line, /0x[0-9a-fA-F]{130}/, 'a signature was printed');
      }
    });
  });
}
