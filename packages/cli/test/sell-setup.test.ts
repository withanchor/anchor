/**
 * `withanchor sell setup` (0.2.0 plan, step 5.1): from an API to a seller
 * that is running, in one command, on test networks only. What is real and
 * what is stood in for: sell-setup-world.ts.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { SaleLedger } from '@withanchor/core';
import { parseSellerConfig } from '@withanchor/seller';
import { Interrupted } from '@withanchor/signer';
import { fetchOnNewConnection } from '@withanchor/x402';
import { sellerDir, type CliIo } from '../src/index.ts';
import { address, buyerOn, CONTACT, everyOption, freePort, holdPort, LONG, PAY_TO, SEPOLIA, shop, until, type Shop } from './sell-setup-world.ts';

const TERMS = 'Refunded in full if the API fails after payment.';
const KEY = `0x${'5e'.repeat(32)}`; // Nobody's: made up here, and it opens nothing.

let s: Shop;
beforeEach(async () => {
  s = await shop();
});
afterEach(() => s.close());

/** A default run at a terminal, on a port of its own: what is typed, in order. */
const typed = (over: Partial<Record<'api' | 'url' | 'more' | 'method' | 'price' | 'payTo' | 'own' | 'example' | 'terms' | 'contact' | 'days', string>> = {}) => [
  over.api ?? s.apiUrl, over.url ?? `${s.apiUrl}/v1/search?q=addis`, over.more ?? '', over.method ?? '', over.price ?? '0.01', over.payTo ?? PAY_TO, over.own ?? '', over.example ?? '', over.terms ?? '', over.contact ?? CONTACT, over.days ?? '',
];
const nothingWritten = () => assert.equal(existsSync(s.dir), false, `something was written in ${s.dir}`);
const posts = () => s.got.filter((one) => !one.startsWith('GET '));

