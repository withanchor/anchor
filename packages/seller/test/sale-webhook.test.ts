/**
 * The message to the seller's webhook when a sale is confirmed
 * (sale-webhook.ts): one for each, over x402 and over MPP, only once the
 * finalised block shows it and the ledger has it; what it carries and what it
 * never does; and that a webhook that fails or hangs holds up nothing and
 * repeats nothing.
 *
 * All offline. The webhook is a server on this machine.
 */
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { SaleLedger, type Sale } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { MAX_WAITING, parseSellerConfig, saleMessage, saleWebhook, saleWebhookProblem, SellerConfigError, SellerStartRefused, startSeller, type RunningSeller, type StartOptions } from '../src/index.ts';
import { mppWorld, payOverMpp } from './mpp-kit.ts';
import { TempoBuyer } from './mpp-world.ts';
import { buyer, FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, until, type Requirements } from './world.ts';

const SELLER = privateKeyToAccount(generatePrivateKey()).address;
/** In the webhook's URL. Whoever has it can post there, so it is shown nowhere. */
const TOKEN = 'T0K3N-made-up-for-this-test';
/** The start of each payment's identifier. One of its own for each: a second payment under the same one is a question about the first. */
const IDENTIFIER = 'identifier_of_the_buyer_';
let purchases = 0;

const cleanUp: Array<() => unknown> = [];
afterEach(async () => {
  for (const one of cleanUp.splice(0).reverse()) await one();
});

