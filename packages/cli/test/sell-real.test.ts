/**
 * `withanchor sell setup --real-funds` (0.2.0 plan, step 6.3): from a seller
 * that works on the test networks to a second one for real USDC on Base.
 *
 * Nothing here is real money and nothing leaves this machine. The command,
 * the files, the proxy on a loopback port, the sales ledger in the `funds`
 * folder of a scratch state folder, and the official client's check are real.
 * The person, the API, the facilitator, the chain and the webhook are stood
 * in for (sell-setup-world.ts), and a buyer's key is made up in the test.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { SaleLedger, type Sale } from '@withanchor/core';
import { parseSellerConfig, type SellerConfig } from '@withanchor/seller';
import { Interrupted } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sellerDir, type CliIo } from '../src/index.ts';
import { salesLedgerFor } from '../src/sell.ts';
import { address, CONTACT, everyOption, freePort, holdPort, LONG, PAY_TO, shop, until, type Selling, type Shop } from './sell-setup-world.ts';

const BASE = networkNamed('base-mainnet');
/** Where the real money of these tests would go. */
const REAL_PAY_TO = address();
const KEY = `0x${'5e'.repeat(32)}`; // Nobody's: made up here, and it opens nothing.
const DOMAIN = 'api.example.com';
const WORD = 'base-mainnet';

let s: Shop;
let port: number;
beforeEach(async () => {
  s = await shop();
  port = await freePort();
});
afterEach(() => s.close());

const real = (name = 'default') => join(sellerDir(`${name}-real-funds`, s.env), 'seller.json');
const setup = (...more: string[]) => ['sell', 'setup', '--real-funds', ...more];
/** What a person types when one price is asked about: the address, the price, the terms, the contact, the days, the name. */
const typed = (over: Partial<Record<'payTo' | 'price' | 'terms' | 'contact' | 'days' | 'word', string>> = {}) => [over.payTo ?? REAL_PAY_TO, over.price ?? '', over.terms ?? '', over.contact ?? '', over.days ?? '', over.word ?? WORD];
const sellerFile = (over: Record<string, unknown> = {}) => ({
  version: 1,
  upstream: { url: s.apiUrl },
  listen: { host: '127.0.0.1', port },
  network: 'base-sepolia',
  payTo: PAY_TO,
  routes: [{ method: 'GET', path: '/v1/search', price: '0.01' }],
  refunds: { terms: 'Refunded in full.', contact: `mailto:${CONTACT}`, windowDays: 7 },
  ...over,
});
/** A test seller that is there. Written with odd spaces, so that a file written again would show. */
function given(over: Record<string, unknown> = {}, path = s.path): string {
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(sellerFile(over), null, 3)}\n\n`;
  writeFileSync(path, text);
  return text;
}
const text = (path: string) => readFileSync(path, 'utf8');
const nothingReal = () => {
  assert.equal(existsSync(dirname(real())), false, 'a folder for real funds was made');
  assert.equal(existsSync(join(dirname(dirname(s.dir)), 'funds')), false, 'a ledger for real funds was made');
};
const noStart: Partial<CliIo> = { stopSeller: async () => assert.fail('the proxy was started') };
const ledgerOf = (payTo = REAL_PAY_TO, env = s.env) => salesLedgerFor('', { network: BASE, payTo }, env);
const sales = (payTo = REAL_PAY_TO, at = ledgerOf(payTo)): Sale[] => SaleLedger.read(at, { network: { id: BASE.id, realFunds: true }, payTo });

/** One purchase as a buyer makes it, signed with a key made here. The facilitator and the chain are stand-ins. */
async function buy(url: string): Promise<{ status: number; body: string; payer: string }> {
  const offer = await fetch(url);
  await offer.arrayBuffer();
  assert.equal(offer.status, 402);
  const accepted = JSON.parse(Buffer.from(offer.headers.get('payment-required')!, 'base64').toString()).accepts[0];
  assert.deepEqual([accepted.network, accepted.payTo, accepted.asset], [BASE.id, REAL_PAY_TO, BASE.token.address]);
  const account = privateKeyToAccount(generatePrivateKey());
  const now = Math.floor(Date.now() / 1000);
  const authorization = { from: account.address, to: accepted.payTo, value: accepted.amount, validAfter: String(now - 5), validBefore: String(now + 60), nonce: `0x${randomBytes(32).toString('hex')}` };
  const signature = await account.signTypedData({
    domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: BASE.chainId, verifyingContract: accepted.asset },
    types: { TransferWithAuthorization: [['from', 'address'], ['to', 'address'], ['value', 'uint256'], ['validAfter', 'uint256'], ['validBefore', 'uint256'], ['nonce', 'bytes32']].map(([name, type]) => ({ name: name!, type: type! })) },
    primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) } as never,
  });
  const header = Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { signature, authorization } })).toString('base64');
  const answer = await fetch(url, { headers: { 'payment-signature': header } });
  return { status: answer.status, body: await answer.text(), payer: account.address };
}

async function webhook() {
  const got: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    got.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { got, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/T0K3N`, close: () => (server.closeAllConnections(), server.close()) };
}

