/**
 * One payment server for two networks: which wallet pays, and that no
 * purchase is ever paid twice, however the two are brought together.
 *
 * Real in these tests: both ledgers, on disk; both engines, adapters and
 * payment services; the links to the signer, and the signer, which checks
 * every rule and keeps its own count; the HTTP exchange with one seller that
 * is paid either way. The last group starts a process of its own, kills it
 * at a point of a payment and starts it again (both-child.ts).
 *
 * Faked: the two chains, the facilitator and the seller. No network is
 * touched, and nothing here says how Base, Tempo or a real seller behaves.
 *
 * What every attempt to pay twice is held to is the two chains together: the
 * transfers on one and the transfers on the other, added up.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, LedgerLocked, NEEDS_RECOVERY, readSignedPolicy, signApproval, signPolicy, type Payment, type Policy, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { signingHash, tempoChainReaderFor, type TempoTransfer } from '@withanchor/mpp';
import { FakeTempo, MODERATO, NETWORK as TEMPO, startMppSeller, type MppSeller } from '@withanchor/mpp/testing';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, NETWORK as BASE, startSeller, type Seller } from '@withanchor/x402/testing';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { BothLedgers, BothService, chooseSide, SellerAnswers, sideFixedBy, type BothOptions, type SideOffer } from '../src/both.ts';
import * as everythingExported from '../src/index.ts';
import { loadRule, PaymentService, RuleInForce, ruleTotalUsedUp, signerLink, signerTotalUsedUp, tempoSignerLink, type Alert, type Alerts, type PayAnswer } from '../src/index.ts';
import { EMPTY_BODY_SHA256, getOf, requestFor, type RequestKey } from '../src/request.ts';
import type { ChildSettings } from './both-child.ts';
import { serveChain, startTwoWayShop, type TwoWayShop, type Way } from './both-kit.ts';
import { endChildren, own, REAL_PROCESS } from './processes.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const sepolia = networkNamed('base-sepolia');
const PLENTY = 10n ** 9n;
const WAYS: readonly Way[] = ['x402', 'mpp'];
const otherWay = (way: Way): Way => (way === 'x402' ? 'mpp' : 'x402');
const NAMES: Record<Way, string> = { x402: 'base-sepolia', mpp: 'tempo-moderato' };
const IDS: Record<Way, string> = { x402: BASE, mpp: TEMPO };

/** The fake Base chain, with a way to have it say nothing of payments while it still says what a wallet holds. */
class BaseChain extends FakeChain {
  silent = false;
  private heard<T>(answer: Promise<T>): Promise<T> {
    return this.silent ? Promise.reject(new Error('rpc: no answer')) : answer;
  }
  override authorizationUsed(...args: Parameters<FakeChain['authorizationUsed']>) {
    return this.heard(super.authorizationUsed(...args));
  }
  override latestBlockTime() {
    return this.heard(super.latestBlockTime());
  }
}

let base: BaseChain;
let tempo: FakeTempo;
let facilitator: FakeFacilitator;
let x402Shop: Seller;
let mppShop: MppSeller;
let shop: TwoWayShop;
let baseServed: Awaited<ReturnType<typeof serveChain>>;
const listeners: Listening[] = [];
const logs: string[] = [];

before(async () => {
  base = new BaseChain();
  tempo = await new FakeTempo().start();
  facilitator = new FakeFacilitator(base);
  const body = { report: 'the answer is 42' };
  const keeps = { 'payment-identifier': { info: { required: false }, schema: {} } };
  x402Shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body },
    { path: '/other', price: '$0.01', payTo: seller, body },
    { path: '/base-only', price: '$0.01', payTo: seller, body },
    { path: '/base-cheap', price: '$0.01', payTo: seller, body },
    { path: '/tempo-cheap', price: '$0.02', payTo: seller, body },
    { path: '/dear', price: '$0.02', payTo: seller, body },
    { path: '/fee', price: '$0.01', payTo: seller, body },
    { path: '/stranger', price: '$0.01', payTo: stranger, body },
    { path: '/stranger-on-tempo', price: '$0.01', payTo: seller, body },
    { path: '/stranger-on-base', price: '$0.01', payTo: stranger, body },
    { path: '/keeps', price: '$0.01', payTo: seller, body, extensions: keeps },
    { path: '/ask', method: 'POST', price: '$0.01', payTo: seller, body },
  ]);
  mppShop = await startMppSeller(tempo, [
    { path: '/report', amount: '10000', recipient: seller, body },
    { path: '/other', amount: '10000', recipient: seller, body },
    { path: '/tempo-only', amount: '10000', recipient: seller, body },
    { path: '/base-cheap', amount: '20000', recipient: seller, body },
    { path: '/tempo-cheap', amount: '10000', recipient: seller, body },
    { path: '/dear', amount: '20000', recipient: seller, body },
    { path: '/fee', amount: '10000', recipient: seller, body, feePayer: false },
    { path: '/stranger', amount: '10000', recipient: stranger, body },
    { path: '/stranger-on-tempo', amount: '10000', recipient: stranger, body },
    { path: '/stranger-on-base', amount: '10000', recipient: seller, body },
    { path: '/keeps', amount: '10000', recipient: seller, body },
    { path: '/ask', method: 'POST', amount: '10000', recipient: seller, body },
  ]);
  shop = await startTwoWayShop({ x402: x402Shop.origin, mpp: mppShop.origin });
  baseServed = await serveChain(base);
});

after(() => {
  shop.close();
  x402Shop.close();
  mppShop.close();
  tempo.close();
  baseServed.close();
  for (const listening of listeners) listening.close();
});

afterEach(endChildren);

beforeEach(() => {
  shop.reset();
  facilitator.mode = 'ok';
  mppShop.mode = 'ok';
  base.silent = false;
  base.balanceRead = 'ok';
  base.transfers = 0;
  base.now = Math.floor(Date.now() / 1000);
  tempo.now = base.now;
  tempo.included.length = 0;
  tempo.failing.clear();
  logs.length = 0;
  holds({ x402: PLENTY, mpp: PLENTY });
});

/** What the wallet holds on each network from here on. */
function holds(what: Partial<Record<Way, bigint>>): void {
  if (what.x402 !== undefined) base.balance = what.x402;
  if (what.mpp !== undefined) tempo.balances.set(buyer.address.toLowerCase(), what.mpp);
}
/** This wallet is full and the other one empty. */
const onlyFull = (way: Way) => holds({ [way]: PLENTY, [otherWay(way)]: 0n });
/** Transfers on each chain since the test began. */
const moved = (): Record<Way, number> => ({ x402: base.transfers, mpp: tempo.included.length });
/** What the two chains together saw. */
const paidInAll = (): number => base.transfers + tempo.included.length;
/** The seller takes a paid request and never answers, with the money moved or not. */
function hang(way: Way, after: 'moved' | 'nothing moved'): void {
  if (way === 'x402') facilitator.mode = after === 'moved' ? 'hang_after_execute' : 'hang_before_execute';
  else mppShop.mode = after === 'moved' ? 'hang_after_broadcast' : 'hang_before_broadcast';
}
/** That chain says nothing of any payment, so an open one stays open. It still says what a wallet holds. */
function silence(way: Way): void {
  if (way === 'x402') base.silent = true;
  else for (const method of ['eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']) tempo.failing.add(method);
}

const rule = (way: Way, over: Partial<Policy> = {}): SignedPolicy =>
  signPolicy(
    {
      id: way === 'x402' ? 'pol_base-sepolia-1' : 'pol_tempo-moderato-1',
      version: 1,
      agentId: 'agent',
      asset: way === 'x402' ? 'USDC' : 'OUSD',
      maxPerPayment: '20000', // 0.02
      maxTotal: '1000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
      ...over,
    },
    developer.privateKey,
  );

/** One signer for both networks, as `withanchor signer` is. */
async function startSigner(over: { tempo?: boolean } = {}): Promise<Listening & { journal: Journal }> {
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'both-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = new Signer({
    address: buyer.address,
    signTypedData: (args) => buyer.signTypedData(args),
    ...(over.tempo === false ? {} : { signTempoTransfer: (transfer: TempoTransfer) => buyer.sign({ hash: signingHash(transfer) }) }),
    pinned: developer.publicKey,
    realFunds: false,
    journal,
  });
  const listening = await listen(signer, { port: 0 });
  listeners.push(listening);
  return Object.assign(listening, { journal });
}

interface WorldOver {
  rules?: Partial<Record<Way, Partial<Policy>>>;
  inForce?: Partial<Record<Way, RuleInForce>>;
  signer?: { tempo?: boolean };
  sides?: { x402?: Partial<BothOptions['x402']>; mpp?: Partial<BothOptions['mpp']> };
  service?: Partial<BothOptions>;
  dir?: string;
}