test('a default run: two methods and two protocols are on sale, and Anchor\'s own buyer buys once over x402 and once over MPP', { timeout: LONG * 2 }, async () => {
  const port = await freePort();
  const [onBase, onTempo] = [await buyerOn(s, 'base-sepolia', PAY_TO), await buyerOn(s, 'tempo-moderato', PAY_TO)];
  try {
    let atTheEnd: string[] = [];
    let secret = '';
    const ran = await s.run(['sell', 'setup', '--port', String(port)], {
      typed: typed(),
      while: async (url) => {
        atTheEnd = [...s.got];
        assert.equal(url, `http://127.0.0.1:${port}`);
        // Four offers: each method answers with x402 terms and an MPP challenge.
        for (const method of ['GET', 'POST']) {
          const offer = await fetchOnNewConnection(`${url}/v1/search`, { method });
          assert.equal(offer.status, 402);
          assert.ok(offer.headers.get('payment-required'), `${method}: no x402 terms`);
          assert.match(offer.headers.get('www-authenticate') ?? '', /^Payment .*method="tempo"/, `${method}: no MPP challenge`);
          await offer.arrayBuffer();
        }
        const overX402 = await onBase.fetch(`${url}/v1/search`, '--max', '0.01');
        assert.equal(overX402.code, 0, overX402.err);
        assert.match(overX402.out, /what was paid for/);
        const overMpp = await onTempo.fetch(`${url}/v1/search`, '--max', '0.011');
        assert.equal(overMpp.code, 0, overMpp.err);
        assert.match(overMpp.out, /what was paid for/);
        await until(() => s.sales()[0]?.state === 'confirmed' && s.mppSales()[0]?.state === 'confirmed', () => `both sales to be confirmed: ${JSON.stringify([s.sales(), s.mppSales()].map((all) => all.map((one) => one.state)))}`);
        secret = readFileSync(join(s.dir, 'mpp-challenge.secret'), 'utf8').trim();
      },
    });
    assert.equal(ran.code, 0, ran.all);
    assert.equal(ran.err.includes('did not pass'), false);

    // The file: whole, and one that says the address on Tempo in so many words.
    assert.deepEqual(s.file(), {
      version: 1,
      upstream: { url: s.apiUrl, timeoutSeconds: 15, maxRequestBytes: 1_000_000, maxResponseBytes: 5_000_000 },
      listen: { host: '127.0.0.1', port },
      network: 'base-sepolia',
      payTo: PAY_TO,
      mpp: { network: 'tempo-moderato', payTo: PAY_TO },
      delivery: 'included',
      routes: [{ method: 'GET', path: '/v1/search', price: '0.01' }, { method: 'POST', path: '/v1/search', price: '0.01' }],
      refunds: { terms: TERMS, contact: `mailto:${CONTACT}`, windowDays: 7 },
      limits: { perSource: { requests: 120, seconds: 60 }, perBuyer: { requests: 60, seconds: 60 }, blockedBuyers: [], forwardedFrom: ['127.0.0.1', '::1'] },
    });

    // During setup the API got one GET, to its address, and nothing else. The purchases came later.
    assert.deepEqual(atTheEnd, ['GET /']);
    assert.deepEqual(s.got, ['GET /', 'GET /v1/search', 'GET /v1/search']);

    // One sale in each ledger, paid once.
    assert.equal(s.base.transfers, 1);
    assert.equal(s.tempo.included.length, 1);
    assert.deepEqual([s.sales().length, s.mppSales().length], [1, 1]);

    // What it says at the end, and nothing that was not checked.
    const { out } = ran;
    assert.ok(out.includes(`  http://127.0.0.1:${port}/v1/search by GET or POST: 0.01 USDC or 0.01 OUSD a request, paid to ${PAY_TO}`), out);
    assert.match(out, /2 of 2 priced routes can be paid by the official x402 client/);
    assert.match(out, /No payment was made or sent to anyone to be verified/);
    assert.doesNotMatch(out, /facilitator (has )?verified/i);
    assert.match(out, /works from this machine only/);
    assert.ok(out.includes(`fetch http://127.0.0.1:${port}/v1/search --max 0.01\n`), out);
    assert.match(out, /up to 0\.000576 OUSD/);
    assert.match(out, /refund <sale>" sends back an x402 sale\. An MPP sale you pay back by hand/);
    assert.match(out, /through x402org/);
    for (const name of ['seller.json', 'sales.ledger.jsonl', 'sales-tempo-moderato.ledger.jsonl', 'mpp-challenge.secret', 'sales.answers']) {
      assert.ok(out.includes(`  ${join(s.dir, name)}\n`), `${name} is not in the list of files`);
    }
    for (const command of ['init', 'start', 'check', 'earnings']) assert.match(out, new RegExp(`npx @withanchor/cli(@beta)? sell ${command} `), `no command for ${command} by hand`);
    // Never asked which protocol, nor about a facilitator, nor for a key.
    for (const question of ran.asked) assert.doesNotMatch(question, /x402|MPP|protocol|facilitator|passphrase|private key/i, question);
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.equal(ran.all.includes(secret), false, 'the MPP secret was printed');
  } finally {
    onBase.close();
    onTempo.close();
  }
});

test('a method the API refuses costs the buyer nothing, over x402 and over MPP, on the order of work the file has', { timeout: LONG * 2 }, async () => {
  const port = await freePort();
  const [onBase, onTempo] = [await buyerOn(s, 'base-sepolia', PAY_TO), await buyerOn(s, 'tempo-moderato', PAY_TO)];
  try {
    const ran = await s.run(everyOption(s, port), {
      terminal: false,
      while: async (url) => {
        for (const buyer of [onBase, onTempo]) {
          const refused = await buyer.fetch(`${url}/v1/search`, '--max', '0.011', '--data', '{"q":"addis"}');
          assert.notEqual(refused.code, 0, refused.out);
        }
        await until(() => s.sales().length === 1 && s.mppSales().length === 1, 'a sale in each ledger');
      },
    });
    assert.equal(ran.code, 0, ran.all);
    assert.deepEqual(s.got, ['GET /', 'POST /v1/search', 'POST /v1/search']);
    assert.deepEqual([s.sales()[0]!.state, s.mppSales()[0]!.state], ['cancelled', 'cancelled']);
    assert.equal(s.relay.asked.includes('/settle'), false, 'the facilitator was asked to settle');
    assert.equal(s.base.transfers, 0);
    assert.deepEqual(s.sends, [], 'a transaction was sent to Tempo');
  } finally {
    onBase.close();
    onTempo.close();
  }
});

test('every answer as an option: no terminal, no question, and the file a person would have got', { timeout: LONG }, async () => {
  const port = await freePort();
  const byOption = await s.run(everyOption(s, port), { terminal: false });
  assert.equal(byOption.code, 0, byOption.all);
  const written = s.file();
  const other = join(s.cwd, 'other', 'seller.json');
  const byHand = await s.run(['sell', 'setup', '--config', other, `--port=${port}`], { typed: typed() });
  assert.equal(byHand.code, 0, byHand.all);
  assert.deepEqual(s.file(other), written);
  // A file named directly is named again in every command shown.
  assert.ok(byHand.out.includes(`sell start --config ${other}`), byHand.out);
  // A seller by another name, beside the default one.
  const named = await s.run([...everyOption(s, port), '--seller', 'second'], { terminal: false });
  assert.equal(named.code, 0, named.all);
  assert.ok(existsSync(join(sellerDir('second', s.env), 'seller.json')));
  assert.match(named.out, /sell start --seller second/);
});

test('with no terminal, any one answer missing is exit 2, named, with nothing written and nobody asked', { timeout: LONG }, async () => {
  for (const left of ['--api', '--charge', '--method', '--price', '--pay-to', '--pay-to-is', '--example', '--refund-terms', '--refund-contact', '--refund-days']) {
    const ran = await s.run(everyOption(s, 4021, { [left]: undefined }), { terminal: false });
    assert.equal(ran.code, 2, `${left}: ${ran.all}`);
    assert.match(ran.err, new RegExp(`Missing: ${left}\\.`));
  }
  const exchange = await s.run(everyOption(s, 4021, { '--pay-to-is': 'exchange' }), { terminal: false });
  assert.equal(exchange.code, 2);
  assert.match(exchange.err, /Missing: --tempo-pay-to\./);
  const all = await s.run(['sell', 'setup'], { terminal: false });
  assert.match(all.err, /Missing: --api, --charge, --method, --price, --pay-to, --pay-to-is, --example, --refund-terms, --refund-contact, --refund-days\./);
  nothingWritten();
  assert.deepEqual(s.got, [], 'the API was asked');
});

test('an exchange\'s address: a second one for Tempo, which the file has, or x402 only, with why', { timeout: LONG }, async () => {
  const port = await freePort();
  const mine = address();
  const answers = typed({ own: 'exchange' });
  // The exchange's own address again is no answer.
  answers.splice(7, 0, PAY_TO.toLowerCase(), mine);
  const two = await s.run(['sell', 'setup', '--port', String(port)], { typed: answers });
  assert.equal(two.code, 0, two.all);
  assert.deepEqual(s.file().mpp, { network: 'tempo-moderato', payTo: mine });
  assert.equal(s.file().payTo, PAY_TO);
  assert.match(two.all, /could be stuck/);
  assert.match(two.out, /Do not expect an exchange to credit test money/);
  assert.match(two.out, /that is the same address/);
  assert.ok(two.out.includes(`paid to ${PAY_TO}, or on Tempo to ${mine}`), two.out);

  const other = join(s.cwd, 'one', 'seller.json');
  const none = typed({ own: 'exchange' });
  none.splice(7, 0, '');
  const one = await s.run(['sell', 'setup', '--port', String(port), '--config', other], { typed: none });
  assert.equal(one.code, 0, one.all);
  assert.equal('mpp' in s.file(other), false);
  assert.match(one.out, /sold over x402 only.*could be stuck/);
  assert.doesNotMatch(one.out.slice(one.out.indexOf('ON SALE')), /OUSD/);

  // The same as options.
  const third = join(s.cwd, 'two', 'seller.json');
  const options = (tempo: string) => [...everyOption(s, port, { '--pay-to-is': 'exchange', '--tempo-pay-to': tempo }), '--config', third];
  const same = await s.run(options(PAY_TO), { terminal: false });
  assert.equal(same.code, 2, same.all);
  assert.equal(existsSync(third), false);
  assert.equal((await s.run(options('none'), { terminal: false })).code, 0);
  assert.equal('mpp' in s.file(third), false);
});

test('one protocol: --network base-sepolia sells over x402 only, and asks nothing about Tempo', { timeout: LONG }, async () => {
  const port = await freePort();
  const answers = typed();
  answers.splice(6, 1);
  const ran = await s.run(['sell', 'setup', '--network', 'base-sepolia', '--port', String(port)], {
    typed: answers,
    while: async (url) => {
      const offer = await fetchOnNewConnection(`${url}/v1/search`);
      assert.ok(offer.headers.get('payment-required'));
      assert.equal(offer.headers.get('www-authenticate'), null);
      await offer.arrayBuffer();
    },
  });
  assert.equal(ran.code, 0, ran.all);
  assert.equal('mpp' in s.file(), false);
  assert.equal(existsSync(join(s.dir, 'mpp-challenge.secret')), false);
  assert.doesNotMatch(ran.out, /OUSD|Tempo|MPP sale/);
});

test('a network with real funds, an unknown one and Tempo alone are refused, and nothing leads to real funds', async () => {
  for (const [network, said] of [['base-mainnet', /real funds/], ['nowhere', /takes base-sepolia/], ['tempo-moderato', /never alone/]] as const) {
    const ran = await s.run([...everyOption(s, 4021), '--network', network], { terminal: false });
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err.split('\n')[0]!, said);
  }
  nothingWritten();
  // A seller for real funds, written by hand, is not started from here.
  mkdirSync(s.dir, { recursive: true });
  const real = JSON.stringify({
    version: 1, upstream: { url: s.apiUrl }, network: 'base-mainnet', realFunds: true, payTo: PAY_TO, routes: [{ method: 'GET', path: '/v1/search', price: '0.01' }],
    refunds: { terms: TERMS, contact: 'mailto:a@example.com', windowDays: 7 },
  });
  parseSellerConfig(real, {});
  writeFileSync(s.path, real);
  const ran = await s.run(['sell', 'setup'], { terminal: false, io: { sellerReach: { facilitatorUrl: 'http://127.0.0.1:9', confirmEveryMs: 0, port: 0 } } as Partial<CliIo>, stopAtOnce: true });
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /REAL FUNDS/);
  assert.doesNotMatch(ran.out, /Listening/);
  assert.deepEqual(readdirSync(s.dir), ['seller.json']);
});

