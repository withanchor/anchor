/**
 * The chain reader, against a JSON-RPC endpoint in this process. It is what
 * recovery asks, so every way it can be wrong about "not there" is here.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import { ChainUnreadable, signedTransaction, signingHash, tempoChainReaderFor, WrongChain, type TempoTransfer } from '../src/index.ts';
import { FakeTempo, MODERATO, OUSD } from './fakes.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const recipient = `0x${'8e'.repeat(20)}` as Hex;
const FEE_PAYER = `0x${'fe'.repeat(20)}`;

let chain: FakeTempo;
before(async () => {
  chain = await new FakeTempo().start();
});
after(() => chain.close());
beforeEach(() => {
  chain.requests.length = 0;
  chain.failing.clear();
  chain.missing.clear();
  chain.receipts.clear();
  chain.chainId = MODERATO.chainId;
  chain.maxLogSpan = MODERATO.logRange;
});

const reader = () => tempoChainReaderFor(MODERATO, chain.url);

/** Have a transfer included now: valid from ten minutes ago, for a minute. */
async function pay(account = buyer, over: Partial<TempoTransfer> = {}, options: { heldBy?: string } = {}) {
  const transfer: TempoTransfer = {
    network: MODERATO,
    form: 'sponsored',
    to: recipient,
    value: 10_000n,
    memo: `0x${'00'.repeat(32)}`,
    nonce: BigInt(Math.floor(Math.random() * 2 ** 40)),
    validBefore: chain.now + 60,
    validAfter: chain.now - 600,
    ...over,
  };
  const serialized = signedTransaction(transfer, await account.sign({ hash: signingHash(transfer) }));
  const included = await chain.include(serialized, { feePayer: FEE_PAYER, ...options });
  return { transfer, included };
}

test('a transfer is found by who sent it, its nonce and the time it became valid, and by nothing the seller said', async () => {
  const { transfer, included } = await pay();
  const found = await reader().findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore);
  assert.deepEqual(found, { transaction: included.hash, chainTime: chain.now });

  // Each of the three, changed, finds nothing.
  const search = (sender: Hex, nonce: bigint, validAfter: number) => reader().findTransfer(OUSD, sender, nonce, validAfter, transfer.validAfter, transfer.validBefore);
  assert.equal((await search(other.address, transfer.nonce, transfer.validAfter)).transaction, undefined);
  assert.equal((await search(buyer.address, transfer.nonce + 1n, transfer.validAfter)).transaction, undefined);
  assert.equal((await search(buyer.address, transfer.nonce, transfer.validAfter + 1)).transaction, undefined);
});

test('among a wallet\'s own transfers in the same window, only the one with the nonce is the payment', async () => {
  const first = await pay();
  const second = await pay();
  await pay(other, { nonce: second.transfer.nonce }); // another wallet, the same nonce
  const found = await reader().findTransfer(OUSD, buyer.address, second.transfer.nonce, second.transfer.validAfter, second.transfer.validAfter, second.transfer.validBefore);
  assert.equal(found.transaction, second.included.hash);
  assert.notEqual(found.transaction, first.included.hash);
});

test('a payment a receive policy holds is still found: the money left the wallet', async () => {
  const guard = `0x${'9a'.repeat(20)}`;
  const { transfer, included } = await pay(buyer, {}, { heldBy: guard });
  assert.equal(included.logs.length, 1, 'one Transfer event, to the guard, and no memo event');
  const found = await reader().findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore);
  assert.equal(found.transaction, included.hash);
});