async function world(over: WorldOver = {}) {
  const dir = over.dir ?? mkdtempSync(join(tmpdir(), 'both-'));
  const files = { x402: { path: join(dir, 'base-sepolia.ledger.jsonl'), network: sepolia }, mpp: { path: join(dir, 'tempo-moderato.ledger.jsonl'), network: MODERATO } };
  const ledgers = BothLedgers.open(files);
  const signer = await startSigner(over.signer);
  const rules = { x402: over.inForce?.x402 ?? rule('x402', over.rules?.x402), mpp: over.inForce?.mpp ?? rule('mpp', over.rules?.mpp) };
  const link = { url: signer.url, publicKey: developer.publicKey };
  const onBase = signerLink({ ...link, network: sepolia, signedPolicy: rules.x402 });
  const onTempo = tempoSignerLink({ ...link, network: MODERATO, signedPolicy: rules.mpp });
  const service = new BothService({
    ledgers,
    developerPublicKey: developer.publicKey,
    responsesDir: join(dir, 'responses'),
    httpTimeoutMs: 5000,
    submitTimeoutMs: 8000,
    recoverEveryMs: 0,
    log: (line) => logs.push(line),
    ...over.service,
    x402: { signer: onBase.signer, signerReady: onBase.ready, chain: base, signedPolicy: rules.x402, ...over.sides?.x402 },
    mpp: { signer: onTempo.signer, signerReady: onTempo.ready, chain: tempoChainReaderFor(MODERATO, tempo.url), signedPolicy: rules.mpp, ...over.sides?.mpp },
  });
  const held = (way: Way): Payment[] => ledgers[way].ledger.all();
  return { dir, files, ledgers, service, signer, held };
}

/** For tests in which a seller never answers: give up on it soon. */
const IMPATIENT: WorldOver = { service: { httpTimeoutMs: 1000, submitTimeoutMs: 6000 } };
/**
 * Pay with no intent id, and have the chain confirm it. Until it does, the
 * same request with no id is the same purchase, and would be answered from it.
 */
async function buy(w: Awaited<ReturnType<typeof world>>, address: string, max = '0.02'): Promise<PayAnswer> {
  const answer = await w.service.pay(address, max);
  assert.equal(answer.replayed, undefined, 'it was not paid now');
  await w.service.recover();
  return answer;
}
/** Sent, as a payment is that may have moved money. */
const sent = (payments: Payment[]) => payments.filter((payment) => payment.history.some((event) => event.to === 'submitting'));
const url = (path = '/report') => shop.origin + path;

/** Leave a payment `unknown` on one network, with its money moved or not, and that chain saying nothing. The other wallet is then the only full one. */
async function leaveUnknown(w: Awaited<ReturnType<typeof world>>, way: Way, after: 'moved' | 'nothing moved', address: string, options: Parameters<BothService['pay']>[2] = {}) {
  onlyFull(way);
  hang(way, after);
  silence(way);
  const answer = await w.service.pay(address, '0.02', options);
  assert.equal(answer.state, 'unknown', `${JSON.stringify(answer)} ${logs.join(' | ')}`);
  assert.equal(answer.network, IDS[way]);
  facilitator.mode = 'ok';
  mppShop.mode = 'ok';
  onlyFull(otherWay(way));
  return answer;
}

// ---------- Rule A: both ledgers, or nothing is paid ----------

test('rule A: both ledgers are opened for writing or neither is, whichever of the two another writer holds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'both-locks-'));
  const files = { x402: { path: join(dir, 'a.ledger.jsonl'), network: sepolia }, mpp: { path: join(dir, 'b.ledger.jsonl'), network: MODERATO } };
  for (const way of WAYS) {
    const holder = new Ledger(files[way].path, files[way].network);
    assert.throws(() => BothLedgers.open(files), (error: Error) => error instanceof LedgerLocked && error.path === files[way].path);
    // The one that was free is free still: it can be opened for writing at once.
    const other = files[otherWay(way)];
    assert.equal(existsSync(`${other.path}.lock`), false, `the ledger that ${way} did not hold was left locked`);
    new Ledger(other.path, other.network).close();
    holder.close();
  }
  const both = BothLedgers.open(files);
  assert.equal(both.writer, true);
  for (const way of WAYS) assert.throws(() => new Ledger(files[way].path, files[way].network), LedgerLocked);
  both.close();
  assert.equal(both.writer, false);
  for (const way of WAYS) new Ledger(files[way].path, files[way].network).close();
});

test('rule A: a damaged ledger, or one of another network, opens neither', () => {
  const dir = mkdtempSync(join(tmpdir(), 'both-damaged-'));
  const files = { x402: { path: join(dir, 'a.ledger.jsonl'), network: sepolia }, mpp: { path: join(dir, 'b.ledger.jsonl'), network: MODERATO } };
  writeFileSync(files.mpp.path, 'not a ledger\n');
  assert.throws(() => BothLedgers.open(files));
  assert.equal(existsSync(`${files.x402.path}.lock`), false);
  assert.throws(() => BothLedgers.open({ x402: files.x402, mpp: { path: files.x402.path, network: MODERATO } }));
  assert.equal(existsSync(`${files.x402.path}.lock`), false);
});

test('rule A: over ledgers that were only read, or that are closed, nothing is paid and no seller is asked', async () => {
  const w = await world();
  const options = { developerPublicKey: developer.publicKey, responsesDir: join(w.dir, 'r'), log: () => {}, recoverEveryMs: 0 };
  const read = BothLedgers.read(w.files);
  assert.equal(read.writer, false);
  const sides = { x402: { signer: buyer as never, chain: base, signedPolicy: rule('x402') }, mpp: { signer: {} as never, chain: tempoChainReaderFor(MODERATO, tempo.url), signedPolicy: rule('mpp') } };
  const viewer = new BothService({ ...options, ...sides, ledgers: read });
  await assert.rejects(viewer.pay(url(), '0.02'), /not the writer of both ledgers/);
  w.ledgers.close();
  await assert.rejects(w.service.pay(url(), '0.02'), /not the writer of both ledgers/);
  assert.equal(shop.requests.length, 0);
  assert.equal(paidInAll(), 0);
});

for (const way of WAYS) {
  test(`rule A: a one-network server is paying for the purchase on ${NAMES[way]} at that moment: the two are not opened beside it, and afterwards the purchase is its`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'both-beside-'));
    const files = { x402: { path: join(dir, 'base-sepolia.ledger.jsonl'), network: sepolia }, mpp: { path: join(dir, 'tempo-moderato.ledger.jsonl'), network: MODERATO } };
    const signer = await startSigner();
    const { network, path } = files[way];
    const ledger = new Ledger(path, network);
    const signedPolicy = rule(way);
    const link = { url: signer.url, publicKey: developer.publicKey, signedPolicy };
    const [onBase, onTempo] = [signerLink({ ...link, network: sepolia }), tempoSignerLink({ ...link, network: MODERATO })];
    const pays = way === 'x402' ? { signer: onBase.signer, chain: base } : { mpp: { signer: onTempo.signer, chain: tempoChainReaderFor(MODERATO, tempo.url) } };
    const alone = new PaymentService({
      ...pays, signerReady: way === 'x402' ? onBase.ready : onTempo.ready, ledger, developerPublicKey: developer.publicKey, signedPolicy,
      network: network.id, asset: network.token.address, assetLabel: network.token.label, decimals: 6,
      httpTimeoutMs: 3000, submitTimeoutMs: 12_000, recoverEveryMs: 0, responsesDir: join(dir, 'alone'), log: () => {},
    });
    hang(way, 'moved');
    silence(way);
    const paying = alone.pay(url(), '0.02', { intentId: 'order-1' });
    for (const until = Date.now() + 2900; paidInAll() === 0; await new Promise((resolve) => setTimeout(resolve, 2))) assert.ok(Date.now() < until, 'the money did not move');
    // The money has moved, the answer has not come, and only its own ledger says so.
    onlyFull(otherWay(way));
    await assert.rejects(async () => (await world({ ...IMPATIENT, dir })).service.pay(url(), '0.02', { intentId: 'order-1' }), LedgerLocked);
    const left = await paying;
    assert.equal(left.state, 'unknown');
    ledger.close();
    const w = await world({ ...IMPATIENT, dir });
    const answer = await w.service.pay(url(), '0.02', { intentId: 'order-1' });
    assert.equal(answer.reference, left.reference);
    assert.equal(paidInAll(), 1);
    assert.equal(shop.count(otherWay(way)), 0);
  });
}

// ---------- Rule B: the ledgers fix the side ----------