test('one method: get or post, by answer and by option', { timeout: LONG }, async () => {
  const port = await freePort();
  const answers = typed({ method: 'get' });
  answers.splice(7, 1); // no question about a body
  const get = await s.run(['sell', 'setup', '--port', String(port)], { typed: answers });
  assert.equal(get.code, 0, get.all);
  assert.deepEqual(s.file().routes, [{ method: 'GET', path: '/v1/search', price: '0.01' }]);
  const other = join(s.cwd, 'post', 'seller.json');
  const post = await s.run([...everyOption(s, port, { '--method': 'POST' }), '--config', other], { terminal: false });
  assert.equal(post.code, 0, post.all);
  assert.deepEqual(s.file(other).routes, [{ method: 'POST', path: '/v1/search', price: '0.01' }]);
  assert.match(post.out, /--max 0\.01 --method POST --data-file <a file with the body>/);
  assert.deepEqual(posts(), []);
});

test('several URLs: one price for each path, and an example for each by option', { timeout: LONG }, async () => {
  const port = await freePort();
  writeFileSync(join(s.cwd, 'one.json'), '\uFEFF{"q": "addis"}\n');
  const args = [...everyOption(s, port, { '--example': 'one.json' }), '--charge', `${s.apiUrl}/v1/reports/*`, '--example', 'none'];
  const ran = await s.run(args, { terminal: false });
  assert.equal(ran.code, 0, ran.all);
  assert.deepEqual(s.file().routes, [
    { method: 'GET', path: '/v1/search', price: '0.01' },
    { method: 'POST', path: '/v1/search', price: '0.01', inputSchema: 'schemas/post-v1-search.json' },
    { method: 'GET', path: '/v1/reports/*', price: '0.01' },
    { method: 'POST', path: '/v1/reports/*', price: '0.01' },
  ]);
  const few = await s.run([...args, '--seller', 'few', '--charge', '/v1/ask'], { terminal: false });
  assert.equal(few.code, 2);
  assert.match(few.err, /3 URLs to charge for and 2 examples/);
});