test('the whole way: sell setup on the test networks, then real funds from it; a sale is recorded as real and told to the webhook; the test seller is not changed by a byte', { timeout: LONG * 2 }, async () => {
  const hook = await webhook();
  try {
    assert.equal((await s.run([...everyOption(s, port)], { terminal: false })).code, 0);
    const before = new Map(readdirSync(s.dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => [join(one.parentPath, one.name), text(join(one.parentPath, one.name))]));
    assert.ok(before.size >= 3, 'the file, two ledgers, the secret');
    s.env.SALE_WEBHOOK_URL = hook.url;
    const ran = await s.run(setup('--sale-webhook', 'SALE_WEBHOOK_URL'), {
      typed: typed({ price: '0.02' }),
      while: async (url) => {
        assert.equal(url, `http://127.0.0.1:${port}`);
        const bought = await buy(`${url}/v1/search`);
        assert.equal(bought.status, 200, bought.body);
        await until(() => sales()[0]?.state === 'confirmed', 'the sale to be confirmed');
        await until(() => hook.got.length === 1, 'the message');
        assert.equal(hook.got[0]!.payer, bought.payer);
      },
    });
    if (process.env.SHOW_RUN) console.log(ran.all);
    assert.equal(ran.code, 0, ran.all);
    assert.deepEqual(s.file(real()), {
      version: 1,
      upstream: { url: s.apiUrl, timeoutSeconds: 15, maxRequestBytes: 1_000_000, maxResponseBytes: 5_000_000 },
      listen: { host: '127.0.0.1', port },
      network: 'base-mainnet',
      realFunds: true,
      payTo: REAL_PAY_TO,
      facilitator: { use: 'payai' },
      delivery: 'included',
      routes: [{ method: 'GET', path: '/v1/search', price: '0.02' }, { method: 'POST', path: '/v1/search', price: '0.02' }],
      refunds: { terms: 'Refunded in full if the API fails after payment.', contact: `mailto:${CONTACT}`, windowDays: 7 },
      limits: { perSource: { requests: 120, seconds: 60 }, perBuyer: { requests: 60, seconds: 60 }, blockedBuyers: [], forwardedFrom: ['127.0.0.1', '::1'] },
      saleWebhookFromEnv: 'SALE_WEBHOOK_URL',
    });
    assert.deepEqual([...before.keys()].map((path) => text(path)), [...before.values()], 'the test seller was changed');
    assert.deepEqual([hook.got[0]!.real_funds, hook.got[0]!.network, hook.got[0]!.amount], [true, 'base-mainnet', '0.02']);
    assert.equal(ran.all.includes('T0K3N'), false, 'the webhook\'s address was shown');

    // What the person is told, before the name is typed and after.
    const [asked, after] = ran.all.split(ran.asked.at(-1)!) as [string, string];
    for (const said of [
      /real USDC on Base/, /Anchor holds no key for that address\. Nobody can call a payment back/, /At an address an exchange gave you, or one whose key/, new RegExp(`The test seller is paid at ${PAY_TO}`),
      /MPP is left out: real funds on Tempo are not supported/, /through PayAI's facilitator\. x402\.org's, which the test seller uses, is for test networks only/,
      new RegExp(`/v1/search by GET or POST: 0\\.02 USDC a request, paid to ${REAL_PAY_TO}`), /Refunds: "Refunded in full if the API fails after payment\." Asked for at mailto:refunds@example\.com, within 7 days/,
    ]) assert.match(asked, said);
    assert.match(after, /ON SALE FOR REAL FUNDS, on base-mainnet:/);
    assert.match(after, /No payment was made, so no sale with real USDC has been shown to work/);
    assert.match(after, /sell check --url <public address> --seller default-real-funds/);
    assert.match(after, /Paid to 0x\w{40}\. Anchor has no key for it/);
    assert.ok(after.includes(`${ledgerOf()}.lock`));
    assert.doesNotMatch(ran.out, /has been proven|test purchase|Buy one yourself/);
    // `sell start` and `sell check` have lines of their own that are longer.
    for (const line of ran.out.split('\n')) if (!line.includes(s.own) && !/^(Selling |Limits: |Checking |This shows )/.test(line)) assert.ok(line.length <= 130, `too wide: ${line}`);

    // The books are the seller's own afterwards.
    const earned = await s.run(['sell', 'earnings', '--seller', 'default-real-funds'], { terminal: false });
    assert.match(earned.out, /0\.02/);
    assert.equal(s.sales().length, 0);
  } finally {
    hook.close();
  }
});