let made = 0;
/** A payment as a ledger holds one, in this state. `at` orders them. */
function payment(state: Payment['state'], over: { intentId?: string; key?: RequestKey; at?: number } = {}): Payment {
  made += 1;
  const key = over.key ?? getOf('https://a.example/x');
  const at = new Date(Date.UTC(2026, 11, 1) + (over.at ?? made) * 1000).toISOString();
  const wasSent = NEEDS_RECOVERY.has(state) || state === 'completed' || state === 'failed';
  return {
    id: `p${made}`,
    state,
    provider: 'x402',
    delivered: false,
    request: { idempotencyKey: `k${made}`, agentId: 'agent', destination: seller, amount: '10000', asset: 'USDC', resource: key.url, intentId: over.intentId ?? `derived:${made}`, ...(key.method === 'POST' ? { method: 'POST', bodySha256: key.bodySha256 } : {}) },
    history: wasSent ? [{ at, to: 'submitting', source: 'reported' }] : [{ at, to: state, source: 'reported' }],
  } as unknown as Payment;
}

test('rule B, with an intent id: every pair of states one id can have in the two ledgers', () => {
  const ask = { intentId: 'order-1', key: getOf('https://a.example/x') };
  const rank = (state: Payment['state'] | undefined) => (state === undefined ? 0 : NEEDS_RECOVERY.has(state) ? 3 : state === 'completed' ? 2 : state === 'failed' ? 1 : 0);
  const states = [undefined, 'created', 'authorized', 'rejected', 'submitting', 'submitted', 'unknown', 'completed', 'failed'] as const;
  for (const first of states) {
    for (const second of states) {
      const ledgers = [first, second].map((state) => (state === undefined ? [] : [payment(state, { intentId: 'order-1' })]));
      const side = sideFixedBy(ledgers, ask);
      const [a, b] = [rank(first), rank(second)];
      const what = `${first ?? 'nothing'} and ${second ?? 'nothing'}`;
      if (a === 0 && b === 0) assert.equal(side, undefined, what);
      else if (a !== b) assert.equal(side, a > b ? 0 : 1, what);
      // The same on both sides: made in this order, so the second ledger's is the later.
      else assert.equal(side, 1, what);
      // Another id's payments say nothing of this one.
      assert.equal(sideFixedBy(ledgers, { ...ask, intentId: 'order-2' }), undefined, what);
    }
  }
  // Both failed: the later of the two, whichever ledger it is in.
  assert.equal(sideFixedBy([[payment('failed', { intentId: 'order-1', at: 9000 })], [payment('failed', { intentId: 'order-1', at: 8000 })]], ask), 0);
});

test('rule B, with an intent id that has a payment for another request: the side that has it, which refuses', () => {
  const key = getOf('https://a.example/x');
  const others: RequestKey[] = [getOf('https://a.example/y'), { ...key, method: 'POST' }, { url: key.url, method: 'POST', bodySha256: 'ab'.repeat(32) }];
  for (const other of others) {
    for (const state of ['rejected', 'failed', 'completed', 'unknown'] as const) {
      const held = [payment(state, { intentId: 'order-1', key: other })];
      assert.equal(sideFixedBy([[], held], { intentId: 'order-1', key }), 1, `${other.method} ${other.url} ${state}`);
      assert.equal(sideFixedBy([held, []], { intentId: 'order-1', key }), 0);
    }
    // It comes before a failed payment for the right request, and after an open one.
    const wrong = [payment('failed', { intentId: 'order-1', key: other, at: 1 })];
    assert.equal(sideFixedBy([wrong, [payment('failed', { intentId: 'order-1', at: 2 })]], { intentId: 'order-1', key }), 0);
    assert.equal(sideFixedBy([wrong, [payment('submitted', { intentId: 'order-1', at: 2 })]], { intentId: 'order-1', key }), 1);
  }
});

test('rule B, without an intent id: open, then an answer that is owed, then a last one that failed; and nothing else', () => {
  const key = getOf('https://a.example/x');
  const ask = { key };
  for (const [here, there] of [[0, 1], [1, 0]] as const) {
    const on = (mine: Payment[], theirs: Payment[] = []) => (here === 0 ? [mine, theirs] : [theirs, mine]);
    for (const state of ['submitting', 'submitted', 'unknown'] as const) {
      assert.equal(sideFixedBy(on([payment(state)]), ask), here);
      // Open comes before whatever the other side has.
      for (const other of ['completed', 'failed', 'rejected'] as const) assert.equal(sideFixedBy(on([payment(state, { at: 1 })], [payment(other, { at: 2 })]), ask, () => true), here);
    }
    assert.equal(sideFixedBy(on([payment('failed')]), ask), here);
    for (const state of ['created', 'authorized', 'rejected', 'completed'] as const) assert.equal(sideFixedBy(on([payment(state)]), ask), undefined, state);
    // Completed and its answer still owed: that side, unless something is open.
    const completed = payment('completed', { at: 5 });
    assert.equal(sideFixedBy(on([completed], [payment('failed', { at: 6 })]), ask, (side, one) => side === here && one === completed), here);
    // The last one sent is the one that counts, over both ledgers.
    assert.equal(sideFixedBy(on([payment('failed', { at: 5 })], [payment('completed', { at: 6 })]), ask), undefined);
    assert.equal(sideFixedBy(on([payment('failed', { at: 6 })], [payment('completed', { at: 5 })]), ask), here);
    assert.equal(sideFixedBy(on([payment('failed', { at: 6 })], [payment('failed', { at: 7 })]), ask), there);
    // A payment a caller named is another purchase. Only an answer it still has coming is handed to a call that names none, as with one network.
    const named = payment('unknown', { intentId: 'order-1' });
    assert.equal(sideFixedBy(on([named]), ask), undefined);
    const owed = payment('completed', { intentId: 'order-1' });
    assert.equal(sideFixedBy(on([owed]), ask, () => true), here);
  }
});

test('rule B compares the whole request: the URL as it is normalised, the method and the body', () => {
  const same: Array<[string, string]> = [
    ['https://a.example', 'https://a.example/'],
    ['https://A.example/x', 'https://a.example/x'],
    ['https://a.example:443/x', 'https://a.example/x'],
    ['https://a.example/b/../x', 'https://a.example/x'],
  ];
  for (const [one, two] of same) {
    for (const [paid, asked] of [[one, two], [two, one]] as const) assert.equal(sideFixedBy([[], [payment('unknown', { key: getOf(paid) })]], { key: getOf(asked) }), 1, `${paid} and ${asked}`);
  }
  const post = (body: string) => requestFor('https://a.example/x', { method: 'POST', body: Buffer.from(body) }).key;
  const keys: RequestKey[] = [getOf('https://a.example/x'), getOf('https://a.example/x?q=1'), getOf('https://a.example/X'), { url: 'https://a.example/x', method: 'POST', bodySha256: EMPTY_BODY_SHA256 }, post('a'), post('b')];
  for (const [i, paid] of keys.entries()) for (const [j, asked] of keys.entries()) assert.equal(sideFixedBy([[payment('unknown', { key: paid })], []], { key: asked }), i === j ? 0 : undefined, `${i} ${j}`);
  // What is no URL is compared as it was written, and stops nothing else.
  assert.equal(sideFixedBy([[payment('unknown', { key: getOf('not a url') })], []], { key: getOf('not a url') }), 0);
});

