/**
 * Both directions against the reference SDK (PLAN-4 task 4.11.3, piece 9),
 * as the x402 seller is tested against the official x402 packages:
 *
 *   1. an `mppx` client pays Anchor's seller
 *   2. a transaction built with `@withanchor/mpp`, the builder Anchor's
 *      buyer signs with, pays an `mppx` server
 *
 * `mppx` is pinned at 0.24.1, a development dependency of this package
 * only: nothing in `src` imports it. It released 21 versions in ten days in
 * December 2026, so a newer one may behave differently; raise the pin on
 * purpose and read what these tests then say.
 *
 * All offline. The chain is the fake one of mpp-world.ts, served over
 * JSON-RPC with the few extra answers `mppx` and viem ask an endpoint for.
 * No key here ever held funds.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { checkSaleLedger } from '@withanchor/core';
import { attributionMemo, readSignedTransfer } from '@withanchor/mpp';
import { Challenge, Receipt } from 'mppx';
import { Mppx, tempo } from 'mppx/client';
import { Mppx as MppxServer, tempo as tempoServer } from 'mppx/server';
import { createClient, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { tempoModerato } from 'viem/tempo/chains';
import { PROBLEM_BASE } from '../src/index.ts';
import { GET_ROUTE, linesOf, MPP_PAY_TO, mppWorld, POST_ROUTE, type MppWorld } from './mpp-kit.ts';
import { FakeTempo, offeredIn, OUSD, serveTempo, TEMPO, TempoBuyer } from './mpp-world.ts';

type Hex = `0x${string}`;
const GWEI = '0x3b9aca00';
const wordOf = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`;

/**
 * The fake chain over JSON-RPC, with what `mppx` and viem ask beyond the
 * seller's five calls: fees, gas, a balance, the payer's fee-token
 * preference, and the send that answers with the receipt.
 */
async function endpointFor(chain: FakeTempo, options: { preference?: 'none' | 'unreadable' } = {}) {
  return serveTempo(chain, {
    eth_maxPriorityFeePerGas: () => GWEI,
    eth_gasPrice: () => GWEI,
    eth_estimateGas: () => '0x493e0',
    eth_getTransactionCount: () => '0x0',
    eth_call: async (params) => {
      // A Tempo transaction is simulated with its calls in a list, and no `data` of its own.
      const call = { data: '0x' as Hex, ...(params[0] as { from?: Hex; to: Hex; data?: Hex }) };
      // The fee manager's `userTokens(address)`: no preference set, or an endpoint that cannot say.
      if (call.data.startsWith('0xed498fa8')) {
        if (options.preference === 'unreadable') throw new Error('execution reverted');
        return wordOf(0n);
      }
      // `balanceOf(address)`: enough for the price and the fee.
      if (call.data.startsWith('0x70a08231')) return wordOf(10n ** 12n);
      // `decimals()`.
      if (call.data.startsWith('0x313ce567')) return wordOf(6n);
      if (call.from && !(await chain.reader.wouldSucceed(call.from, call.to, call.data))) throw new Error('execution reverted');
      return wordOf(1n);
    },
    eth_sendRawTransactionSync: async (params) => {
      const hash = (await chain.reader.send(params[0] as Hex)) as Hex;
      const found = await chain.reader.receipt(hash, 'latest');
      if (found === 'no_receipt') throw new Error('the transaction was not included');
      const block = `0x${found.block.toString(16)}`;
      const blockHash = `0x${'b1'.repeat(32)}`;
      return {
        transactionHash: hash,
        transactionIndex: '0x0',
        blockNumber: block,
        blockHash,
        status: found.success ? '0x1' : '0x0',
        type: '0x76',
        from: `0x${'0'.repeat(40)}`,
        to: OUSD,
        contractAddress: null,
        cumulativeGasUsed: '0x10000',
        gasUsed: '0x10000',
        effectiveGasPrice: GWEI,
        logsBloom: `0x${'0'.repeat(512)}`,
        logs: found.logs.map((log) => ({ ...log, logIndex: `0x${log.logIndex.toString(16)}`, blockNumber: block, blockHash, transactionHash: hash, transactionIndex: '0x0', removed: false })),
      };
    },
  });
}
const clientOn = (url: string) => () => createClient({ chain: tempoModerato, transport: http(url, { retryCount: 0 }) });