test('every setting of the test seller is in the new file, and only the network, the address, the facilitator and MPP are not', { timeout: LONG }, async () => {
  const example = { type: 'object', properties: { query: { type: 'string' } }, examples: [{ query: 'weather' }] };
  const env = { ...s.env, UPSTREAM_AUTHORIZATION: 'made-up' };
  s.env.UPSTREAM_AUTHORIZATION = 'made-up';
  const all = {
    upstream: { url: s.apiUrl, headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' }, timeoutSeconds: 9, maxRequestBytes: 1234, maxResponseBytes: 5678 },
    listen: { host: 'localhost', port },
    mpp: { network: 'tempo-moderato', payTo: PAY_TO },
    delivery: 'facilitator',
    routes: [
      { method: 'GET', path: '/v1/search', price: '0.01', description: 'Search', mimeType: 'application/json', outputSchema: 'out.json' },
      { method: 'POST', path: '/v1/ask', price: '0.25', flow: 'upfront', inputSchema: 'schemas/in.json' },
      { method: 'GET', path: '/health', free: true, description: 'Up or not' },
    ],
    listing: { name: 'A shop', domain: 'api.example.com', type: 3, category: 'search', tags: ['one'] },
    limits: { perSource: false, perBuyer: { requests: 5, seconds: 7 }, blockedBuyers: [address().toLowerCase()], forwardedFrom: ['10.0.0.1'] },
    redelivery: { keepHours: 5, maxTotalBytes: 99_999 },
  };
  const before = given(all);
  mkdirSync(join(s.dir, 'schemas'));
  for (const file of ['out.json', 'schemas/in.json']) writeFileSync(join(s.dir, file), JSON.stringify(example));
  const ran = await s.run(setup(), { typed: [REAL_PAY_TO, '', '', '', '', '', WORD], stopAtOnce: true });
  assert.ok(existsSync(real()), ran.all);
  const strip = ({ network: _n, realFunds: _r, payTo: _p, facilitator: _f, mpp: _m, routes, ...rest }: SellerConfig) => ({ ...rest, routes: routes.map(({ mppAmount: _a, ...route }) => route) });
  const [was, is] = [parseSellerConfig(before, env), parseSellerConfig(text(real()), env)];
  assert.deepEqual(strip(is), strip(was));
  assert.deepEqual([is.realFunds, is.mpp, is.facilitator.use, is.payTo], [true, undefined, 'payai', REAL_PAY_TO]);
  for (const file of ['out.json', 'schemas/in.json']) assert.equal(text(join(dirname(real()), file)), JSON.stringify(example));
  assert.equal(text(s.path), before);
  assert.equal(ran.all.includes('made-up'), false);
  assert.equal(text(real()).includes('made-up'), false);
});

test('a facilitator that takes real funds is kept, and another is an option; Coinbase\'s needs its credential here', { timeout: LONG }, async () => {
  given({ facilitator: { url: 'https://facilitator.example.com' } });
  await s.run(setup(), { typed: typed(), stopAtOnce: true });
  assert.deepEqual(s.file(real()).facilitator, { url: 'https://facilitator.example.com' });
  const other = join(sellerDir('two', s.env), 'seller.json');
  given({ facilitator: { use: 'payai' } }, other);
  const without = await s.run(setup('--seller', 'two', '--facilitator', 'coinbase'), { io: noStart });
  assert.equal(without.code, 1);
  assert.match(without.err, /CDP_API_KEY_ID and CDP_API_KEY_SECRET are not set.*Nothing was written/);
  assert.deepEqual(without.asked, []);
  const ran = await s.run(setup('--seller', 'two'), { typed: typed(), stopAtOnce: true });
  assert.deepEqual(s.file(real('two')).facilitator, { use: 'payai' });
  assert.doesNotMatch(ran.out, /x402\.org's, which/);
});

test('the network\'s name is typed: anything else writes nothing and starts nothing', { timeout: LONG }, async () => {
  const before = given();
  for (const word of ['', 'y', 'yes', 'base', 'base-sepolia', 'BASE-MAINNET', 'base-mainnet.', 'base mainnet']) {
    const ran = await s.run(setup(), { typed: typed({ word }), io: noStart });
    assert.equal(ran.code, 1, `${word}: ${ran.all}`);
    assert.match(ran.err, /that is not base-mainnet\. Nothing was written/);
    nothingReal();
  }
  assert.equal(text(s.path), before);
  assert.deepEqual(readdirSync(s.dir), ['seller.json']);
});

test('without a terminal it is exit 2 with nothing written, whatever the options, and also when there is a seller for real funds', { timeout: LONG }, async () => {
  given();
  for (const more of [[], ['--port', String(port)], ['--deploy', DOMAIN], ['--url', 'https://api.example.com']]) {
    const ran = await s.run(setup(...more), { terminal: false, io: noStart });
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err, /needs a person at a terminal, and there is none\. Nothing was written/);
    nothingReal();
  }
  const nobody = await s.run(setup(), { io: { ...noStart, line: undefined } });
  assert.equal(nobody.code, 2);
  given({ network: 'base-mainnet', realFunds: true }, real());
  assert.equal((await s.run(setup(), { terminal: false, io: noStart })).code, 2);
});

test('no way in but a test seller that parses: with none, a broken one or one for real funds it stops, and says what comes first', { timeout: LONG }, async () => {
  const none = await s.run(setup(), { io: noStart });
  assert.equal(none.code, 1);
  assert.match(none.err, /there is no test seller at .*run "npx @withanchor\/cli(@beta)? sell setup" first.*Nothing was written/);
  for (const broken of ['{', '[]', JSON.stringify(sellerFile({ routes: [] })), JSON.stringify(sellerFile({ colour: 'red' }))]) {
    mkdirSync(s.dir, { recursive: true });
    writeFileSync(s.path, broken);
    const ran = await s.run(setup(), { io: noStart });
    assert.equal(ran.code, 1, broken);
    assert.match(ran.err, /the test seller cannot be read: .*sell setup" first/);
    assert.equal(text(s.path), broken);
  }
  given({ network: 'base-mainnet', realFunds: true });
  const already = await s.run(setup(), { io: noStart });
  assert.equal(already.code, 1);
  assert.match(already.err, /is a seller for real funds already/);
  given({ routes: [{ method: 'GET', path: '/', free: true }] });
  assert.match((await s.run(setup(), { io: noStart })).err, /no priced route/);
  nothingReal();
});

test('the address: never taken over by Enter, refused when it is a key or mistyped, and the test one only when it is typed', { timeout: LONG }, async () => {
  given();
  const key = await s.run(setup(), { typed: [KEY], io: noStart });
  assert.equal(key.code, 1);
  assert.match(key.err, /that is a key/);
  assert.equal(key.all.includes(KEY.slice(2)), false);
  nothingReal();
  // A letter in the wrong case is a mistyped address.
  const at = [...PAY_TO].findIndex((letter, i) => i > 1 && /[a-f]/i.test(letter));
  const mistyped = PAY_TO.slice(0, at) + (PAY_TO[at] === PAY_TO[at]!.toLowerCase() ? PAY_TO[at]!.toUpperCase() : PAY_TO[at]!.toLowerCase()) + PAY_TO.slice(at + 1);
  const ran = await s.run(setup(), { typed: ['', 'the same', mistyped, `0x${'0'.repeat(40)}`, ...typed({ payTo: PAY_TO })], stopAtOnce: true });
  assert.match(ran.out, /there is no default here/);
  assert.match(ran.out, /wrong checksum/);
  assert.match(ran.out, /zero address/);
  assert.equal(s.file(real()).payTo, PAY_TO);
  assert.doesNotMatch(ran.asked[0]!, /\[/);
  const lower = await s.run(setup('--config', (given({}, join(s.cwd, 'shop.json')), 'shop.json')), { typed: typed({ payTo: REAL_PAY_TO.toLowerCase() }), stopAtOnce: true });
  assert.match(lower.out, /does not show a mistyped digit/);
  // Kept beside the file that was named, and named by its own path.
  assert.equal(s.file(join(s.cwd, 'shop-real-funds', 'seller.json')).payTo, REAL_PAY_TO.toLowerCase());
});

test('prices and refund terms: each shown, kept with Enter or changed, and held to the parser; a free route stays free', { timeout: LONG }, async () => {
  given({
    routes: [
      { method: 'GET', path: '/v1/a', price: '0.01' }, { method: 'POST', path: '/v1/a', price: '0.01' }, { method: 'GET', path: '/v1/b', price: '1' }, { method: 'POST', path: '/v1/b', price: '2.50' }, { method: 'GET', path: '/up', free: true },
    ],
  });
  const ran = await s.run(setup(), { typed: [REAL_PAY_TO, '', '0', '0.0000001', '$3', '', 'No refunds after a week.', 'nowhere', 'help@example.com', '400', '14', WORD], stopAtOnce: true });
  assert.ok(existsSync(real()), ran.all);
  assert.deepEqual(ran.asked.slice(1, 6).map((one) => one.trim()), [
    'The price of GET or POST /v1/a in USDC [0.01]:', 'The price of GET /v1/b in USDC [1]:', 'The price of GET /v1/b in USDC [1]:', 'The price of GET /v1/b in USDC [1]:', 'The price of POST /v1/b in USDC [2.5]:',
  ]);
  const { routes, refunds } = s.file(real());
  assert.deepEqual(routes.map((route: { price?: string; free?: boolean }) => route.price ?? route.free), ['0.01', '0.01', '3', '2.5', true]);
  assert.deepEqual(refunds, { terms: 'No refunds after a week.', contact: 'mailto:help@example.com', windowDays: 14 });
  assert.match(ran.out, /GET \/up: free, as before/);
});

test('run again: nothing is asked, neither file is touched, and that seller is started and checked; what is there and is something else is never replaced', { timeout: LONG }, async () => {
  given();
  await s.run(setup(), { typed: typed(), stopAtOnce: true });
  const was = text(real());
  given({ routes: [{ method: 'GET', path: '/v1/search', price: '9' }] });
  const again = await s.run(setup('--port', '4999'));
  assert.equal(again.code, 0, again.all);
  assert.deepEqual(again.asked, []);
  assert.equal(text(real()), was);
  assert.match(again.out, /There is a seller for REAL FUNDS here already.*\n.*started and checked now\. The options you gave for it were not used/);
  assert.match(again.out, /ON SALE FOR REAL FUNDS/);
  // Also once the test seller is gone.
  assert.equal((await s.run(setup('--seller', 'gone'), { io: noStart })).code, 1);
  given({}, real('odd'));
  const odd = await s.run(setup('--seller', 'odd'), { io: noStart });
  assert.equal(odd.code, 1);
  assert.match(odd.err, /is not a seller for real funds on base-mainnet\. It is never replaced/);
  assert.equal(s.file(real('odd')).network, 'base-sepolia');
});

test('an option that would answer for the person, or is for test networks, is refused with why; and a key in one is not repeated', async () => {
  given();
  for (const [option, value, said] of [
    ['--network', 'base-mainnet', /typed by you, at the end/], ['--pay-to', REAL_PAY_TO, /you are asked/], ['--price', '0.01', /you are asked/], ['--refund-terms', 'x', /you are asked/], ['--refund-contact', 'x', /you are asked/],
    ['--refund-days', '7', /you are asked/], ['--tempo-pay-to', 'none', /Tempo are not supported/], ['--pay-to-is', 'own', /Tempo are not supported/], ['--api', s.apiUrl, /taken from the test seller/], ['--charge', s.apiUrl, /taken from the test seller/],
    ['--method', 'get', /taken from the test seller/], ['--example', 'none', /taken from the test seller/], ['--facilitator', 'x402org', /test networks only/], ['--facilitator', 'mine', /payai or coinbase/], ['--url', 'api.example.com', /--url must/],
    ['--yes', 'x', /unknown option/], ['--deploy-to', 'x', /goes with --deploy/], ['--deploy', 'localhost', /public host name/], ['--port', '0', /1 to 65535/], ['--sale-webhook', 'https://hooks.example.com/T0K3N', /name of an environment variable/],
  ] as const) {
    const ran = await s.run(setup(option, value), { io: noStart });
    assert.equal(ran.code, 2, `${option}: ${ran.all}`);
    assert.match(ran.err.split('\n')[0]!, said, option);
    assert.equal(ran.all.includes('T0K3N'), false);
    assert.deepEqual(ran.asked, []);
  }
  const key = await s.run(setup('--port', KEY), { io: noStart });
  assert.notEqual(key.code, 0);
  assert.equal(key.all.includes(KEY.slice(2)), false);
  assert.equal((await s.run(setup('--url', 'https://api.example.com', '--deploy', DOMAIN), { io: noStart })).code, 2);
  assert.equal((await s.run(setup('--seller', 'x'.repeat(35)), { io: noStart })).code, 2);
  const help = await s.run(setup('--help'), { terminal: false });
  assert.equal(help.code, 0);
  for (const option of ['--seller', '--config', '--url', '--port', '--facilitator', '--sale-webhook', '--deploy', '--deploy-to']) assert.ok(help.out.includes(`  ${option} <`), option);
  for (const line of help.out.split('\n')) assert.ok(line.length <= 100, `too wide: ${line}`);
  nothingReal();
});

test('what the proxy would not start with is said before the first question', { timeout: LONG }, async () => {
  given();
  const held = await holdPort();
  const stops = async (args: string[], said: RegExp) => {
    const ran = await s.run(setup(...args), { io: noStart });
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, said);
    assert.match(ran.err, /Nothing was written/);
    assert.deepEqual(ran.asked, []);
    nothingReal();
    return ran;
  };
  // The port is looked at for the person's own configuration, which the stand-in for tests hides: so without it.
  const { sellerReach: _reach, ...rest } = { sellerReach: undefined, ...noStart };
  const taken = await s.run(setup('--port', String(held.port)), { io: { ...rest, sellerReach: { facilitatorUrl: s.relay.url, chain: s.base, finalised: s.base } } as Partial<CliIo> });
  held.close();
  assert.equal(taken.code, 1);
  assert.match(taken.err, /port \d+ of this machine already.*If it is the test seller, stop it with Ctrl-C.*Nothing was written/);
  assert.deepEqual(taken.asked, []);

  await stops(['--sale-webhook', 'SALE_WEBHOOK_URL'], /SALE_WEBHOOK_URL, and it is not set/);
  s.env.SALE_WEBHOOK_URL = 'http://hooks.example.com/T0K3N';
  const bad = await stops(['--sale-webhook', 'SALE_WEBHOOK_URL'], /https/);
  assert.equal(bad.all.includes('T0K3N'), false);
  given({ upstream: { url: s.apiUrl, headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } } });
  await stops([], /UPSTREAM_AUTHORIZATION, and it is not set/);
  given({ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'seller.json' }] });
  await stops([], /never copied/);
  given({ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'gone.json' }] });
  await stops([], /gone\.json/);
  given();
  s.env.EVM_PRIVATE_KEY = KEY;
  const wallet = await stops([], /EVM_PRIVATE_KEY is set/);
  assert.equal(wallet.all.includes(KEY.slice(2)), false);
});

