/**
 * The seller's reader of a Tempo RPC endpoint (src/tempo-rpc.ts), against
 * an endpoint on localhost that can be told what to answer: what it asks,
 * what it believes, and what it calls no answer at all.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { RpcRefused, RpcUnreachable, tempoRpcReader, TRANSFER_TOPIC, transferInReceipt, type TempoReceipt } from '../src/tempo-rpc.ts';
import { challengeFor } from '../src/index.ts';
import { FakeTempo, OUSD, serveTempo, TEMPO, TempoBuyer } from './mpp-world.ts';

type Hex = `0x${string}`;
const PAY_TO = '0x00000000000000000000000000000000000000b0' as Hex;

let chain: FakeTempo;
let methods: Record<string, (params: unknown[]) => unknown>;
let endpoint: Awaited<ReturnType<typeof serveTempo>>;
before(async () => {
  chain = new FakeTempo();
  methods = {};
  endpoint = await serveTempo(chain, new Proxy({}, { get: (_, name: string) => methods[name], has: (_, name: string) => name in methods }) as Record<string, (params: unknown[]) => unknown>);
});
after(async () => {
  await endpoint.close();
});
beforeEach(() => {
  for (const name of Object.keys(methods)) delete methods[name];
  endpoint.calls.length = 0;
  chain.mode = 'include';
});

const reader = (timeoutMs = 2000) => tempoRpcReader(endpoint.url, { timeoutMs });
/** A signed transfer of 0.01 OUSD to PAY_TO, as a buyer would send it. */
const signed = async () => {
  const buyer = new TempoBuyer();
  const challenge = challengeFor(Buffer.alloc(32, 7), { network: TEMPO, payTo: PAY_TO, amount: '10000', realm: 'api.example.com', route: 'GET /v1/search' }, Math.floor(Date.now() / 1000));
  const paid = await buyer.pay(challenge as unknown as Record<string, string>);
  return { buyer, ...paid };
};

test('the chain id, a block\'s time, and a send that names the transaction it was sent', async () => {
  assert.equal(await reader().chainId(), TEMPO.chainId);
  assert.ok(Math.abs((await reader().blockTime('latest')) - Date.now() / 1000) < 5);
  const { raw, hash } = await signed();
  let sentParams: unknown[] = [];
  const honest = chain.reader.send;
  methods.eth_sendRawTransaction = (params) => {
    sentParams = params;
    return honest(params[0] as Hex);
  };
  assert.equal(await reader().send(raw), hash);
  assert.deepEqual(sentParams, [raw], 'the bytes, exactly as they came, and nothing else');
  assert.deepEqual(endpoint.calls, ['eth_chainId', 'eth_getBlockByNumber', 'eth_sendRawTransaction']);
});

test('a receipt is read by the transaction\'s hash, and counts as final only when its block is no later than the finalised one', async () => {
  const { raw, hash, buyer } = await signed();
  assert.equal(await reader().receipt(hash, 'latest'), 'no_receipt');
  await chain.includeDirectly(raw);
  const latest = (await reader().receipt(hash, 'latest')) as TempoReceipt;
  assert.equal(latest.success, true);
  assert.ok(transferInReceipt(latest, OUSD, buyer.address, PAY_TO, '10000'));
  // The endpoint's finalised block is behind the receipt's.
  methods.eth_getBlockByNumber = (params) => ({ number: `0x${(latest.block - 1).toString(16)}`, timestamp: '0x10', tag: params[0] });
  assert.equal(await reader().receipt(hash, 'finalized'), 'no_receipt');
  assert.notEqual(await reader().receipt(hash, 'latest'), 'no_receipt', 'the latest read does not ask');
  methods.eth_getBlockByNumber = () => ({ number: `0x${latest.block.toString(16)}`, timestamp: '0x10' });
  assert.deepEqual(await reader().receipt(hash, 'finalized'), latest);
});

