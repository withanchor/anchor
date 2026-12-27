/**
 * A rule that is changed while the payment server runs (src/rule.ts).
 *
 * The person signs another rule; the server reads its file before the next
 * payment, with the checks of a start, and pays under it with no restart. A
 * file that cannot be used stops payments until it is right. What was sent
 * for before the change is recovered as it always was, and is sent once.
 *
 * Real: the service, the engine, the ledger, the separate signer with its
 * count, the official seller middleware on localhost and, in the last tests,
 * the server as a process. Faked: the facilitator and the chain. No network
 * is touched, every key is made for the run, and where a test is about real
 * funds there is no signer at all.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, readSignedPolicy, signPolicy, type Policy, type SignedPolicy } from '@withanchor/core';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, FakeRpc, NETWORK, startSeller, USDC, type Seller } from '@withanchor/x402/testing';
import { loadRule, PaymentService, ruleFileNotUsable, RuleInForce, signerLink } from '../src/index.ts';
import { endChildren, onEnd, REAL_PROCESS } from './processes.ts';

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const other = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const agent = generateKeyPairSync('ed25519');
const SRC = join(import.meta.dirname, '..', 'src');
const sepolia = networkNamed('base-sepolia');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let sellerRequests = 0;
const listeners: Listening[] = [];

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/other', price: '$0.01', payTo: other, body: { report: 'from another seller' } },
  ]);
  shop.server.on('request', () => (sellerRequests += 1));
});
after(() => {
  shop.close();
  for (const listening of listeners) listening.close();
});
afterEach(endChildren);
beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.now = Math.floor(Date.now() / 1000);
});

const rule = (over: Partial<Policy> = {}, key: KeyObject = developer.privateKey): SignedPolicy =>
  signPolicy(
    { id: 'pol_agent', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '20000', maxTotal: '1000000', allowedDestinations: [seller], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z', ...over },
    key,
  );

async function startSigner() {
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'rule-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const listening = await listen(new Signer({ address: buyer.address, signTypedData: (args) => buyer.signTypedData(args), pinned: developer.publicKey, realFunds: false, journal }), { port: 0 });
  listeners.push(listening);
  return { url: listening.url, journal };
}

/** The files a server is told of, with the first rule in place. */
function files(signed = rule()) {
  const dir = mkdtempSync(join(tmpdir(), 'rule-files-'));
  const [policyFile, publicKeyFile, ledgerPath] = [join(dir, 'policy.json'), join(dir, 'public-key.pem'), join(dir, 'mcp.ledger.jsonl')];
  const put = (next: SignedPolicy | string) => writeFileSync(policyFile, typeof next === 'string' ? next : JSON.stringify(next, null, 2));
  put(signed);
  writeFileSync(publicKeyFile, developer.publicKey.export({ type: 'spki', format: 'pem' }));
  return { dir, policyFile, publicKeyFile, ledgerPath, put };
}

/** Time limits that a machine many times slower than this one still meets, for the tests in which none of them is to be reached. */
const PATIENT = { httpTimeoutMs: 60_000, submitTimeoutMs: 60_000 };

/** A service that reads its rule as serve.ts has it read. The limits are PATIENT, but for the one test that waits for one. */
async function world(first?: SignedPolicy, through?: typeof fetch, limits = PATIENT) {
  const f = files(first);
  const ledger = new Ledger(f.ledgerPath, sepolia);
  const signer = await startSigner();
  const load = (on: Ledger) => loadRule({ policyPath: f.policyFile, publicKey: developer.publicKey, ledger: on, network: sepolia });
  const taken: string[] = [];
  const inForce = new RuleInForce({ signedPolicy: load(ledger), read: () => readSignedPolicy(f.policyFile), load, onChange: ({ policy }) => taken.push(`${policy.id}/${policy.version}`) });
  const link = signerLink({ url: signer.url, network: sepolia, signedPolicy: inForce, publicKey: developer.publicKey });
  const service = new PaymentService({
    signer: link.signer, signerReady: link.ready, chain, ledger, developerPublicKey: developer.publicKey, signedPolicy: inForce,
    network: NETWORK, asset: USDC, assetLabel: 'USDC', decimals: 6, ...limits, recoverEveryMs: 0,
    ...(through ? { fetch: through } : {}),
    responsesDir: join(f.dir, 'responses'), log: () => {},
  });
  const pay = (path: string, intentId: string) => service.pay(`${shop.origin}${path}`, '0.02', { intentId });
  return { ...f, ledger, journal: signer.journal, service, pay, taken };
}
type World = Awaited<ReturnType<typeof world>>;

