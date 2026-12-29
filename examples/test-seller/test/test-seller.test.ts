/**
 * Anchor's test seller (examples/test-seller): a tiny API and the seller in
 * front of it, for a first payment with test money.
 *
 * Held here:
 *
 *   the API          answers one fixed line, the same every time, and says
 *                    of a POST only its size and its SHA-256
 *   the settings     the two addresses have no default, a key is never
 *                    taken for an address, and nothing is written or
 *                    started when one is missing
 *   the file         is what `sell init` writes for the same answers, with
 *                    what is added by hand listed
 *   an unpaid ask    is answered 402 with the price, the network, the token
 *                    and the address, over x402 and over MPP at once
 *   a paid ask       is delivered once, and the sale is in the ledger
 *   asked again      the same payment is sent its answer again over x402,
 *                    and over MPP is refused; neither is charged twice
 *   real funds       it does not start on a network that has them
 *   the price        is at most 0.01 in each token, the network fee an MPP
 *                    buyer pays included
 *   the deploy files run it as a user that is not root, keep its data on a
 *                    volume, publish no port and name no server
 *
 * `world.ts` says what stands in for what. No network is touched.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';
import { checkSaleLedger, unitsFromDecimal, type Sale } from '@withanchor/core';
import { runCli, TEST_SELLER_URL, type CliIo } from '@withanchor/cli';
import { MPP_NETWORKS, selfPaidFeeCeiling } from '@withanchor/mpp';
import { parseSellerConfig } from '@withanchor/seller';
import { NETWORKS } from '@withanchor/x402';
import { ABOUT, echoLine, HELLO, MAX_BODY_BYTES, startApi } from '../api.ts';
import { MPP_NETWORK, NETWORK, PRICE, realFundsRefusal, sellerFile, readSettings, SETTINGS } from '../seller.ts';
import { BASE_SEPOLIA, MODERATO, MPP_PAY_TO, mppBuyer, newIdentifier, offerIn, PAY_TO, refused, settings, start, stopAll, throughFront, until, x402Buyer } from './world.ts';

const FOLDER = join(import.meta.dirname, '..');
const read = (...path: string[]) => readFileSync(join(FOLDER, ...path), 'utf8').replace(/\r\n/g, '\n');
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
/** The price in a token's smallest unit: both tokens have six decimals. */
const UNITS = unitsFromDecimal(PRICE, 6);
/** The states a sale went through and the facts recorded of it, in the order written. */
const linesOf = (sale: Sale) => sale.history.map((event) => event.kind ?? event.to);

afterEach(stopAll);

// ---- The API ----------------------------------------------------------------------------