test('the POST example: kept beside the file, declared to buyers with the example in it, and used in the test purchase', { timeout: LONG }, async () => {
  const port = await freePort();
  const body = { query: 'weather', days: 3, tags: ['a'], exact: true, place: { city: 'Addis Ababa' }, note: null };
  const answers = typed({ url: `${s.apiUrl}/v1/ask`, method: 'post', example: JSON.stringify(body) });
  // What is not a JSON object, what looks like a key and what is too long are asked for again.
  answers.splice(7, 0, 'weather', '["weather"]', JSON.stringify({ query: KEY }), JSON.stringify({ query: 'x'.repeat(1100) }));
  let declared: any;
  const ran = await s.run(['sell', 'setup', '--port', String(port)], {
    typed: answers,
    while: async (url) => {
      const offer = await fetchOnNewConnection(`${url}/v1/ask`, { method: 'POST' });
      declared = JSON.parse(Buffer.from(offer.headers.get('payment-required')!, 'base64').toString()).extensions.bazaar;
      await offer.arrayBuffer();
    },
  });
  assert.equal(ran.code, 0, ran.all);
  assert.match(ran.out, /that is not JSON/);
  assert.match(ran.out, /one JSON object/);
  assert.match(ran.out, /looks like a key/);
  assert.equal(ran.out.includes(KEY), false);
  assert.match(ran.out, /too long/);
  assert.match(ran.out, /Everyone who asks the price sees it: no key, no secret/);
  assert.deepEqual(s.file().routes, [{ method: 'POST', path: '/v1/ask', price: '0.01', inputSchema: 'schemas/post-v1-ask.json' }]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, 'schemas', 'post-v1-ask.json'), 'utf8')), {
    type: 'object',
    properties: { query: { type: 'string' }, days: { type: 'number' }, tags: { type: 'array' }, exact: { type: 'boolean' }, place: { type: 'object' }, note: { type: 'null' } },
    examples: [body],
  });
  assert.deepEqual(declared.info.input, { type: 'http', method: 'POST', bodyType: 'json', body });
  assert.match(ran.out, /says it is called with: POST, the body's schema/);
  assert.ok(ran.out.includes(`--max 0.01 --method POST --data '${JSON.stringify(body)}'`), ran.out);
  assert.deepEqual(posts(), [], 'a POST reached the API during setup');
});