// 1. An mppx client pays Anchor's seller.

let w: MppWorld;
let endpoint: Awaited<ReturnType<typeof endpointFor>>;
before(async () => {
  w = await mppWorld({ limits: { sendMs: 400, receiptMs: 400 } });
  endpoint = await endpointFor(w.tempo);
});
after(async () => {
  assert.deepEqual(checkSaleLedger(w.mppLedger, { network: TEMPO.id, payTo: MPP_PAY_TO }).findings, []);
  await endpoint.close();
  await w.close();
});
beforeEach(() => {
  w.api.requests.length = 0;
  w.api.answer = undefined;
  w.tempo.mode = 'include';
});

/** An mppx client with a key of its own, reading the fake chain. */
function mppxBuyer(url = endpoint.url) {
  const account = privateKeyToAccount(generatePrivateKey());
  return { account, mppx: Mppx.create({ methods: [tempo.charge({ account, getClient: clientOn(url) })], polyfill: false }) };
}

test('the seller\'s challenge reads in mppx as what the configuration says', async () => {
  const response = await fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(response.status, 402);
  const challenge = Challenge.fromResponse(response);
  assert.equal(challenge.method, 'tempo');
  assert.equal(challenge.intent, 'charge');
  assert.equal(challenge.realm, new URL(w.seller.url).host);
  const request = challenge.request as { amount: string; currency: string; recipient: string; methodDetails?: { chainId?: number; feePayer?: boolean } };
  assert.equal(request.amount, '10000');
  assert.equal(request.currency.toLowerCase(), OUSD.toLowerCase());
  assert.equal(request.recipient.toLowerCase(), MPP_PAY_TO.toLowerCase());
  assert.equal(request.methodDetails?.chainId, TEMPO.chainId);
  // The buyer pays its own fee: the seller holds no key to pay one with.
  assert.notEqual(request.methodDetails?.feePayer, true);
  assert.ok(Date.parse(challenge.expires!) > Date.now());
});

test('an mppx client pays a GET route: one transaction sent, the answer delivered, a receipt mppx reads', async () => {
  const { account, mppx } = mppxBuyer();
  const sends = w.tempo.sends;
  const response = await mppx.fetch(w.seller.url + GET_ROUTE.path);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: 42, path: GET_ROUTE.path });
  assert.equal(w.tempo.sends, sends + 1);
  assert.equal(w.api.requests.length, 1);
  // What the chain was sent is the client's own transaction: its one transfer, of the price, to the seller.
  const sent = await readSignedTransfer(TEMPO, w.tempo.sent.at(-1)!);
  assert.equal(sent.from.toLowerCase(), account.address.toLowerCase());
  assert.equal(sent.to.toLowerCase(), MPP_PAY_TO.toLowerCase());
  assert.equal(sent.value, 10_000n);
  assert.equal(sent.feeToken?.toLowerCase(), OUSD.toLowerCase());
  const receipt = Receipt.fromResponse(response);
  assert.equal(receipt.method, 'tempo');
  assert.equal(receipt.status, 'success');
  assert.equal(receipt.reference.toLowerCase(), sent.hash.toLowerCase());
  const sale = w.sales().find((one) => one.request.payer === account.address.toLowerCase())!;
  assert.deepEqual(linesOf(sale), ['received', 'verified', 'settling', 'claimed', 'seen', 'delivered']);
  // And the chain, at its final block, agrees.
  w.tempo.finalise();
  await w.seller.confirm();
  assert.equal(w.sales().find((one) => one.id === sale.id)!.state, 'confirmed');
});

