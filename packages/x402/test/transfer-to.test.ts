/**
 * The refund read: does one transaction, at the finalised block, show exactly
 * this amount of this token reaching this address, and from whom
 * (docs/refunds.md, section 5). The seller asks it before its ledger says
 * `refunded`; the buyer asks it before its ledger records a refund. Neither
 * takes anybody's word for the transfer.
 *
 * It names no authorisation: a refund made with another wallet is a plain
 * transfer. And it is always read at the finalised block, on every network
 * and whatever block the reader reads everything else at.
 *
 * The chain is a fake JSON-RPC endpoint on localhost. Nothing is signed.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { chainReaderFor, networkNamed, nonceFor, rpcChainReader } from '../src/index.ts';
import { FakeChain, FakeRpc, USDC } from './fakes.ts';

const MAINNET = networkNamed('base-mainnet');
const seller = privateKeyToAccount(generatePrivateKey()).address;
const buyer = privateKeyToAccount(generatePrivateKey()).address;
const someoneElse = privateKeyToAccount(generatePrivateKey()).address;
const OTHER_TOKEN = '0x000000000000000000000000000000000000dEaD';
const AMOUNT = '10000';
const tx = (hash: string) => hash as `0x${string}`;

async function endpoint(blockTag: 'latest' | 'finalized' = 'latest') {
  const rpc = await new FakeRpc().start();
  return { rpc, reader: rpcChainReader(rpc.url, { chainId: 84532, blockTag }) };
}

test('a transfer of exactly the amount, of the token, to the address is found: its block, its log, its time, and who sent it', async () => {
  const { rpc, reader } = await endpoint();
  try {
    // A plain transfer, as a wallet makes one.
    const plain = rpc.transfer(890, { from: seller, to: buyer, value: AMOUNT });
    assert.deepEqual(await reader.transferTo!(USDC, buyer, AMOUNT, tx(plain)), { block: 890, logIndex: 0, from: seller.toLowerCase(), time: rpc.timeOf(890) });

    // One made with a signed authorisation, as `send` makes it: the Transfer log follows AuthorizationUsed.
    const signed = rpc.use(seller, nonceFor('refund-1'), 891, { to: buyer, value: AMOUNT });
    assert.deepEqual(await reader.transferTo!(USDC, buyer, AMOUNT, tx(signed)), { block: 891, logIndex: 1, from: seller.toLowerCase(), time: rpc.timeOf(891) });

    // From anyone: who sent it is told, not judged.
    const stranger = rpc.transfer(892, { from: someoneElse, to: buyer, value: AMOUNT });
    assert.equal((await reader.transferTo!(USDC, buyer, AMOUNT, tx(stranger)) as { from: string }).from, someoneElse.toLowerCase());

    // Addresses are compared whatever their case.
    const upper = (address: string) => `0x${address.slice(2).toUpperCase()}` as `0x${string}`;
    assert.equal((await reader.transferTo!(upper(USDC), upper(buyer), AMOUNT, tx(plain)) as { block: number }).block, 890);
  } finally {
    rpc.close();
  }
});

test('a transfer that differs in any way is not it: another amount, another address, another token, no transfer at all', async () => {
  const { rpc, reader } = await endpoint();
  try {
    const cases: Array<[string, string]> = [
      ['one unit less', rpc.transfer(890, { from: seller, to: buyer, value: String(Number(AMOUNT) - 1) })],
      ['one unit more', rpc.transfer(890, { from: seller, to: buyer, value: String(Number(AMOUNT) + 1) })],
      ['to another address', rpc.transfer(890, { from: seller, to: someoneElse, value: AMOUNT })],
      ['to the sender, from the address asked about', rpc.transfer(890, { from: buyer, to: seller, value: AMOUNT })],
      ['of another token', rpc.transfer(890, { from: seller, to: buyer, value: AMOUNT, token: OTHER_TOKEN })],
      ['an authorisation used and nothing moved', rpc.use(seller, nonceFor('nothing-moved'), 890)],
    ];
    for (const [what, hash] of cases) assert.equal(await reader.transferTo!(USDC, buyer, AMOUNT, tx(hash)), undefined, what);
    // Two halves do not make the amount: one log must carry all of it.
    const halves = rpc.transfer(890, { from: seller, to: buyer, value: '5000' }, { from: seller, to: buyer, value: '5000' });
    assert.equal(await reader.transferTo!(USDC, buyer, AMOUNT, tx(halves)), undefined, 'two transfers of half');
    // Among several transfers, the first that is exactly it is the one given.
    const several = rpc.transfer(890, { from: seller, to: someoneElse, value: AMOUNT }, { from: someoneElse, to: buyer, value: AMOUNT }, { from: seller, to: buyer, value: AMOUNT });
    assert.deepEqual(await reader.transferTo!(USDC, buyer, AMOUNT, tx(several)), { block: 890, logIndex: 1, from: someoneElse.toLowerCase(), time: rpc.timeOf(890) });
  } finally {
    rpc.close();
  }
});

test('it is read at the finalised block even by a reader that reads everything else at the latest', async () => {
  const { rpc, reader } = await endpoint('latest');
  try {
    const hash = tx(rpc.transfer(950, { from: seller, to: buyer, value: AMOUNT }));
    assert.equal(await reader.transferTo!(USDC, buyer, AMOUNT, hash), 'no_receipt', 'block 950 is mined, and past the finalised block, 900: not yet');
    assert.ok(rpc.tagsAsked().includes('finalized'), 'the finalised block was asked for');
    rpc.finalized = 949;
    assert.equal(await reader.transferTo!(USDC, buyer, AMOUNT, hash), 'no_receipt', 'one block short');
    rpc.finalized = 950;
    assert.deepEqual(await reader.transferTo!(USDC, buyer, AMOUNT, hash), { block: 950, logIndex: 0, from: seller.toLowerCase(), time: rpc.timeOf(950) });
    // An endpoint that answers from a node behind does not take it back.
    rpc.finalized = 940;
    assert.equal((await reader.transferTo!(USDC, buyer, AMOUNT, hash) as { block: number }).block, 950);
  } finally {
    rpc.close();
  }

  // The same on a network with real funds, whose reader is at the finalised block anyway.
  const real = await new FakeRpc().start();
  real.chainId = 8453;
  real.token = MAINNET.token.address;
  try {
    const reader = chainReaderFor(MAINNET, real.url);
    const hash = tx(real.transfer(950, { from: seller, to: buyer, value: AMOUNT }));
    assert.equal(await reader.transferTo!(MAINNET.token.address, buyer, AMOUNT, hash), 'no_receipt');
    real.finalized = 960;
    assert.equal((await reader.transferTo!(MAINNET.token.address, buyer, AMOUNT, hash) as { block: number }).block, 950);
  } finally {
    real.close();
  }
});

test('a failed transaction and one whose block is not the chain\'s are not it; one the chain does not have has no receipt', async () => {
  const { rpc, reader } = await endpoint();
  try {
    const reverted = rpc.transfer(890, { from: seller, to: buyer, value: AMOUNT });
    rpc.reverted.add(reverted);
    assert.equal(await reader.transferTo!(USDC, buyer, AMOUNT, tx(reverted)), undefined, 'reverted');
    const offChain = rpc.transfer(891, { from: seller, to: buyer, value: AMOUNT });
    rpc.offChain.add(offChain);
    assert.equal(await reader.transferTo!(USDC, buyer, AMOUNT, tx(offChain)), undefined, 'its block is not the chain\'s');
    assert.equal(await reader.transferTo!(USDC, buyer, AMOUNT, `0x${'e'.repeat(64)}`), 'no_receipt', 'not on the chain: it may be in a moment');
  } finally {
    rpc.close();
  }
});

test('a chain that cannot be read at the finalised block throws: that is not an answer', async () => {
  const { rpc, reader } = await endpoint();
  try {
    const hash = tx(rpc.transfer(890, { from: seller, to: buyer, value: AMOUNT }));
    rpc.noFinalizedTag = true;
    await assert.rejects(reader.transferTo!(USDC, buyer, AMOUNT, hash), 'an endpoint with no finalised block decides nothing');
  } finally {
    rpc.close();
  }
  await assert.rejects(rpcChainReader('http://127.0.0.1:9', { chainId: 84532 }).transferTo!(USDC, buyer, AMOUNT, `0x${'a'.repeat(64)}`));
  // And an amount that is not a whole number above zero is a mistake in the caller, not a question.
  const { rpc: other, reader: second } = await endpoint();
  try {
    for (const bad of ['0', '-1', '1.5', '', 'ten']) await assert.rejects(second.transferTo!(USDC, buyer, bad, `0x${'a'.repeat(64)}`), /whole number/, bad);
  } finally {
    other.close();
  }
});

test('the pretend chain the other packages test against answers the same question the same way', async () => {
  const chain = new FakeChain();
  chain.now = 5000;
  const auth = { from: seller, to: buyer, value: AMOUNT, validAfter: '0', validBefore: '9999', nonce: nonceFor('refund-fake') };
  const signed = tx(chain.execute(auth));
  assert.deepEqual(await chain.transferTo(USDC, buyer, AMOUNT, signed), { block: 1, logIndex: 1, from: seller.toLowerCase(), time: 5000 });
  chain.now = 5060;
  const plain = tx(chain.transfer({ from: someoneElse, to: buyer, value: AMOUNT }));
  assert.deepEqual(await chain.transferTo(USDC, buyer, AMOUNT, plain), { block: 2, logIndex: 0, from: someoneElse.toLowerCase(), time: 5060 });
  assert.equal(chain.transferToLookups, 2);

  assert.equal(await chain.transferTo(USDC, someoneElse, AMOUNT, signed), undefined, 'to another address');
  assert.equal(await chain.transferTo(USDC, buyer, '9999', signed), undefined, 'another amount');
  const other = tx(chain.transfer({ from: seller, to: buyer, value: AMOUNT, token: OTHER_TOKEN }));
  assert.equal(await chain.transferTo(USDC, buyer, AMOUNT, other), undefined, 'another token');
  assert.equal((await chain.transferTo(OTHER_TOKEN, buyer, AMOUNT, other) as { from: string }).from, seller.toLowerCase());
  assert.equal(await chain.transferTo(USDC, buyer, AMOUNT, `0x${'e'.repeat(64)}`), 'no_receipt', 'not on the chain');

  // Mined and not yet final: no receipt at the finalised block.
  chain.notFinal.add(plain);
  assert.equal(await chain.transferTo(USDC, buyer, AMOUNT, plain), 'no_receipt');
  chain.notFinal.delete(plain);
  assert.equal((await chain.transferTo(USDC, buyer, AMOUNT, plain) as { block: number }).block, 2);

  chain.transferToFails = true;
  await assert.rejects(chain.transferTo(USDC, buyer, AMOUNT, plain), 'a read that failed is not an answer');
  // What the seller's own read of a sale says is unchanged by any of it.
  chain.transferToFails = false;
  assert.deepEqual(await chain.transferIn(USDC, seller, buyer, AMOUNT, auth.nonce, signed), { block: 1, logIndex: 1 });
});