test('a key where an address goes is refused, not repeated and not kept, typed or as an option', async () => {
  const refused = (ran: { code: number; all: string }) => {
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.all, /that is a key/);
    assert.equal(ran.all.toLowerCase().includes('5e5e5e5e'), false, 'the key was repeated');
    nothingWritten();
  };
  refused(await s.run(['sell', 'setup'], { typed: typed().slice(0, 5).concat(KEY) }));
  refused(await s.run(['sell', 'setup'], { typed: typed().slice(0, 5).concat(PAY_TO, 'exchange', KEY.slice(2)) }));
  for (const name of ['--pay-to', '--tempo-pay-to', '--api', '--refund-contact']) {
    refused(await s.run(everyOption(s, 4021, { [name]: KEY }), { terminal: false }));
    refused(await s.run([...everyOption(s, 4021, { [name]: undefined }), `${name}=${KEY}`], { terminal: false }));
  }
  refused(await s.run([...everyOption(s, 4021), KEY], { terminal: false }));
  refused(await s.run([...everyOption(s, 4021), `--${KEY.slice(2)}`], { terminal: false }));
  // In a URL it is part of a path, and the file takes none that looks like one.
  const inUrl = await s.run(everyOption(s, 4021, { '--charge': `${s.apiUrl}/v1/${KEY}` }), { terminal: false });
  assert.equal(inUrl.code, 2);
  assert.equal(inUrl.all.includes('5e5e5e5e'), false);
  // No address at all: how to get one, and nothing written.
  const none = await s.run(['sell', 'setup'], { typed: typed().slice(0, 5).concat('') });
  assert.equal(none.code, 1);
  assert.match(none.err, /never makes or keeps a key/);
  nothingWritten();
});

test('an answer that cannot be used is asked for again, and as an option it is exit 2, with nothing written', { timeout: LONG }, async () => {
  const port = await freePort();
  const wrong = PAY_TO.replace(/[a-f](?=[^a-f]*$)/i, (letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()));
  const ran = await s.run(['sell', 'setup', '--port', String(port)], {
    typed: [
      'my api', `${s.apiUrl}?key=hunter2`, s.apiUrl,
      'https://elsewhere.example.com/v1', `${s.apiUrl}/v1/search/`, '/v1/search', '/v1/search', '',
      'put', 'GET', 'free', '0', '$0.01', '0x12', wrong, PAY_TO, 'mine', 'OWN', '', 'nobody', 'https://example.com/refunds', '400', '30',
    ],
  });
  assert.equal(ran.code, 0, ran.all);
  assert.equal(ran.out.includes('hunter2'), false, 'what came after the ? was repeated');
  assert.match(ran.out, /\/v1\/search is on the list already/);
  assert.deepEqual(s.file().routes, [{ method: 'GET', path: '/v1/search', price: '0.01' }]);
  assert.deepEqual(s.file().refunds, { terms: TERMS, contact: 'https://example.com/refunds', windowDays: 30 });

  for (const [name, value] of [
    ['--api', 'ftp://127.0.0.1'], ['--charge', s.apiUrl.replace('//', '//me:hunter2@') + '/v1/search'], ['--charge', `${s.apiUrl}/v1/a%20b`], ['--charge', 'https://elsewhere.example.com/v1'], ['--method', 'put'], ['--price', 'free'], ['--price', '0.0000001'], ['--pay-to', '0x12'], ['--pay-to', `0x${'0'.repeat(40)}`], ['--pay-to-is', 'mine'],
    ['--example', 'not-there.json'], ['--refund-contact', 'nobody'], ['--refund-days', '400'], ['--facilitator', 'other'], ['--port', '0'], ['--port', 'x'], ['--no-such-option', 'x'],
  ] as const) {
    const refused = await s.run([...everyOption(s, port, { [name]: value }), '--seller', 'wrong'], { terminal: false });
    assert.equal(refused.code, 2, `${name} ${value}: ${refused.all}`);
    assert.equal(refused.all.includes('hunter2'), false);
    assert.ok(refused.err.startsWith(`sell setup: ${name === '--no-such-option' ? 'unknown option ' : ''}${name}`), `${name} ${value}: ${refused.err.split('\n')[0]}`);
  }
  assert.equal(existsSync(sellerDir('wrong', s.env)), false);
});