for (const way of WAYS) {
  for (const after of ['moved', 'nothing moved'] as const) {
    test(`unknown on ${NAMES[way]} (${after}), then asked again with only the other wallet full: it answers "in progress" and the other never pays`, async () => {
      const w = await world(IMPATIENT);
      const first = await leaveUnknown(w, way, after, url(), { intentId: 'order-1' });
      const before = moved();
      for (let n = 0; n < 3; n += 1) {
        const again = await w.service.pay(url(), '0.02', { intentId: 'order-1' });
        assert.equal(again.state, 'unknown');
        assert.equal(again.replayed, true);
        assert.equal(again.reference, first.reference);
        assert.equal(again.network, IDS[way]);
        assert.equal(again.ask_again, 'check-status');
      }
      assert.deepEqual(moved(), before);
      assert.equal(paidInAll(), after === 'moved' ? 1 : 0);
      assert.equal(w.held(otherWay(way)).length, 0);
      assert.equal(shop.count(otherWay(way)), 0);
      assert.equal(shop.count(way), 1);
    });

    test(`the same with no intent id (${NAMES[way]}, ${after}), and with the URL written another way`, async () => {
      const w = await world(IMPATIENT);
      const first = await leaveUnknown(w, way, after, url());
      for (const address of [url(), shop.origin + '/a/../report', shop.origin.replace('http:', 'HTTP:') + '/report']) {
        const again = await w.service.pay(address, '0.02');
        assert.equal(again.state, 'unknown', address);
        assert.equal(again.replayed, true, address);
        assert.equal(again.network, IDS[way], address);
        assert.equal(again.reference, first.reference, address);
      }
      assert.equal(paidInAll(), after === 'moved' ? 1 : 0);
      assert.equal(w.held(otherWay(way)).length, 0);
      assert.equal(shop.count(otherWay(way)), 0);
      assert.equal(shop.count(way), 1);
    });
  }

  test(`unknown on ${NAMES[way]} for a POST: the same body stays there, and another body is another purchase`, async () => {
    const w = await world(IMPATIENT);
    const call = (body: string) => ({ method: 'POST' as const, body: Buffer.from(body) });
    const first = await leaveUnknown(w, way, 'moved', url('/ask'), call('{"q":1}'));
    const again = await w.service.pay(url('/ask'), '0.02', call('{"q":1}'));
    assert.equal(again.reference, first.reference);
    assert.equal(paidInAll(), 1);
    const another = await w.service.pay(url('/ask'), '0.02', call('{"q":2}'));
    assert.equal(another.state, 'submitted');
    assert.equal(another.network, IDS[otherWay(way)]);
    assert.equal(shop.requests.filter((one) => one.body === '{"q":1}' && one.kind !== 'look').length, 1);
  });

  test(`a time limit after sending on ${NAMES[way]}: the call ends there and the other wallet is never asked`, async () => {
    const w = await world(IMPATIENT);
    hang(way, 'nothing moved');
    silence(way);
    // Both wallets are full, and this way is the cheaper.
    const answer = await w.service.pay(url(way === 'x402' ? '/base-cheap' : '/tempo-cheap'), '0.02', { intentId: 'order-1' });
    assert.equal(answer.state, 'unknown');
    assert.equal(answer.network, IDS[way]);
    assert.doesNotMatch(answer.note, /new intent id/, 'an open payment is no reason to ask under another name');
    assert.equal(shop.count(way), 1);
    assert.equal(shop.count(otherWay(way)), 0);
    assert.equal(w.held(otherWay(way)).length, 0);
  });

  test(`failed on ${NAMES[way]}: retried there only, three attempts in all, and the other wallet pays under a new intent id only`, async () => {
    const w = await world();
    // Every second look finds another price than the one before it, so every attempt is declined before anything is signed.
    shop.pricedAs = (look) => (look % 2 === 1 ? '/report' : '/dear');
    onlyFull(way);
    for (const name of [{ intentId: 'order-1' }, {}]) {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const answer = await w.service.pay(url(), '0.02', name);
        assert.equal(answer.state, 'failed', JSON.stringify(answer));
        assert.equal(answer.attempt, attempt);
        assert.equal(answer.network, IDS[way]);
        assert.match(answer.note, new RegExp(`stays on ${NAMES[way]}.*ask with a new intent id`));
        holds({ x402: PLENTY, mpp: PLENTY });
        onlyFull(attempt < 3 ? way : otherWay(way));
      }
      const last = await w.service.pay(url(), '0.02', name);
      assert.equal(last.state, 'failed');
      assert.equal(last.replayed, true);
      assert.match(last.note, /ask with a new intent id/);
      onlyFull(way);
      // One look was made for the call that was turned away without an id: the price it would be under. Even the count out.
      if (shop.count('look') % 2 === 1) await fetch(url());
    }
    assert.equal(sent(w.held(way)).length, 6);
    assert.equal(w.held(otherWay(way)).length, 0);
    assert.equal(paidInAll(), 0);
    delete shop.pricedAs;
    onlyFull(otherWay(way));
    const anew = await w.service.pay(url(), '0.02', { intentId: 'order-2' });
    assert.equal(anew.state, 'submitted');
    assert.equal(anew.network, IDS[otherWay(way)]);
    assert.equal(paidInAll(), 1);
  });

  test(`completed on ${NAMES[way]}: the same intent id is answered from there, and paid nowhere`, async () => {
    const w = await world();
    onlyFull(way);
    const first = await w.service.pay(url(), '0.02', { intentId: 'order-1' });
    assert.equal(first.state, 'submitted');
    await w.service.recover();
    onlyFull(otherWay(way));
    const again = await w.service.pay(url(), '0.02', { intentId: 'order-1' });
    assert.equal(again.state, 'completed');
    assert.equal(again.reference, first.reference);
    assert.equal(paidInAll(), 1);
    // The id used for something else is refused by the side that has it, and the other is not asked.
    const other = await w.service.pay(url('/other'), '0.02', { intentId: 'order-1' });
    assert.equal(other.state, 'not_paid');
    assert.match(other.reason!, /this intent id already has a payment/);
    assert.equal(paidInAll(), 1);
    // With no id, what was paid and delivered is bought again when asked again, as with one network, and by a free choice.
    const bought = await w.service.pay(url(), '0.02');
    assert.equal(bought.network, IDS[otherWay(way)]);
    assert.equal(paidInAll(), 2);
  });
}

test('one intent id open in both ledgers, from two one-network servers earlier: neither pays', async () => {
  const w = await world(IMPATIENT);
  await leaveUnknown(w, 'x402', 'nothing moved', url(), { intentId: 'order-1' });
  // The other ledger gets its own open payment for the id by itself, as another program would have left it.
  const { ledger } = w.ledgers.mpp;
  ledger.create('left-over', { idempotencyKey: 'order-1', agentId: 'agent', destination: seller, amount: '10000', asset: 'OUSD', resource: url(), intentId: 'order-1' });
  ledger.transition('left-over', 'authorized', 'reported');
  ledger.transition('left-over', 'submitting', 'reported');
  silence('mpp');
  holds({ x402: PLENTY, mpp: PLENTY });
  const answer = await w.service.pay(url(), '0.02', { intentId: 'order-1' });
  assert.equal(answer.replayed, true);
  assert.equal(answer.ask_again, 'check-status');
  assert.equal(paidInAll(), 0);
});

test('an answer that was lost over x402 is fetched from the seller before the other wallet buys the thing again', async () => {
  const w = await world({ service: { httpTimeoutMs: 1000, submitTimeoutMs: 4000 } });
  onlyFull('x402');
  shop.onSettled = () => 'drop';
  const lost = await w.service.pay(url('/keeps'), '0.02');
  assert.equal(lost.state, 'unknown');
  await w.service.recover();
  assert.equal(w.held('x402')[0]!.state, 'completed');
  delete shop.onSettled;
  shop.sendsAgain = true;
  onlyFull('mpp');
  const answer = await w.service.pay(url('/keeps'), '0.02');
  assert.equal(answer.earlier_payment, true, JSON.stringify(answer));
  assert.equal(answer.reference, lost.reference);
  assert.equal(answer.network, BASE);
  assert.deepEqual(JSON.parse(answer.content!), { report: 'the answer is 42' });
  assert.deepEqual(moved(), { x402: 1, mpp: 0 });
});