test('a receipt that cannot be believed is no answer: another transaction\'s, one with no status, one with no logs', async () => {
  const { raw, hash } = await signed();
  await chain.includeDirectly(raw);
  const good = { transactionHash: hash, blockNumber: '0x65', status: '0x1', logs: [] };
  for (const [what, answer] of [
    ['another transaction', { ...good, transactionHash: `0x${'cd'.repeat(32)}` }],
    ['no status', { ...good, status: undefined }],
    ['a status that is neither', { ...good, status: '0x2' }],
    ['no logs', { ...good, logs: undefined }],
    ['a log that is not one', { ...good, logs: [{ address: 5 }] }],
    ['no block', { ...good, blockNumber: 'latest' }],
    ['not an object', 'yes'],
  ] as Array<[string, unknown]>) {
    methods.eth_getTransactionReceipt = () => answer;
    await assert.rejects(reader().receipt(hash, 'latest'), RpcUnreachable, what);
  }
  methods.eth_getTransactionReceipt = () => null;
  assert.equal(await reader().receipt(hash, 'latest'), 'no_receipt');
  await assert.rejects(reader().receipt('0x1234' as Hex, 'latest'), /32 bytes/);
});

test('whether a call would succeed: the endpoint ran it and it failed is an answer; no answer is not', async () => {
  const { buyer } = await signed();
  let asked: unknown[] = [];
  methods.eth_call = (params) => {
    asked = params;
    return '0x01';
  };
  assert.equal(await reader().wouldSucceed(buyer.address, OUSD, '0xa9059cbb'), true);
  assert.deepEqual(asked, [{ from: buyer.address, to: OUSD, data: '0xa9059cbb' }, 'latest']);
  methods.eth_call = () => {
    throw new RpcRefused(3, 'execution reverted');
  };
  assert.equal(await reader().wouldSucceed(buyer.address, OUSD, '0xa9059cbb'), false);
  methods.eth_call = () => {
    throw new RpcUnreachable('gone');
  };
  await assert.rejects(reader().wouldSucceed(buyer.address, OUSD, '0xa9059cbb'), RpcUnreachable);
  // The code alone says it, whatever words come with it.
  methods.eth_call = () => {
    throw new RpcRefused(3, '');
  };
  assert.equal(await reader().wouldSucceed(buyer.address, OUSD, '0xa9059cbb'), false);
  // A revert under the general code, as some endpoints report it, is the same answer.
  methods.eth_call = () => {
    throw new RpcRefused(-32000, 'execution reverted: InsufficientBalance');
  };
  assert.equal(await reader().wouldSucceed(buyer.address, OUSD, '0xa9059cbb'), false);
  // An error that is not a revert says nothing of the transfer: a rate limit, a fault inside the endpoint, a block it does not have.
  for (const [code, message] of [[-32005, 'rate limit exceeded'], [429, 'Too Many Requests'], [-32603, 'internal error'], [-32000, 'header not found'], [-32601, 'the method eth_call does not exist'], [0, '']] as Array<[number, string]>) {
    methods.eth_call = () => {
      throw new RpcRefused(code, message);
    };
    await assert.rejects(reader().wouldSucceed(buyer.address, OUSD, '0xa9059cbb'), (error: unknown) => error instanceof RpcUnreachable && /not a revert/.test(error.message), `${code} ${message}`);
  }
});