test('an API that does not answer: a person may go on or name another, and with nobody to ask nothing is written', { timeout: LONG }, async () => {
  const [port, closed] = [await freePort(), await freePort()];
  const nobody = `http://127.0.0.1:${closed}`;
  const alone = await s.run(everyOption(s, port, { '--api': nobody, '--charge': `${nobody}/v1/search` }), { terminal: false });
  assert.equal(alone.code, 1, alone.all);
  assert.match(alone.err, /nothing answered at .* \(nothing listens there\).*Nothing was written/);
  nothingWritten();

  const [first, ...later] = typed();
  const another = await s.run(['sell', 'setup', '--port', String(port)], { typed: [nobody, first!, ...later] });
  assert.equal(another.code, 0, another.all);
  assert.equal(s.file().upstream.url, s.apiUrl);

  const other = join(s.cwd, 'on', 'seller.json');
  const goingOn = typed({ api: nobody, url: `${nobody}/v1/search` });
  goingOn.splice(1, 0, ''); // Enter: go on with it
  const on = await s.run(['sell', 'setup', '--port', String(port), '--config', other], { typed: goingOn });
  assert.equal(on.code, 0, on.all);
  assert.equal(s.file(other).upstream.url, nobody);

  // One that takes the request and never answers is let go of.
  const silent = createServer(() => {});
  silent.listen(0, '127.0.0.1');
  await new Promise((resolve) => silent.once('listening', resolve));
  const hangs = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
  try {
    const since = Date.now();
    const waited = await s.run([...everyOption(s, port, { '--api': hangs, '--charge': `${hangs}/v1/search` }), '--seller', 'hangs'], { terminal: false, io: { sellerReach: { apiWaitMs: 200 } } });
    assert.equal(waited.code, 1);
    assert.match(waited.err, /no answer in 0\.2 seconds/);
    assert.ok(Date.now() - since < 15_000, 'it waited longer than it says');
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
});

test('run again: the file is not touched, nothing is asked, and that seller is started and checked', { timeout: LONG }, async () => {
  const port = await freePort();
  assert.equal((await s.run(everyOption(s, port), { terminal: false })).code, 0);
  const before = readFileSync(s.path, 'utf8');
  const asked = s.got.length;
  const again = await s.run(['sell', 'setup'], { terminal: false });
  assert.equal(again.code, 0, again.all);
  assert.match(again.out, /There is a seller here already/);
  assert.match(again.out, /ON SALE/);
  assert.equal(s.got.length, asked, 'the API was asked again');
  // Other options do not change it, and it says that they were not used.
  const other = await s.run(everyOption(s, port, { '--price': '5' }), { terminal: false });
  assert.equal(other.code, 0, other.all);
  assert.match(other.out, /The options you gave were not used/);
  assert.match(other.out, /0\.01 USDC or 0\.01 OUSD/);
  assert.equal(readFileSync(s.path, 'utf8'), before);
});

test('a stop at each write leaves no seller\'s file or a whole one, and the next run goes on', { timeout: LONG * 2 }, async () => {
  const port = await freePort();
  writeFileSync(join(s.cwd, 'body.json'), '{"q": "addis"}');
  const args = (name: string) => [...everyOption(s, port, { '--example': 'body.json' }), '--seller', name];
  const stops: string[] = [];
  await s.run(args('count'), { terminal: false, io: { wrote: (what) => void stops.push(what) } });
  assert.deepEqual(stops, ['folder', 'example', 'seller']);
  for (const at of stops) {
    const dir = sellerDir(`stop-${at}`, s.env);
    await assert.rejects(s.run(args(`stop-${at}`), { terminal: false, io: { wrote: (what) => { if (what === at) throw new Error('the power went'); } } }), /the power went/);
    assert.equal(existsSync(join(dir, 'seller.json')), at === 'seller', at);
    if (at === 'seller') parseSellerConfig(readFileSync(join(dir, 'seller.json'), 'utf8'), {});
    const next = await s.run(args(`stop-${at}`), { terminal: false });
    assert.equal(next.code, 0, next.all);
    assert.deepEqual(readdirSync(join(dir, 'schemas')), ['post-v1-search.json'], 'the example is there once');
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('unfinished')), []);
  }
});