test('the ledgers are read again after the last wait: an answer that came to be owed while the seller was asked is fetched, and nothing is bought', async () => {
  const w = await world({ service: { httpTimeoutMs: 2000, submitTimeoutMs: 8000 } });
  shop.sendsAgain = true;
  shop.onSettled = () => 'drop';
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  // The first look is held: that call has read both ledgers, and both were empty.
  shop.onLook = (look) => (look === 1 ? held : undefined);
  const nameless = w.service.pay(url('/keeps'), '0.02');
  while (shop.count('look') === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  onlyFull('x402');
  const named = await w.service.pay(url('/keeps'), '0.02', { intentId: 'order-1' });
  assert.equal(named.state, 'unknown');
  // The chain confirms it. This server may have fetched the answer by itself by then: nobody has been handed it.
  await w.service.recover();
  assert.equal(w.held('x402')[0]!.state, 'completed');
  onlyFull('mpp');
  release();
  const answer = await nameless;
  assert.equal(answer.earlier_payment, true, JSON.stringify(answer));
  assert.equal(answer.reference, named.reference);
  assert.deepEqual(moved(), { x402: 1, mpp: 0 });
});

// ---------- Rule C: calls at the same moment are one ----------

/**
 * Every call that looks at the price in the first moment is told another
 * story: the odd ones that Base is cheaper, the even ones that Tempo is. So
 * two calls that each chose would choose differently. After that moment the
 * price is the one that both were told, on either side.
 */
function tellEachAnotherPrice(ms = 250): void {
  let opened = false;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const early = new Set<number>();
  shop.onLook = async (look) => {
    if (opened) return;
    early.add(look);
    if (look === 1) setTimeout(() => ((opened = true), open()), ms);
    await gate;
  };
  shop.pricedAs = (look, path) => (path.startsWith('/report') && early.has(look) ? (look % 2 === 1 ? '/base-cheap' : '/tempo-cheap') : '/report');
}

for (const calls of [2, 10]) {
  test(`${calls} calls at the same moment for one intent id make one payment, whatever each would have chosen`, async () => {
    const w = await world();
    tellEachAnotherPrice();
    const answers = await Promise.all(Array.from({ length: calls }, () => w.service.pay(url(), '0.02', { intentId: 'order-1' })));
    assert.equal(paidInAll(), 1, JSON.stringify(moved()));
    assert.equal(new Set(answers.map((answer) => answer.reference)).size, 1);
    assert.equal(w.held('x402').length + w.held('mpp').length, 1);
    assert.equal(answers.filter((answer) => answer.replayed !== true).length, 1);
  });

  test(`${calls} calls at the same moment with no intent id, the URL written in several ways, make one payment`, async () => {
    const w = await world();
    tellEachAnotherPrice();
    const ways = [url(), shop.origin + '/a/../report', shop.origin.replace('http:', 'HTTP:') + '/report'];
    const answers = await Promise.all(Array.from({ length: calls }, (_, n) => w.service.pay(ways[n % ways.length]!, '0.02')));
    assert.equal(paidInAll(), 1, JSON.stringify(moved()));
    assert.equal(new Set(answers.map((answer) => answer.reference)).size, 1);
  });
}

test('a call that names its purchase and one that does not are two purchases, at the same moment as at any other', async () => {
  // As with one network today, where the engine keeps them apart by the id. Kept on purpose: a name is how a caller says which purchase it means.
  const w = await world();
  const [named, nameless] = await Promise.all([w.service.pay(url(), '0.02', { intentId: 'order-1' }), w.service.pay(url(), '0.02')]);
  assert.equal(named.state, 'submitted');
  assert.equal(nameless.state, 'submitted');
  assert.notEqual(named.reference, nameless.reference);
  assert.equal(paidInAll(), 2);
});

test('and each of the two is at a side of its own: the named one is open on Base, and the one with no name is chosen for', async () => {
  const w = await world(IMPATIENT);
  const open = await leaveUnknown(w, 'x402', 'moved', url(), { intentId: 'order-1' });
  const [named, nameless] = await Promise.all([w.service.pay(url(), '0.02', { intentId: 'order-1' }), w.service.pay(url(), '0.02')]);
  assert.equal(named.reference, open.reference);
  assert.equal(nameless.state, 'submitted', JSON.stringify(nameless));
  assert.equal(nameless.network, TEMPO);
  assert.deepEqual(moved(), { x402: 1, mpp: 1 });
});

test('a choice that throws is not inherited: the call that waited for it chooses afresh and pays, and so does the next', async () => {
  const inForce = new RuleInForce({ signedPolicy: rule('x402'), read: () => rule('x402'), load: () => rule('x402') });
  const whole = inForce.reread.bind(inForce);
  let broken = 1;
  inForce.reread = async (...args) => {
    if (broken-- > 0) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new Error('made to throw');
    }
    return whole(...args);
  };
  const w = await world({ inForce: { x402: inForce } });
  const first = w.service.pay(url(), '0.02', { intentId: 'order-1' });
  const waited = w.service.pay(url(), '0.02', { intentId: 'order-1' });
  await assert.rejects(first, /made to throw/);
  assert.equal((await waited).state, 'submitted');
  assert.equal((await w.service.pay(url(), '0.02', { intentId: 'order-1' })).replayed, true);
  assert.equal(paidInAll(), 1);
});

test('a side that throws is not inherited either: the next call for the purchase chooses afresh', async () => {
  const w = await world();
  const { ledger } = w.ledgers.x402;
  ledger.create = () => {
    delete (ledger as { create?: unknown }).create;
    throw new Error('the disk is full');
  };
  await assert.rejects(w.service.pay(url(), '0.02', { intentId: 'order-1' }), /the disk is full/);
  onlyFull('mpp');
  const next = await w.service.pay(url(), '0.02', { intentId: 'order-1' });
  assert.equal(next.state, 'submitted', JSON.stringify(next));
  assert.equal(next.network, TEMPO, 'chosen afresh: the first call had chosen Base');
  assert.equal(paidInAll(), 1);
});

test('while another call is still at the side that threw for one, a new call goes to that side and not to a choice of its own', async () => {
  const w = await world();
  // The first call throws as it writes. The second is at the same side, held at the seller, with nothing written yet.
  const { ledger } = w.ledgers.x402;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const looked: number[] = [];
  shop.onLook = async (look) => {
    looked.push(look);
    if (look === 2) await held;
  };
  ledger.create = () => {
    delete (ledger as { create?: unknown }).create;
    throw new Error('the disk is full');
  };
  // Two spellings of one URL: to the engine they are two askings, to the choice they are one purchase.
  const first = w.service.pay(url(), '0.02');
  const second = w.service.pay(shop.origin + '/a/../report', '0.02');
  await assert.rejects(first, /the disk is full/);
  onlyFull('mpp');
  const third = w.service.pay(url(), '0.02');
  setTimeout(release, 200);
  const answers = await Promise.all([second, third]);
  assert.deepEqual(moved(), { x402: 0, mpp: 0 }, 'the wallet on Base was emptied, and nobody turned to the other');
  assert.ok(answers.every((answer) => answer.network === BASE), JSON.stringify(answers));
});

test('a call that arrives as the last one that used an entry returns finds the payment, at every step of that return', async () => {
  for (const name of [{ intentId: 'order-1' }, {}]) {
    for (let steps = 0; steps < 14; steps += 1) {
      const w = await world(IMPATIENT);
      base.transfers = 0;
      tempo.included.length = 0;
      silence('x402');
      onlyFull('x402');
      const first = w.service.pay(url(), '0.02', name);
      // From the moment the seller's paid answer is on its way: a new call every turn until the first has returned, and `steps` turns after it.
      let returned = false;
      void first.then(() => (returned = true));
      const late: Array<Promise<PayAnswer>> = [];
      while (!returned) await new Promise((resolve) => setImmediate(resolve));
      onlyFull('mpp');
      for (let n = 0; n < steps; n += 1) await null;
      late.push(w.service.pay(url(), '0.02', name));
      const paid = await first;
      for (const answer of await Promise.all(late)) assert.equal(answer.reference, paid.reference, `${steps} steps: ${JSON.stringify(answer)}`);
      assert.equal(paidInAll(), 1);
      w.ledgers.close();
    }
  }
});

