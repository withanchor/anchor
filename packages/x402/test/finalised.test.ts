/**
 * On a network with real funds, recovery reads the chain at a finalised
 * block. A recent block can still be reorganised, and a payment's outcome
 * must not be decided by a block that may yet disappear.
 *
 * Nothing in this file signs for a network with real funds. Every payment
 * here is written into a ledger by hand, in the state a crash would leave
 * it, and the signer fails the test if it is called. The chain is a fake
 * JSON-RPC endpoint on localhost that says it is chain 8453.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger } from '@withanchor/core';
import { chainReaderFor, networkNamed, nonceFor, rpcChainReader, X402Adapter, type TypedDataSigner } from '../src/index.ts';
import { FakeRpc } from './fakes.ts';

const TESTNET = networkNamed('base-sepolia');
const MAINNET = networkNamed('base-mainnet');

// An address and nothing more: no key for it is kept.
const payer = privateKeyToAccount(generatePrivateKey()).address;
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const newLedgerPath = () => join(mkdtempSync(join(tmpdir(), 'finalised-')), 'x402.ledger.jsonl');

const mustNotSign: TypedDataSigner = {
  address: payer,
  signTypedData: () => assert.fail('a signature was asked for on a network with real funds'),
};

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** A fake endpoint for chain 8453, and everything else a test needs around it. */
async function mainnet() {
  const rpc = await new FakeRpc().start();
  rpc.chainId = 8453;
  const reader = chainReaderFor(MAINNET, rpc.url);
  const adapter = new X402Adapter({ signer: mustNotSign, chain: reader, network: MAINNET.id, asset: MAINNET.token.address });
  const ledger = new Ledger(newLedgerPath(), MAINNET);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 5000 });

  /** A payment as a crash in mid-send leaves it: intent on disk, outcome not known. Returns its id and when the intent was written. */
  const interrupted = () => {
    const id = randomUUID();
    ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent_1', destination: seller, amount: '10000', asset: 'USDC' });
    ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_finalised', policyVersion: 1 });
    ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: adapter.recoveryContext() });
    const intent = seconds(ledger.get(id)!.history.find((e) => e.to === 'submitting')!.at);
    return { id, intent, nonce: nonceFor(id) };
  };
  const close = () => {
    ledger.close();
    rpc.close();
  };
  return { rpc, reader, adapter, ledger, engine, interrupted, close };
}

/** Block numbers the endpoint was asked to read at, by request. */
function asked(rpc: FakeRpc) {
  const tags: string[] = [];
  const numbers: number[] = [];
  const note = (value: unknown) => {
    if (typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value)) numbers.push(Number(BigInt(value)));
    else tags.push(String(value));
  };
  for (const { method, params } of rpc.requests) {
    if (method === 'eth_getBlockByNumber') note(params[0]);
    if (method === 'eth_call') note(params[1] ?? 'latest');
    if (method === 'eth_blockNumber') tags.push('latest');
    if (method === 'eth_getLogs') {
      const filter = params[0] as { fromBlock?: string; toBlock?: string };
      note(filter.fromBlock ?? 'latest');
      note(filter.toBlock ?? 'latest');
    }
  }
  return { tags: [...new Set(tags)], highest: Math.max(-1, ...numbers) };
}

// ---------- which block is read ----------

test('the mainnet setting reads at the finalised block, and the testnet setting at the latest', () => {
  assert.equal(MAINNET.readAt, 'finalized');
  assert.equal(TESTNET.readAt, 'latest');
});

test('on mainnet the chain reader requests the finalised block, for every kind of read', async () => {
  const { rpc, reader, close } = await mainnet();
  try {
    const nonce = `0x${'ab'.repeat(32)}` as const;
    rpc.finalized = 900;
    rpc.latest = 1000;
    rpc.use(payer, nonce, 500);

    assert.equal(await reader.authorizationUsed(MAINNET.token.address, payer, nonce), true);
    assert.equal(await reader.latestBlockTime(), rpc.timeOf(900), 'the time is the finalised block\'s, not the head\'s');
    await reader.findAuthorizationUse(MAINNET.token.address, payer, nonce, rpc.timeOf(400), rpc.timeOf(600));

    const { tags, highest } = asked(rpc);
    assert.deepEqual(tags, ['finalized'], 'the only block asked for by name is the finalised one');
    assert.ok(highest <= 900, `nothing is read above the finalised block, but block ${highest} was`);
    assert.ok(rpc.requests.some((r) => r.method === 'eth_call'), 'the contract was read');
    assert.ok(rpc.requests.some((r) => r.method === 'eth_getLogs'), 'the logs were read');
    assert.ok(!rpc.requests.some((r) => r.method === 'eth_blockNumber'), 'the head was never asked for');
  } finally {
    close();
  }
});