test('a file that appears while the questions are asked is not replaced, and an example of another seller is not either', { timeout: LONG }, async () => {
  const port = await freePort();
  mkdirSync(join(s.dir, 'schemas'), { recursive: true });
  const mine = join(s.dir, 'schemas', 'post-v1-search.json');
  writeFileSync(mine, '{"mine": true}');
  writeFileSync(join(s.cwd, 'body.json'), '{"q": "addis"}');
  const late = await s.run(everyOption(s, port, { '--example': 'body.json' }), { terminal: false, io: { wrote: (what) => { if (what === 'example') writeFileSync(s.path, 'somebody else\'s'); } } });
  assert.equal(late.code, 1, late.all);
  assert.match(late.err, /never replaced/);
  assert.equal(readFileSync(s.path, 'utf8'), 'somebody else\'s');
  assert.equal(readFileSync(mine, 'utf8'), '{"mine": true}');
  assert.deepEqual(readdirSync(join(s.dir, 'schemas')).sort(), ['post-v1-search-2.json', 'post-v1-search.json']);
  assert.equal(existsSync(`${s.path}.unfinished`), false);
});

test('a port that is taken: a plain sentence before the first question, with nothing written; for a seller there already, nothing started', { timeout: LONG }, async () => {
  const held = await holdPort();
  const late = createServer();
  try {
    const ran = await s.run(['sell', 'setup', '--port', String(held.port)]);
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, new RegExp(`something listens on port ${held.port} .* --port <n>\\. Nothing was written`));
    nothingWritten();
    // Taken between the questions and the start.
    const port = await freePort();
    const second = await s.run(everyOption(s, port), {
      terminal: false,
      io: { wrote: (what) => { if (what === 'seller') late.listen(port, '127.0.0.1'); } },
    });
    assert.equal(second.code, 1, second.all);
    assert.match(second.err, /The file is written, and is whole/);
    assert.deepEqual(readdirSync(s.dir), ['seller.json'], 'a ledger was opened');
    await new Promise((resolve) => late.close(resolve));
    assert.equal((await s.run(['sell', 'setup'], { terminal: false })).code, 0);
  } finally {
    held.close();
    late.close();
  }
});

test('a port taken while the questions are answered: nothing is written; and one taken as the proxy starts is said in a sentence', { timeout: LONG }, async () => {
  const port = await freePort();
  const taken = createServer();
  const take = () => new Promise<void>((resolve) => void taken.listen(port, '127.0.0.1', resolve));
  try {
    const answers = typed();
    const ran = await s.run(['sell', 'setup', '--port', String(port)], {
      io: {
        line: async () => {
          if (answers.length === 1) await take();
          return answers.shift()!;
        },
      },
    });
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /something listens on port .* Nothing was written/);
    nothingWritten();
    await new Promise((resolve) => taken.close(resolve));

    // The proxy asks the Tempo endpoint which chain it is, just before it listens.
    const reader = { ...s.reader, chainId: async () => (await take(), s.reader.chainId()) };
    const second = await s.run(everyOption(s, port), { terminal: false, io: { sellerReach: { facilitatorUrl: s.relay.url, chain: s.base, finalised: s.base, confirmEveryMs: 0, mpp: { reader } } } as Partial<CliIo> });
    assert.equal(second.code, 1, second.all);
    assert.match(second.err, /something else took port \d+ as the proxy started\. The file is written, and is whole/);
    await new Promise((resolve) => taken.close(resolve));
    // And the ledgers were let go of.
    assert.equal((await s.run(['sell', 'setup'], { terminal: false })).code, 0);
  } finally {
    taken.close();
  }
});

test('a sales ledger here that is another seller\'s: refused before anything is written', { timeout: LONG }, async () => {
  mkdirSync(s.dir, { recursive: true });
  const ledger = join(s.dir, 'sales.ledger.jsonl');
  new SaleLedger(ledger, { network: SEPOLIA, payTo: address() }).close();
  const ran = await s.run(everyOption(s, await freePort()), { terminal: false });
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /there is a sales ledger here already.*--seller <name>\. Nothing was written/);
  assert.equal(s.there(), false);
});

test('the same seller running already, on the same sales ledger: a plain sentence, and the first goes on', { timeout: LONG }, async () => {
  const port = await freePort();
  const ran = await s.run(everyOption(s, port), {
    terminal: false,
    while: async (url) => {
      const second = await s.run(['sell', 'setup'], { terminal: false });
      assert.equal(second.code, 1, second.all);
      assert.match(second.err, /If it is this seller, it is selling: run "sell check"/);
      // On another port it is the ledger that is held.
      const file = s.file();
      writeFileSync(s.path, JSON.stringify({ ...file, listen: { host: '127.0.0.1', port: await freePort() } }));
      const third = await s.run(['sell', 'setup'], { terminal: false });
      assert.equal(third.code, 1, third.all);
      assert.match(third.err, /^sell setup: the sales ledger did not open/m);
      const offer = await fetchOnNewConnection(`${url}/v1/search`);
      assert.equal(offer.status, 402);
      await offer.arrayBuffer();
    },
  });
  assert.equal(ran.code, 0, ran.all);
});