test('calls that keep arriving while one is paid, until after it has returned, make one payment', async () => {
  const w = await world(IMPATIENT);
  silence('x402');
  onlyFull('x402');
  const first = w.service.pay(url(), '0.02', { intentId: 'order-1' });
  let returned = false;
  void first.then(() => {
    returned = true;
    // In the very turn it returns in, before anything else runs.
    onlyFull('mpp');
    late.push(w.service.pay(url(), '0.02', { intentId: 'order-1' }));
  });
  const late: Array<Promise<PayAnswer>> = [];
  while (!returned) {
    late.push(w.service.pay(url(), '0.02', { intentId: 'order-1' }));
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const paid = await first;
  assert.ok(late.length > 2);
  for (const answer of await Promise.all(late)) assert.equal(answer.reference, paid.reference);
  assert.equal(paidInAll(), 1);
});

// ---------- The choice ----------

test('chooseSide: every line of the order, in turn', () => {
  const offer = (over: Partial<SideOffer> = {}): SideOffer => ({ price: 10n, needsApproval: false, held: 100n, ...over });
  const choose = (a: SideOffer | undefined, b: SideOffer | undefined, max?: bigint) => chooseSide([a, b], max);
  assert.deepEqual(choose(offer(), offer()), { side: 0 }, 'equal: the first');
  assert.deepEqual(choose(offer({ price: 11n }), offer()), { side: 1 }, 'the cheaper');
  assert.deepEqual(choose(offer(), undefined), { side: 0 });
  assert.deepEqual(choose(undefined, offer()), { side: 1 });
  // Dropped: above the caller's maximum, refused by the rule, a wallet that holds too little.
  assert.deepEqual(choose(offer({ price: 11n }), offer({ price: 12n }), 11n), { side: 0 });
  assert.deepEqual(choose(offer({ price: 21n }), offer({ price: 20n }), 20n), { side: 1 });
  assert.deepEqual(choose(offer({ refused: 'no' }), offer({ price: 20n })), { side: 1 });
  assert.deepEqual(choose(offer({ held: 9n }), offer({ price: 20n })), { side: 1 });
  assert.deepEqual(choose(offer({ held: 10n }), offer()), { side: 0 }, 'exactly enough is enough');
  // A balance that was read, before one that was not, whatever else is said of the two.
  assert.deepEqual(choose(offer({ held: undefined }), offer({ price: 20n, needsApproval: true })), { side: 1 });
  assert.deepEqual(choose(offer({ held: undefined }), offer({ held: undefined })), { side: 0 }, 'neither read: the rest of the order');
  // No approval needed, before one that waits for a person, though it costs more.
  assert.deepEqual(choose(offer({ needsApproval: true }), offer({ price: 20n })), { side: 1 });
  // Nothing left: every one that may pay is short, or every one is refused, the cheaper first.
  assert.deepEqual(choose(offer({ held: 1n }), offer({ held: 0n })), { short: [0, 1] });
  assert.deepEqual(choose(offer({ refused: 'no' }), offer({ held: 0n })), { short: [1] });
  assert.deepEqual(choose(offer({ refused: 'no', price: 20n }), offer({ refused: 'no' })), { refused: 1 });
  assert.deepEqual(choose(offer({ refused: 'no' }), offer({ refused: 'no' })), { refused: 0 });
  assert.deepEqual(choose(offer({ price: 30n }), offer({ price: 25n }), 20n), { refused: 1 });
});

test('which wallet pays: the one with money, then the cheaper, then Base; and the seller is asked three times in all', async () => {
  const cases: Array<[string, Partial<Record<Way, bigint>>, Way]> = [
    ['/report', {}, 'x402'],
    ['/tempo-cheap', {}, 'mpp'],
    ['/base-cheap', {}, 'x402'],
    ['/base-cheap', { x402: 0n }, 'mpp'],
    ['/tempo-cheap', { mpp: 9999n }, 'x402'],
    // The network fee this seller leaves to the buyer is counted in Tempo's price.
    ['/fee', {}, 'x402'],
    ['/fee', { x402: 0n }, 'mpp'],
    ['/base-only', { x402: PLENTY, mpp: PLENTY }, 'x402'],
    ['/tempo-only', { x402: PLENTY, mpp: PLENTY }, 'mpp'],
  ];
  for (const [path, held, way] of cases) {
    shop.reset();
    holds({ x402: PLENTY, mpp: PLENTY, ...held });
    const w = await world();
    const before = moved();
    const answer = await w.service.pay(url(path), '0.03');
    assert.equal(answer.state, 'submitted', `${path}: ${JSON.stringify(answer)}`);
    assert.equal(answer.network, IDS[way], path);
    assert.equal(answer.asset, way === 'x402' ? 'USDC' : 'OUSD');
    assert.match(answer.note, new RegExp(`Paid from your wallet on ${NAMES[way]}\\.`));
    assert.deepEqual(JSON.parse(answer.content!), { report: 'the answer is 42' });
    assert.equal(moved()[way], before[way] + 1);
    assert.equal(moved()[otherWay(way)], before[otherWay(way)]);
    assert.deepEqual(shop.requests.map((one) => one.kind), ['look', 'look', way], path);
    w.ledgers.close();
  }
});

test('a purchase whose side is fixed asks the seller as often as with one network', async () => {
  const w = await world();
  shop.pricedAs = (look) => (look === 2 ? '/dear' : '/report');
  assert.equal((await w.service.pay(url(), '0.02', { intentId: 'order-1' })).state, 'failed');
  shop.requests.length = 0;
  assert.equal((await w.service.pay(url(), '0.02', { intentId: 'order-1' })).state, 'submitted');
  assert.deepEqual(shop.requests.map((one) => one.kind), ['look', 'look', 'x402']);
});

test('a price above the maximum, or one the rule refuses, on one network only: the other pays', async () => {
  const w = await world();
  assert.equal((await buy(w, url('/tempo-cheap'), '0.01')).network, TEMPO);
  onlyFull('mpp');
  // Tempo holds the money and asks 0.02: above the caller's maximum there, so Base is asked, though its wallet is empty.
  const short = await buy(w, url('/base-cheap'), '0.01');
  assert.equal(short.state, 'failed');
  assert.equal(short.network, BASE);
  holds({ x402: PLENTY });
  assert.equal((await buy(w, url('/stranger-on-base'))).network, TEMPO);
  assert.equal((await buy(w, url('/stranger-on-tempo'))).network, BASE);
});

test('refused on both networks: the cheaper one records it, and the other one\'s reason is said too', async () => {
  const w = await world();
  const stranger_ = await w.service.pay(url('/stranger'), '0.02');
  assert.equal(stranger_.state, 'rejected');
  assert.equal(stranger_.network, BASE);
  assert.match(stranger_.note, /tempo-moderato.*not on the allowed list/);
  const dear = await w.service.pay(url('/tempo-cheap'), '0.005');
  assert.equal(dear.state, 'rejected');
  assert.equal(dear.network, TEMPO);
  assert.match(dear.reason!, /above your maximum/);
  assert.match(dear.note, /base-sepolia.*above your maximum/);
  assert.equal(paidInAll(), 0);
  // A refusal ties a purchase to nothing.
  assert.equal(sideFixedBy([w.held('x402'), w.held('mpp')], { key: getOf(url('/stranger')) }), undefined);
});

test('an approval: the side that needs none is preferred; when both need one, the one a person approved pays', async () => {
  const approvals: SignedApproval[] = [];
  const asks: WorldOver['rules'] = { x402: { approveAbove: '5000' } };
  const one = await world({ rules: asks });
  assert.equal((await buy(one, url())).network, TEMPO, 'Base needs a person, Tempo does not');
  one.ledgers.close();

  const w = await world({ rules: { x402: { approveAbove: '5000' }, mpp: { approveAbove: '5000' } }, sides: { x402: { approvals: () => approvals }, mpp: { approvals: () => approvals } } });
  const refused = await buy(w, url());
  assert.equal(refused.state, 'rejected');
  assert.equal(refused.approval_needed, true);
  assert.equal(refused.network, BASE);
  const now = Date.now();
  const approve = (way: Way) =>
    signApproval(
      { id: `apr_${way}`, policyId: rule(way).policy.id, policyVersion: 1, network: IDS[way], resource: url(), destination: seller, amount: '10000', asset: way === 'x402' ? 'USDC' : 'OUSD', approvedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600_000).toISOString() },
      developer.privateKey,
    );
  approvals.push(approve('mpp'));
  const paid = await buy(w, url());
  assert.equal(paid.state, 'submitted', JSON.stringify(paid));
  assert.equal(paid.network, TEMPO);
  // It is used up, and pays nothing more.
  const after = await buy(w, url());
  assert.equal(after.approval_needed, true);
  assert.equal(after.network, BASE);
  approvals.push(approve('x402'));
  assert.equal((await buy(w, url())).network, BASE);
});

test('a balance that cannot be read is not an empty one, and comes after one that was read', async () => {
  const w = await world();
  base.balanceRead = 'fails';
  assert.equal((await buy(w, url())).network, TEMPO);
  base.balanceRead = 'hangs';
  const started = Date.now();
  assert.equal((await buy(w, url())).network, TEMPO);
  assert.ok(Date.now() - started < 30_000, 'it gave up on that balance');
  // Neither can be read: the rest of the order, and the payment is tried.
  tempo.failing.add('eth_call');
  base.balanceRead = 'fails';
  assert.equal((await buy(w, url())).network, BASE);
});

test('both wallets hold too little: not paid, both named, nothing recorded, one alert; and the one that is filled then pays', async () => {
  const sentAlerts: Alert[] = [];
  const alerts: Alerts = { send: (alert) => void sentAlerts.push(alert), deliver: async () => ({ delivered: true }), flush: async () => {}, destination: 'test' };
  const w = await world({ sides: { x402: { alerts }, mpp: { alerts } } });
  holds({ x402: 100n, mpp: 0n });
  for (let n = 0; n < 2; n += 1) {
    const answer = await w.service.pay(url('/fee'), '0.02', { intentId: 'order-1' });
    assert.equal(answer.state, 'not_paid');
    assert.equal(answer.ask_again, 'safe');
    assert.equal(answer.intent_id, 'order-1');
    assert.match(answer.reason!, /0\.0001 USDC on base-sepolia/);
    assert.match(answer.reason!, /0 OUSD on tempo-moderato/);
    const person = w.service.needsPerson(answer);
    assert.match(person!.command!, /wallet/);
    assert.ok(answer.note.endsWith(person!.command!));
  }
  assert.deepEqual([w.held('x402').length, w.held('mpp').length], [0, 0]);
  assert.equal(sentAlerts.length, 1);
  assert.equal(shop.count('x402') + shop.count('mpp'), 0);
  holds({ mpp: PLENTY });
  const paid = await w.service.pay(url('/fee'), '0.02', { intentId: 'order-1' });
  assert.equal(paid.state, 'submitted');
  assert.equal(paid.network, TEMPO);
});

for (const way of WAYS) {
  test(`the seller asks another price or another recipient after ${NAMES[way]} was chosen: declined, and the other wallet is not tried`, async () => {
    for (const later of ['/dear', '/stranger']) {
      shop.reset();
      const w = await world();
      onlyFull(way);
      shop.pricedAs = (look) => (look === 1 ? '/report' : later);
      const answer = await w.service.pay(url(), '0.02', { intentId: 'order-1' });
      assert.equal(answer.state, 'failed', JSON.stringify(answer));
      assert.equal(answer.network, IDS[way]);
      assert.equal(paidInAll(), 0);
      assert.deepEqual(shop.requests.map((one) => one.kind), ['look', 'look'], 'a second look was made, and no payment sent');
      assert.equal(w.held(otherWay(way)).length, 0);
      assert.equal(w.signer.journal.entries.length, 0, 'nothing was signed');
      w.ledgers.close();
    }
  });
}