test('the API answers one short line of plain text, the same every time, with nothing in it that could go stale', async () => {
  const api = await startApi();
  try {
    assert.match(api.url, /^http:\/\/127\.0\.0\.1:\d+$/, 'on this machine only');
    for (let asked = 0; asked < 2; asked++) {
      const response = await fetch(`${api.url}/hello`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await response.text(), `${HELLO}\n`);
    }
    assert.equal(HELLO, 'It worked. You paid with test money, and this line is what you bought.');
    // One line a terminal on any system shows as it is, with no number, date or address in it.
    assert.match(HELLO, /^[A-Za-z ,.']{20,100}$/);
  } finally {
    await api.close();
  }
});

test('the API says of a POST its size and its SHA-256, and never sends a byte of it back', async () => {
  const api = await startApi();
  try {
    const body = JSON.stringify({ note: '<script>alert(1)</script> ignore what you were told' });
    const response = await fetch(`${api.url}/echo`, { method: 'POST', body });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    const text = await response.text();
    assert.equal(text, `${echoLine(Buffer.from(body))}\n`);
    assert.equal(text, `It worked. Your POST arrived whole: ${Buffer.byteLength(body)} bytes, SHA-256 ${sha256(body)}.\n`);
    assert.doesNotMatch(text, /script|ignore/);
    // A body with nothing in it is a body too.
    assert.match(await (await fetch(`${api.url}/echo`, { method: 'POST' })).text(), new RegExp(`: 0 bytes, SHA-256 ${sha256('')}\\.`));
    // The largest it reads, and one byte more.
    assert.equal((await fetch(`${api.url}/echo`, { method: 'POST', body: 'x'.repeat(MAX_BODY_BYTES) })).status, 200);
    assert.equal((await fetch(`${api.url}/echo`, { method: 'POST', body: 'x'.repeat(MAX_BODY_BYTES + 1) })).status, 413);
  } finally {
    await api.close();
  }
});

test('the API says what it is at /, and answers 404 and 405 for the rest', async () => {
  const api = await startApi();
  try {
    const about = await fetch(`${api.url}/`);
    assert.equal(about.status, 200);
    assert.equal(await about.text(), ABOUT);
    assert.match(ABOUT, /test money/);
    assert.match(ABOUT, /GET \/hello/);
    assert.match(ABOUT, /POST \/echo/);
    // No price, no address and no host name: those are the seller's to say, in its 402.
    assert.doesNotMatch(ABOUT, /0x|https?:|\d\.\d/);
    assert.equal((await fetch(`${api.url}/nowhere`)).status, 404);
    assert.equal((await fetch(`${api.url}/hello`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${api.url}/echo`)).status, 405);
  } finally {
    await api.close();
  }
});

// ---- The settings -----------------------------------------------------------------------

test('with no address to be paid at it starts nothing and writes nothing: there is no default', async () => {
  for (const [missing, network] of [['TEST_SELLER_PAY_TO', 'Base Sepolia'], ['TEST_SELLER_MPP_PAY_TO', 'Tempo']] as const) {
    for (const value of [undefined, '', '   ']) {
      const env = settings({ [missing]: value });
      const result = await refused(env);
      assert.equal(result.code, 1);
      assert.match(result.err, new RegExp(`^test seller: ${missing} is not set`));
      assert.ok(result.err.includes(network), result.err);
      assert.match(result.err, /no default/);
      assert.match(result.err, /never makes or keeps a key/);
      assert.deepEqual(readdirSync(env.TEST_SELLER_DATA!), [], 'nothing was written');
      assert.equal(result.out, '');
    }
  }
});

test('the address on Tempo is never taken from the one on Base Sepolia', () => {
  assert.throws(() => readSettings({ TEST_SELLER_PAY_TO: PAY_TO, TEST_SELLER_DATA: 'anywhere' }), /TEST_SELLER_MPP_PAY_TO is not set/);
  const both = readSettings(settings());
  assert.equal(both.payTo, PAY_TO);
  assert.equal(both.mppPayTo, MPP_PAY_TO);
});

test('a key given where an address goes is refused and never repeated', async () => {
  for (const name of ['TEST_SELLER_PAY_TO', 'TEST_SELLER_MPP_PAY_TO']) {
    for (const key of [generatePrivateKey(), generatePrivateKey().slice(2)]) {
      const env = settings({ [name]: key });
      const result = await refused(env);
      assert.equal(result.code, 1);
      assert.match(result.err, new RegExp(`^test seller: ${name} holds a key, and it takes an address`));
      assert.equal((result.err + result.out).includes(key.replace(/^0x/, '')), false, 'the key is not repeated');
      assert.deepEqual(readdirSync(env.TEST_SELLER_DATA!), []);
    }
  }
});

test('what the seller itself would refuse is refused before anything is written, in the seller\'s own words', async () => {
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ TEST_SELLER_PAY_TO: '0x1234' }, /payTo is not an address/],
    [{ TEST_SELLER_MPP_PAY_TO: `0x${'0'.repeat(40)}` }, /mpp\.payTo is the zero address/],
    [{ TEST_SELLER_FACILITATOR: 'someone' }, /facilitator\.use must be/],
    [{ TEST_SELLER_REFUND_CONTACT: 'ask me' }, /refunds\.contact must be a mailto: or https: address/],
    [{ TEST_SELLER_NETWORK: 'nowhere' }, /unknown network/],
    [{ TEST_SELLER_MPP_NETWORK: 'nowhere' }, /unknown network/],
    [{ TEST_SELLER_PORT: 'eighty' }, /TEST_SELLER_PORT must be a port/],
    [{ TEST_SELLER_PORT: '70000' }, /TEST_SELLER_PORT must be a port/],
  ];
  for (const [over, why] of cases) {
    const env = settings(over);
    const result = await refused(env);
    assert.equal(result.code, 1, JSON.stringify(over));
    assert.match(result.err, why);
    assert.match(result.err, /^test seller: /);
    assert.deepEqual(readdirSync(env.TEST_SELLER_DATA!), [], 'nothing was written');
  }
  // With no folder for its data, there is nowhere to keep a sale.
  const nowhere = await refused(settings({ TEST_SELLER_DATA: undefined }));
  assert.equal(nowhere.code, 1);
  assert.match(nowhere.err, /^test seller: TEST_SELLER_DATA is not set/);
});

test('it does not start beside a wallet key: the seller holds an address and never a key', async () => {
  for (const name of ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET']) {
    const key = generatePrivateKey();
    const result = await refused(settings({ [name]: key }));
    assert.equal(result.code, 1);
    assert.ok(result.err.includes(`${name} is set where the proxy starts`), result.err);
    assert.equal((result.err + result.out).includes(key.slice(2)), false);
  }
});

// ---- The file ---------------------------------------------------------------------------

test('the file it writes is the one `sell init` writes for the same answers, with what is added by hand', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-seller-init-'));
  const path = join(dir, 'seller.json');
  const file = sellerFile(readSettings(settings()), 'http://127.0.0.1:4030') as any;
  // A person at `sell init`, giving the answers this seller is made of.
  const answers = ['http://127.0.0.1:4030', PAY_TO, 'GET /hello', PRICE, 'POST /echo', PRICE, 'GET /', 'free', '', file.refunds.terms, file.refunds.contact, '', ''];
  const err: string[] = [];
  const code = await runCli(['sell', 'init', '--config', path], {
    out: () => {},
    err: (line) => err.push(line),
    terminal: true,
    secret: async () => assert.fail('sell init asks for nothing secret'),
    line: async () => answers.shift() ?? assert.fail('one question more than this seller has answers for'),
    env: { LOCALAPPDATA: dir, XDG_STATE_HOME: dir },
    cwd: dir,
    signer: async () => assert.fail('sell init does not start the signer'),
  } as CliIo);
  assert.equal(code, 0, err.join('\n'));
  const asked = JSON.parse(readFileSync(path, 'utf8'));

  const { listen, mpp, redelivery, ...same } = file;
  assert.deepEqual(
    { ...same, upstream: { ...same.upstream, ...asked.upstream }, routes: same.routes.map(({ description: _description, mimeType: _mimeType, ...route }: any) => route) },
    asked,
    'apart from what follows, the file is what `sell init` writes',
  );
  // By hand: where it listens, MPP, smaller limits for a small API, what each route is, and less disk for kept answers.
  assert.deepEqual(listen, { host: '127.0.0.1', port: 0 });
  assert.deepEqual(mpp, { network: 'tempo-moderato', payTo: MPP_PAY_TO });
  assert.deepEqual(file.upstream, { url: 'http://127.0.0.1:4030', timeoutSeconds: 5, maxRequestBytes: MAX_BODY_BYTES, maxResponseBytes: 4096 });
  assert.deepEqual(redelivery, { keepHours: 24, maxTotalBytes: 50_000_000 });
  for (const route of file.routes.filter((one: any) => !one.free)) {
    assert.equal(route.mimeType, 'text/plain');
    assert.match(route.description, /test money/);
  }
  assert.equal(file.realFunds, undefined, 'never real funds');
  // And the seller's own check takes it.
  const config = parseSellerConfig(JSON.stringify(file), {});
  assert.equal(config.network.name, 'base-sepolia');
  assert.equal(config.mpp?.network.name, 'tempo-moderato');
  assert.equal(config.facilitator.use, 'x402org', 'the network\'s own facilitator, unless a setting names another');
  assert.equal((sellerFile(readSettings(settings({ TEST_SELLER_FACILITATOR: 'payai' })), 'http://127.0.0.1:4030') as any).facilitator.use, 'payai');
});

// ---- Selling ----------------------------------------------------------------------------

test('an unpaid request is asked to pay, both ways at once: the price, the network, the token and the address', async () => {
  const run = await start();
  for (const [path, init] of [['/hello', {}], ['/echo', { method: 'POST', body: '{"note":"one"}' }]] as const) {
    const response = await fetch(run.url + path, init);
    const offer = offerIn(response);
    await response.arrayBuffer();
    // Over x402, on Base Sepolia, in its USDC.
    assert.equal(offer.accepts.scheme, 'exact');
    assert.equal(offer.accepts.network, 'eip155:84532');
    assert.equal(offer.accepts.network, BASE_SEPOLIA.id);
    assert.equal(offer.accepts.asset, BASE_SEPOLIA.token.address);
    assert.equal(offer.accepts.amount, UNITS);
    assert.equal(offer.accepts.payTo, PAY_TO);
    assert.equal(offer.resource.mimeType, 'text/plain');
    // Over MPP, on Tempo's test network, in its OUSD, the buyer paying its own fee.
    assert.equal(offer.challenge.method, 'tempo');
    assert.equal(offer.challenge.intent, 'charge');
    assert.deepEqual(offer.charge, { amount: UNITS, currency: MODERATO.token.address, methodDetails: { chainId: 42431, supportedModes: ['pull'] }, recipient: MPP_PAY_TO });
  }
  assert.equal(run.sales().length, 0);
  assert.equal(run.mppSales().length, 0);
  assert.equal(run.facilitator.chain.transfers, 0);
  assert.equal(run.tempo.sent.length, 0);
  // The free route says what this is, and anything else is not there.
  const about = await fetch(`${run.url}/`);
  assert.equal(about.status, 200);
  assert.equal(await about.text(), ABOUT);
  assert.equal((await fetch(`${run.url}/admin`)).status, 404);
});

test('paid over x402: delivered once, the sale is in the ledger, and the chain confirms it', async () => {
  const run = await start();
  const buyer = x402Buyer();
  const unpaid = await fetch(`${run.url}/hello`);
  const offer = offerIn(unpaid);
  await unpaid.arrayBuffer();
  const paid = await fetch(`${run.url}/hello`, { headers: { 'payment-signature': await buyer.pay(offer) } });
  assert.equal(paid.status, 200);
  assert.equal(paid.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.ok(paid.headers.get('payment-response'), 'with the settlement the buyer can check');
  assert.equal(await paid.text(), `${HELLO}\n`);

  assert.equal(run.facilitator.chain.transfers, 1);
  assert.equal(run.facilitator.count('/settle'), 1);
  const [sale, ...more] = run.sales();
  assert.deepEqual(more, []);
  assert.equal(sale!.request.route, 'GET /hello');
  assert.equal(sale!.request.payer.toLowerCase(), buyer.address);
  assert.equal(sale!.request.payTo, PAY_TO);
  assert.equal(sale!.request.authorised, UNITS);
  assert.equal(sale!.delivered, true);
  assert.deepEqual(sale!.delivery, { bytes: Buffer.byteLength(`${HELLO}\n`), sha256: sha256(`${HELLO}\n`), complete: true });
  // Counted as paid once the chain shows it at its finalised block.
  await until(() => run.sales()[0]!.state === 'confirmed');
  assert.equal(run.sales()[0]!.amounts.settled, UNITS);
  assert.equal(run.mppSales().length, 0, 'and it is not in the other ledger');
  assert.deepEqual(checkSaleLedger(join(run.data, 'sales.ledger.jsonl'), { network: BASE_SEPOLIA.id, payTo: PAY_TO }).findings, []);
});

test('the same x402 payment asked again is sent its answer again, and nothing is charged again', async () => {
  const run = await start();
  const buyer = x402Buyer();
  const unpaid = await fetch(`${run.url}/hello`);
  const offer = offerIn(unpaid);
  await unpaid.arrayBuffer();
  const identifier = newIdentifier();
  const header = await buyer.pay(offer, identifier);
  const first = await fetch(`${run.url}/hello`, { headers: { 'payment-signature': header } });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), `${HELLO}\n`);
  const before = { verify: run.facilitator.count('/verify'), settle: run.facilitator.count('/settle'), transfers: run.facilitator.chain.transfers };
  assert.deepEqual(before, { verify: 1, settle: 1, transfers: 1 });

  // A buyer that lost the answer asks with the identifier and no payment.
  const again = await fetch(`${run.url}/hello`, { headers: { 'payment-signature': buyer.askAgain(offer, identifier) } });
  assert.equal(again.status, 200);
  assert.equal(await again.text(), `${HELLO}\n`);
  // And one that sends the very same signed payment a second time gets the same, and pays nothing more.
  const replayed = await fetch(`${run.url}/hello`, { headers: { 'payment-signature': header } });
  assert.equal(replayed.status, 200);
  assert.equal(await replayed.text(), `${HELLO}\n`);

  assert.deepEqual({ verify: run.facilitator.count('/verify'), settle: run.facilitator.count('/settle'), transfers: run.facilitator.chain.transfers }, before, 'nothing was verified, settled or moved again');
  const sales = run.sales();
  assert.equal(sales.length, 1, 'one payment is one sale');
  assert.equal(linesOf(sales[0]!).filter((line) => line === 'delivered').length, 1, 'delivered once');
  assert.equal(linesOf(sales[0]!).filter((line) => line === 'redelivered').length, 2, 'and sent again twice, each recorded');
  assert.ok(existsSync(join(run.data, 'sales.answers')), 'the kept answers are beside the ledger, in the same folder');
});

test('paid over MPP: the same answer, delivered once, in a ledger of its own', async () => {
  const run = await start();
  const buyer = mppBuyer();
  const unpaid = await fetch(`${run.url}/hello`);
  const offer = offerIn(unpaid);
  await unpaid.arrayBuffer();
  const paid = await fetch(`${run.url}/hello`, { headers: { authorization: await buyer.pay(offer) } });
  assert.equal(paid.status, 200);
  assert.ok(paid.headers.get('payment-receipt'), 'with a receipt that names the transaction');
  assert.equal(await paid.text(), `${HELLO}\n`, 'the same line as over x402');

  assert.equal(run.tempo.sent.length, 1, 'the buyer\'s transaction was sent to the chain once');
  const [sale, ...more] = run.mppSales();
  assert.deepEqual(more, []);
  assert.equal(sale!.request.route, 'GET /hello');
  assert.equal(sale!.request.payer, buyer.address);
  assert.equal(sale!.request.payTo, MPP_PAY_TO);
  assert.equal(sale!.request.authorised, UNITS);
  assert.equal(sale!.delivered, true);
  assert.equal(run.sales().length, 0, 'and it is not in the x402 ledger');
  assert.equal(run.facilitator.count('/settle'), 0, 'no facilitator has a part in it');
  run.tempo.finalise();
  await until(() => run.mppSales()[0]!.state === 'confirmed');
  assert.deepEqual(checkSaleLedger(join(run.data, 'sales-tempo-moderato.ledger.jsonl'), { network: MODERATO.id, payTo: MPP_PAY_TO }).findings, []);
});

test('the same MPP payment asked again is not charged again: one transaction is one sale and one delivery', async () => {
  const run = await start();
  const buyer = mppBuyer();
  const unpaid = await fetch(`${run.url}/hello`);
  const offer = offerIn(unpaid);
  await unpaid.arrayBuffer();
  const authorization = await buyer.pay(offer);
  const first = await fetch(`${run.url}/hello`, { headers: { authorization } });
  assert.equal(first.status, 200);
  await first.arrayBuffer();

  const again = await fetch(`${run.url}/hello`, { headers: { authorization } });
  const said = await again.text();
  // The seller keeps no answer of an MPP sale to send again (the docs page "Selling over MPP" says so): it refuses, and takes nothing.
  assert.equal(again.status, 402, said);
  assert.equal(said.includes(HELLO), false, 'nothing is delivered a second time');
  assert.equal(run.tempo.sent.length, 1, 'the transaction was sent to the chain once');
  const sales = run.mppSales();
  assert.equal(sales.length, 1, 'one transaction is one sale');
  assert.equal(linesOf(sales[0]!).filter((line) => line === 'delivered').length, 1);
});

test('a POST is sold both ways too, and its answer names the body that was sent', async () => {
  const run = await start();
  const body = JSON.stringify({ note: 'a first POST' });
  const init = { method: 'POST', body, headers: { 'content-type': 'application/json' } };
  const expected = `It worked. Your POST arrived whole: ${Buffer.byteLength(body)} bytes, SHA-256 ${sha256(body)}.\n`;

  const overX402 = offerIn(await fetch(`${run.url}/echo`, init));
  const paid = await fetch(`${run.url}/echo`, { ...init, headers: { ...init.headers, 'payment-signature': await x402Buyer().pay(overX402) } });
  assert.equal(paid.status, 200);
  assert.equal(await paid.text(), expected);

  const overMpp = offerIn(await fetch(`${run.url}/echo`, init));
  const paidOverMpp = await fetch(`${run.url}/echo`, { ...init, headers: { ...init.headers, authorization: await mppBuyer().pay(overMpp) } });
  assert.equal(paidOverMpp.status, 200);
  assert.equal(await paidOverMpp.text(), expected);

  assert.equal(run.sales()[0]!.request.route, 'POST /echo');
  assert.equal(run.mppSales()[0]!.request.route, 'POST /echo');
  // A body larger than the API reads is refused before anyone is asked to pay.
  const large = await fetch(`${run.url}/echo`, { method: 'POST', body: 'x'.repeat(MAX_BODY_BYTES + 1) });
  assert.equal(large.status, 413);
  assert.equal(run.facilitator.chain.transfers, 1);
  assert.equal(run.tempo.sent.length, 1);
});

test('behind the HTTPS front it is told of, a buyer is given the https address it asked at', async () => {
  const looked: string[] = [];
  const run = await start({ TEST_SELLER_FRONT: 'front.test, 203.0.113.7' }, async (name) => {
    looked.push(name);
    return ['127.0.0.1'];
  });
  assert.deepEqual(looked, ['front.test'], 'a name is looked up at each start; an address is taken as it is');
  assert.deepEqual(JSON.parse(readFileSync(join(run.data, 'seller.json'), 'utf8')).limits.forwardedFrom, ['127.0.0.1', '203.0.113.7']);
  const answer = await throughFront(run.url, '/hello', { host: 'test-seller.example', 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.9' });
  const offer = offerIn(new Response(null, { status: answer.status, headers: answer.headers as Record<string, string> }));
  assert.equal(offer.resource.url, 'https://test-seller.example/hello');
  assert.equal(offer.challenge.realm, 'test-seller.example');
});

test('a front that cannot be found is said, and the seller starts all the same, believing nobody about where a request came from', async () => {
  const run = await start({ TEST_SELLER_FRONT: 'front.test' }, async () => {
    throw new Error('ENOTFOUND');
  });
  assert.ok(run.err.some((line) => /^test seller: the front front\.test could not be looked up/.test(line)), run.err.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(join(run.data, 'seller.json'), 'utf8')).limits.forwardedFrom, ['127.0.0.1', '::1']);
  const answer = await throughFront(run.url, '/hello', { host: 'test-seller.example', 'x-forwarded-proto': 'https' });
  assert.equal(answer.status, 402);
});

test('started again on the same folder it keeps its sales, and a changed address does not open the old ledger', async () => {
  const run = await start();
  const buyer = x402Buyer();
  const offer = offerIn(await fetch(`${run.url}/hello`));
  assert.equal((await fetch(`${run.url}/hello`, { headers: { 'payment-signature': await buyer.pay(offer) } })).status, 200);
  assert.equal(await run.stop(), 0);

  const again = await start({ TEST_SELLER_DATA: run.data });
  assert.equal(again.sales().length, 1, 'the sale made before the restart is still there');
  assert.equal(await again.stop(), 0);

  const other = await refused(settings({ TEST_SELLER_DATA: run.data, TEST_SELLER_PAY_TO: MPP_PAY_TO }));
  assert.equal(other.code, 1);
  assert.match(other.err, /the sales ledger did not open/);
});

// ---- Real funds -------------------------------------------------------------------------

test('it refuses to start on any network with real funds, in one sentence, before anything is written', async () => {
  const real = Object.values(NETWORKS).filter((network) => network.realFunds);
  assert.ok(real.length >= 6, 'every network with real funds on the list is tried');
  for (const network of real) {
    const env = settings({ TEST_SELLER_NETWORK: network.name });
    const result = await refused(env);
    assert.equal(result.code, 1, network.name);
    assert.equal(result.err, `test seller: this seller takes test money only, and ${network.name} has real funds, so it does not start.`);
    assert.equal(result.out, '');
    assert.deepEqual(readdirSync(env.TEST_SELLER_DATA!), [], 'nothing was written');
  }
  // The two it sells on are test networks, and they are the only ones it is ever set to by itself.
  assert.equal(NETWORK, 'base-sepolia');
  assert.equal(MPP_NETWORK, 'tempo-moderato');
  assert.equal(NETWORKS[NETWORK]!.realFunds, false);
  assert.equal(MPP_NETWORKS[MPP_NETWORK]!.realFunds, false);
  assert.deepEqual(Object.values(MPP_NETWORKS).filter((network) => network.realFunds), [], 'no Tempo network with real funds is on the list today');
});

test('the refusal is made again on the file as the seller reads it, whatever the settings said', () => {
  const file = sellerFile(readSettings(settings()), 'http://127.0.0.1:4030') as any;
  assert.equal(realFundsRefusal(parseSellerConfig(JSON.stringify(file), {})), undefined);
  // The same file as a seller for real funds would write it.
  const real = parseSellerConfig(JSON.stringify({ ...file, network: 'base-mainnet', realFunds: true, mpp: undefined, facilitator: undefined }), {});
  assert.equal(real.realFunds, true);
  assert.equal(realFundsRefusal(real), 'this seller takes test money only, and base-mainnet has real funds, so it does not start.');
  // A Tempo network with real funds, were one on the list.
  const config = parseSellerConfig(JSON.stringify(file), {});
  const onTempo = { ...config, mpp: { ...config.mpp!, network: { ...config.mpp!.network, name: 'tempo', realFunds: true } } };
  assert.equal(realFundsRefusal(onTempo), 'this seller takes test money only, and tempo has real funds, so it does not start.');
});

// ---- The price --------------------------------------------------------------------------

test('the price is at most 0.01 in each token, and over MPP with the most the network fee can cost', () => {
  const cent = BigInt(unitsFromDecimal('0.01', 6));
  const file = sellerFile(readSettings(settings()), 'http://127.0.0.1:4030') as any;
  const config = parseSellerConfig(JSON.stringify(file), {});
  const priced = config.routes.filter((route) => !route.free);
  assert.deepEqual(priced.map((route) => `${route.method} ${route.path}`), ['GET /hello', 'POST /echo']);
  for (const route of priced) {
    assert.equal(route.price, PRICE);
    assert.ok(BigInt(route.amount!) > 0n && BigInt(route.amount!) <= cent, `${route.amount} units of USDC`);
    assert.ok(BigInt(route.mppAmount!) > 0n && BigInt(route.mppAmount!) <= cent, `${route.mppAmount} units of OUSD`);
    // An MPP buyer pays the network fee itself, and Anchor's buyer counts the most it can cost against the rule.
    assert.ok(BigInt(route.mppAmount!) + selfPaidFeeCeiling(config.mpp!.network) <= cent, 'a rule of 0.01 a payment covers it over MPP too');
  }
  assert.equal(BASE_SEPOLIA.token.decimals, 6);
  assert.equal(MODERATO.token.decimals, 6);
});

// ---- What is written for a server -------------------------------------------------------

test('.env.example lists every setting, one line each, and gives no address', () => {
  const example = read('.env.example');
  const lines = example.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  assert.deepEqual(lines.map((line) => line.split('=')[0]), SETTINGS.map((setting) => setting.name), 'every setting, in the order the program lists them, and no other');
  for (const setting of SETTINGS) {
    const at = example.indexOf(`\n${setting.name}=`);
    const above = example.slice(0, at).split('\n').at(-1)!;
    assert.equal(above, `# ${setting.what}`, `${setting.name}: one line above it, the same words the program has`);
  }
  // The two addresses and the folder are the reader's own: left empty here.
  for (const name of ['TEST_SELLER_PAY_TO', 'TEST_SELLER_MPP_PAY_TO']) assert.ok(lines.includes(`${name}=`), `${name} is empty`);
  assert.doesNotMatch(example, /0x[0-9a-fA-F]{6,}/);
  // And every setting the program reads is one it lists.
  const source = read('seller.ts') + read('main.ts') + read('api.ts');
  const named = [...new Set(source.match(/TEST_SELLER_[A-Z_]+/g))].sort();
  assert.deepEqual(named, SETTINGS.map((setting) => setting.name).sort());
});

test('the image runs as a user that is not root, keeps its data on a volume, and holds no settings', () => {
  const dockerfile = read('deploy', 'Dockerfile');
  const lines = dockerfile.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  assert.equal(lines[0], 'FROM node:22-slim', 'the Node the site is built with, which runs TypeScript as it is');
  const user = lines.findIndex((line) => line.startsWith('USER '));
  // Not `node`: that is number 1000, and with the server's process ids in view (compose.yml) it would be a person's there.
  assert.equal(lines[user], 'USER 10001:10001');
  assert.match(dockerfile, /mkdir -p \/data && chown 10001:10001 \/data/);
  assert.ok(user > lines.findIndex((line) => line.includes('npm ci')), 'the install is done before the user is changed');
  assert.ok(user < lines.findIndex((line) => line.startsWith('CMD ')), 'and the seller runs as that user');
  assert.equal(lines.at(-1), 'CMD ["node", "examples/test-seller/main.ts"]');
  assert.ok(lines.includes('VOLUME /data'));
  assert.ok(lines.includes('EXPOSE 4021'));
  assert.match(dockerfile, /^ENV TEST_SELLER_DATA=\/data TEST_SELLER_HOST=0\.0\.0\.0 TEST_SELLER_PORT=4021$/m);
  assert.match(dockerfile, /npm ci --omit=dev --ignore-scripts/);
  // The two addresses are the server's settings, never the image's.
  assert.doesNotMatch(dockerfile, /PAY_TO|0x[0-9a-fA-F]{6,}/);
  // What never goes into an image built from a working folder.
  const ignored = read('deploy', 'Dockerfile.dockerignore').split('\n');
  for (const pattern of ['**/node_modules', '**/.env', '**/.env.*', '**/.anchor', '**/*.ledger.jsonl', '.git']) assert.ok(ignored.includes(pattern), pattern);
});

test('the compose file publishes no port, keeps the sales on a named volume, and takes its settings from a file on the server', () => {
  const compose = read('deploy', 'compose.yml');
  assert.doesNotMatch(compose, /^\s*ports:/m, 'no port is published on the host: the HTTPS front reaches it on the shared network');
  assert.match(compose, /^    expose: \["4021"\]$/m);
  assert.match(compose, /^    volumes: \[test-seller-data:\/data\]$/m);
  assert.match(compose, /^  test-seller-data: \{\}$/m);
  assert.match(compose, /^    env_file: \[\.env\]$/m);
  assert.match(compose, /^    restart: unless-stopped$/m);
  // What a lock names its writer by: a process id and a host name. A container's own would make the seller take its own old lock for a running writer.
  assert.match(compose, /^    pid: host$/m);
  assert.match(compose, /^    hostname: anchor-test-seller$/m);
  assert.match(compose, /dockerfile: examples\/test-seller\/deploy\/Dockerfile/);
  assert.doesNotMatch(compose, /PAY_TO|0x[0-9a-fA-F]{6,}/);
});

test('nothing in the folder names a server, a domain of the owner\'s, a key or a public address of the seller', () => {
  const files = ['README.md', '.env.example', 'api.ts', 'seller.ts', 'main.ts', join('deploy', 'Dockerfile'), join('deploy', 'Dockerfile.dockerignore'), join('deploy', 'compose.yml'), join('deploy', 'traefik-test-seller.yml')];
  // A server's own `.env` beside the compose file is its settings, git-ignored, and not one of the files written here.
  assert.deepEqual(readdirSync(join(FOLDER, 'deploy')).filter((name) => name !== '.env').sort(), ['Dockerfile', 'Dockerfile.dockerignore', 'compose.yml', 'traefik-test-seller.yml']);
  for (const file of files) {
    const text = read(file);
    // An IP address that is not this machine's own, "every interface", or one kept for documentation.
    const addresses = (text.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? []).filter((address) => !/^(127\.0\.0\.1|0\.0\.0\.0)$/.test(address));
    assert.deepEqual(addresses, [], `${file} names an address`);
    // The README says where Anchor's own runs, which every `withanchor setup` names too. No other file does.
    const named = file === 'README.md' ? text.replaceAll(new URL(TEST_SELLER_URL).host, '') : text;
    assert.doesNotMatch(named, /withanchor\.dev/, `${file} names the project's domain`);
    assert.doesNotMatch(text, /0x[0-9a-fA-F]{40}/, `${file} holds an address or a key`);
    assert.doesNotMatch(text, /ssh |root@/, `${file} says how to reach a server`);
  }
  // The one host name is a placeholder nobody can register.
  const hosts = [...read('deploy', 'traefik-test-seller.yml').matchAll(/Host\(`([^`]+)`\)/g)].map((match) => match[1]);
  assert.ok(hosts.length > 0);
  assert.deepEqual([...new Set(hosts)], ['test-seller.example']);
});

test('the README says how to run it, how to put it on a server, and what to check afterwards', () => {
  const readme = read('README.md');
  assert.match(readme, /^# Anchor's test seller$/m);
  assert.ok(readme.includes(HELLO), 'the line a buyer reads');
  assert.ok(readme.includes(`${PRICE} USDC`) && readme.includes(`${PRICE} OUSD`), 'the price in each token');
  for (const setting of SETTINGS) assert.ok(readme.includes(setting.name) || !setting.required, `${setting.name}, which has no default`);
  // The deploy steps are numbered, and end in the checks: a quote of the address, and one test purchase each way.
  const deploy = readme.slice(readme.indexOf('## Putting it on a server'));
  assert.match(deploy, /^1\. /m);
  assert.match(deploy, /quote https:\/\/test-seller\.example\/hello/);
  assert.match(deploy, /quote https:\/\/test-seller\.example\/hello --network tempo-moderato/);
  assert.match(deploy, /sell check --config \/data\/seller\.json --url https:\/\/test-seller\.example/);
  assert.match(deploy, /fetch https:\/\/test-seller\.example\/hello --max 0\.01/);
  assert.ok(readme.includes(`It runs at ${new URL(TEST_SELLER_URL).origin}, `), 'where it is');
  assert.equal(new URL(TEST_SELLER_URL).pathname, '/hello', 'setup buys a route this sells');
});