test('the search covers the window in spans the endpoint allows, and stops where the window ends', async () => {
  const { transfer, included } = await pay();
  const window = [transfer.validAfter, transfer.validBefore] as const;
  chain.maxLogSpan = 100;
  // The reader is told the endpoint's span, as the network list tells it for the real one.
  const narrow = tempoChainReaderFor(MODERATO, chain.url, { logRange: 100 });
  chain.requests.length = 0;
  assert.equal((await narrow.findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, ...window)).transaction, included.hash);
  // Ten minutes at two blocks a second is 1,200 blocks: more than one span, and it is found in the last of them.
  assert.ok(chain.count('eth_getLogs') >= 12, `${chain.count('eth_getLogs')} log searches`);

  // A span the endpoint refuses is an error, never "not there".
  await assert.rejects(reader().findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, ...window), ChainUnreadable);

  // Long after, the search still covers only the window: it does not walk to the head.
  chain.now += 86_400;
  chain.requests.length = 0;
  const later = await narrow.findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, ...window);
  assert.deepEqual(later, { transaction: included.hash, chainTime: chain.now });
  assert.ok(chain.count('eth_getLogs') <= 14, `${chain.count('eth_getLogs')} log searches a day later`);
  // And for a payment that is not there, which is the search that has to look at every block of the window.
  chain.requests.length = 0;
  assert.deepEqual(await narrow.findTransfer(OUSD, buyer.address, transfer.nonce + 7n, transfer.validAfter, ...window), { chainTime: chain.now });
  assert.ok(chain.count('eth_getLogs') >= 12 && chain.count('eth_getLogs') <= 14, `${chain.count('eth_getLogs')} log searches for a payment that is not there`);
  chain.now -= 86_400;
});

test('"not there" comes with the chain time it was true at, and a window the chain has not reached is not searched', async () => {
  const nonce = 123_456n;
  const validAfter = chain.now - 600;
  const empty = await reader().findTransfer(OUSD, buyer.address, nonce, validAfter, validAfter, chain.now + 60);
  assert.deepEqual(empty, { chainTime: chain.now });
  chain.requests.length = 0;
  const ahead = await reader().findTransfer(OUSD, buyer.address, nonce, chain.now + 500, chain.now + 500, chain.now + 560);
  assert.deepEqual(ahead, { chainTime: chain.now });
  assert.equal(chain.count('eth_getLogs'), 0);
});

test('an endpoint that fails is never an answer, and its address is in no error', async () => {
  const { transfer } = await pay();
  const search = () => reader().findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore);
  for (const method of ['eth_chainId', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_getTransactionByHash']) {
    chain.failing.clear();
    chain.failing.add(method);
    await assert.rejects(search(), (error: Error) => error instanceof ChainUnreadable && !error.message.includes('127.0.0.1') && !error.message.includes(chain.url), method);
  }
  chain.failing.clear();
  // An endpoint that is not there at all.
  const nowhere = tempoChainReaderFor(MODERATO, 'http://127.0.0.1:1/secret-key', { timeoutMs: 2000 });
  await assert.rejects(nowhere.findTransfer(OUSD, buyer.address, 1n, 1, 1, 2), (error: Error) => error instanceof ChainUnreadable && !/secret-key|127\.0\.0\.1/.test(error.message));
  await assert.rejects(nowhere.check(), (error: Error) => error instanceof ChainUnreadable && !/secret-key/.test(error.message));
});

test('an endpoint for another chain is refused before anything is read from it, and a corrected one is used', async () => {
  const { transfer, included } = await pay();
  const one = reader();
  chain.chainId = 4217;
  chain.requests.length = 0;
  await assert.rejects(one.findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore), (error: Error) => error instanceof WrongChain && /4217/.test(error.message) && /42431/.test(error.message) && !error.message.includes(chain.url));
  await assert.rejects(one.transferIn(OUSD, buyer.address, transfer.nonce, transfer.validAfter, included.hash), WrongChain);
  await assert.rejects(one.balanceOf!(OUSD, buyer.address), WrongChain);
  await assert.rejects(one.check(), WrongChain);
  assert.deepEqual([...new Set(chain.requests.map((request) => request.method))], ['eth_chainId'], 'nothing but the chain ID was asked');
  chain.chainId = MODERATO.chainId;
  assert.equal((await one.findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore)).transaction, included.hash);
  await one.check();
});

test('one transaction, asked about by its hash: this payment\'s or not, with no log search', async () => {
  const mine = await pay();
  const theirs = await pay(other);
  const chainReader = reader();
  chain.requests.length = 0;
  const is = (hash: Hex, sender = buyer.address, nonce = mine.transfer.nonce, validAfter = mine.transfer.validAfter) => chainReader.transferIn(OUSD, sender, nonce, validAfter, hash);
  assert.equal(await is(mine.included.hash), true);
  assert.equal(await is(mine.included.hash.toUpperCase().replace('0X', '0x') as Hex), true);
  assert.equal(await is(theirs.included.hash), false, 'another wallet\'s transaction');
  assert.equal(await is(`0x${'ab'.repeat(32)}`), false, 'a transaction the chain does not have');
  assert.equal(await is(mine.included.hash, buyer.address, mine.transfer.nonce + 1n), false, 'another nonce');
  assert.equal(await is(mine.included.hash, buyer.address, mine.transfer.nonce, mine.transfer.validAfter - 1), false, 'another start time');
  assert.equal(await is(mine.included.hash, other.address), false, 'another sender');
  assert.equal(chain.count('eth_getLogs'), 0);
  chain.failing.add('eth_getTransactionReceipt');
  await assert.rejects(is(mine.included.hash), ChainUnreadable);
});