test('a facilitator or a Tempo endpoint that does not answer: said, nothing claimed, exit 1, and the file is whole', { timeout: LONG }, async () => {
  const port = await freePort();
  const reach = (over: object) => ({ sellerReach: { facilitatorUrl: s.relay.url, chain: s.base, finalised: s.base, confirmEveryMs: 0, mpp: { reader: s.reader }, ...over } }) as Partial<CliIo>;
  const noFacilitator = await s.run(everyOption(s, port), { terminal: false, io: reach({ facilitatorUrl: `http://127.0.0.1:${await freePort()}` }) });
  assert.equal(noFacilitator.code, 1, noFacilitator.all);
  assert.match(noFacilitator.out, /The facilitator is not answering yet/);
  assert.match(noFacilitator.out, /THE CHECK DID NOT PASS/);
  assert.doesNotMatch(noFacilitator.out, /ON SALE|Checked:|Buy one yourself/);
  const noTempo = await s.run(['sell', 'setup'], { terminal: false, io: reach({ mpp: { reader: { ...s.reader, chainId: async () => { throw new Error('down'); } } } }) });
  assert.equal(noTempo.code, 1, noTempo.all);
  assert.match(noTempo.out, /The Tempo endpoint is not answering yet/);
  assert.doesNotMatch(noTempo.out, /ON SALE/);
  // Once both answer, the same file sells.
  assert.equal((await s.run(['sell', 'setup'], { terminal: false })).code, 0);
});

test('Ctrl-C: at a question nothing is written; during the check the seller stops and says no more', { timeout: LONG }, async () => {
  const port = await freePort();
  const ran = await s.run(['sell', 'setup', '--port', String(port)], { io: { line: async () => { throw new Interrupted('interrupted'); } } });
  assert.equal(ran.code, 1);
  assert.match(ran.err, /stopped\. Nothing was written/);
  nothingWritten();
  const stopped = await s.run(everyOption(s, port), { terminal: false, stopAtOnce: true });
  assert.equal(stopped.code, 1, 'it did not finish the check');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.doesNotMatch(stopped.later(), /ON SALE|DID NOT PASS|no answer|can be paid/);
  // The port and the ledgers are let go of. This time it is stopped by the signal itself, as at a terminal.
  const signalled = await s.run(['sell', 'setup'], { terminal: false, ctrlC: true });
  assert.equal(signalled.code, 0, signalled.all);
});

test('a facilitator by name: written in the file; Coinbase\'s needs its credential in this terminal, and it goes in no file', { timeout: LONG }, async () => {
  const port = await freePort();
  // Said before the first question.
  const without = await s.run(['sell', 'setup', '--facilitator', 'coinbase', '--port', String(port)]);
  assert.equal(without.code, 1);
  assert.match(without.err, /CDP_API_KEY_ID and CDP_API_KEY_SECRET are not set.*Nothing was written/);
  nothingWritten();
  const payai = await s.run(everyOption(s, port, { '--facilitator': 'payai' }), { terminal: false });
  assert.equal(payai.code, 0, payai.all);
  assert.deepEqual(s.file().facilitator, { use: 'payai' });
});

test('a wallet key in the environment stops it before the first question', async () => {
  s.env.EVM_PRIVATE_KEY = KEY;
  const ran = await s.run(['sell', 'setup']);
  assert.equal(ran.code, 1);
  assert.match(ran.err, /EVM_PRIVATE_KEY is set in this terminal/);
  assert.equal(ran.all.includes(KEY), false);
  nothingWritten();
});

test('sell setup --help says every option, reads nothing and starts nothing; and the other commands know nothing of them', async () => {
  const help = await s.run(['sell', 'setup', '--help'], { terminal: false });
  assert.equal(help.code, 0);
  for (const arg of everyOption(s, 4021, { '--tempo-pay-to': 'none', '--network': 'x', '--facilitator': 'x' }).filter((one) => one.startsWith('--'))) assert.ok(help.out.includes(`  ${arg} <`), `${arg} is not in the help`);
  for (const line of help.out.split('\n')) assert.ok(line.length <= 100, `too wide for a terminal: ${line}`);
  for (const command of ['init', 'start', 'check']) {
    const ran = await s.run(['sell', command, '--api', s.apiUrl], { terminal: false });
    assert.equal(ran.code, 2, `sell ${command} took --api`);
  }
  nothingWritten();
});