/** Pay, and hold that this did nothing at all but answer. */
async function notPaid(w: World, why: RegExp, intentId: string = randomUUID()) {
  const before = [sellerRequests, facilitator.settleCalls, w.journal.entries.length, readFileSync(w.ledgerPath, 'utf8')];
  const answer = await w.pay('/other', intentId);
  assert.equal(answer.state, 'not_paid', JSON.stringify(answer));
  assert.equal(answer.ask_again, 'safe');
  assert.match(answer.reason!, /^the rule was changed and the new one cannot be used: /);
  assert.match(answer.reason!, why);
  assert.ok(JSON.stringify(answer).includes(JSON.stringify(ruleFileNotUsable().sentence).slice(1, -1)), 'the sentence for a person is not in the answer');
  assert.deepEqual([sellerRequests, facilitator.settleCalls, w.journal.entries.length, readFileSync(w.ledgerPath, 'utf8')], before, 'the seller, the facilitator, the signer and the ledger were left alone');
}

test('a rule that has ended is taken only by whoever asks for that, and only when it is right in all the rest', () => {
  const ended = { expiresAt: '2026-06-01T00:00:00Z' };
  const f = files();
  const ledger = new Ledger(f.ledgerPath, sepolia);
  const load = (signed: SignedPolicy | string, orEnded?: boolean) => {
    f.put(signed);
    return loadRule({ policyPath: f.policyFile, publicKey: developer.publicKey, ledger, network: sepolia, ...(orEnded === undefined ? {} : { orEnded }) });
  };
  for (const without of [undefined, false]) assert.throws(() => load(rule(ended), without), /policy has expired/);
  assert.equal(load(rule(ended), true).policy.expiresAt, ended.expiresAt);
  assert.equal(load(rule(), true).policy.version, 1);
  // Ended and wrong in anything else: refused, by what else is wrong.
  assert.throws(() => load(rule(ended, generateKeyPairSync('ed25519').privateKey), true), /signature is not valid/);
  assert.throws(() => load(rule({ ...ended, asset: 'OUSD' }), true), /asset OUSD/);
  assert.throws(() => load(rule({ notBefore: '2099-01-01T00:00:00Z' }), true), /not valid yet/);
  assert.throws(() => load('{', true));
  ledger.close();
});

test('a new rule is used for the next payment, with no restart: a next version of the id, and then another id', async () => {
  const w = await world();
  assert.equal((await w.pay('/report', 'one')).state, 'submitted');
  assert.match((await w.pay('/other', 'two')).reason!, new RegExp(`${other}`));

  w.put(rule({ version: 2, allowedDestinations: [seller, other] }));
  assert.equal((await w.pay('/other', 'two')).delivered, true);
  // The total goes on: a third payment of 0.01 does not fit in 0.02, because the first two are in it.
  w.put(rule({ version: 3, allowedDestinations: [seller, other], maxTotal: '20000' }));
  assert.match((await w.pay('/other', 'three')).reason!, /total budget/);
  // Under another id the count starts again.
  w.put(rule({ id: 'pol_next', allowedDestinations: [other] }));
  assert.equal((await w.pay('/other', 'three')).delivered, true);
  assert.match((await w.pay('/report', 'four')).reason!, new RegExp(`${seller}`));

  assert.deepEqual(w.journal.entries.map((entry) => `${entry.policyId}/${entry.policyVersion}`), ['pol_agent/1', 'pol_agent/2', 'pol_next/1'], 'each was signed for under the rule of its time');
  assert.deepEqual(w.taken, ['pol_agent/2', 'pol_agent/3', 'pol_next/1'], 'each change was taken once');
  assert.equal(chain.transfers, 3);
  w.ledger.close();
});