test('Ctrl-C at any question writes nothing; a stop at each write leaves no seller for real funds or a whole one', { timeout: LONG * 2 }, async () => {
  given({ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'in.json' }] });
  writeFileSync(join(s.dir, 'in.json'), '{"type":"object"}');
  for (let n = 0; n < typed().length; n++) {
    const answers = typed();
    let i = 0;
    const ran = await s.run(setup(), { io: { ...noStart, line: async () => { if (i === n) throw new Interrupted(); return answers[i++]!; } } });
    assert.equal(ran.code, 1);
    assert.match(ran.err, /stopped\. Nothing was written/);
    nothingReal();
  }
  for (const at of ['folder', 'example', 'seller']) {
    const name = `at-${at}`;
    const path = join(sellerDir(name, s.env), 'seller.json');
    given({ routes: [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'in.json' }] }, path);
    writeFileSync(join(dirname(path), 'in.json'), '{"type":"object"}');
    await assert.rejects(s.run(setup('--seller', name), { typed: typed(), io: { ...noStart, wrote: (what) => { if (what === at) throw new Error('the power went'); } } }), /the power went/);
    assert.equal(existsSync(real(name)), at === 'seller');
    const on = await s.run(setup('--seller', name), { typed: at === 'seller' ? [] : typed(), stopAtOnce: true });
    assert.equal(s.file(real(name)).realFunds, true, on.all);
  }
  // One that appears while the questions are answered is not replaced.
  given({}, join(sellerDir('race', s.env), 'seller.json'));
  const answers = typed();
  const raced = await s.run(setup('--seller', 'race'), {
    io: { ...noStart, line: async () => { if (answers.length === 1) (mkdirSync(dirname(real('race')), { recursive: true }), writeFileSync(real('race'), 'mine')); return answers.shift()!; } },
  });
  assert.equal(raced.code, 1);
  assert.match(raced.err, /is never replaced/);
  assert.equal(text(real('race')), 'mine');
});

