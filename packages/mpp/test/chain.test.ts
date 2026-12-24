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
  chain.honest();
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

// ---- "Not there", for certain -------------------------------------------------------------
//
// A log search that finds nothing proves nothing: the newest block and the
// logs are separate calls, and a node that is behind the payment's block, or
// has let go of its logs, answers a search with an empty list and no error.
// So "not there" is said only after every block of the window was read whole.

/** The blocks the fake chain stamps in a window that reaches the head: two a second. */
const blocksIn = (fromTime: number) => (chain.now - fromTime + 1) * 2;

test('a log search that comes back empty is not proof: reading the blocks whole finds the payment the logs left out', async () => {
  const { transfer, included } = await pay();
  const lookup = [OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore] as const;
  chain.silentLogs = true;
  assert.deepEqual(await reader().findTransfer(...lookup), { chainTime: chain.now }, 'the logs say nothing, and that is all they say');
  const searches = chain.count('eth_getLogs');
  assert.deepEqual(await reader().searchBlocks(...lookup), { transaction: included.hash, chainTime: chain.now });
  assert.equal(chain.count('eth_getLogs'), searches, 'the blocks were read, not the logs');
});

test('"not there" from the blocks means every block of the window was read, and none is read twice', async () => {
  const mine = await pay();
  const another = privateKeyToAccount(generatePrivateKey());
  await pay(another, { nonce: mine.transfer.nonce }); // another wallet, the same nonce
  const from = chain.now - 600;
  const one = reader();
  chain.requests.length = 0;
  assert.deepEqual(await one.searchBlocks(OUSD, buyer.address, mine.transfer.nonce + 1n, from, from, chain.now + 60), { chainTime: chain.now });
  assert.equal(chain.wholeBlocksRead, blocksIn(from), 'each block stamped in the window, once');
  // Asked again, about this payment or another of the same minutes: what was read is not read again.
  assert.deepEqual(await one.searchBlocks(OUSD, buyer.address, mine.transfer.nonce + 2n, from, from, chain.now + 60), { chainTime: chain.now });
  assert.equal((await one.searchBlocks(OUSD, buyer.address, mine.transfer.nonce, from, from, chain.now + 60)).transaction, mine.included.hash);
  assert.equal(chain.wholeBlocksRead, blocksIn(from));
  // Another wallet's payment is another question, and is answered from the chain.
  assert.equal((await one.searchBlocks(OUSD, another.address, mine.transfer.nonce + 1n, from, from, chain.now + 60)).transaction, undefined);
  assert.equal(chain.wholeBlocksRead, 2 * blocksIn(from));

  // A window the chain has not reached holds no block: nothing is read, and the time says why.
  chain.requests.length = 0;
  assert.deepEqual(await reader().searchBlocks(OUSD, buyer.address, 1n, chain.now + 500, chain.now + 500, chain.now + 560), { chainTime: chain.now });
  assert.equal(chain.wholeBlocksRead, 0);
});

test('a node that cannot show every block of the window, as one chain, gives no answer', async () => {
  const { transfer, included } = await pay();
  const lookup = [OUSD, buyer.address, transfer.nonce + 1n, transfer.validAfter, transfer.validAfter, transfer.validBefore] as const;
  const refused = (what: string, words: RegExp) =>
    assert.rejects(reader().searchBlocks(...lookup), (error: Error) => error instanceof ChainUnreadable && words.test(error.message) && !error.message.includes(chain.url), what);

  chain.wholeBlocksTo = chain.head - 40; // behind the node that gave the newest block
  await refused('a node that is behind', /does not have/);
  chain.honest();
  chain.hollow = true; // the block's own header says it holds transactions
  await refused('a block with its transactions left out', /left out/);
  chain.honest();
  chain.hashesOnly = true;
  await refused('transactions given as hashes', /whole/);
  chain.honest();
  chain.strays.add(included.block - 20);
  await refused('a block of another chain', /one chain/);
  chain.honest();
  chain.unreadableBlocks.add(included.block - 20);
  await refused('a block that fails', /refused|did not answer/);
  chain.honest();
  chain.millis = true;
  await refused('times that are not seconds', /seconds/);
  await assert.rejects(reader().findTransfer(...lookup), (error: Error) => error instanceof ChainUnreadable && /seconds/.test(error.message), 'and the log search does not take them either');
  chain.honest();
  // More blocks than are read whole is no answer either.
  await assert.rejects(tempoChainReaderFor(MODERATO, chain.url, { maxWindowBlocks: 100 }).searchBlocks(...lookup), (error: Error) => error instanceof ChainUnreadable && /more blocks/.test(error.message));

  // The same question to a node that is right.
  assert.deepEqual(await reader().searchBlocks(...lookup), { chainTime: chain.now });
});