/** A webhook. `how` answers a message; left out, 200 at once. */
async function hook(how: (res: ServerResponse, n: number) => void = (res) => void res.writeHead(200).end('ok')) {
  const got: Array<{ body: any; text: string; headers: Record<string, unknown>; method: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      got.push({ body: JSON.parse(text), text, headers: req.headers, method: req.method! });
      how(res, got.length);
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  cleanUp.push(() => (server.closeAllConnections(), server.close()));
  return { got, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/${TOKEN}`, host: `127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function shop(url: string | undefined, extra: Partial<StartOptions> = {}) {
  const api = await startApi();
  const facilitator = await startFacilitator();
  const final = new FinalisedChain(facilitator.chain);
  const ledger = freshLedger();
  const lines: string[] = [];
  cleanUp.push(() => (api.close(), facilitator.close()));
  const env = url === undefined ? {} : { SALE_WEBHOOK_URL: url, UPSTREAM_AUTHORIZATION: 'Bearer the-api-credential' };
  const file = {
    version: 1,
    upstream: { url: api.url, ...(url === undefined ? {} : { headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } }) },
    listen: { port: 0 },
    payTo: SELLER,
    routes: [{ method: 'GET', path: '/v1/people/*', price: '0.01' }],
    refunds: { terms: 'Refunded in full.', contact: 'mailto:payments@example.com', windowDays: 7 },
    ...(url === undefined ? {} : { saleWebhookFromEnv: 'SALE_WEBHOOK_URL' }),
  };
  const start = async (): Promise<RunningSeller> => {
    const seller = await startSeller(parseSellerConfig(JSON.stringify(file), env), {
      env, ledger, facilitatorUrl: facilitator.url, chain: facilitator.chain, finalised: final, confirmEveryMs: 0, log: (line) => void lines.push(line), ...extra,
    });
    cleanUp.push(() => seller.close());
    return seller;
  };
  const buy = async (seller: RunningSeller) => {
    const path = '/v1/people/abebe?q=private';
    const offer = await fetch(seller.url + path);
    await offer.arrayBuffer();
    const required = decodePaymentRequiredHeader(offer.headers.get('payment-required')!).accepts[0] as unknown as Requirements;
    const who = buyer();
    const header = await who.pay(required);
    const payment = JSON.parse(Buffer.from(header, 'base64').toString());
    payment.extensions = { 'payment-identifier': { info: { required: false, id: `${IDENTIFIER}${String((purchases += 1)).padStart(4, '0')}` }, schema: {} } };
    const answer = await fetch(seller.url + path, { headers: { 'payment-signature': Buffer.from(JSON.stringify(payment)).toString('base64') } });
    return { status: answer.status, body: await answer.text(), header };
  };
  const sales = (): Sale[] => SaleLedger.read(ledger, { network: { id: NETWORK.id, realFunds: false }, payTo: SELLER });
  return { api, facilitator, final, ledger, lines, start, buy, sales };
}

test('one message for a sale, only once the finalised block shows it and the ledger has it, and none again after a restart', async () => {
  let stateWhenTold: string | undefined;
  let s: Awaited<ReturnType<typeof shop>>;
  const webhook = await hook((res) => {
    stateWhenTold = s.sales()[0]?.state;
    res.writeHead(204).end();
  });
  s = await shop(webhook.url);
  s.final.behind = 10_000;
  const seller = await s.start();
  const bought = await s.buy(seller);
  assert.equal(bought.status, 200);
  await seller.confirm();
  assert.equal(s.sales()[0]!.state, 'claimed');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(webhook.got, [], 'told of a sale that is a claim');

  s.final.behind = 0;
  await seller.confirm();
  await until(() => webhook.got.length === 1);
  const sale = s.sales()[0]!;
  assert.equal(stateWhenTold, 'confirmed', 'told before the ledger had it');
  const { body, text, headers, method } = webhook.got[0]!;
  assert.equal(method, 'POST');
  const { at, ...rest } = body as Record<string, string>;
  assert.ok(Date.parse(at!) > 0);
  const sentence = `Anchor (base-sepolia, test network): a sale is confirmed. 0.01 USDC for GET /v1/people/*, from ${sale.request.payer}, in ${sale.transaction}.`;
  // All of it. A field that is added is looked at here first.
  assert.deepEqual(rest, {
    text: sentence, content: sentence, event: 'sale.confirmed', network: 'base-sepolia', real_funds: false,
    sale: sale.id, route: 'GET /v1/people/*', amount: '0.01', token: 'USDC', payer: sale.request.payer, pay_to: SELLER, transaction: sale.transaction, delivered: true,
  });
  // Nothing of what was asked for, no payment, no credential, no identifier or its hash.
  const all = `${text}\n${JSON.stringify(headers)}`;
  for (const never of ['abebe', 'private', 'the-api-credential', IDENTIFIER, sale.request.paymentIdentifier!, sale.request.key, sale.request.fingerprint, bought.header]) assert.equal(all.includes(never), false, `the message holds ${never.slice(0, 40)}`);
  for (const name of ['authorization', 'cookie', 'payment-signature']) assert.equal(name in headers, false, name);

  await seller.confirm();
  await seller.close();
  const again = await s.start();
  await again.confirm();
  await again.close();
  assert.equal(webhook.got.length, 1, 'told twice');
  // The host is said, and the rest of the URL never.
  assert.ok(s.lines.some((line) => line.includes(`the webhook at ${webhook.host} `)), s.lines.join('\n'));
  assert.equal(s.lines.join('\n').includes(TOKEN), false, 'the URL was logged');
});

test('a sale confirmed with nothing delivered says so', async () => {
  const webhook = await hook();
  const s = await shop(webhook.url);
  const seller = await s.start();
  s.facilitator.settleThenFail = true;
  assert.equal((await s.buy(seller)).status, 402);
  await seller.confirm();
  await until(() => webhook.got.length === 1);
  assert.equal(webhook.got[0]!.body.delivered, false);
  assert.match(webhook.got[0]!.body.text, /Its answer was not delivered/);
  // The facilitator named no transaction. The chain did.
  assert.equal(webhook.got[0]!.body.transaction, [...s.facilitator.chain.executed.keys()][0]);
});

test('over MPP too, in that network\'s token', async () => {
  const webhook = await hook();
  const env = { SALE_WEBHOOK_URL: webhook.url };
  const w = await mppWorld();
  cleanUp.push(() => w.close());
  await w.stop();
  // The kit parses its file with an empty environment, so the name goes into the configuration as parsed.
  const seller = await startSeller({ ...(await import('./mpp-kit.ts')).mppConfig(w.api.url), saleWebhookFromEnv: 'SALE_WEBHOOK_URL' }, {
    env, ledger: w.ledger, facilitatorUrl: w.facilitator.url, chain: w.facilitator.chain, finalised: new FinalisedChain(w.facilitator.chain), confirmEveryMs: 0, log: (line) => void w.lines.push(line),
    mpp: { ledger: w.mppLedger, secret: w.secret, reader: w.tempo.reader },
  });
  w.seller = seller;
  const who = new TempoBuyer();
  assert.equal((await payOverMpp(w, who)).response.status, 200);
  await seller.confirm();
  assert.equal(webhook.got.length, 0, 'told before the finalised block');
  w.tempo.finalise();
  await seller.confirm();
  await until(() => webhook.got.length === 1);
  const { body } = webhook.got[0]!;
  assert.deepEqual([body.network, body.token, body.amount, body.route, body.payer, body.delivered], ['tempo-moderato', 'OUSD', '0.01', 'GET /v1/search', who.address, true]);
  assert.equal(body.transaction, w.saleOf(who).transaction);
});

test('a webhook that hangs, fails, sends elsewhere or is not there holds up no sale and no confirmation, and is not asked twice', { timeout: 60_000 }, async () => {
  const elsewhere = await hook();
  // Only the one that hangs has a short limit. The others answer, and on a busy machine an answer takes its time.
  const answers: Array<[string, (res: ServerResponse) => void, RegExp, number?]> = [
    ['hangs', () => {}, /no answer within 3000 ms/, 3000],
    ['fails', (res) => void res.writeHead(500).end('no'), /HTTP 500/],
    ['sends elsewhere', (res) => void res.writeHead(307, { location: elsewhere.url }).end(), /HTTP 307/],
    ['drops', (res) => void res.destroy(), /could not be reached/],
  ];
  for (const [name, how, said, webhookMs = 20_000] of answers) {
    const webhook = await hook(how);
    const s = await shop(webhook.url, { limits: { webhookMs } });
    const seller = await s.start();
    for (let n = 1; n <= 2; n++) {
      assert.equal((await s.buy(seller)).status, 200, name);
      await seller.confirm();
      if (name === 'hangs') assert.ok(s.lines.filter((line) => said.test(line)).length < n, `${name}: a confirmation waited for it`);
      assert.deepEqual(s.sales().map((sale) => sale.state), Array(n).fill('confirmed'), name);
    }
    await until(() => s.sales().every((sale) => s.lines.some((line) => said.test(line) && line.includes(sale.id))), 20_000);
    assert.equal(webhook.got.length, 2, `${name}: one try for each sale`);
    assert.equal(s.facilitator.count('/settle'), 2, name);
    assert.equal(s.facilitator.chain.executed.size, 2, name);
    assert.equal(seller.stopped(), undefined, name);
    assert.equal(s.lines.join('\n').includes(TOKEN), false, `${name}: the URL was logged`);
  }
  assert.deepEqual(elsewhere.got, [], 'a redirect was followed');
});

test('a stop waits for what is still to be sent for one time limit, and no longer, with the ledger let go of first', { timeout: 30_000 }, async () => {
  const slow = await hook((res) => void setTimeout(() => res.writeHead(200).end(), 150));
  const s = await shop(slow.url);
  const seller = await s.start();
  await s.buy(seller);
  await s.buy(seller);
  await seller.confirm();
  await seller.close();
  assert.equal(slow.got.length, 2, 'a message was lost at an ordinary stop');

  const never = await hook(() => {});
  const t = await shop(never.url, { limits: { webhookMs: 2000 } });
  const other = await t.start();
  for (let n = 0; n < 3; n++) await t.buy(other);
  await other.confirm();
  const since = performance.now();
  let over = false;
  const closing = other.close().then(() => void (over = true));
  await until(() => { try { new SaleLedger(t.ledger, { network: NETWORK, payTo: SELLER }).close(); return true; } catch { return false; } }, 10_000);
  assert.equal(over, false, 'the ledger was held while the webhook was waited for');
  await closing;
  assert.ok(performance.now() - since < 5500, 'the stop waited for each of them');
  assert.ok(t.lines.some((line) => /stopped with \d messages? not sent/.test(line)), t.lines.join('\n'));
});

test('a webhook that never answers does not gather messages without end', async () => {
  const lines: string[] = [];
  const never = await hook(() => {});
  const webhook = saleWebhook({ url: never.url, log: (line) => void lines.push(line), timeoutMs: 200 });
  const sale = { id: 'sale_1', request: { authorised: '10000', route: 'GET /', payer: '0x1', payTo: '0x2' }, transaction: '0x3', delivered: true } as unknown as Sale;
  // What cannot be written as a message is dropped, and nothing is thrown into the confirmer.
  assert.doesNotThrow(() => webhook.sold({} as Sale, NETWORK));
  for (let n = 0; n < MAX_WAITING + 5; n++) webhook.sold(sale, NETWORK);
  assert.equal(lines.filter((line) => /none is sent for sale_1/.test(line)).length, 5);
  await webhook.close();
  webhook.sold(sale, NETWORK);
  assert.ok(never.got.length <= 2);
});

test('real funds are said to be real', () => {
  const sale = { id: 'sale_1', request: { authorised: '1230000', route: 'POST /v1/ask', payer: '0x1', payTo: '0x2' }, transaction: '0x3', delivered: true } as unknown as Sale;
  const message = JSON.parse(saleMessage(sale, networkNamed('base-mainnet'), new Date(0)));
  assert.equal(message.real_funds, true);
  assert.equal(message.text, 'Anchor (base-mainnet, REAL FUNDS): a sale is confirmed. 1.23 USDC for POST /v1/ask, from 0x1, in 0x3.');
});

test('the setting: a variable\'s name, set where the proxy starts, holding an https URL; none by default; and its value is never quoted', async () => {
  for (const [url, problem] of [
    ['https://hooks.example.com/T0K3N', undefined], ['http://127.0.0.1:1/x', undefined], ['http://localhost/x', undefined], ['http://[::1]/x', undefined],
    ['http://hooks.example.com/T0K3N', /https/], ['ftp://hooks.example.com/T0K3N', /https/], ['https://me:T0K3N@hooks.example.com', /user name/], ['T0K3N', /not a URL/], ['', /not a URL/],
  ] as const) {
    const found = saleWebhookProblem(url);
    if (problem === undefined) assert.equal(found, undefined, url);
    else assert.match(found!, problem);
    assert.equal(found?.includes('T0K3N') ?? false, false);
  }
  const file = (saleWebhookFromEnv?: unknown) => JSON.stringify({
    version: 1, upstream: { url: 'http://127.0.0.1:8080' }, payTo: SELLER, routes: [{ method: 'GET', path: '/', price: '0.01' }],
    refunds: { terms: 'None.', contact: 'mailto:a@example.com', windowDays: 0 }, ...(saleWebhookFromEnv === undefined ? {} : { saleWebhookFromEnv }),
  });
  assert.equal('saleWebhookFromEnv' in parseSellerConfig(file(), {}), false);
  assert.equal(parseSellerConfig(file('HOOK'), { HOOK: 'x' }).saleWebhookFromEnv, 'HOOK');
  for (const [value, said] of [
    ['https://hooks.example.com/T0K3N', /must be the name of an environment variable/], [7, /must be the name/], ['HOOK', /HOOK, and it is not set/],
    ['EVM_PRIVATE_KEY', /never sent to a webhook/], ['CDP_API_KEY_SECRET', /never sent to a webhook/],
  ] as const) {
    assert.throws(() => parseSellerConfig(file(value), { EVM_PRIVATE_KEY: 'x', CDP_API_KEY_SECRET: 'x' }), (error: Error) => {
      assert.ok(error instanceof SellerConfigError);
      assert.match(error.message, said);
      assert.equal(error.message.includes('T0K3N'), false);
      return true;
    });
  }
  // Set, and no use: the proxy does not start, says which variable, and leaves no ledger.
  const s = await shop(`http://hooks.example.com/${TOKEN}`);
  await assert.rejects(s.start(), (error: Error) => {
    assert.ok(error instanceof SellerStartRefused);
    assert.match(error.message, /SALE_WEBHOOK_URL.*https/);
    assert.equal(error.message.includes(TOKEN), false);
    return true;
  });
  assert.throws(() => readFileSync(s.ledger), /ENOENT/);
  // Left out: nothing is said of one.
  const none = await shop(undefined);
  const seller = await none.start();
  await none.buy(seller);
  await seller.confirm();
  assert.doesNotMatch(none.lines.join('\n'), /webhook/);
});