test('a seller that is paid on neither network, or asks for nothing: not paid, nothing recorded, one look', async () => {
  const w = await world();
  const answer = await w.service.pay(url('/nothing-here'), '0.02');
  assert.equal(answer.state, 'not_paid');
  assert.match(answer.reason!, /did not ask for payment/);
  assert.equal(shop.count('look'), 1);
  assert.equal(w.held('x402').length + w.held('mpp').length, 0);
});

// ---------- The seller's first answer, handed over once ----------

test('the first answer is used once, for exactly the request it was given to, and never for a paid one', async () => {
  const asked: Array<{ url: string; init?: RequestInit }> = [];
  const answers = new SellerAnswers();
  const through = answers.through((async (input: string, init?: RequestInit) => {
    asked.push({ url: input, init });
    return new Response('body', { status: 402, headers: { 'payment-required': `answer ${asked.length}` } });
  }) as typeof fetch);
  const header = async (response: Promise<Response>) => (await response).headers.get('payment-required');
  const bytes = (text: string) => new Uint8Array(Buffer.from(text));
  const post = (body: string, headers: Record<string, string> = { 'content-type': 'application/json' }): RequestInit => ({ method: 'POST', redirect: 'manual', headers, body: bytes(body) });

  const { answer: get } = await answers.listen(() => through('https://a.example/x', {}));
  assert.equal(asked.length, 1);
  // Outside a call it is handed to nobody.
  assert.equal(await header(through('https://a.example/x', {})), 'answer 2');
  await answers.handing(get, async () => {
    for (const [other, init] of [['https://a.example/y', {}], ['https://a.example/x', post('a')], ['https://a.example/x', { headers: { 'PAYMENT-SIGNATURE': 'x' } }], ['https://a.example/x', { headers: { Authorization: 'Payment x' } }], ['https://a.example/x', { headers: { anything: 'x' } }]] as Array<[string, RequestInit]>) {
      assert.notEqual(await header(through(other, init)), 'answer 1', JSON.stringify(init));
    }
    assert.equal(await header(through('https://a.example/x', {})), 'answer 1');
    assert.notEqual(await header(through('https://a.example/x', {})), 'answer 1', 'once');
  });

  // Never used within the call: it is gone when the call is over, for whatever the call left running too.
  let left!: Promise<string | null>;
  let go!: () => void;
  const over = new Promise<void>((resolve) => (go = resolve));
  await answers.handing(get, async () => {
    left = over.then(() => header(through('https://a.example/x', {})));
  });
  go();
  assert.notEqual(await left, 'answer 1');

  const { answer: posted } = await answers.listen(() => through('https://a.example/x', post('a')));
  const which = `answer ${asked.length}`;
  await answers.handing(posted, async () => {
    for (const init of [post('b'), post('a', { 'content-type': 'text/plain' }), post('a', { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': 'x' }), {}]) assert.notEqual(await header(through('https://a.example/x', init)), which);
    assert.equal(await header(through('https://a.example/x', post('a'))), which);
  });

  // An asking that failed is handed over as what it was: the seller is not asked again for it.
  const failing = answers.through((async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch);
  const { answer: failed } = await answers.listen(() => failing('https://a.example/x', {}).catch(() => undefined));
  await answers.handing(failed, () => assert.rejects(through('https://a.example/x', {}), /fetch failed/));
});

test('two purchases at the same moment each use their own first answer', async () => {
  const w = await world();
  const answers = await Promise.all([w.service.pay(url('/base-cheap'), '0.02'), w.service.pay(url('/tempo-cheap'), '0.02')]);
  assert.deepEqual(answers.map((answer) => [answer.state, answer.network]), [['submitted', BASE], ['submitted', TEMPO]]);
  assert.equal(shop.count('look'), 4);
});

// ---------- One side cannot be used ----------

test('the signer does not answer: neither pays, and no seller is asked', async () => {
  const w = await world();
  w.signer.close();
  const answer = await w.service.pay(url(), '0.02');
  assert.equal(answer.state, 'not_paid');
  assert.match(w.service.needsPerson(answer)!.sentence, /signer is not running/);
  assert.equal(shop.requests.length, 0);
});

test('the signer does not serve one of the networks: the other pays, and a seller paid only there is not paid', async () => {
  const w = await world({ signer: { tempo: false } });
  onlyFull('mpp');
  holds({ x402: PLENTY });
  assert.equal((await buy(w, url('/tempo-cheap'))).network, BASE);
  const answer = await buy(w, url('/tempo-only'));
  assert.equal(answer.state, 'not_paid');
  assert.match(answer.reason!, /does not sign on tempo-moderato/);
  assert.equal(w.held('mpp').length, 0);
});

for (const way of WAYS) {
  test(`the rule for ${NAMES[way]} has ended, is used up or does not name the seller: the other pays under its own`, async () => {
    const mine = url(way === 'x402' ? '/base-only' : '/tempo-only');
    const overs: Array<[Partial<Policy>, RegExp]> = [
      [{ expiresAt: '2026-06-01T00:00:00Z' }, /policy has expired/],
      [{ maxTotal: '9999' }, /total budget/],
      [{ allowedDestinations: [stranger] }, /not on the allowed list/],
    ];
    for (const [over, why] of overs) {
      const w = await world({ rules: { [way]: over } });
      assert.equal((await w.service.pay(url(), '0.02')).network, IDS[otherWay(way)]);
      const refused = await w.service.pay(mine, '0.02');
      assert.equal(refused.state, 'rejected');
      assert.match(refused.reason!, why);
      w.ledgers.close();
    }
  });

  test(`the rule file for ${NAMES[way]} cannot be used: nobody pays a seller that is paid either way, a seller of the other network alone is paid`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'both-rule-'));
    const path = join(dir, 'policy.json');
    writeFileSync(path, JSON.stringify(rule(way)));
    const network = way === 'x402' ? sepolia : MODERATO;
    const load = (ledger: Ledger) => loadRule({ policyPath: path, publicKey: developer.publicKey, ledger, network, orEnded: true });
    const inForce = new RuleInForce({ signedPolicy: rule(way), read: () => readSignedPolicy(path), load });
    const w = await world({ dir, inForce: { [way]: inForce } });
    const mine = way === 'x402' ? '/base-only' : '/tempo-only';
    const theirs = way === 'x402' ? '/tempo-only' : '/base-only';
    // An open purchase of the other side's is answered whatever this file says: see below.
    const settled = await w.service.pay(url(theirs), '0.02', { intentId: 'settled' });
    assert.equal(settled.state, 'submitted');
    const before = paidInAll();

    for (const broken of ['{ half a file', JSON.stringify(rule(way, { maxTotal: '5' })).replace('"5"', '"6"')]) {
      writeFileSync(path, broken);
      onlyFull(otherWay(way));
      const either = await buy(w, url());
      assert.equal(either.state, 'not_paid', JSON.stringify(either));
      assert.match(either.reason!, new RegExp(`the rule was changed and the new one cannot be used, on ${NAMES[way]}: `));
      assert.match(either.note, new RegExp(`${NAMES[way]}.*${NAMES[otherWay(way)]}`));
      assert.match(either.note, new RegExp(`The rule for ${NAMES[way]} was changed and the new one cannot be used, so nothing is paid under it until`));
      assert.ok(w.service.needsPerson(either));
      const alone = await buy(w, url(mine));
      assert.equal(alone.state, 'not_paid');
      assert.equal((await w.service.pay(url(theirs), '0.02', { intentId: 'settled' })).reference, settled.reference);
    }
    assert.equal(paidInAll(), before);
    assert.equal((await buy(w, url(theirs))).network, IDS[otherWay(way)]);

    // Ended, and right in all the rest: clear, so the other pays. Then right again: no restart.
    writeFileSync(path, JSON.stringify(rule(way, { version: 2, expiresAt: '2026-06-01T00:00:00Z' })));
    assert.equal((await buy(w, url())).network, IDS[otherWay(way)]);
    writeFileSync(path, JSON.stringify(rule(way, { version: 3 })));
    onlyFull(way);
    assert.equal((await buy(w, url())).network, IDS[way]);
  });
}

// ---------- What else it answers ----------

test('every sentence for a person about a rule says which of the two it is', async () => {
  for (const way of WAYS) {
    const named = `rule for ${NAMES[way]}`;
    const soon = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const cases: Array<[Partial<Policy>, string]> = [
      [{ expiresAt: '2026-02-01T00:00:00Z' }, `The ${named} ended at 2026-02-01T00:00:00Z, so a person has to sign`],
      [{ allowedDestinations: [stranger] }, `The ${named} does not name ${seller}, the address`],
      [{ maxTotal: '5000', maxPerPayment: '20000' }, `The ${named} has 0.005 ${way === 'x402' ? 'USDC' : 'OUSD'} left of its total, too little`],
      [{ expiresAt: soon }, `The ${named} ends at ${soon}, within a day, and nothing is paid under it after that`],
    ];
    for (const [over, sentence] of cases) {
      const w = await world({ rules: { [way]: over } });
      const answer = await w.service.pay(url(way === 'x402' ? '/base-only' : '/tempo-only'), '0.02');
      assert.ok(answer.note.includes(sentence), `${sentence}\n${JSON.stringify(answer)}`);
      w.ledgers.close();
    }
    // By a count of its own that is used up: the ledger's, with nothing left at all, and the signer's.
    assert.match(ruleTotalUsedUp(undefined, undefined, NAMES[way]).sentence, new RegExp(`^The total of the ${named} is used up, so`));
    assert.match(signerTotalUsedUp(undefined, NAMES[way]).sentence, new RegExp(`too little is left of the total of the ${named}, so`));
  }
});

test('quote: one look, both prices, and the one that would be paid now is said first', async () => {
  const w = await world();
  const quote = await w.service.quote(url('/tempo-cheap'));
  assert.ok(quote.status === 'priced');
  assert.equal(quote.network, TEMPO);
  assert.equal(quote.price, '0.01');
  assert.equal(quote.protocol, 'mpp');
  assert.deepEqual(quote.other, { price: '0.02', asset: 'USDC', amount_units: '20000', pay_to: seller, network: BASE });
  assert.equal(shop.count('look'), 1);
  const alone = await w.service.quote(url('/base-only'));
  assert.ok(alone.status === 'priced' && alone.network === BASE && alone.other === undefined);
  assert.equal((await w.service.quote(url('/nothing-here'))).status, 'unavailable');
  assert.equal(w.held('x402').length + w.held('mpp').length, 0);
  assert.equal(w.signer.journal.entries.length, 0);
});

test('read, and how a payment stands, are answered by the side that has the reference', async () => {
  const w = await world();
  for (const way of WAYS) {
    onlyFull(way);
    const paid = await buy(w, url());
    assert.equal(paid.network, IDS[way]);
    const read = w.service.readResponse(paid.reference!, 0);
    assert.ok(!('refused' in read), JSON.stringify(read));
    assert.deepEqual(JSON.parse(read.content), { report: 'the answer is 42' });
    assert.equal(w.service.about(paid.reference!)!.network, IDS[way]);
  }
  assert.ok('refused' in w.service.readResponse(randomUUID(), 0));
  assert.equal(w.service.about(randomUUID()), undefined);
});

test('what cannot be asked for is refused before anything is done, as with one network', async () => {
  const w = await world();
  await assert.rejects(w.service.pay(url(), '0.02', { intentId: 'derived:x' }), TypeError);
  await assert.rejects(w.service.pay(url(), 'a lot'), Error);
  await assert.rejects(w.service.pay(url(), '0.02', { method: 'PUT' as never }), TypeError);
  assert.equal(shop.requests.length, 0);
});

test('it is made for test networks only, one over each protocol', () => {
  const dir = mkdtempSync(join(tmpdir(), 'both-refuses-'));
  const real = networkNamed('base-mainnet');
  assert.throws(() => BothLedgers.open({ x402: { path: join(dir, 'a'), network: real }, mpp: { path: join(dir, 'b'), network: MODERATO } }), /real funds/);
  assert.throws(() => BothLedgers.read({ x402: { path: join(dir, 'a'), network: real }, mpp: { path: join(dir, 'b'), network: MODERATO } }), /real funds/);
  assert.equal(existsSync(join(dir, 'a')), false);
});

test('the two payment services cannot be reached from outside, and nothing here is exported from the package yet', async () => {
  const w = await world();
  const seen = new Set<unknown>();
  const look = (value: unknown): void => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null || seen.has(value)) return;
    seen.add(value);
    assert.ok(!(value instanceof PaymentService), 'a payment service is within reach');
    for (const key of Reflect.ownKeys(value)) {
      const about = Object.getOwnPropertyDescriptor(value, key);
      if (about && 'value' in about) look(about.value);
    }
  };
  for (const key of Reflect.ownKeys(w.service)) look((w.service as unknown as Record<PropertyKey, unknown>)[key]);
  look(w.ledgers);
  for (const name of ['BothService', 'BothLedgers', 'SellerAnswers', 'sideFixedBy', 'chooseSide']) assert.ok(!(name in everythingExported), name);
});