test('what was read before a block failed is kept, and an endpoint that takes one call at a time is read that way', async () => {
  await pay();
  const from = chain.now - 600;
  const lookup = [OUSD, buyer.address, 77n, from, from, chain.now + 60] as const;
  const one = reader();
  const stuck = chain.head - 300;
  chain.unreadableBlocks.add(stuck);
  chain.requests.length = 0;
  await assert.rejects(one.searchBlocks(...lookup), ChainUnreadable);
  const before = chain.wholeBlocksRead;
  assert.ok(before >= blocksIn(from) - 300 && before < blocksIn(from), `${before} blocks read before the one that failed`);
  chain.honest();
  assert.deepEqual(await one.searchBlocks(...lookup), { chainTime: chain.now });
  assert.ok(chain.wholeBlocksRead - before <= 350, `${chain.wholeBlocksRead - before} blocks read to finish`);

  // An endpoint that refuses several calls in one request.
  chain.noBatches = true;
  chain.requests.length = 0;
  assert.deepEqual(await reader().searchBlocks(...lookup), { chainTime: chain.now });
  assert.equal(chain.wholeBlocksRead, blocksIn(from));
});

test('in the blocks too, only a transaction that went through is the payment', async () => {
  const { transfer, included } = await pay(buyer, { form: 'self-paid' });
  const lookup = [OUSD, buyer.address, transfer.nonce, transfer.validAfter, transfer.validAfter, transfer.validBefore] as const;
  assert.equal((await reader().searchBlocks(...lookup)).transaction, included.hash);
  chain.receipts.set(included.hash, '0x0'); // it reverted: the fee was taken and nobody was paid
  assert.deepEqual(await reader().searchBlocks(...lookup), { chainTime: chain.now });
  chain.receipts.set(included.hash, null); // the block holds it and the node has no receipt for it
  await assert.rejects(reader().searchBlocks(...lookup), ChainUnreadable);
});

test('in the blocks, the payment is the wallet\'s own transaction with the nonce and the start time, in a block of the window', async () => {
  const { transfer, included } = await pay();
  const search = (sender: Hex, nonce: bigint, validAfter: number) => reader().searchBlocks(OUSD, sender, nonce, validAfter, transfer.validAfter, transfer.validBefore);
  assert.equal((await search(buyer.address, transfer.nonce, transfer.validAfter)).transaction, included.hash);
  assert.equal((await search(buyer.address, transfer.nonce + 1n, transfer.validAfter)).transaction, undefined, 'another nonce');
  assert.equal((await search(buyer.address, transfer.nonce, transfer.validAfter + 1)).transaction, undefined, 'another start time');
  assert.equal((await search(other.address, transfer.nonce, transfer.validAfter)).transaction, undefined, 'another wallet');

  // A transaction that moved the wallet's tokens and was sent by someone else is not the wallet's payment, whatever it carries.
  included.sentBy = other.address;
  assert.equal((await search(buyer.address, transfer.nonce, transfer.validAfter)).transaction, undefined);
  included.sentBy = undefined;

  // A block that comes whole with another time than the one the window was found by: the endpoint disagrees with itself.
  chain.lateBlocks.add(included.block);
  await assert.rejects(search(buyer.address, transfer.nonce, transfer.validAfter), (error: Error) => error instanceof ChainUnreadable && /one chain/.test(error.message));
});