test('a changed file that cannot be used is never paid under, and nor is the old rule; put right, it needs no restart', async () => {
  const w = await world(rule({ version: 3, allowedDestinations: [seller, other] }));
  assert.equal((await w.pay('/report', 'before')).delivered, true);
  await w.service.recover(); // the chain is asked about it now, not between two looks at the ledger below
  const wide = { version: 4, maxTotal: '900000000', anySeller: true };
  const whole = JSON.stringify(rule(wide), null, 2);
  const cases: Array<[string, SignedPolicy | string, RegExp]> = [
    ['signed with another key', rule(wide, agent.privateKey), /policy signature is not valid/],
    ['edited after it was signed', { ...rule({ version: 4 }), policy: { ...rule({ version: 4 }).policy, maxTotal: '900000000' } }, /policy signature is not valid/],
    ['the rule in force, edited', { ...rule({ version: 3 }), policy: rule({ version: 3, anySeller: true }).policy }, /policy signature is not valid/],
    ['a version older than one used', rule({ version: 2, allowedDestinations: [seller, other] }), /version/],
    ['another asset', rule({ version: 4, asset: 'EURC', allowedDestinations: [other] }), /the rule is for the asset EURC, but this server pays in USDC/],
    ['one that has ended', rule({ version: 4, allowedDestinations: [other], expiresAt: '2026-02-01T00:00:00Z' }), /expired/],
    ['one that has not begun', rule({ version: 4, allowedDestinations: [other], notBefore: '2099-01-01T00:00:00Z' }), /not valid yet/],
    ['half-written', whole.slice(0, whole.length / 2), /./],
    ['empty', '', /./],
    ['something else', '{"policy":{},"signature":7}', /./],
  ];
  for (const [what, file, why] of cases) {
    w.put(file);
    await notPaid(w, why).catch((error: Error) => assert.fail(`${what}: ${error.message}`));
  }
  rmSync(w.policyFile);
  await notPaid(w, /./);
  // What was bought is answered from the ledger all the while.
  const again = await w.pay('/report', 'before');
  assert.deepEqual([again.replayed, again.delivered], [true, true]);
  assert.deepEqual(w.taken, []);

  w.put(rule({ version: 4, allowedDestinations: [other] }));
  assert.equal((await w.pay('/other', 'after')).delivered, true);
  assert.equal(chain.transfers, 2);
  w.ledger.close();
});

test('an older rule put back is refused even if nothing was ever paid under the newer one', async () => {
  const w = await world(rule({ allowedDestinations: [seller, other] }));
  w.put(rule({ version: 2 }));
  assert.match((await w.pay('/other', 'x')).reason!, new RegExp(other));
  w.put(rule({ allowedDestinations: [seller, other] }));
  await notPaid(w, /version 1 is older than version 2/);
  w.put(rule({ version: 2 }));
  assert.equal((await w.pay('/report', 'y')).delivered, true);
  w.ledger.close();
});

test('a payment open across a change of rule is recovered as before, from the chain, and is not sent twice', async () => {
  const w = await world(undefined, undefined, { httpTimeoutMs: 60_000, submitTimeoutMs: 4000 });
  facilitator.mode = 'hang_after_execute'; // settled, and the answer lost
  let reachable = false;
  const read = chain.authorizationUsed.bind(chain);
  chain.authorizationUsed = async (...args) => {
    if (!reachable) throw new Error('the chain does not answer');
    return read(...args);
  };
  onEnd(() => void (chain.authorizationUsed = read));
  const lost = await w.pay('/report', 'lost');
  assert.equal(lost.state, 'unknown', JSON.stringify(lost));
  facilitator.mode = 'ok';

  // Another id, which does not name that seller; then a file that nothing can be paid under.
  for (const file of [rule({ id: 'pol_next', allowedDestinations: [other] }), 'half a ru']) {
    w.put(file);
    const again = await w.pay('/report', 'lost');
    assert.deepEqual([again.state, again.replayed, again.ask_again], ['unknown', true, 'check-status']);
  }
  reachable = true;
  await w.service.recover();
  const [payment] = w.ledger.all();
  assert.deepEqual([payment!.state, payment!.submissions, payment!.policyId], ['completed', 1, 'pol_agent']);
  assert.equal(payment!.history.at(-1)!.source, 'verified');
  assert.deepEqual([facilitator.settleCalls, chain.transfers, w.journal.entries.length], [1, 1, 1]);
  w.ledger.close();
});

test('a payment under way keeps the rule it was decided under, while the next one has the new rule', async () => {
  const w = await world();
  // The first is held at the facilitator until the second has been paid under another rule.
  const settle = facilitator.settle.bind(facilitator);
  let go!: () => void;
  const held = new Promise<void>((resolve) => (go = resolve));
  let reached!: () => void;
  const atFacilitator = new Promise<void>((resolve) => (reached = resolve));
  let calls = 0;
  facilitator.settle = async (payload) => {
    calls += 1;
    if (calls === 1) {
      reached();
      await held;
    }
    return settle(payload);
  };
  try {
    const first = w.pay('/report', 'first');
    await atFacilitator;
    w.put(rule({ id: 'pol_next', allowedDestinations: [other] }));
    const second = await w.pay('/other', 'second');
    go();
    assert.equal(second.delivered, true, JSON.stringify(second));
    assert.equal((await first).delivered, true);
  } finally {
    go();
    facilitator.settle = settle;
  }
  assert.deepEqual(w.ledger.all().map((payment) => [payment.request.intentId, payment.policyId, payment.submissions]), [['first', 'pol_agent', 1], ['second', 'pol_next', 1]]);

  w.ledger.close();
});