test('on the test network the chain reader reads the latest block, as before', async () => {
  const rpc = await new FakeRpc().start();
  try {
    const nonce = `0x${'cd'.repeat(32)}` as const;
    rpc.use(payer, nonce, 950); // newer than the finalised block
    const reader = chainReaderFor(TESTNET, rpc.url);
    assert.equal(await reader.authorizationUsed(TESTNET.token.address, payer, nonce), true);
    assert.equal(await reader.latestBlockTime(), rpc.timeOf(rpc.latest));
    assert.deepEqual(asked(rpc).tags, ['latest']);
  } finally {
    rpc.close();
  }
});

test('which block a network is read at is not the caller\'s to choose', async () => {
  const { rpc, close } = await mainnet();
  try {
    const nonce = `0x${'ef'.repeat(32)}` as const;
    rpc.use(payer, nonce, 950); // in a block that is not final yet
    // An option that is not one. It is ignored.
    const pushed = chainReaderFor(MAINNET, rpc.url, { blockTag: 'latest', readAt: 'latest' } as never);
    assert.equal(await pushed.authorizationUsed(MAINNET.token.address, payer, nonce), false);
    assert.deepEqual(asked(rpc).tags, ['finalized']);
    // The setting itself is frozen.
    assert.throws(() => ((MAINNET as { readAt: string }).readAt = 'latest'), TypeError);
  } finally {
    close();
  }
});

// ---------- what recovery concludes ----------

test('a transfer seen only in a block newer than the finalised one is not yet treated as completed', async () => {
  const { rpc, reader, adapter, ledger, engine, interrupted, close } = await mainnet();
  try {
    const { id, intent, nonce } = interrupted();
    // Finalised block 900 is 40 s before the intent; the transfer lands in
    // block 950, 10 s after it; the head is block 1000, still inside the validity.
    rpc.genesis = intent - 940;
    rpc.finalized = 900;
    rpc.latest = 1000;
    const hash = rpc.use(payer, nonce, 950);

    // The head has seen it. A reader of the latest block would say so.
    assert.equal(await rpcChainReader(rpc.url, { chainId: 8453 }).authorizationUsed(MAINNET.token.address, payer, nonce), true);
    // The mainnet reader does not, and neither does the adapter.
    assert.equal(await reader.authorizationUsed(MAINNET.token.address, payer, nonce), false);
    assert.deepEqual(await adapter.getStatus(id, new Date(intent * 1000).toISOString(), adapter.recoveryContext()), { status: 'not_found' });
    assert.equal(await adapter.findSettlement(id, new Date(intent * 1000).toISOString(), adapter.recoveryContext()), undefined);

    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'unknown', 'not completed on the word of a block that is not final');
    assert.equal(ledger.get(id)!.submissions, 1);

    // The chain finalises up to the block before the transfer: still not.
    rpc.finalized = 949;
    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'unknown');

    // It finalises the transfer's block. Now it is completed, and verified.
    rpc.finalized = 950;
    await engine.recover();
    const done = ledger.get(id)!;
    assert.equal(done.state, 'completed');
    assert.equal(done.history.at(-1)!.source, 'verified');
    assert.equal(done.verifiedRef, hash, 'the transaction is found once its block is final');
    assert.equal(done.submissions, 1, 'recovery sent nothing');
  } finally {
    close();
  }
});

test('a payment is not called failed while only the latest block is past its expiry', async () => {
  const { rpc, ledger, engine, interrupted, close } = await mainnet();
  try {
    const { id, intent } = interrupted();
    // The finalised block is stamped at the intent. The head is 1100 s later,
    // far past the expiry. The nonce is unused in both.
    rpc.genesis = intent - 900;
    rpc.finalized = 900;
    rpc.latest = 2000;

    assert.ok((await rpcChainReader(rpc.url, { chainId: 8453 }).latestBlockTime()) > intent + 600, 'the head is past any expiry');
    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'unknown', 'an expiry is only real once a finalised block is past it');

    // Finalised time reaches the expiry but not the margin past it.
    rpc.finalized = 900 + 60;
    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'unknown');

    // The finalised block passes the expiry and its margin with the nonce unused: failed, for certain.
    rpc.finalized = 2000;
    await engine.recover();
    const failed = ledger.get(id)!;
    assert.equal(failed.state, 'failed');
    assert.equal(failed.history.at(-1)!.source, 'verified');
  } finally {
    close();
  }
});

