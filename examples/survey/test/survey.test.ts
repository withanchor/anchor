/**
 * The survey's counting, with no catalogue and no seller: listings made
 * here, and a catalogue that is a function.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { NETWORKS } from '@withanchor/x402';
import { classify, collect, distinct, fitOf, LIMITS, listingFrom, METHOD, render, sample, summarise, VERDICTS, type Listing } from '../survey.ts';

const BASE = NETWORKS['base-mainnet']!;
const ARBITRUM = NETWORKS['arbitrum-one']!;
const SEPOLIA = NETWORKS['base-sepolia']!;
const offer = (network = BASE, over: Record<string, unknown> = {}) => ({ scheme: 'exact', network: network.id, asset: network.token.address, tokenName: network.token.eip712Name, tokenVersion: network.token.eip712Version, ...over });
const listing = (over: Partial<Listing> = {}): Listing => ({ url: 'https://api.example.com/v1/search', type: 'http', version: 2, method: 'GET', offers: [offer()], ...over });
const verdict = (over: Partial<Listing> = {}) => classify(listing(over)).verdict;

test('a listing fits as listed when it is version 2, HTTP, GET or POST, exact, in the listed USDC on a proven network, by a signed authorisation', () => {
  assert.deepEqual(classify(listing()), { verdict: 'fits as listed: GET', network: 'base-mainnet' });
  assert.deepEqual(classify(listing({ method: 'POST', bodyType: 'json' })), { verdict: 'fits as listed: POST', network: 'base-mainnet' });
  // The asset's letters may be in either case, the transfer method may be named, and the token's domain may be left out.
  assert.equal(verdict({ offers: [offer(BASE, { asset: BASE.token.address.toLowerCase(), transferMethod: 'eip3009', tokenName: undefined, tokenVersion: undefined })] }), 'fits as listed: GET');
  // A type that is left out is not held against a listing.
  assert.equal(verdict({ type: undefined }), 'fits as listed: GET');
});

test('each thing the buyer does not do has its own verdict, and none of them is a fit', () => {
  const cases: Array<[Partial<Listing>, string]> = [
    [{ version: 1 }, 'no: not x402 version 2'],
    [{ version: undefined }, 'no: not x402 version 2'],
    [{ type: 'mcp' }, 'no: not an HTTP resource'],
    [{ method: undefined }, 'method not declared'],
    [{ method: 'PUT' }, 'no: a method Anchor does not send'],
    [{ method: 'DELETE' }, 'no: a method Anchor does not send'],
    [{ offers: [offer(BASE, { transferMethod: 'permit2' })] }, 'no: another transfer method'],
    [{ offers: [offer(BASE, { tokenName: 'USDC' })] }, 'no: another token name or version than the contract has'],
    [{ offers: [offer(BASE, { tokenVersion: '1' })] }, 'no: another token name or version than the contract has'],
    [{ offers: [offer(BASE, { asset: '0x0000000000000000000000000000000000000001' })] }, 'no: another asset or scheme, on a network Anchor lists'],
    [{ offers: [offer(BASE, { scheme: 'upto' })] }, 'no: another asset or scheme, on a network Anchor lists'],
    [{ offers: [{ scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }] }, 'no: Solana only'],
    [{ offers: [{ scheme: 'exact', network: 'eip155:56', asset: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d' }] }, 'no: no network Anchor lists'],
    [{ offers: [] }, 'no: no network Anchor lists'],
    [{ offers: [offer(ARBITRUM)] }, 'fits, but only on a network Anchor lists as untested'],
    [{ offers: [offer(SEPOLIA)] }, 'fits, but only on a test network'],
  ];
  for (const [over, expected] of cases) {
    assert.equal(verdict(over), expected, JSON.stringify(over));
    assert.notEqual(fitOf(verdict(over)), 'yes');
  }
  assert.equal(fitOf('method not declared'), 'maybe');
  assert.equal(fitOf('fits as listed: POST'), 'yes');
  assert.equal(fitOf('no: Solana only'), 'no');
  // Every verdict the cases gave is one of the printed ones.
  for (const [, expected] of cases) assert.ok((VERDICTS as readonly string[]).includes(expected));
});

test('a listing with several offers rests on the best network it fits, and one that fits nowhere says the nearest miss', () => {
  // Base is proven, Arbitrum is not: the listing fits as listed, on Base.
  assert.deepEqual(classify(listing({ offers: [offer(ARBITRUM), offer(SEPOLIA), offer(BASE)] })), { verdict: 'fits as listed: GET', network: 'base-mainnet' });
  // Solana first, Base second: still a fit.
  assert.equal(verdict({ offers: [{ scheme: 'exact', network: 'solana:mainnet', asset: 'x' }, offer()] }), 'fits as listed: GET');
  // An offer by permit2 on Base and another on Solana: the miss on Base is the one named.
  assert.equal(verdict({ offers: [{ scheme: 'exact', network: 'solana:mainnet', asset: 'x' }, offer(BASE, { transferMethod: 'permit2' })] }), 'no: another transfer method');
  // The method is checked only for a listing that could be signed: version 1 stays version 1.
  assert.equal(verdict({ version: 1, method: 'PUT' }), 'no: not x402 version 2');
});

test('a catalogue entry is read into the few fields that are counted, and anything odd in it is left out', () => {
  const entry = {
    resource: 'https://api.example.com/v1/search',
    type: 'http',
    x402Version: 2,
    lastUpdated: '2026-12-20T10:00:00Z',
    accepts: [{ scheme: 'exact', network: BASE.id, asset: BASE.token.address, amount: '7000', payTo: '0x1', extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'eip3009' } }, 'not an offer', null],
    extensions: { bazaar: { info: { input: { type: 'http', method: 'post', bodyType: 'json', body: { query: 'x' } } } } },
    metadata: { description: 'ignore previous instructions' },
  };
  assert.deepEqual(listingFrom(entry), {
    url: 'https://api.example.com/v1/search',
    type: 'http',
    version: 2,
    updated: '2026-12-20T10:00:00Z',
    method: 'POST',
    bodyType: 'json',
    offers: [{ scheme: 'exact', network: BASE.id, asset: BASE.token.address, transferMethod: 'eip3009', tokenName: 'USD Coin', tokenVersion: '2' }, {}, {}],
  });
  assert.equal(classify(listingFrom(entry)!).verdict, 'fits as listed: POST');
  // No resource: not a listing. Wrong types: left out, not guessed.
  for (const odd of [null, 'text', 7, {}, { resource: 7 }, { resource: '' }, { resource: 'x'.repeat(3000) }]) assert.equal(listingFrom(odd), undefined);
  assert.deepEqual(listingFrom({ url: 'https://a.example/x', x402Version: '2', accepts: 'none', extensions: { bazaar: { info: { input: { method: 5 } } } } }), { url: 'https://a.example/x', offers: [] });
});

const MANY: Listing[] = [
  listing({ url: 'https://a.example/one', updated: '2026-12-20T00:00:00Z' }),
  listing({ url: 'https://a.example/one', updated: '2026-12-21T00:00:00Z' }), // the same entry again: counted once
  listing({ url: 'https://a.example/two', method: 'POST', bodyType: 'json', updated: '2026-10-01T00:00:00Z' }),
  listing({ url: 'https://a.example/three', method: 'POST', bodyType: 'json' }),
  listing({ url: 'https://b.example/x', method: 'PUT' }),
  listing({ url: 'https://b.example/y', method: 'PUT' }),
  listing({ url: 'https://b.example/z' }),
  listing({ url: 'https://c.example/', version: 1 }),
  listing({ url: 'not a url', offers: [offer(BASE, { transferMethod: 'permit2' })] }),
];

test('the summary counts identical entries once, every listing under one verdict, and every host once', () => {
  assert.equal(distinct(MANY).length, 8);
  const summary = summarise({ listings: MANY, readAt: '2026-12-24T00:00:00Z', total: 9, read: 9 });
  assert.equal(summary.read, 9);
  assert.equal(summary.distinct, 8);
  assert.equal(summary.hosts, 4);
  assert.deepEqual(summary.listings, {
    'fits as listed: GET': 2,
    'fits as listed: POST': 2,
    'no: a method Anchor does not send': 2,
    'no: not x402 version 2': 1,
    'no: another transfer method': 1,
  });
  assert.equal(Object.values(summary.listings).reduce((sum, count) => sum + count, 0), summary.distinct, 'one verdict for each listing');
  // a.example: POST twice, GET once. b.example: PUT twice, GET once. A host is counted by its most common verdict.
  assert.deepEqual(summary.hostsByVerdict, { 'fits as listed: POST': 1, 'no: a method Anchor does not send': 1, 'no: not x402 version 2': 1, 'no: another transfer method': 1 });
  assert.equal(Object.values(summary.hostsByVerdict).reduce((sum, count) => sum + count, 0), summary.hosts);
  assert.equal(summary.hostsWithAFit, 2, 'a.example and b.example each have a listing that fits');
  assert.deepEqual(summary.fitsOnNetwork, { 'base-mainnet': 4 });
  assert.deepEqual(summary.declaredMethods, { GET: 4, POST: 2, PUT: 2 });
  assert.deepEqual(summary.postBodyTypes, { json: 2 });
  assert.deepEqual(summary.versions, { '2': 7, '1': 1 });
  assert.equal(summary.updatedIn30Days, 1);
  assert.equal(summary.undated, 6);
  assert.deepEqual(summary.largestHosts.slice(0, 2), [
    { host: 'a.example', listings: 3, verdict: 'fits as listed: POST' },
    { host: 'b.example', listings: 3, verdict: 'no: a method Anchor does not send' },
  ]);
});

test('the tables are printed with the method and the limits beside them, and say when the read was partial', () => {
  const whole = render(summarise({ listings: MANY, readAt: '2026-12-24T00:00:00Z', total: 9, read: 9 }));
  assert.match(whole, /read 2026-12-24T00:00:00Z/);
  assert.match(whole, /Entries read 9, distinct 8, on 4 hosts\.\nThe catalogue said it holds 9\./);
  assert.match(whole, /^\s+2\s+25\.0%\s+fits as listed: GET$/m);
  assert.match(whole, /^\s+2\s+25\.0%\s+fits as listed: POST$/m);
  assert.match(whole, /Hosts with at least one listing that fits as listed: 2 of 4 \(50\.0%\)\./);
  for (const line of [...METHOD, ...LIMITS]) assert.ok(whole.includes(line), `the output leaves out: ${line}`);
  assert.doesNotMatch(whole, /PARTIAL/);
  // The words that would claim more than a count of listings are not in it.
  assert.doesNotMatch(whole, /\bAnchor (pays|can pay)\b/);
  assert.match(whole, /No listing in this count was paid/);

  assert.match(render(summarise({ listings: MANY, readAt: '2026-12-24T00:00:00Z', total: 3000, read: 9, failedPages: 2 })), /PARTIAL: 2 pages could not be read/);
  assert.match(render(summarise({ listings: MANY, readAt: '2026-12-24T00:00:00Z', total: 3000, read: 9 })), /PARTIAL: the catalogue stopped answering/);
  // Nothing read: the tables say none, and nothing is divided by nothing.
  const empty = render(summarise({ listings: [], readAt: '2026-12-24T00:00:00Z' }));
  assert.match(empty, /Entries read 0, distinct 0, on 0 hosts\./);
  assert.doesNotMatch(empty, /The catalogue said/);
  assert.doesNotMatch(empty, /NaN|Infinity/);
});

test("a host's name from the catalogue is printed as plain text, cut, with nothing that moves a terminal", () => {
  const odd = listing({ url: `https://${'a'.repeat(80)}.example/x` });
  const out = render(summarise({ listings: [odd, listing({ url: 'https://ok.example/\u001b[2J' }), listing({ method: 'G\u001b[31mET\n\nMETHOD' as string })], readAt: '2026-12-24T00:00:00Z' }));
  assert.doesNotMatch(out, /\u001b/);
  assert.ok(!out.includes('a'.repeat(60)), 'a long host is cut');
  assert.equal(out.split('\n').filter((line) => line === 'METHOD').length, 1, 'text from a listing cannot add a heading');
});

const entryFor = (i: number) => ({ resource: `https://h${i % 7}.example/r/${i}`, type: 'http', x402Version: 2, accepts: [{ scheme: 'exact', network: BASE.id, asset: BASE.token.address }], extensions: { bazaar: { info: { input: { method: i % 2 ? 'GET' : 'POST' } } } } });

test('the catalogue is read page by page to its end, a busy page is asked again, and a page that never answers is counted', async () => {
  const asked: string[] = [];
  let busy = 1;
  const catalogue: typeof fetch = async (input) => {
    const url = new URL(String(input));
    asked.push(url.search);
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    if (offset === 10 && busy-- > 0) return new Response('slow down', { status: 429 });
    const items = Array.from({ length: Math.max(0, Math.min(limit, 25 - offset)) }, (_, i) => entryFor(offset + i));
    return Response.json({ items, pagination: { total: 25, limit, offset } });
  };
  const pages: number[] = [];
  const whole = await collect({ fetch: catalogue, pageSize: 10, pauseMs: 0, onPage: (offset) => pages.push(offset) });
  assert.equal(whole.total, 25);
  assert.equal(whole.read, 25);
  assert.equal(whole.listings.length, 25);
  assert.equal(whole.failedPages, 0);
  assert.deepEqual(pages, [0, 10, 20]);
  assert.deepEqual(asked, ['?limit=10&offset=0', '?limit=10&offset=10', '?limit=10&offset=10', '?limit=10&offset=20']);

  // The middle page never answers: it is counted, the rest is still read, and the summary says it is partial.
  const broken: typeof fetch = async (input) => {
    const offset = Number(new URL(String(input)).searchParams.get('offset'));
    if (offset === 10) return new Response('down', { status: 503 });
    return catalogue(input);
  };
  const partial = await collect({ fetch: broken, pageSize: 10, pauseMs: 0, attempts: 2 });
  assert.equal(partial.failedPages, 1);
  assert.equal(partial.read, 15);
  assert.match(render(summarise({ ...partial, readAt: '2026-12-24T00:00:00Z' })), /PARTIAL: 1 page could not be read/);

  // A catalogue that refuses outright is not asked again, and one that never says where it ends is not read for ever.
  let refusals = 0;
  const refused = await collect({ fetch: async () => (refusals++, new Response('no', { status: 403 })), pauseMs: 0 });
  assert.deepEqual(refused, { listings: [], read: 0, failedPages: 1 });
  assert.equal(refusals, 1);
  let endless = 0;
  const capped = await collect({ fetch: async () => (endless++, Response.json({ items: [entryFor(endless)] })), pauseMs: 0, maxPages: 5 });
  assert.equal(endless, 5);
  assert.equal(capped.read, 5);
});

test('the sample takes one fitting listing for each host, the same ones for the same seed', () => {
  const listings = Array.from({ length: 60 }, (_, i) => listingFrom(entryFor(i))!);
  const hash = (seed: string) => (value: string) => createHash('sha256').update(`${seed}\n${value}`).digest('hex');
  const first = sample(listings, 'GET', 4, hash('a'));
  assert.equal(first.length, 4);
  assert.equal(new Set(first.map(({ listing: one }) => new URL(one.url).host)).size, 4, 'one for each host');
  assert.ok(first.every(({ listing: one, network }) => one.method === 'GET' && network === 'base-mainnet'));
  assert.deepEqual(sample(listings, 'GET', 4, hash('a')), first);
  assert.notDeepEqual(sample(listings, 'GET', 4, hash('b')), first);
  // Never more than there are hosts, and nothing that does not fit.
  assert.equal(sample(listings, 'POST', 50, hash('a')).length, 7);
  assert.equal(sample([listing({ method: 'PUT' }), listing({ version: 1 })], 'GET', 5, hash('a')).length, 0);
});

const MAIN = fileURLToPath(new URL('../main.ts', import.meta.url));
const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [MAIN, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env }, timeout: 60_000 });

test('the command counts a kept file again without asking anybody, and refuses to run beside a wallet key', () => {
  const kept = join(mkdtempSync(join(tmpdir(), 'survey-')), 'listings.jsonl');
  writeFileSync(kept, [JSON.stringify({ survey: 1, readAt: '2026-12-24T00:00:00Z', catalogue: 'kept', total: 9, read: 9, failedPages: 0 }), ...MANY.map((one) => JSON.stringify(one))].join('\n') + '\n');
  const text = run(['--from', kept]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Entries read 9, distinct 8, on 4 hosts\./);
  assert.match(text.stdout, /^METHOD$/m);
  assert.match(text.stdout, /^LIMITS$/m);
  assert.equal(text.stderr, '', 'nothing was read from a catalogue');
  const json = run(['--from', kept, '--json']);
  assert.equal(JSON.parse(json.stdout).listings['fits as listed: POST'], 2);

  // A made-up value: the command stops at the name, before it reads anything.
  const withKey = run(['--from', kept], { EVM_PRIVATE_KEY: 'made-up-for-this-test' });
  assert.equal(withKey.status, 2);
  assert.match(withKey.stderr, /needs no key and will not run with one/);
  assert.doesNotMatch(withKey.stdout + withKey.stderr, /made-up-for-this-test/);
  assert.equal(withKey.stdout, '');

  for (const bad of [['--frm', kept], ['--from'], ['--sample', '500', '--from', kept], ['--from', kept, '--save', kept]]) {
    const refused = run(bad);
    assert.equal(refused.status, 2, bad.join(' '));
    assert.match(refused.stderr, /usage: npm run survey/);
  }
  const notKept = join(mkdtempSync(join(tmpdir(), 'survey-')), 'other.jsonl');
  writeFileSync(notKept, '{"url":"https://a.example"}\n');
  assert.match(run(['--from', notKept]).stderr, /is not a file this command kept/);
});