/** One payment held while it asks its price, another made under `next` meanwhile, and then the first let go. */
async function acrossTheQuestion(next: SignedPolicy) {
  let hold: Promise<void> | undefined;
  let asked!: () => void;
  const waiting = new Promise<void>((resolve) => (asked = resolve));
  const w = await world(undefined, async (input, init) => {
    const held = hold;
    hold = undefined;
    if (held) {
      asked();
      await held;
    }
    return fetch(input, init);
  });
  let go!: () => void;
  hold = new Promise<void>((resolve) => (go = resolve));
  const first = w.pay('/report', 'first');
  await waiting;
  w.put(next);
  assert.equal((await w.pay('/other', 'second')).delivered, true);
  go();
  return { w, first: await first };
}

test('a payment whose price is still being asked when the rule changes is decided and signed for under the rule it began with', async () => {
  // The new rule has an id of its own and does not name the first seller: the first is still paid, under its own rule.
  const { w, first } = await acrossTheQuestion(rule({ id: 'pol_next', allowedDestinations: [other] }));
  assert.equal(first.delivered, true, JSON.stringify(first));
  assert.deepEqual(w.journal.entries.map((entry) => `${entry.policyId}/${entry.policyVersion}`), ['pol_next/1', 'pol_agent/1']);
  w.ledger.close();
});

test('and if a newer version of the same id was used meanwhile, it is refused and nothing is signed: an older version is not paid under once a newer one was', async () => {
  const { w, first } = await acrossTheQuestion(rule({ version: 2, allowedDestinations: [other] }));
  assert.deepEqual([first.state, first.delivered], ['rejected', false]);
  assert.match(first.reason!, /version 1 is older than version 2/);
  assert.deepEqual(w.journal.entries.map((entry) => entry.policyVersion), [2]);
  w.ledger.close();
});

test('many payments at once across a change: every one is paid under one whole rule, and none twice', async () => {
  const w = await world();
  const before = Array.from({ length: 4 }, (_, n) => w.pay('/report', `a${n}`));
  w.put(rule({ version: 2, allowedDestinations: [seller, other] }));
  const answers = await Promise.all([...before, ...Array.from({ length: 4 }, (_, n) => w.pay('/other', `b${n}`))]);
  // The money first: whatever else a slow machine makes of this, it still says whether anything was paid twice.
  assert.deepEqual([chain.transfers, w.ledger.all().map((payment) => payment.submissions)], [8, Array(8).fill(1)], JSON.stringify(answers));
  assert.deepEqual(answers.map((answer) => answer.delivered), Array(8).fill(true), JSON.stringify(answers));
  // The signer's count and the ledger agree on the version of each.
  assert.deepEqual(w.journal.entries.map((entry) => entry.policyVersion).sort(), w.ledger.all().map((payment) => payment.policyVersion).sort());
  w.ledger.close();
});

// ---------------------------------------------------------------------------
// The server as a process
// ---------------------------------------------------------------------------

/** The server, started as an agent tool starts it, with a client connected. */
async function start(entry: string[], env: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: entry, env, stderr: 'pipe' });
  onEnd(() => transport.close());
  const log = { text: '' };
  transport.stderr!.on('data', (chunk) => (log.text += chunk));
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(transport).catch((error: Error) => assert.fail(`the server did not start: ${error.message}\n${log.text}`));
  const pay = async (url: string, intent_id: string) => {
    const answer = (await client.callTool({ name: 'pay', arguments: { url, max_amount: '0.02', intent_id } })) as { content: Array<{ text: string }> };
    return JSON.parse(answer.content[0]!.text) as { state: string; reason?: string; delivered: boolean };
  };
  return { client, log, pay };
}