test('a transfer that landed before the expiry is found once final, however late recovery looks', async () => {
  const { rpc, ledger, engine, interrupted, close } = await mainnet();
  try {
    const { id, intent, nonce } = interrupted();
    rpc.genesis = intent - 900;
    rpc.finalized = 900; // at the intent
    rpc.latest = 5000;
    rpc.use(payer, nonce, 930); // 30 s after the intent, inside the validity

    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'unknown');
    rpc.finalized = 5000; // long past the expiry
    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'completed', 'expired on the clock, but used before it expired');
  } finally {
    close();
  }
});

// ---------- an endpoint that cannot do it ----------

test('an endpoint that cannot read a finalised block decides nothing: the payment stays unknown', async () => {
  const { rpc, reader, ledger, engine, interrupted, close } = await mainnet();
  try {
    const { id, intent, nonce } = interrupted();
    rpc.genesis = intent - 900;
    rpc.latest = 5000; // the head is far past the expiry
    rpc.noFinalizedTag = true;

    await assert.rejects(reader.authorizationUsed(MAINNET.token.address, payer, nonce));
    await assert.rejects(reader.latestBlockTime());
    await assert.rejects(reader.findAuthorizationUse(MAINNET.token.address, payer, nonce, 0, 2_000_000_000));
    assert.deepEqual(asked(rpc).tags, ['finalized'], 'it did not fall back to the latest block');

    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'unknown', 'neither completed nor failed without a finalised read');
  } finally {
    close();
  }
});

test('the reader can be checked before it is relied on, and the check never names the endpoint', async () => {
  const { rpc, reader, close } = await mainnet();
  try {
    // Right chain, finalised block readable: the check passes.
    await reader.check();
    assert.deepEqual(asked(rpc).tags, ['finalized']);

    // No finalised block to be had.
    rpc.noFinalizedTag = true;
    await assert.rejects(chainReaderFor(MAINNET, rpc.url).check(), (error: Error) => {
      assert.match(error.message, /could not be read at the finalized block/);
      assert.ok(!error.message.includes('127.0.0.1') && !error.message.includes(rpc.url), 'an endpoint URL can carry an access key');
      return true;
    });

    // The wrong chain.
    rpc.noFinalizedTag = false;
    rpc.chainId = 84532;
    await assert.rejects(chainReaderFor(MAINNET, rpc.url).check(), /answers for chain 84532, but base-mainnet is chain 8453/);

    // Nobody there at all.
    await assert.rejects(chainReaderFor(MAINNET, 'http://127.0.0.1:9').check(), (error: Error) => !error.message.includes('127.0.0.1'));

    // On the test network the check asks for the latest block.
    const test = await new FakeRpc().start();
    try {
      await chainReaderFor(TESTNET, test.url).check();
      assert.deepEqual(asked(test).tags, ['latest']);
    } finally {
      test.close();
    }
  } finally {
    close();
  }
});

// ---------- an endpoint that goes backwards ----------

test('the reader never reads further back than it has already read', async () => {
  // A load-balanced endpoint can answer one request from a node that has
  // seen a block finalised and the next from a node that has not. Read
  // naively, the time could come from the newer block and the nonce from the
  // older one, and a transfer between the two would be missed after expiry.
  const { rpc, reader, ledger, engine, interrupted, close } = await mainnet();
  try {
    const { id, intent, nonce } = interrupted();
    rpc.genesis = intent - 900;
    rpc.latest = 3000;
    rpc.finalized = 2000; // past the expiry
    rpc.use(payer, nonce, 930); // used before it expired

    assert.equal(await reader.latestBlockTime(), rpc.timeOf(2000));
    // The next answers come from a node whose finalised block is older than the transfer.
    rpc.finalized = 920;
    assert.equal(await reader.latestBlockTime(), rpc.timeOf(2000), 'time does not run backwards');
    assert.equal(await reader.authorizationUsed(MAINNET.token.address, payer, nonce), true, 'read at the block already seen, not the older one');

    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'completed', 'not failed');
  } finally {
    close();
  }
});

// ---------- the transaction hash, without a log search ----------