test('an mppx client pays a POST route with a body: the challenge is bound to the body, and the API gets it once', async () => {
  const { account, mppx } = mppxBuyer();
  const body = JSON.stringify({ item: 7 });
  const response = await mppx.fetch(w.seller.url + POST_ROUTE.path, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(response.status, 200);
  assert.equal(w.api.requests.length, 1);
  assert.equal(w.api.requests[0]!.body.toString('utf8'), body);
  const sent = await readSignedTransfer(TEMPO, w.tempo.sent.at(-1)!);
  assert.equal(sent.from.toLowerCase(), account.address.toLowerCase());
  assert.equal(sent.value, 250_000n);
  assert.equal(Receipt.fromResponse(response).reference.toLowerCase(), sent.hash.toLowerCase());
});

test('nothing an mppx client sends reaches the API: no credential, no challenge', async () => {
  const { mppx } = mppxBuyer();
  assert.equal((await mppx.fetch(w.seller.url + GET_ROUTE.path)).status, 200);
  const seen = w.api.requests[0]!.headers;
  assert.equal(seen.authorization, undefined);
  assert.equal(seen['payment-authorization'], undefined);
});

test('an mppx client told the outcome is unknown sends the same credential again, and the transaction is still sent once', async () => {
  const { account, mppx } = mppxBuyer();
  // Included, and the endpoint's answer is lost: the seller cannot say what happened.
  w.tempo.mode = 'include-then-unreachable';
  const sends = w.tempo.sends;
  const logged = w.lines.length;
  const response = await mppx.fetch(w.seller.url + GET_ROUTE.path);
  // mppx 0.24.1 tries the same credential three times in all, then hands back the last answer.
  assert.equal(response.status, 402);
  assert.equal(((await response.json()) as { type: string }).type, `${PROBLEM_BASE}payment-outcome-unknown`);
  assert.equal(response.headers.get('www-authenticate'), null, 'no fresh challenge: nothing to pay again with');
  const tries = w.lines.slice(logged).filter((line) => line.includes('MPP payment-outcome-unknown'));
  assert.equal(tries.length, 3, 'the client sent its credential again');
  assert.equal(w.tempo.sends, sends + 1, 'and the chain was sent one transaction, once');
  const mine = w.sales().filter((one) => one.request.payer === account.address.toLowerCase());
  assert.equal(mine.length, 1, 'one sale, not one per try');
  assert.ok(tries.every((line) => line.endsWith(mine[0]!.id)), 'every try was answered for the same sale');
  assert.equal(mine[0]!.state, 'unknown');
  assert.equal(mine[0]!.delivered, false);
  // The chain decides: it was paid, nothing was delivered, and it is owed back.
  w.tempo.mode = 'include';
  w.tempo.finalise();
  await w.seller.confirm();
  const decided = w.sales().find((one) => one.id === mine[0]!.id)!;
  assert.equal(decided.state, 'confirmed');
  assert.ok(decided.facts.includes('delivery_failed'));
});

test('an mppx client whose fee-token preference cannot be read names no fee token, and is refused before anything is sent', async () => {
  // mppx leaves the fee token out when it cannot read the payer's preference; the seller takes only a transaction that says how its fee is paid.
  const blind = await endpointFor(w.tempo, { preference: 'unreadable' });
  try {
    const { account, mppx } = mppxBuyer(blind.url);
    const sends = w.tempo.sends;
    const logged = w.lines.length;
    const response = await mppx.fetch(w.seller.url + GET_ROUTE.path);
    assert.equal(response.status, 402);
    const problem = (await response.json()) as { type: string; detail: string };
    assert.equal(problem.type, `${PROBLEM_BASE}verification-failed`);
    assert.match(problem.detail, /fee token/);
    // It signs a new transaction for each fresh challenge, three in all; none is sent.
    assert.equal(w.lines.slice(logged).filter((line) => line.includes('MPP verification-failed')).length, 3);
    assert.equal(w.tempo.sends, sends);
    assert.equal(w.api.requests.length, 0);
    assert.equal(w.sales().filter((one) => one.request.payer === account.address.toLowerCase()).length, 0);
  } finally {
    await blind.close();
  }
});

// 2. A transaction built with @withanchor/mpp pays an mppx server.

/** An mppx seller of one route at 0.01 OUSD, where the buyer pays its own fee, on a chain of its own. */
async function mppxSeller() {
  const chain = new FakeTempo();
  const rpc = await endpointFor(chain);
  const payTo = privateKeyToAccount(generatePrivateKey()).address;
  const served: string[] = [];
  // mppx warns once that its replay store is in memory; that is what a test wants.
  const warn = console.warn;
  console.warn = () => {};
  let shop: { charge(options: { amount: string; currency: string; recipient: string }): (request: Request) => Promise<{ status: number; challenge: Response; withReceipt(response: Response): Response }> };
  try {
    shop = MppxServer.create({ methods: [tempoServer.charge({ testnet: true, currencies: [OUSD], getClient: clientOn(rpc.url) })], realm: 'mppx.seller.test', secretKey: randomBytes(32).toString('hex') }) as unknown as typeof shop;
  } finally {
    console.warn = warn;
  }
  const server = createServer(async (req, res) => {
    try {
      const request = new Request(new URL(req.url!, 'http://127.0.0.1'), { method: req.method, headers: req.headers as Record<string, string> });
      const result = await shop.charge({ amount: '0.01', currency: OUSD, recipient: payTo })(request);
      if (result.status !== 402) served.push(req.url!);
      const response = result.status === 402 ? result.challenge : result.withReceipt(Response.json({ data: 'the paid answer' }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`the mppx seller threw: ${(error as Error)?.message}`);
    }
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  return {
    chain,
    payTo,
    served,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/paid`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rpc.close();
    },
  };
}

test('a transaction built with @withanchor/mpp pays an mppx server: its challenge is read, the memo binds, and the receipt names the transaction', async () => {
  const seller = await mppxSeller();
  try {
    const first = await fetch(seller.url);
    assert.equal(first.status, 402);
    const offered = offeredIn(first);
    assert.equal(offered.method, 'tempo');
    assert.equal(offered.intent, 'charge');
    const request = JSON.parse(Buffer.from(offered.request!, 'base64url').toString()) as { amount: string; currency: string; recipient: string; methodDetails: { chainId: number } };
    assert.deepEqual({ ...request, currency: request.currency.toLowerCase() }, { amount: '10000', currency: OUSD.toLowerCase(), methodDetails: { chainId: TEMPO.chainId }, recipient: seller.payTo });
    const buyer = new TempoBuyer();
    const paid = await buyer.pay(offered, {});
    const second = await fetch(seller.url, { headers: { authorization: paid.authorization } });
    assert.equal(second.status, 200, await second.clone().text());
    assert.deepEqual(await second.json(), { data: 'the paid answer' });
    // The chain was sent the bytes the builder signed, once, and they pay the mppx seller.
    assert.deepEqual(seller.chain.sent, [paid.raw]);
    const sent = await readSignedTransfer(TEMPO, seller.chain.sent[0]!);
    assert.equal(sent.to.toLowerCase(), seller.payTo.toLowerCase());
    assert.equal(sent.value, 10_000n);
    assert.equal(sent.from.toLowerCase(), buyer.address);
    const receipt = JSON.parse(Buffer.from(second.headers.get('payment-receipt')!, 'base64url').toString()) as { method: string; status: string; reference: string };
    assert.equal(receipt.method, 'tempo');
    assert.equal(receipt.status, 'success');
    assert.equal(receipt.reference.toLowerCase(), paid.hash.toLowerCase());
    assert.deepEqual(seller.served, ['/paid']);
    // The same credential again: mppx 0.24.1 answers it again from its own record of the payment, where
    // Anchor's seller says the challenge was used. Neither sends the transaction a second time.
    const again = await fetch(seller.url, { headers: { authorization: paid.authorization } });
    assert.equal(again.status, 200);
    assert.equal(seller.chain.sent.length, 1);
  } finally {
    await seller.close();
  }
});

test('an mppx server refuses what Anchor\'s seller refuses: the wrong amount, the wrong recipient, another challenge\'s memo', async () => {
  const seller = await mppxSeller();
  try {
    const stranger = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Hex;
    const other = offeredIn(await fetch(seller.url));
    for (const [what, lie] of [
      ['a unit less', { transfer: { value: 9_999n } }],
      ['another recipient', { transfer: { to: stranger } }],
      ['another challenge\'s memo', { transfer: { memo: attributionMemo(other.realm!, other.id!) } }],
    ] as const) {
      const offered = offeredIn(await fetch(seller.url));
      const paid = await new TempoBuyer().pay(offered, lie);
      const response = await fetch(seller.url, { headers: { authorization: paid.authorization } });
      assert.equal(response.status, 402, what);
      assert.equal(seller.chain.sent.includes(paid.raw), false, `${what}: not sent`);
    }
    assert.deepEqual(seller.served, []);
  } finally {
    await seller.close();
  }
});