test('the real process: a new rule needs no restart, a bad one is not paid under, and the public key is not read again', REAL_PROCESS, async () => {
  const f = files();
  const signer = await startSigner();
  // No chain answers at this address. The payments are answered by the facilitator, and stay to be confirmed.
  const env = { ANCHOR_SIGNER_URL: signer.url, POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, LEDGER_PATH: f.ledgerPath, RPC_URL: 'http://127.0.0.1:9' };
  const { client, log, pay } = await start([join(SRC, 'main.ts')], env);
  assert.match((await pay(`${shop.origin}/other`, 'one')).reason!, new RegExp(other));

  f.put(rule({ version: 2, allowedDestinations: [seller, other] }));
  assert.equal((await pay(`${shop.origin}/other`, 'one')).delivered, true);
  assert.match(log.text, /rule: another rule is in force from here on\. This server was not restarted, and checked it as at a start\n.*rule pol_agent, version 2: up to 0\.02 USDC per payment/);

  // Both files replaced, the rule and the key it is signed by: a start would take them. A running server holds its key.
  const own = JSON.stringify(rule({ version: 3, anySeller: true, maxTotal: '900000000' }, agent.privateKey));
  f.put(own);
  writeFileSync(f.publicKeyFile, agent.publicKey.export({ type: 'spki', format: 'pem' }));
  const planted = await pay(`${shop.origin}/other`, 'two');
  assert.deepEqual([planted.state, planted.delivered], ['not_paid', false]);
  assert.match(planted.reason!, /policy signature is not valid/);
  assert.equal(signer.journal.entries.length, 1);

  f.put(rule({ version: 3, allowedDestinations: [other] }));
  assert.equal((await pay(`${shop.origin}/other`, 'two')).delivered, true);
  assert.equal(signer.journal.entries.length, 2);
  await client.close();
});

test('the real process, waiting for a ledger: it takes it over under the rule of that moment, and not under a version older than the last writer used', REAL_PROCESS, async () => {
  const f = files();
  const signer = await startSigner();
  const env = { ANCHOR_SIGNER_URL: signer.url, POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, LEDGER_PATH: f.ledgerPath, RPC_URL: 'http://127.0.0.1:9' };
  const first = await start([join(SRC, 'main.ts')], env);
  const second = await start([join(SRC, 'main.ts')], env);
  f.put(rule({ version: 2, allowedDestinations: [other] }));
  assert.equal((await first.pay(`${shop.origin}/other`, 'one')).delivered, true);
  await first.client.close();

  // The rule the second server was started with is back in the file: the same bytes, and used no more.
  f.put(rule());
  const old = await second.pay(`${shop.origin}/report`, 'two');
  assert.equal(old.state, 'not_paid', JSON.stringify(old));
  assert.equal(signer.journal.entries.length, 1);

  f.put(rule({ version: 2, allowedDestinations: [other] }));
  assert.equal((await second.pay(`${shop.origin}/other`, 'three')).delivered, true, second.log.text);
  assert.deepEqual(signer.journal.entries.map((entry) => entry.policyVersion), [2, 2]);
  await second.client.close();
});

test('where funds are real, a changed rule is held to everything a start looks at: the ledgers on record and the endpoint', REAL_PROCESS, async () => {
  // As the tests of real funds start one: a home of its own, a stand-in endpoint, and nothing that could sign.
  const f = files();
  const home = mkdtempSync(join(tmpdir(), 'rule-home-'));
  const entry = join(home, 'entry.ts');
  writeFileSync(entry, `import { serve } from ${JSON.stringify(pathToFileURL(join(SRC, 'serve.ts')).href)};\nawait serve({ env: process.env, home: process.argv[2] });\n`);
  const rpc = await new FakeRpc().start();
  try {
    rpc.chainId = 8453;
    const env = { ANCHOR_NETWORK: 'base-mainnet', ANCHOR_SIGNER_URL: 'http://127.0.0.1:9', POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, RPC_URL: rpc.url };
    const { client, log, pay } = await start([entry, home], env);
    const url = `${shop.origin}/report`;
    assert.match((await pay(url, 'x')).reason!, /signer/);

    f.put(rule({ version: 2 }));
    rpc.chainId = 84532;
    assert.match((await pay(url, 'x')).reason!, /the RPC endpoint answers for chain 84532, but base-mainnet is chain 8453/);
    rpc.chainId = 8453;
    rpc.noFinalizedTag = true;
    assert.match((await pay(url, 'x')).reason!, /could not be read at the finalized block/);
    rpc.noFinalizedTag = false;
    assert.doesNotMatch(log.text, /another rule is in force/);

    // Right: the rule is taken, and there is still no signer.
    assert.match((await pay(url, 'x')).reason!, /signer/);
    assert.match(log.text, /another rule is in force/);

    // A ledger that is on record and is gone.
    const recorded = join(home, 'real-funds.registry', 'polygon.json');
    const like = JSON.parse(readFileSync(join(home, 'real-funds.registry', 'base-mainnet.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(recorded, JSON.stringify(like).replaceAll('base-mainnet', 'polygon').replaceAll('eip155:8453', 'eip155:137'));
    f.put(rule({ version: 3 }));
    const gone = await pay(url, 'x');
    assert.equal(gone.state, 'not_paid');
    assert.match(gone.reason!, /^the rule was changed and the new one cannot be used: .*polygon/);
    await client.close();
  } finally {
    rpc.close();
  }
});
