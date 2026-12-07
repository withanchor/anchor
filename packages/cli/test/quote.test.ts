/**
 * `withanchor quote`: reads a price, and nothing else. No rule, signer,
 * wallet or ledger is set up here, and none is needed.
 */
import assert from 'node:assert/strict';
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
