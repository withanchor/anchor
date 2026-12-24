/**
 * `withanchor quote`: reads a price, and nothing else. No rule, signer,
 * wallet or ledger is set up here, and none is needed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { runQuote } from '@withanchor/cli';
import { FakeChain, FakeFacilitator, startSeller } from '@withanchor/x402/testing';

const payTo = privateKeyToAccount(generatePrivateKey()).address;

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }, out, err };
}

test('quote prints the price, the recipient, the network and the token, and pays nothing', async () => {
  const facilitator = new FakeFacilitator(new FakeChain());
  const shop = await startSeller(facilitator, [{ path: '/report', price: '$0.05', payTo, body: {} }]);
  try {
    const run = io();
    assert.equal(await runQuote([`${shop.origin}/report`], run.io), 0, run.err.join('\n'));
    assert.deepEqual(run.out.slice(0, 2), ['price      0.05 USDC (50000 in the smallest unit)', `pay to     ${payTo}`]);
    assert.match(run.out[2]!, /^network    base-sepolia \(eip155:84532\)  test network$/);
    assert.equal(run.out.at(-1), 'Nothing was paid.');
    assert.equal(facilitator.settleCalls, 0);

    // The seller asks for a test network; read for one with real funds, it cannot be paid there, and says so.
    const elsewhere = io();
    assert.equal(await runQuote([`${shop.origin}/report`, '--network', 'base-mainnet'], elsewhere.io), 1);
    assert.match(elsewhere.err.join('\n'), /does not accept exact payments in this asset on eip155:8453[\s\S]*Nothing was paid\./);

    // A page that asks for no payment.
    const free = io();
    assert.equal(await runQuote([`${shop.origin}/not-there`], free.io), 1);
    assert.match(free.err.at(-1)!, /Nothing was paid\./);
  } finally {
    shop.close();
  }
});

test('quote refuses what it cannot read, before reaching anyone', async () => {
  for (const [args, said] of [
    [[], /missing the URL/],
    [['ftp://example.com/x'], /http or https/],
    [['https://example.com/x', '--network', 'not-a-network'], /not-a-network/],
    [['https://example.com/x', '--max', '1'], /unknown option --max/],
    [['https://a.example/x', 'https://b.example/y'], /one URL at a time/],
  ] as const) {
    const run = io();
    assert.equal(await runQuote([...args], run.io), 2, args.join(' '));
    assert.match(run.err.join('\n'), said);
  }
});

test('quote reads the price of a POST: --data, or --data-file, is the body, and without it the route has no price', async () => {
  const facilitator = new FakeFacilitator(new FakeChain());
  const shop = await startSeller(facilitator, [{ path: '/ask', method: 'POST', price: '$0.007', payTo, body: {} }]);
  try {
    const url = `${shop.origin}/ask`;
    // As a GET, which is what quote sends unless told otherwise, there is nothing to pay for here.
    const asGet = io();
    assert.equal(await runQuote([url], asGet.io), 1);

    const posted = io();
    assert.equal(await runQuote([url, '--data', '{"query":"weather"}'], posted.io), 0, posted.err.join('\n'));
    assert.equal(posted.out[0], 'price      0.007 USDC (7000 in the smallest unit)');
    assert.equal(posted.out[1], `pay to     ${payTo}`);
    assert.ok(posted.out.includes('called     with POST and a body of 19 bytes (application/json)'), posted.out.join('\n'));
    assert.equal(posted.out.at(-1), 'Nothing was paid.');
    assert.ok(!posted.out.join('\n').includes('weather'), 'the body is not printed');

    // The same from a file, and a POST with no body at all.
    const file = join(mkdtempSync(join(tmpdir(), 'quote-')), 'body.json');
    writeFileSync(file, '{"query":"weather"}');
    const fromFile = io();
    assert.equal(await runQuote([url, '--method', 'post', '--data-file', file, '--content-type', 'application/json; charset=utf-8'], fromFile.io), 0, fromFile.err.join('\n'));
    assert.ok(fromFile.out.includes('called     with POST and a body of 19 bytes (application/json; charset=utf-8)'));
    const bare = io();
    assert.equal(await runQuote([url, '--method', 'POST'], bare.io), 0, bare.err.join('\n'));
    assert.ok(bare.out.includes('called     with POST and no body'));
    assert.equal(facilitator.settleCalls, 0);

    for (const [args, said] of [
      [['--method', 'PUT'], /--method is GET or POST/],
      [['--method', 'GET', '--data', 'x'], /a body is sent with a POST only/],
      [['--data', 'x', '--data-file', file], /--data or --data-file, not both/],
      [['--data-file', join(tmpdir(), 'no-such-body.json')], /--data-file: .*could not be read/],
      [['--data', 'x'.repeat(65_537)], /a body is at most 65,536 bytes/],
      [['--content-type', 'application/json'], /a content type is for the body of a POST/],
      [['--data', 'x', '--content-type', 'not a media type'], /one media type on one line/],
    ] as const) {
      const run = io();
      assert.equal(await runQuote([url, ...args], run.io), 2, args.join(' '));
      assert.match(run.err.join('\n'), said);
    }
  } finally {
    shop.close();
  }
});