test('a reported transaction is confirmed from its receipt, at a finalised block, without a log search', async () => {
  const { rpc, reader, close } = await mainnet();
  try {
    const nonce = `0x${'c1'.repeat(32)}` as const;
    rpc.token = MAINNET.token.address;
    rpc.refuseLogs = true; // as the public Base endpoint answered on 2026-12-06
    rpc.finalized = 900;
    rpc.latest = 1000;
    const hash = rpc.use(payer, nonce, 950) as `0x${string}`;

    await assert.rejects(reader.findAuthorizationUse(MAINNET.token.address, payer, nonce, rpc.timeOf(800), rpc.timeOf(1000)), 'the log search is refused');
    rpc.requests.length = 0;

    assert.equal(await reader.authorizationUseIn(MAINNET.token.address, payer, nonce, hash), false, 'its block is not final yet');
    assert.ok(asked(rpc).highest < 950, 'and that block was not read');
    rpc.finalized = 949;
    assert.equal(await reader.authorizationUseIn(MAINNET.token.address, payer, nonce, hash), false);
    rpc.finalized = 950;
    assert.equal(await reader.authorizationUseIn(MAINNET.token.address, payer, nonce, hash), true);

    assert.equal(rpc.requests.filter((r) => r.method === 'eth_getLogs').length, 0, 'no log search was made');
    assert.deepEqual(asked(rpc).tags, ['finalized']);
    assert.ok(asked(rpc).highest <= 950, 'nothing newer than the finalised block was read');
  } finally {
    close();
  }
});

test('a receipt proves the payment only if it succeeded, is on the chain, and holds the token\'s own event for this payer and nonce', async () => {
  const { rpc, reader, close } = await mainnet();
  try {
    const nonce = `0x${'c2'.repeat(32)}` as const;
    const otherNonce = `0x${'c3'.repeat(32)}` as const;
    const token = MAINNET.token.address;
    rpc.token = token;
    rpc.finalized = 900;
    rpc.latest = 1000;
    const mine = rpc.use(payer, nonce, 500) as `0x${string}`;
    const another = rpc.use(payer, otherNonce, 501) as `0x${string}`;
    const used = (transaction: `0x${string}`, authorizer = payer) => reader.authorizationUseIn(token, authorizer, nonce, transaction);

    assert.equal(await used(another), false, 'a real transaction, for another nonce');
    assert.equal(await used(`0x${'77'.repeat(32)}`), false, 'a transaction the chain does not have');
    assert.equal(await used(mine, seller), false, 'the right transaction, asked about for another payer');

    rpc.reverted.add(mine);
    assert.equal(await used(mine), false, 'a transaction that failed');
    rpc.reverted.delete(mine);

    rpc.offChain.add(mine);
    assert.equal(await used(mine), false, 'a receipt whose block is not the chain\'s block at that height');
    rpc.offChain.delete(mine);

    rpc.token = seller;
    assert.equal(await used(mine), false, 'the same event, logged by a contract that is not the token');
    rpc.token = token;

    assert.equal(await used(mine), true);
    assert.equal(await used(mine.toUpperCase().replace('0X', '0x') as `0x${string}`), true, 'however the hash was written');
  } finally {
    close();
  }
});

test('with log searches refused, recovery records the reported hash as verified once its block is final, and not before', async () => {
  const { rpc, ledger, engine, interrupted, close } = await mainnet();
  try {
    const { id, intent, nonce } = interrupted();
    rpc.token = MAINNET.token.address;
    rpc.refuseLogs = true;
    rpc.genesis = intent - 940;
    rpc.finalized = 900;
    rpc.latest = 1000;
    const hash = rpc.use(payer, nonce, 950);
    // The seller answered with the transaction: reported, as the engine writes it.
    ledger.transition(id, 'submitted', 'reported', { providerRef: hash });

    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'submitted', 'not completed on the word of a block that is not final');
    assert.equal(ledger.get(id)!.verifiedRef, undefined);

    rpc.finalized = 950;
    await engine.recover();
    const done = ledger.get(id)!;
    assert.equal(done.state, 'completed');
    assert.equal(done.verifiedRef, hash);
    assert.deepEqual([done.history.at(-1)!.kind, done.history.at(-1)!.source], ['reference', 'verified']);
    assert.equal(done.submissions, 1, 'recovery sent nothing');
    assert.equal(rpc.requests.filter((r) => r.method === 'eth_getLogs').length, 0, 'no log search was made');
  } finally {
    close();
  }
});