test('the logs name the transfers; the transaction itself must be the wallet\'s, must have succeeded, and must be there', async () => {
  // A transaction another wallet sent that moved the buyer's tokens, as a spender can: the event names the buyer, the transaction is not the buyer's.
  const spent = await pay();
  spent.included.sentBy = other.address;
  const search = (transfer: TempoTransfer) => reader().findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore);
  assert.equal((await search(spent.transfer)).transaction, undefined);
  assert.equal(await reader().transferIn(OUSD, buyer.address, spent.transfer.nonce, spent.transfer.validAfter, spent.included.hash), false);

  // A transaction that reverted moved nothing, whatever a seller says of its hash.
  const reverted = await pay();
  reverted.included.reverted = true;
  assert.equal(await reader().transferIn(OUSD, buyer.address, reverted.transfer.nonce, reverted.transfer.validAfter, reverted.included.hash), false);

  // A transaction with the right nonce in which no token left the wallet.
  const empty = await pay();
  empty.included.logs.length = 0;
  assert.equal(await reader().transferIn(OUSD, buyer.address, empty.transfer.nonce, empty.transfer.validAfter, empty.included.hash), false);

  // A node whose logs name a transaction it then says it does not have is contradicting itself: no answer, never "not there".
  const listed = await pay();
  chain.missing.add(listed.included.hash);
  await assert.rejects(search(listed.transfer), ChainUnreadable);
  assert.equal(await reader().transferIn(OUSD, buyer.address, listed.transfer.nonce, listed.transfer.validAfter, listed.included.hash), false, 'asked about by hash, a transaction the node does not have is simply not it');
});

test('a transaction that reverted is not the transfer, though the fee it paid is listed among the wallet\'s events', async () => {
  // The wallet pays the fee, so the fee is a Transfer event from the wallet, and it is there whether or not the call went through.
  const transfer: TempoTransfer = { network: MODERATO, form: 'self-paid', to: recipient, value: 10_000n, memo: `0x${'00'.repeat(32)}`, nonce: 77n, validBefore: chain.now + 60, validAfter: chain.now - 600 };
  const included = await chain.include(signedTransaction(transfer, await buyer.sign({ hash: signingHash(transfer) })));
  assert.equal(included.logs.length, 3, 'the transfer, its memo event and the fee');
  const search = () => reader().findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore);
  assert.equal((await search()).transaction, included.hash);

  included.reverted = true;
  included.logs.splice(0, 2);
  assert.deepEqual(await search(), { chainTime: chain.now }, 'listed by its fee, read, and not taken for a payment');
  assert.ok(chain.count('eth_getTransactionReceipt') > 0, 'its receipt is what said so');
  assert.equal(await reader().transferIn(OUSD, buyer.address, transfer.nonce, transfer.validAfter, included.hash), false);
});

test('whether the payment\'s transaction went through is read from its receipt, and a node that cannot say is not an answer', async () => {
  const { transfer, included } = await pay();
  const search = () => reader().findTransfer(OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore);
  assert.equal((await search()).transaction, included.hash);
  // The logs name it and the node has no receipt for it: never "paid", and never "not there".
  chain.receipts.set(included.hash, null);
  await assert.rejects(search(), ChainUnreadable);
  // A receipt that says neither "went through" nor "reverted".
  for (const status of ['0x2', '', 'success']) {
    chain.receipts.set(included.hash, status);
    await assert.rejects(search(), ChainUnreadable, status);
  }
  chain.receipts.set(included.hash, '0x0');
  assert.deepEqual(await search(), { chainTime: chain.now });
  chain.receipts.clear();
  assert.equal((await search()).transaction, included.hash);
});

test('what a wallet holds', async () => {
  chain.balances.set(other.address.toLowerCase(), 4321n);
  assert.equal(await reader().balanceOf!(OUSD, other.address), 4321n);
});