// ---------- Killed, and started again with the wallets the other way round ----------

interface Kill {
  at: string;
  /** Kill it here. */
  when: (kill: () => Promise<never>) => void;
  /** What the two chains saw by then, and what the first ledger that is read afterwards holds. */
  movedByThen: number;
  /** Whether the choice is free again: nothing had been recorded as sent. */
  free: boolean;
}

const KILLS: readonly Kill[] = [
  { at: 'before `submitting` is on disk', movedByThen: 0, free: true, when: (kill) => (shop.onLook = (look) => (look === 1 ? kill() : undefined)) },
  { at: 'after `submitting` is on disk, before anything is sent', movedByThen: 0, free: false, when: (kill) => (shop.onLook = (look) => (look === 2 ? kill() : undefined)) },
  { at: 'after sending, before the money moves', movedByThen: 0, free: false, when: (kill) => (shop.onPaid = () => kill()) },
  { at: 'after the money moved, before the answer', movedByThen: 1, free: false, when: (kill) => (shop.onSettled = () => kill()) },
];

for (const way of WAYS) {
  for (const killed of KILLS) {
    for (const intentId of ['order-1', undefined]) {
      test(`killed ${killed.at}, paying on ${NAMES[way]} ${intentId ? 'with' : 'without'} an intent id, and started again with only the other wallet full: never two`, REAL_PROCESS, async () => {
        const dir = mkdtempSync(join(tmpdir(), 'both-kill-'));
        const signer = await startSigner();
        const settings: ChildSettings = {
          ledgers: { x402: join(dir, 'base-sepolia.ledger.jsonl'), mpp: join(dir, 'tempo-moderato.ledger.jsonl') },
          signer: signer.url,
          chains: { x402: baseServed.url, mpp: tempo.url },
          rules: { x402: rule('x402'), mpp: rule('mpp') },
          publicKey: developer.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          responsesDir: join(dir, 'responses'),
          ask: { url: url(), max: '0.02', ...(intentId ? { intentId } : {}) },
        };
        const start = () => own(spawn(process.execPath, [join(import.meta.dirname, 'both-child.ts'), JSON.stringify(settings)], { stdio: ['ignore', 'pipe', 'pipe'] }));

        onlyFull(way);
        const first = start();
        const gone = new Promise<NodeJS.Signals | null>((resolve) => first.once('exit', (_code, signal) => resolve(signal)));
        killed.when(async () => {
          first.kill('SIGKILL');
          await gone;
          throw new Error('nobody is there to answer');
        });
        let written = '';
        first.stderr!.on('data', (chunk) => (written += chunk));
        assert.ok((await gone) !== null || process.platform === 'win32', `it ended by itself: ${written}`);
        assert.equal(paidInAll(), killed.movedByThen, written);

        // The other wallet is the full one now. With no id, the chains say nothing yet: a payment that is confirmed and has no name may be bought again.
        delete shop.onLook;
        delete shop.onPaid;
        delete shop.onSettled;
        onlyFull(otherWay(way));
        if (!intentId) for (const one of WAYS) silence(one);
        const second = start();
        let out = '';
        written = '';
        second.stdout!.on('data', (chunk) => (out += chunk));
        second.stderr!.on('data', (chunk) => (written += chunk));
        const code = await new Promise<number | null>((resolve) => second.once('close', resolve));
        assert.equal(code, 0, written);
        const answer = JSON.parse(out) as PayAnswer;

        assert.equal(answer.network, IDS[killed.free ? otherWay(way) : way], out);
        if (killed.free) {
          assert.equal(answer.state, 'submitted', out);
          assert.equal(paidInAll(), 1);
        } else {
          assert.equal(answer.replayed, true, out);
          assert.equal(answer.state, killed.movedByThen === 1 && intentId ? 'completed' : answer.state);
          assert.equal(paidInAll(), killed.movedByThen, 'nothing was sent by the second process');
          assert.equal(moved()[otherWay(way)], 0);
          assert.equal(readFileSync(settings.ledgers[otherWay(way)], 'utf8').includes('submitting'), false);
        }
      });
    }
  }
}
