/**
 * The network is a setting, chosen by name from a fixed list.
 *
 * Nothing in this file signs for a network with real funds. Where a test
 * needs a signer on one, the signer fails the test if it is called.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Engine, Ledger, LedgerNetworkMismatch, signPolicy } from '@withanchor/core';
import { chainReaderFor, NETWORKS, networkNamed, networkWithId, rpcChainReader, UnknownNetwork, X402Adapter, type TypedDataSigner } from '../src/index.ts';
import { FakeChain, FakeFacilitator, FakeRpc, PATIENT, startSeller, type Seller } from './fakes.ts';

const TESTNET = networkNamed('base-sepolia');
const MAINNET = networkNamed('base-mainnet');

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const newLedgerPath = () => join(mkdtempSync(join(tmpdir(), 'networks-')), 'x402.ledger.jsonl');

/** For a network with real funds: a signer that must never be reached. */
const mustNotSign: TypedDataSigner = {
  address: buyer.address,
  signTypedData: () => assert.fail('a signature was asked for on a network with real funds'),
};

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let odd: Server;
let oddOrigin: string;
let rpc: FakeRpc;

const header = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const offer = (extra: unknown) =>
  header({
    x402Version: 2,
    accepts: [{ scheme: 'exact', network: TESTNET.id, amount: '10000', asset: TESTNET.token.address, payTo: seller, maxTimeoutSeconds: 300, extra }],
  });

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  // Sellers that describe the token's signing domain wrongly. The official seller cannot be made to.
  const ODD: Record<string, string> = {
    '/mainnet-name': offer({ name: 'USD Coin', version: '2' }),
    '/other-version': offer({ name: 'USDC', version: '1' }),
    '/no-domain': offer({}),
  };
  odd = createServer((req, res) => {
    const value = ODD[req.url ?? ''];
    if (value) return void res.writeHead(402, { 'PAYMENT-REQUIRED': value }).end('{}');
    res.writeHead(404).end();
  }).listen(0);
  await new Promise((resolve) => odd.once('listening', resolve));
  oddOrigin = `http://127.0.0.1:${(odd.address() as AddressInfo).port}`;
  rpc = await new FakeRpc().start();
});

after(() => {
  shop.close();
  odd.closeAllConnections();
  odd.close();
  rpc.close();
});

// ---------- the settings ----------

