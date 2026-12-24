/**
 * The seller's receipt read: one transaction's receipt shows that an
 * authorisation was used and that it moved exactly the price, of the right
 * token, from the payer to the seller. `AuthorizationUsed` alone is not
 * enough: a payer can sign a second authorisation with the same nonce to
 * another address and have that one executed instead.
 *
 * The chain is a fake JSON-RPC endpoint on localhost. Nothing is signed.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { chainReaderFor, networkNamed, nonceFor, rpcChainReader, saleKey } from '../src/index.ts';
import { FakeRpc, USDC } from './fakes.ts';

const TESTNET = networkNamed('base-sepolia');
const MAINNET = networkNamed('base-mainnet');
const payer = privateKeyToAccount(generatePrivateKey()).address;
const seller = privateKeyToAccount(generatePrivateKey()).address;
const someoneElse = privateKeyToAccount(generatePrivateKey()).address;
const PRICE = '10000';

async function endpoint() {
  const rpc = await new FakeRpc().start();
  return { rpc, reader: rpcChainReader(rpc.url, { chainId: 84532, blockTag: 'latest' }) };
}

test('the receipt shows the authorisation used and the exact transfer to the seller: found, with its block and log', async () => {
  const { rpc, reader } = await endpoint();
  try {
    const nonce = nonceFor('sale-1');
    const hash = rpc.use(payer, nonce, 990, { to: seller, value: PRICE }) as `0x${string}`;
    const found = await reader.transferIn!(USDC, payer, seller, PRICE, nonce, hash);
    assert.deepEqual(found, { block: 990, logIndex: 1 });
  } finally {
    rpc.close();
  }
});

test('AuthorizationUsed with no Transfer, or a Transfer that differs in any way, is not the sale', async () => {
  const { rpc, reader } = await endpoint();
  try {
    const cases: Array<[string, Parameters<FakeRpc['use']>[3], string?]> = [
      ['no Transfer log at all', undefined],
      ['paid to another address', { to: someoneElse, value: PRICE }],
      ['one unit less', { to: seller, value: String(Number(PRICE) - 1) }],
      ['one unit more', { to: seller, value: String(Number(PRICE) + 1) }],
      ['from another wallet', { from: someoneElse, to: seller, value: PRICE }],
      ['logged by another token contract', { to: seller, value: PRICE, token: '0x000000000000000000000000000000000000dEaD' }],
    ];
    for (const [what, transfer] of cases) {
      const nonce = nonceFor(`sale-${what}`);
      const hash = rpc.use(payer, nonce, 990, transfer) as `0x${string}`;
      assert.equal(await reader.transferIn!(USDC, payer, seller, PRICE, nonce, hash), undefined, what);
    }
  } finally {
    rpc.close();
  }
});

test('a failed transaction, and one whose block is not the chain\'s, are not the sale; one the chain does not have yet has no receipt', async () => {
  const { rpc, reader } = await endpoint();
  try {
    const nonce = nonceFor('sale-reverted');
    const reverted = rpc.use(payer, nonce, 990, { to: seller, value: PRICE });
    rpc.reverted.add(reverted);
    assert.equal(await reader.transferIn!(USDC, payer, seller, PRICE, nonce, reverted as `0x${string}`), undefined, 'reverted');

    // Not "not the sale": it may be mined in a moment, so the seller may ask again.
    assert.equal(await reader.transferIn!(USDC, payer, seller, PRICE, nonce, `0x${'e'.repeat(64)}`), 'no_receipt', 'not on the chain');

    const other = nonceFor('sale-off-chain');
    const offChain = rpc.use(payer, other, 991, { to: seller, value: PRICE });
    rpc.offChain.add(offChain);
    assert.equal(await reader.transferIn!(USDC, payer, seller, PRICE, other, offChain as `0x${string}`), undefined, 'its block is not the chain\'s');
  } finally {
    rpc.close();
  }
});

test('a reader at the finalised block does not count a transfer in a newer block: it has no receipt there yet', async () => {
  const rpc = await new FakeRpc().start();
  rpc.chainId = 8453;
  rpc.token = MAINNET.token.address;
  try {
    const reader = chainReaderFor(MAINNET, rpc.url);
    const nonce = nonceFor('sale-final');
    const hash = rpc.use(payer, nonce, 950, { to: seller, value: PRICE }) as `0x${string}`;
    assert.equal(await reader.transferIn!(MAINNET.token.address, payer, seller, PRICE, nonce, hash), 'no_receipt', 'block 950 is past the finalised block, 900');
    rpc.finalized = 960;
    assert.deepEqual(await reader.transferIn!(MAINNET.token.address, payer, seller, PRICE, nonce, hash), { block: 950, logIndex: 1 });
  } finally {
    rpc.close();
  }
});

test('an endpoint that cannot be read throws: that is not an answer', async () => {
  const reader = rpcChainReader('http://127.0.0.1:9', { chainId: 84532 });
  await assert.rejects(reader.transferIn!(USDC, payer, seller, PRICE, nonceFor('x'), `0x${'a'.repeat(64)}`));
});

test('saleKey names one possible transfer: network, token, payer and nonce, in lower case', () => {
  const nonce = nonceFor('sale-key');
  const key = saleKey(TESTNET.id, TESTNET.token.address, payer, nonce);
  assert.equal(key, `eip155:84532|${TESTNET.token.address.toLowerCase()}|${payer.toLowerCase()}|${nonce.toLowerCase()}`);
  assert.equal(saleKey(TESTNET.id, TESTNET.token.address.toUpperCase().replace('0X', '0x'), payer.toLowerCase(), nonce.toUpperCase().replace('0X', '0x')), key);
  assert.throws(() => saleKey(TESTNET.id, TESTNET.token.address, 'not an address', nonce));
  assert.throws(() => saleKey(TESTNET.id, TESTNET.token.address, payer, '0x1234'));
  assert.throws(() => saleKey('eip155:84532|x', TESTNET.token.address, payer, nonce));
});

test('the fake endpoint gives every transaction a hash of its own, however many there are', async () => {
  // It once padded a counter in hex with the letter d, so that the 209th hash (d1) was the first one again.
  const { rpc, reader } = await endpoint();
  try {
    const hashes = Array.from({ length: 600 }, (_, n) => rpc.use(payer, nonceFor(`sale-${n}`), 100 + n, { to: seller, value: PRICE }));
    assert.equal(new Set(hashes).size, hashes.length);
    for (const n of [0, 208, 599]) {
      assert.deepEqual(await reader.transferIn!(TESTNET.token.address, payer, seller, PRICE, nonceFor(`sale-${n}`), hashes[n] as `0x${string}`), { block: 100 + n, logIndex: 1 });
    }
  } finally {
    rpc.close();
  }
});