test('--url: the public address is checked too, and exit 0 needs both', { timeout: LONG }, async () => {
  given();
  // The person's HTTPS front, here without the S: it passes on what the proxy answers, or something of its own.
  let up = true;
  const front = createServer(async (req, res) => {
    if (!up) return void res.writeHead(200).end('a parking page');
    const answer = await fetch(`http://127.0.0.1:${port}${req.url}`, { headers: { 'x-forwarded-proto': 'http' } });
    res.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => name !== 'content-length' && name !== 'connection')));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  front.listen(0, '127.0.0.1');
  await new Promise((resolve) => front.once('listening', resolve));
  const url = `http://localhost:${(front.address() as AddressInfo).port}`;
  const how: Selling = { typed: typed(), io: {} };
  try {
    const good = await s.run(setup('--url', url), how);
    assert.equal(good.code, 0, good.all);
    assert.ok(good.out.includes(`Checking the seller at ${url} `));
    assert.match(good.out, /Checked, here and at your public address/);
    assert.ok(good.out.includes(`sell check --url ${url} --seller default-real-funds`));
    up = false;
    const bad = await s.run(setup('--url', url));
    assert.equal(bad.code, 1, bad.all);
    assert.match(bad.out, /IT IS RUNNING, FOR REAL FUNDS, AND THE CHECK DID NOT PASS/);
    assert.doesNotMatch(bad.out, /ON SALE/);
  } finally {
    front.closeAllConnections();
    front.close();
  }
});