test('an endpoint\'s error keeps its code and a short, cleaned piece of its message', async () => {
  const { raw } = await signed();
  methods.eth_sendRawTransaction = () => {
    throw new RpcRefused(-32003, `insufficient funds\r\n\u001b[31mfor gas ${'x'.repeat(300)}`);
  };
  await assert.rejects(reader().send(raw), (error: Error) => {
    assert.ok(error instanceof RpcRefused);
    assert.equal(error.code, -32003);
    assert.equal(error.message.length, 120);
    assert.match(error.message, /^insufficient funds\?\?\?\[31mfor gas x+$/);
    return true;
  });
  // A send that names no transaction is no answer.
  methods.eth_sendRawTransaction = () => 'accepted';
  await assert.rejects(reader().send(raw), RpcUnreachable);
});

test('no answer in time, an answer that is not JSON-RPC, and a redirect are all "unreachable"', async () => {
  methods.eth_chainId = () => new Promise(() => {});
  const started = Date.now();
  await assert.rejects(reader(200).chainId(), (error: Error) => error instanceof RpcUnreachable && /no answer in time/.test(error.message));
  assert.ok(Date.now() - started < 1500);
  methods.eth_chainId = () => 'forty-two';
  await assert.rejects(reader().chainId(), RpcUnreachable);
  methods.eth_chainId = () => `0x${'f'.repeat(20)}`;
  await assert.rejects(reader().chainId(), /out of range/);
  // A server that answers something else entirely.
  const odd = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: endpoint.url });
      return res.end();
    }
    if (req.url === '/text') return res.end('<html>hello</html>');
    if (req.url === '/array') return res.end('[]');
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end('{"jsonrpc":"2.0","id":1,"result":"0xa5bf"}');
  });
  odd.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => odd.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(odd.address() as AddressInfo).port}`;
  try {
    for (const path of ['/redirect', '/text', '/array', '/bad-gateway']) {
      await assert.rejects(tempoRpcReader(base + path, { timeoutMs: 2000 }).chainId(), RpcUnreachable, path);
    }
  } finally {
    odd.closeAllConnections();
    await new Promise<void>((resolve) => odd.close(() => resolve()));
  }
});

test('the transfer in a receipt: exact amount as a number, this token, this payer, this seller, a transaction that succeeded', () => {
  const from = '0x00000000000000000000000000000000000000a1';
  const topic = (address: string) => `0x${'0'.repeat(24)}${address.slice(2)}`;
  const log = { address: OUSD, topics: [TRANSFER_TOPIC, topic(from), topic(PAY_TO)], data: `0x${(10000).toString(16).padStart(64, '0')}`, logIndex: 4 };
  const receipt = (logs: unknown[], success = true): TempoReceipt => ({ success, block: 7, logs: logs as TempoReceipt['logs'] });
  assert.equal(transferInReceipt(receipt([log]), OUSD, from, PAY_TO, '10000')?.logIndex, 4);
  // Letter case in what the endpoint returns does not matter.
  assert.ok(transferInReceipt(receipt([{ ...log, address: OUSD.toUpperCase().replace('0X', '0x'), topics: log.topics.map((one) => one.toUpperCase().replace('0X', '0x')) }]), OUSD, from.toUpperCase().replace('0X', '0x'), PAY_TO, '10000'));
  const not = (logs: unknown[], success = true, amount = '10000') => assert.equal(transferInReceipt(receipt(logs, success), OUSD, from, PAY_TO, amount), undefined);
  not([log], false);
  not([log], true, '10001');
  not([{ ...log, data: `0x${(9999).toString(16).padStart(64, '0')}` }]);
  not([{ ...log, address: '0x20c0000000000000000000000000000000000000' }]);
  not([{ ...log, topics: [TRANSFER_TOPIC, topic(PAY_TO), topic(from)] }]);
  not([{ ...log, topics: [TRANSFER_TOPIC, topic(from), topic('0x00000000000000000000000000000000000000ee')] }]);
  // Someone else's transfer to the seller is not this payer's.
  not([{ ...log, topics: [TRANSFER_TOPIC, topic('0x00000000000000000000000000000000000000ee'), topic(PAY_TO)] }]);
  // A TransferWithMemo log has four topics: it is not the Transfer, which a transferWithMemo also emits.
  not([{ ...log, topics: [...log.topics, `0x${'00'.repeat(32)}`] }]);
  not([{ ...log, topics: [`0x${'11'.repeat(32)}`, topic(from), topic(PAY_TO)] }]);
  not([{ ...log, data: `${log.data}00` }]);
  // The amount is one 32-byte word: the same number written longer is not a transfer log's data.
  not([{ ...log, data: `0x00${log.data.slice(2)}` }]);
  not([]);
  // Among other logs, the one that is the transfer is found.
  assert.equal(transferInReceipt(receipt([{ ...log, address: '0x20c0000000000000000000000000000000000000', logIndex: 3 }, log]), OUSD, from, PAY_TO, '10000')?.logIndex, 4);
});