test('the testnet setting loads the right chain ID and token address', () => {
  assert.equal(TESTNET.name, 'base-sepolia');
  assert.equal(TESTNET.id, 'eip155:84532');
  assert.equal(TESTNET.chainId, 84532);
  assert.equal(TESTNET.realFunds, false);
  assert.equal(TESTNET.token.address, '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
  assert.deepEqual([TESTNET.token.label, TESTNET.token.decimals], ['USDC', 6]);
  assert.deepEqual([TESTNET.token.eip712Name, TESTNET.token.eip712Version], ['USDC', '2']);
  assert.equal(TESTNET.rpcUrl, 'https://sepolia.base.org');
});

test('the mainnet setting loads the right chain ID and token address', () => {
  assert.equal(MAINNET.name, 'base-mainnet');
  assert.equal(MAINNET.id, 'eip155:8453');
  assert.equal(MAINNET.chainId, 8453);
  assert.equal(MAINNET.realFunds, true);
  assert.equal(MAINNET.token.address, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  assert.deepEqual([MAINNET.token.label, MAINNET.token.decimals], ['USDC', 6]);
  // Not the same as on the test network: the name there is `USDC`.
  assert.deepEqual([MAINNET.token.eip712Name, MAINNET.token.eip712Version], ['USD Coin', '2']);
  assert.equal(MAINNET.rpcUrl, 'https://mainnet.base.org');
});

test('there are exactly two networks, only one of them with real funds, and each id agrees with its chain ID', () => {
  assert.deepEqual(Object.keys(NETWORKS).sort(), ['base-mainnet', 'base-sepolia']);
  assert.deepEqual(Object.values(NETWORKS).filter((n) => n.realFunds).map((n) => n.name), ['base-mainnet']);
  for (const [name, network] of Object.entries(NETWORKS)) {
    assert.equal(network.name, name);
    assert.equal(network.id, `eip155:${network.chainId}`);
    assert.match(network.token.address, /^0x[0-9a-fA-F]{40}$/);
    assert.match(network.rpcUrl, /^https:\/\//);
  }
  assert.notEqual(TESTNET.token.address.toLowerCase(), MAINNET.token.address.toLowerCase());
});

test('the settings cannot be changed by code that holds them', () => {
  const attempts: Array<() => void> = [
    () => ((MAINNET as { realFunds: boolean }).realFunds = false),
    () => ((MAINNET as { chainId: number }).chainId = 84532),
    () => ((MAINNET.token as { address: string }).address = TESTNET.token.address),
    () => ((NETWORKS as Record<string, unknown>)['base-mainnet'] = TESTNET),
    () => ((NETWORKS as Record<string, unknown>).another = TESTNET),
  ];
  for (const attempt of attempts) assert.throws(attempt, TypeError);
  assert.equal(networkNamed('base-mainnet').realFunds, true);
  assert.equal(networkNamed('base-mainnet').chainId, 8453);
});

test('an unknown network is rejected, by name', () => {
  for (const name of ['', 'base', 'mainnet', 'Base-Mainnet', 'base-sepolia ', 'ethereum', 'eip155:8453', '8453', 'constructor', 'toString', '__proto__']) {
    assert.throws(() => networkNamed(name), UnknownNetwork, JSON.stringify(name));
  }
  assert.throws(() => networkNamed('polygon'), /unknown network "polygon".*base-mainnet.*base-sepolia/);
  // Whatever was asked for is somebody's text: it comes back short and printable.
  assert.throws(() => networkNamed('x\n'.repeat(500)), (error: Error) => error.message.length < 400 && !error.message.includes('\n'));
});

test('a network is found by its id, and an id that is not on the list is not', () => {
  assert.equal(networkWithId('eip155:84532'), TESTNET);
  assert.equal(networkWithId('eip155:8453'), MAINNET);
  for (const id of ['eip155:1', 'eip155:84531', 'solana:mainnet', '', 'base-mainnet']) assert.equal(networkWithId(id), undefined, id);
});

// ---------- the adapter ----------

test('the adapter is built for a listed network and its official token, and says which network it is on', () => {
  const on = (network: string, asset: string) => new X402Adapter({ signer: mustNotSign, chain, network, asset: asset as `0x${string}` });
  assert.equal(on(TESTNET.id, TESTNET.token.address).network, TESTNET);
  assert.equal(on(MAINNET.id, MAINNET.token.address).network, MAINNET);
  assert.equal(on(MAINNET.id, MAINNET.token.address.toLowerCase()).network.realFunds, true, 'the token address is compared without regard to case');

  // An unknown network is rejected at start, not at the first payment.
  assert.throws(() => on('eip155:1', MAINNET.token.address), UnknownNetwork);
  assert.throws(() => on('eip155:31337', TESTNET.token.address), UnknownNetwork);
  assert.throws(() => on('solana:mainnet', TESTNET.token.address), /eip155/);
  // The right network with another network's token, or any other token.
  assert.throws(() => on(MAINNET.id, TESTNET.token.address), /is not the USDC contract on base-mainnet/);
  assert.throws(() => on(TESTNET.id, MAINNET.token.address), /is not the USDC contract on base-sepolia/);
  assert.throws(() => on(MAINNET.id, '0x00000000000000000000000000000000000000A1'), /is not the USDC contract/);
});

test('on the test network a payment still completes, in a ledger bound to that network', async () => {
  const path = newLedgerPath();
  const adapter = new X402Adapter({ signer: buyer, chain, network: TESTNET.id, asset: TESTNET.token.address, ...PATIENT });
  const ledger = new Ledger(path, adapter.network);
  const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey });
  assert.equal(engine.network, TESTNET);
  const rule = signPolicy(
    {
      id: 'pol_networks',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '1000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );
  const { payment } = await engine.pay(
    { idempotencyKey: randomUUID(), agentId: 'agent_1', destination: seller, amount: '10000', asset: 'USDC', resource: `${shop.origin}/report` },
    rule,
  );
  assert.equal(payment.state, 'submitted');
  await engine.recover();
  assert.equal(payment.state, 'completed');
  ledger.close();

  // That ledger now belongs to the test network. It does not open on mainnet.
  assert.throws(() => new Ledger(path, MAINNET), LedgerNetworkMismatch);
  assert.throws(() => new Ledger(path, MAINNET), /belongs to the network eip155:84532 and cannot be opened on eip155:8453/);
  new Ledger(path, TESTNET).close();
});

test('a ledger created on mainnet refuses to open on the test network, and the engine refuses the mix as well', () => {
  const path = newLedgerPath();
  const mainnetLedger = new Ledger(path, MAINNET);
  const testnetAdapter = new X402Adapter({ signer: buyer, chain, network: TESTNET.id, asset: TESTNET.token.address });
  assert.throws(() => new Engine({ ledger: mainnetLedger, provider: testnetAdapter, developerPublicKey: developer.publicKey }), /the ledger belongs to eip155:8453/);
  mainnetLedger.close();
  assert.throws(() => new Ledger(path, TESTNET), LedgerNetworkMismatch);

  // A mainnet adapter with a testnet ledger, or with a ledger that is bound to nothing.
  const mainnetAdapter = new X402Adapter({ signer: mustNotSign, chain, network: MAINNET.id, asset: MAINNET.token.address });
  const testnetLedger = new Ledger(newLedgerPath(), TESTNET);
  assert.throws(() => new Engine({ ledger: testnetLedger, provider: mainnetAdapter, developerPublicKey: developer.publicKey }), /the ledger belongs to eip155:84532/);
  assert.throws(
    () => new Engine({ ledger: new Ledger(newLedgerPath()), provider: mainnetAdapter, developerPublicKey: developer.publicKey }),
    /funds are real: its ledger must be opened with that network/,
  );
  testnetLedger.close();
});

test("a seller that describes the token's signing domain wrongly is declined before anything is signed", async () => {
  let signatures = 0;
  const signer: TypedDataSigner = {
    address: buyer.address,
    signTypedData: (args) => {
      signatures += 1;
      return buyer.signTypedData(args);
    },
  };
  const adapter = new X402Adapter({ signer, chain, network: TESTNET.id, asset: TESTNET.token.address, ...PATIENT });
  const pay = (path: string) =>
    adapter.submit({
      idempotencyKey: 'k',
      agentId: 'a',
      destination: seller,
      amount: '10000',
      asset: 'USDC',
      resource: `${oddOrigin}${path}`,
      reference: randomUUID(),
      intentAt: new Date().toISOString(),
      context: adapter.recoveryContext(),
      markDelivered: () => assert.fail('nothing was delivered'),
    });

  const wrongName = await pay('/mainnet-name');
  assert.equal(wrongName.outcome, 'declined');
  assert.match((wrongName as { reason: string }).reason, /signing domain as "USD Coin" version "2", but on base-sepolia it is "USDC" version "2"/);
  assert.equal((await pay('/other-version')).outcome, 'declined');
  assert.equal((await pay('/no-domain')).outcome, 'declined');
  assert.equal(signatures, 0, 'declined means certain: nothing was signed');
});

// ---------- the chain reader ----------

test('the chain reader refuses to read from an endpoint that answers for another chain', async () => {
  const nonce = `0x${'ab'.repeat(32)}` as const;
  rpc.chainId = 84532;
  rpc.use(buyer.address, nonce, 500);

  // Asked for the test network, answered by the test network: it reads.
  const right = chainReaderFor(TESTNET, rpc.url);
  assert.equal(await right.authorizationUsed(TESTNET.token.address, buyer.address, nonce), true);
  assert.equal(await right.latestBlockTime(), rpc.timeOf(rpc.latest));

  // Asked for mainnet, answered by the test network: every read fails, and none is answered wrongly.
  const wrong = chainReaderFor(MAINNET, rpc.url);
  await assert.rejects(wrong.authorizationUsed(MAINNET.token.address, buyer.address, nonce), /answers for chain 84532, but base-mainnet is chain 8453/);
  await assert.rejects(wrong.latestBlockTime(), /answers for chain 84532/);
  await assert.rejects(wrong.findAuthorizationUse(MAINNET.token.address, buyer.address, nonce, 0, 2_000_000_000), /answers for chain 84532/);

  // The same check, asked for by number.
  await assert.rejects(rpcChainReader(rpc.url, { chainId: 1 }).latestBlockTime(), /answers for chain 84532, but chain 1 was expected/);

  // The endpoint is never named in the error: its URL can carry a provider's access key.
  await assert.rejects(wrong.latestBlockTime(), (error: Error) => !error.message.includes('127.0.0.1') && !error.message.includes(rpc.url));
});

test('a refused endpoint is asked again next time, so a corrected one is used without a restart', async () => {
  const flaky = await new FakeRpc().start();
  try {
    flaky.chainId = 1;
    const reader = chainReaderFor(TESTNET, flaky.url);
    await assert.rejects(reader.latestBlockTime(), /answers for chain 1/);
    flaky.chainId = 84532;
    assert.equal(await reader.latestBlockTime(), flaky.timeOf(flaky.latest));
    // Once it has answered correctly it is not asked on every read.
    const asked = () => flaky.requests.filter((r) => r.method === 'eth_chainId').length;
    const before = asked();
    await reader.latestBlockTime();
    assert.equal(asked(), before);
  } finally {
    flaky.close();
  }
});

test('recovery through a reader on the wrong chain leaves the payment unknown and never calls it failed', async () => {
  // The danger this guards against: an endpoint for another chain shows the
  // nonce unused, the expiry passes, and a payment that settled is called failed.
  const other = await new FakeRpc().start();
  try {
    other.chainId = 8453;
    other.latest = 10_000_000; // far past any expiry
    other.genesis = Math.floor(Date.now() / 1000);
    const adapter = new X402Adapter({ signer: buyer, chain: chainReaderFor(TESTNET, other.url), network: TESTNET.id, asset: TESTNET.token.address });
    const ledger = new Ledger(newLedgerPath(), TESTNET);
    const id = randomUUID();
    ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent_1', destination: seller, amount: '10000', asset: 'USDC' });
    ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_networks', policyVersion: 1 });
    ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: adapter.recoveryContext() });
    const engine = new Engine({ ledger, provider: adapter, developerPublicKey: developer.publicKey, submitTimeoutMs: 5000 });
    await engine.recover();
    assert.equal(ledger.get(id)!.state, 'unknown');
    ledger.close();
  } finally {
    other.close();
  }
});
