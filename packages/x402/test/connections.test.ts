/**
 * Every request to a seller goes on a connection of its own.
 *
 * A pooled keep-alive connection can be reused at the moment the seller closes
 * it for being idle. The request is then never read, and the client sees a
 * reset. For the paid request that means a payment recorded `unknown` for
 * minutes, and no content, although nothing went wrong with the payment. So
 * by default the adapter, the quote and the fetch wrapper's probe each open a
 * new connection for every request, and close it after the answer.
 *
 * The seller here closes a connection as soon as a second request arrives on
 * it, which is the race made certain: no timing is involved.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, signPolicy } from '@withanchor/core';
import { fetchOnNewConnection, quote, X402Adapter } from '../src/index.ts';
import { FakeChain, FakeFacilitator, NETWORK, PATIENT, startSeller, USDC, type Seller } from './fakes.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const BIG = 'x'.repeat(3 * 1024 * 1024);

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
/** Requests seen on each connection; a connection's second request is never answered. */
const carried = new Map<Socket, number>();
let reused = 0;

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  // startSeller makes one unpaid request with the global fetch, which leaves a pooled connection behind.
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/big', price: '$0.01', payTo: seller, body: {}, respond: (res) => void res.type('text/plain').send(BIG) },
  ]);
  shop.server.prependListener('request', (request: IncomingMessage) => {
    const seen = (carried.get(request.socket) ?? 0) + 1;
    carried.set(request.socket, seen);
    if (seen > 1) {
      reused += 1;
      request.socket.destroy();
    }
  });
  // A connection in the global pool, as any earlier request by the same process leaves one.
  await fetch(`${shop.origin}/report`).then((response) => response.arrayBuffer());
});

after(() => shop.close());

const policy = () =>
  signPolicy(
    {
      id: 'pol_connections',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '10000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

function engine(delivered: string[]) {
  // No fetch given: the adapter's own default is what is tested.
  const adapter = new X402Adapter({ signer: buyer, chain, network: NETWORK, asset: USDC, ...PATIENT, onDelivered: async (_ref, response) => void delivered.push(await response.text()) });
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'connections-')), 'x402.ledger.jsonl'));
  return new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 10_000 });
}

test('a quote does not reuse a connection', async () => {
  const before = reused;
  for (let n = 0; n < 3; n++) {
    const priced = await quote(`${shop.origin}/report`, { network: NETWORK, asset: USDC });
    assert.equal(priced.status, 'priced', JSON.stringify(priced));
  }
  assert.equal(reused, before, 'a request went on a connection that had carried one before');
});

test('the paid request goes on a connection of its own, not the probe\'s: paid, and the content arrives', async () => {
  const before = reused;
  const delivered: string[] = [];
  const payer = engine(delivered);
  for (let n = 0; n < 3; n++) {
    const { payment } = await payer.pay({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: seller, amount: '10000', asset: 'USDC', resource: `${shop.origin}/report` }, policy());
    assert.equal(payment.state, 'submitted', JSON.stringify(payment.history.at(-1)));
    assert.equal(payment.delivered, true);
  }
  assert.equal(delivered.length, 3);
  assert.match(delivered[0]!, /the answer is 42/);
  assert.equal(reused, before, 'a request went on a connection that had carried one before');
});

test('a large answer arrives whole: the connection is closed only after it', async () => {
  const delivered: string[] = [];
  const { payment } = await engine(delivered).pay({ idempotencyKey: randomUUID(), agentId: 'agent_1', destination: seller, amount: '10000', asset: 'USDC', resource: `${shop.origin}/big` }, policy());
  assert.equal(payment.state, 'submitted');
  assert.equal(delivered[0]?.length, BIG.length);
});

test('fetchOnNewConnection: two requests, two connections, and each answered', async () => {
  const before = reused;
  const sockets = carried.size;
  for (let n = 0; n < 2; n++) {
    const response = await fetchOnNewConnection(`${shop.origin}/report`);
    assert.equal(response.status, 402);
    await response.arrayBuffer();
  }
  assert.equal(carried.size, sockets + 2);
  assert.equal(reused, before);
});