test('--deploy: a folder for a server, with the sales with real funds in the folder that is kept, and what to do about a lock', { timeout: LONG * 2 }, async () => {
  const before = given({ upstream: { url: s.apiUrl, headersFromEnv: { Authorization: 'UPSTREAM_AUTHORIZATION' } } });
  const folder = join(s.cwd, `anchor-seller-${DOMAIN}`);
  const refused = await s.run(setup('--deploy', DOMAIN), { typed: typed({ word: 'yes' }), io: noStart });
  assert.equal(refused.code, 1);
  assert.equal(existsSync(folder), false);
  nothingReal();
  // The credentials are set on the server, and not here.
  const ran = await s.run(setup('--deploy', DOMAIN, '--sale-webhook', 'SALE_WEBHOOK_URL'), { typed: typed(), io: noStart });
  assert.equal(ran.code, 0, ran.all);
  assert.equal(text(join(folder, 'data', 'seller.json')), text(real()));
  assert.equal(text(s.path), before);
  assert.match(ran.asked.at(-1)!, /to write this file\. Anything else/);
  assert.ok(ran.out.includes(`sell check --url https://${DOMAIN} --seller default-real-funds`));
  assert.match(ran.out, /WRITTEN, for a server of yours, FOR REAL FUNDS\./);
  assert.match(ran.out, /no sale with real USDC has been shown to work/);

  const compose = text(join(folder, 'compose.yml'));
  assert.match(compose, /REAL FUNDS, on Base\./);
  assert.doesNotMatch(compose, /Test networks only/);
  assert.equal(compose.match(/^    environment:$/gm)?.length, 1);
  assert.match(compose, /^      UPSTREAM_AUTHORIZATION: \$\{UPSTREAM_AUTHORIZATION:\?/m);
  assert.match(compose, /^      SALE_WEBHOOK_URL: \$\{SALE_WEBHOOK_URL:\?/m);
  // Where the image's Linux keeps the sales, with the environment the file gives it: under the folder that is not the container's.
  const state = /^      XDG_STATE_HOME: (\S+)$/m.exec(compose)![1]!;
  const kept = salesLedgerFor('/data/seller.json', { network: BASE, payTo: REAL_PAY_TO }, { XDG_STATE_HOME: state }, 'linux', '/home/seller');
  assert.ok(kept.startsWith('/data/'), `${kept} is gone with the container`);
  assert.match(compose, /source: \.\/data, target: \/data /);
  for (const where of [compose, ran.out]) assert.ok(where.includes(`sudo rm data/${posix.relative('/data', kept)}.lock`), where);

  // A copy of the folder, started as the image starts it. After a power cut the lock stays, until a person removes it.
  const server = join(mkdtempSync(join(tmpdir(), 'sell-real-server-')), 'anchor-seller');
  cpSync(folder, server, { recursive: true });
  const env = { LOCALAPPDATA: join(server, 'data', 'state'), XDG_STATE_HOME: join(server, 'data', 'state'), UPSTREAM_AUTHORIZATION: 'made-up', SALE_WEBHOOK_URL: 'http://127.0.0.1:9/' };
  const at = ledgerOf(REAL_PAY_TO, env);
  const failed: unknown[] = [];
  const start = (whileUp: (url: string) => Promise<void>) =>
    s.run(['sell', 'start', '--config', join(server, 'data', 'seller.json')], { terminal: false, io: { env, stopSeller: ({ url }: { url: string }) => whileUp(url).catch((error: unknown) => void failed.push(error)) } as Partial<CliIo> });
  const sellOne = async (url: string) => {
    const had = existsSync(at) ? sales(REAL_PAY_TO, at).length : 0;
    assert.equal((await buy(`${url}/v1/search`)).status, 200);
    await until(() => sales(REAL_PAY_TO, at).filter((sale) => sale.state === 'confirmed').length === had + 1, 'the sale to be confirmed');
  };
  assert.equal((await start(sellOne)).code, 0);
  assert.deepEqual(failed, []);
  assert.ok(at.startsWith(join(server, 'data')));
  writeFileSync(`${at}.lock`, '{}\n');
  const locked = await start(async () => assert.fail('it started over a lock'));
  assert.equal(locked.code, 1);
  assert.ok(locked.err.includes(`${at}.lock`), locked.err);
  assert.equal(sales(REAL_PAY_TO, at).length, 1);

  // `sell setup --deploy` by itself never does this for a seller with real funds.
  const plainly = await s.run(['sell', 'setup', '--deploy', DOMAIN, '--deploy-to', 'other', '--seller', 'default-real-funds'], { terminal: false, io: noStart });
  assert.equal(plainly.code, 1);
  assert.match(plainly.err, /REAL FUNDS, and this command is for test networks only\. For real funds it is "sell setup --real-funds --deploy <domain>"/);
  assert.equal(existsSync(join(s.cwd, 'other')), false);
  // And the same command again, for the seller that is there, writes the same.
  const again = await s.run(setup('--deploy', DOMAIN, '--deploy-to', 'again'), { io: noStart });
  assert.equal(again.code, 0, again.all);
  assert.equal(text(join(s.cwd, 'again', 'compose.yml')), compose);
});

test('sell setup takes the sale webhook too, on test networks: by its variable\'s name, set and usable, or on the server', { timeout: LONG }, async () => {
  const none = await s.run([...everyOption(s, port), '--sale-webhook', 'SALE_WEBHOOK_URL'], { terminal: false, io: noStart });
  assert.equal(none.code, 1);
  assert.match(none.err, /it is not set in this terminal.*Nothing was written/);
  const itself = await s.run([...everyOption(s, port), '--sale-webhook', 'https://hooks.example.com/T0K3N'], { terminal: false, io: noStart });
  assert.equal(itself.code, 2);
  assert.equal(itself.all.includes('T0K3N'), false);
  assert.equal(existsSync(s.path), false);
  const deployed = await s.run([...everyOption(s, port), '--sale-webhook', 'SALE_WEBHOOK_URL', '--deploy', DOMAIN], { terminal: false, io: noStart });
  assert.equal(deployed.code, 0, deployed.all);
  assert.equal(s.file().saleWebhookFromEnv, 'SALE_WEBHOOK_URL');
  assert.match(text(join(s.cwd, `anchor-seller-${DOMAIN}`, '.env.example')), /^SALE_WEBHOOK_URL=''$/m);
  // The books are read without it.
  assert.equal((await s.run(['sell', 'earnings'], { terminal: false })).code, 0);
});
