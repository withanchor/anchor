/**
 * The payment server paying over MPP on Tempo, in place of x402.
 *
 * Real in these tests: the server's settings, the tools, the engine, the
 * ledger, the MPP adapter, the link to the separate signer and the signer
 * itself, which checks the rule and keeps its own count. One group starts
 * the real entry point (`src/main.ts`) as a child process and talks to it
 * with the official MCP client. The wallet key is held by the signer in
 * this process and by nothing else.
 *
 * Faked: the seller and the chain (the MPP package's test fakes), and for
 * the comparison with x402 the facilitator and its chain. No network is
 * touched, and nothing here says how Tempo or a real seller behaves.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signApproval, signPolicy, type Policy, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { MPP_NETWORKS, signingHash, tempoChainReaderFor, type TempoTransfer } from '@withanchor/mpp';
import { FakeTempo, MODERATO, NETWORK as TEMPO, OUSD, startMppSeller, type MppSeller } from '@withanchor/mpp/testing';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, NETWORK as BASE_SEPOLIA, startSeller, USDC, type Seller } from '@withanchor/x402/testing';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { ConfigError, loadConfig, PaymentService, protocolOf, servedOverMpp, signerLink, tempoSignerLink, toolDefinitions, type Alert, type Alerts, type PaymentServiceOptions } from '../src/index.ts';
import { endChildren, onEnd, REAL_PROCESS, runToEnd } from './processes.ts';

const walletKey = generatePrivateKey();
const buyer = privateKeyToAccount(walletKey);
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const PRICE = '10000'; // 0.01 OUSD

let chain: FakeTempo;
let shop: MppSeller;
let report: string;
/** Every Tempo transfer the wallet key signed. */
const signed: TempoTransfer[] = [];
let typedDataSignatures = 0;
const listeners: Listening[] = [];
/** What the services under test logged, for a test that fails. */
const logs: string[] = [];

/** A separate signer on a port of its own, holding the test wallet. `tempo: false` is a signer from before it could sign on Tempo. */
async function startSigner(over: { tempo?: boolean } = {}) {
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'mcp-mpp-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = new Signer({
    address: buyer.address,
    signTypedData: (args) => {
      typedDataSignatures += 1;
      return buyer.signTypedData(args);
    },
    ...(over.tempo === false
      ? {}
      : {
          signTempoTransfer: (transfer: TempoTransfer) => {
            signed.push(transfer);
            return buyer.sign({ hash: signingHash(transfer) });
          },
        }),
    pinned: developer.publicKey,
    realFunds: false,
    journal,
  });
  const listening = await listen(signer, { port: 0 });
  listeners.push(listening);
  return Object.assign(listening, { journal });
}

before(async () => {
  chain = await new FakeTempo().start();
  shop = await startMppSeller(chain, [
    { path: '/report', amount: PRICE, recipient: seller, body: { report: 'the answer is 42' } },
    { path: '/pays-a-stranger', amount: PRICE, recipient: stranger, body: {} },
    { path: '/dear', amount: '500000', recipient: seller, body: {} },
    { path: '/buyer-pays-fee', amount: PRICE, recipient: seller, body: { report: 'the answer is 42' }, feePayer: false },
    { path: '/ask', method: 'POST', amount: PRICE, recipient: seller, body: { answer: 'yes' } },
  ]);
  report = `${shop.origin}/report`;
});

after(() => {
  shop.close();
  chain.close();
  for (const listening of listeners) listening.close();
});

afterEach(endChildren);

beforeEach(() => {
  shop.mode = 'ok';
  chain.now = Math.floor(Date.now() / 1000);
  chain.included.length = 0;
  signed.length = 0;
  typedDataSignatures = 0;
  logs.length = 0;
});

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_agent',
  version: 1,
  agentId: 'agent',
  asset: 'OUSD',
  maxPerPayment: '20000', // 0.02
  maxTotal: '1000000',
  allowedDestinations: [seller],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2100-01-01T00:00:00Z',
  ...over,
});
const rule = (over: Partial<Policy> = {}): SignedPolicy => signPolicy(policy(over), developer.privateKey);

const newLedgerPath = () => join(mkdtempSync(join(tmpdir(), 'mcp-mpp-')), 'mcp.ledger.jsonl');
const newResponsesDir = () => join(mkdtempSync(join(tmpdir(), 'mcp-mpp-kept-')), 'responses');

/** A payment service on the fake Tempo chain, given what serve.ts gives it: a link to the signer in place of a key. */
async function world(over: { rule?: Partial<Policy>; signer?: Parameters<typeof startSigner>[0]; service?: Partial<PaymentServiceOptions> } = {}) {
  const ledgerPath = newLedgerPath();
  const ledger = new Ledger(ledgerPath, MODERATO);
  const signedPolicy = rule(over.rule);
  const running = await startSigner(over.signer);
  const link = tempoSignerLink({ url: running.url, network: MODERATO, signedPolicy, publicKey: developer.publicKey });
  const service = new PaymentService({
    mpp: { signer: link.signer, chain: tempoChainReaderFor(MODERATO, chain.url) },
    signerReady: link.ready,
    ledger,
    developerPublicKey: developer.publicKey,
    signedPolicy,
    network: TEMPO,
    asset: OUSD,
    assetLabel: 'OUSD',
    decimals: 6,
    httpTimeoutMs: 500,
    // Nothing here waits for this limit. A look at the chain that a busy machine makes pass it says nothing of the payment, which then rightly stays open.
    submitTimeoutMs: 30_000,
    recoverEveryMs: 0,
    responsesDir: newResponsesDir(),
    log: (line) => logs.push(line),
    ...over.service,
  });
  return { ledger, ledgerPath, service, signedPolicy, signer: running };
}

// --- Settings --------------------------------------------------------------

test('settings: a Tempo network is chosen by name like any other, and it is paid on over MPP', () => {
  const settings = { POLICY_FILE: 'rule.json', POLICY_PUBLIC_KEY_FILE: 'key.pem' };
  const config = loadConfig({ ...settings, ANCHOR_NETWORK: 'tempo-moderato' });
  assert.equal(config.network, MPP_NETWORKS['tempo-moderato']);
  assert.equal(protocolOf(config.network), 'mpp');
  // The settings have the shape they had: how sellers are paid is read off the network, and is no setting.
  assert.ok(!('protocol' in config));
  assert.equal(config.rpcUrl, MODERATO.rpcUrl);
  assert.equal(config.ledgerPath, 'mcp.ledger.jsonl');
  assert.equal(loadConfig({ ...settings, ANCHOR_NETWORK: 'tempo-moderato', RPC_URL: 'http://127.0.0.1:9' }).rpcUrl, 'http://127.0.0.1:9');

  // Every other network is paid on over x402, as before, and none is the default but Base Sepolia.
  assert.equal(protocolOf(loadConfig(settings).network), 'x402');
  assert.equal(loadConfig(settings).network, networkNamed('base-sepolia'));
  assert.equal(protocolOf(loadConfig({ ...settings, ANCHOR_NETWORK: 'base-sepolia' }).network), 'x402');
  // A copy of a Tempo network is not that network: only the listed object is paid on over MPP.
  assert.equal(protocolOf({ ...MODERATO }), 'x402');

  // A name on neither list is refused, and the refusal names both lists.
  for (const name of ['tempo', 'tempo-mainnet', 'TEMPO-MODERATO', 'tempo:42431', '42431']) {
    assert.throws(
      () => loadConfig({ ...settings, ANCHOR_NETWORK: name }),
      (error: Error) => error instanceof ConfigError && /unknown network/.test(error.message) && /base-sepolia/.test(error.message) && /tempo-moderato/.test(error.message) && /ANCHOR_NETWORK/.test(error.message),
      name,
    );
  }

  // No Tempo network with real funds is on the list, so none can be chosen. And were one listed, this
  // server would not pay on it: its guards for real funds are written for the x402 list.
  assert.ok(Object.values(MPP_NETWORKS).every((network) => !network.realFunds && network.support === 'test'));
  assert.equal(servedOverMpp(MODERATO), MODERATO);
  for (const real of [{ realFunds: true }, { support: 'untested' as const }, { support: 'proven' as const }, { realFunds: true, support: 'proven' as const }]) {
    assert.throws(() => servedOverMpp({ ...MODERATO, name: 'tempo-made-up', ...real }), (error: Error) => error instanceof ConfigError && /tempo-made-up is a network with real funds, and this server does not pay over MPP where funds are real/.test(error.message));
  }

  // A wallet key beside the server stops it on Tempo as anywhere.
  assert.throws(() => loadConfig({ ...settings, ANCHOR_NETWORK: 'tempo-moderato', EVM_PRIVATE_KEY: 'x' }), ConfigError);
});

// --- The service -----------------------------------------------------------

test('quote: the price of an MPP URL, in OUSD, and nothing is signed', async () => {
  const w = await world();
  const quote = await w.service.quote(report);
  assert.deepEqual(quote, { status: 'priced', url: report, price: '0.01', asset: 'OUSD', amount_units: PRICE, pay_to: seller, network: TEMPO, token: OUSD, protocol: 'mpp' });
  assert.equal(signed.length, 0);
  assert.equal(w.ledger.all().length, 0);

  const nothing = await w.service.quote(`${shop.origin}/nothing-here`);
  assert.equal(nothing.status, 'unavailable');
});

test('pay: one payment over MPP, signed by the signer, delivered, and confirmed from the chain', async () => {
  const w = await world();
  const answer = await w.service.pay(report, '0.02', { intentId: 'order-1' });
  assert.equal(answer.state, 'submitted');
  assert.equal(answer.delivered, true);
  assert.equal(answer.price, '0.01');
  assert.equal(answer.asset, 'OUSD');
  assert.equal(answer.pay_to, seller);
  assert.deepEqual(JSON.parse(answer.content!), { report: 'the answer is 42' });
  assert.equal(signed.length, 1, 'the wallet key signed one transfer');
  assert.equal(typedDataSignatures, 0, 'and no x402 authorisation');
  assert.equal(chain.included.length, 1);
  assert.equal(chain.included[0]!.transfer.from.toLowerCase(), buyer.address.toLowerCase());
  assert.equal(chain.included[0]!.receiver, seller.toLowerCase());
  assert.equal(chain.included[0]!.transfer.value, 10000n);

  await w.service.recover();
  const [payment] = w.ledger.all();
  assert.equal(payment!.state, 'completed', logs.join(' | '));
  assert.equal(payment!.provider, 'mpp');
  assert.equal(payment!.verifiedRef, chain.included[0]!.hash);
  assert.equal(payment!.request.asset, 'OUSD');

  // The same purchase asked for again is answered from the ledger: nothing is signed or sent.
  const again = await w.service.pay(report, '0.02', { intentId: 'order-1' });
  assert.equal(again.state, 'completed');
  assert.equal(again.replayed, true);
  assert.equal(again.reference, answer.reference);
  assert.equal(signed.length, 1);
  assert.equal(chain.included.length, 1);
  assert.equal(w.ledger.all().length, 1);

  // Another purchase of the same URL is another payment, as over x402.
  const second = await w.service.pay(report, '0.02', { intentId: 'order-2' });
  assert.equal(second.state, 'submitted');
  assert.equal(chain.included.length, 2);
  assert.notEqual(chain.included[1]!.transfer.nonce, chain.included[0]!.transfer.nonce);
});

test('a wallet that runs low on Tempo: one alert when a payment takes it below the level, from the balance each payment already reads', async () => {
  const sent: Alert[] = [];
  const alerts: Alerts = { send: (alert) => void sent.push(alert), deliver: async () => ({ delivered: true }), flush: async () => {}, destination: 'hooks.example.com' };
  // 0.105 OUSD, and the rule allows 0.02 a payment: the level is five of those, 0.1. This chain takes each payment off what the wallet holds.
  chain.balances.set(buyer.address.toLowerCase(), 105_000n);
  try {
    const w = await world({ service: { alerts } });
    for (const order of ['first', 'second', 'third']) {
      const answer = await w.service.pay(report, '0.02', { intentId: `low-${order}` });
      assert.ok(answer.state === 'submitted' || answer.state === 'completed', `${order}: ${answer.state}`);
    }
    assert.equal(chain.balances.get(buyer.address.toLowerCase()), 75_000n);
    const low = sent.filter((alert) => alert.event === 'wallet.low');
    assert.equal(low.length, 1, 'one alert for the crossing, not one for each payment after it');
    assert.equal(
      low[0]!.text,
      `the wallet ${buyer.address} holds about 0.095 OUSD after a payment of 0.01 OUSD, less than the 0.1 OUSD it is to be refilled at. ` +
        'Payments go on until it holds less than a price. Where to send more, and what it holds now: npx @withanchor/cli wallet',
    );
  } finally {
    chain.balances.delete(buyer.address.toLowerCase());
  }
});

test('the rule decides: a recipient it does not name and a price above it are refused, and nothing is signed', async () => {
  const w = await world();
  const credentialsBefore = shop.credentials;
  const toStranger = await w.service.pay(`${shop.origin}/pays-a-stranger`, '1');
  assert.equal(toStranger.state, 'rejected');
  assert.match(toStranger.reason!, /is not on the allowed list/);
  const dear = await w.service.pay(`${shop.origin}/dear`, '1');
  assert.equal(dear.state, 'rejected');
  const overMaximum = await w.service.pay(report, '0.001');
  assert.equal(overMaximum.state, 'rejected');
  assert.match(overMaximum.reason!, /above your maximum of 0\.001 OUSD/);
  assert.equal(signed.length, 0);
  assert.equal(chain.included.length, 0);
  assert.equal(shop.credentials, credentialsBefore, 'the seller was sent no credential');
});

test('under a rule that may pay any seller: a recipient on no list is paid over MPP, and a price above the rule is still refused', async () => {
  const w = await world({ rule: { anySeller: true, allowedDestinations: [] } });
  const before = signed.length;
  const toStranger = await w.service.pay(`${shop.origin}/pays-a-stranger`, '1');
  assert.equal(toStranger.state, 'submitted', toStranger.reason);
  assert.equal(toStranger.pay_to, stranger);
  assert.equal(signed.length, before + 1);
  assert.equal(signed.at(-1)!.to.toLowerCase(), stranger.toLowerCase());

  const dear = await w.service.pay(`${shop.origin}/dear`, '1');
  assert.equal(dear.state, 'rejected');
  assert.match(dear.reason!, /per-payment limit/);
  assert.equal(signed.length, before + 1);
});

test('a POST above the amount that needs a person, over MPP: paid on an approval for that body, once, and on no other', async () => {
  const given: SignedApproval[] = [];
  const w = await world({ rule: { approveAbove: '5000' }, service: { approvals: () => given } });
  const url = `${shop.origin}/ask`;
  const body = '{"query":"one question"}';
  const ask = (text: string, intentId?: string) => w.service.pay(url, '1', { method: 'POST', body: new TextEncoder().encode(text), ...(intentId === undefined ? {} : { intentId }) });
  const yes = (text: string) => {
    const now = Date.now();
    return signApproval(
      {
        id: `apr_${randomUUID()}`,
        policyId: w.signedPolicy.policy.id,
        policyVersion: w.signedPolicy.policy.version,
        network: TEMPO,
        resource: url,
        method: 'POST',
        bodySha256: createHash('sha256').update(text).digest('hex'),
        destination: seller,
        amount: PRICE,
        asset: 'OUSD',
        approvedAt: new Date(now - 1000).toISOString(),
        expiresAt: new Date(now + 600_000).toISOString(),
      },
      developer.privateKey,
    );
  };

  const refused = await ask(body);
  assert.equal(refused.approval_needed, true, refused.reason);
  assert.equal(refused.approve_with, `npx @withanchor/cli approve ${refused.reference} --data-file FILE`);
  given.push(yes(`${body}\n`));
  assert.equal((await ask(body)).state, 'rejected', 'an approval for the same words and a line end is for another body');
  assert.equal(signed.length, 0);

  given.push(yes(body));
  const paid = await ask(body);
  assert.equal(paid.state, 'submitted', paid.reason);
  assert.equal(shop.lastBody!.toString('utf8'), body);
  assert.equal(signed.length, 1);
  // Asked again, the same purchase is the answer. A new purchase of the same thing finds the approval used.
  assert.equal((await ask(body)).reference, paid.reference);
  const another = await ask(body, 'another-one');
  assert.equal(another.state, 'rejected');
  assert.match(another.reason!, /already been used/);
  assert.equal(signed.length, 1);
});

test('a seller that does not pay the fee: the price holds the most the fee can cost, and the maximum, the rule, the signer and the ledger count it', async () => {
  const url = `${shop.origin}/buyer-pays-fee`;
  // A rule with room for the price and one unit too little for the fee.
  const tight = await world({ rule: { maxPerPayment: '10575' } });
  const quote = await tight.service.quote(url);
  assert.deepEqual(quote, { status: 'priced', url, price: '0.010576', asset: 'OUSD', amount_units: '10576', fee_ceiling: '0.000576', fee_ceiling_units: '576', pay_to: seller, network: TEMPO, token: OUSD, protocol: 'mpp' });

  // The agent's maximum is for what could leave the wallet, not for the seller's price alone.
  const overMaximum = await tight.service.pay(url, '0.01');
  assert.equal(overMaximum.state, 'rejected');
  assert.match(overMaximum.reason!, /0\.010576 OUSD.*above your maximum of 0\.01 OUSD/);
  // And so is the rule's.
  const overRule = await tight.service.pay(url, '0.02');
  assert.equal(overRule.state, 'rejected');
  assert.equal(signed.length, 0);
  assert.equal(chain.included.length, 0);

  const w = await world({ rule: { maxPerPayment: '10576', maxTotal: '21152' } });
  const heldBefore = chain.held(buyer.address);
  const answer = await w.service.pay(url, '0.010576', { intentId: 'fee-1' });
  assert.equal(answer.state, 'submitted', answer.reason);
  assert.equal(answer.delivered, true);
  assert.equal(answer.price, '0.010576');
  assert.equal(answer.amount_units, '10576');
  // One transaction, in the form whose fee the wallet pays, moving the seller's price.
  assert.equal(signed.length, 1);
  assert.equal(signed[0]!.form, 'self-paid');
  assert.equal(chain.included.length, 1);
  assert.equal(chain.included[0]!.transfer.value, 10000n);
  assert.equal(chain.included[0]!.feePayer, undefined);
  const spent = heldBefore - chain.held(buyer.address);
  assert.ok(spent > 10000n && spent <= 10576n, `the wallet is down by ${spent}`);
  // The signer counted what the ledger did.
  assert.equal(w.ledger.all()[0]!.request.amount, '10576');
  assert.equal(w.signer.journal.entries.at(-1)!.value, '10576');

  await w.service.recover();
  assert.equal(w.ledger.all()[0]!.state, 'completed', logs.join(' | '));
  // A second one fits the total to the unit; a third does not, by the server's count and by the signer's.
  assert.equal((await w.service.pay(url, '0.010576', { intentId: 'fee-2' })).state, 'submitted');
  const third = await w.service.pay(url, '0.010576', { intentId: 'fee-3' });
  assert.equal(third.state, 'rejected');
  assert.equal(signed.length, 2);
  assert.equal(chain.included.length, 2);
});

test('the signer checks the rule itself: a rule for another asset is refused by it, whatever the server holds', async () => {
  // The server is handed a rule for USDC and told its asset is called OUSD: a server that lies to itself. The signer still reads the rule.
  const w = await world({ rule: { asset: 'USDC' }, service: { assetLabel: 'USDC' } });
  const answer = await w.service.pay(report, '0.02');
  assert.equal(answer.state, 'failed');
  assert.match(answer.reason!, /signer refused/);
  assert.equal(signed.length, 0);
  assert.equal(chain.included.length, 0);
});

test('an answer lost after the seller broadcast: unknown, then completed from the chain, and never paid twice', async () => {
  const w = await world();
  shop.mode = 'drop_after_broadcast';
  const answer = await w.service.pay(report, '0.02', { intentId: 'order-1' });
  assert.equal(answer.state, 'unknown');
  assert.equal(answer.delivered, false);
  assert.equal(answer.ask_again, 'check-status');
  assert.equal(chain.included.length, 1, 'the money moved all the same');

  shop.mode = 'ok';
  // Asked for again while it is unknown: answered from the ledger, nothing signed, nothing sent.
  const meanwhile = await w.service.pay(report, '0.02', { intentId: 'order-1' });
  assert.equal(signed.length, 1);
  assert.equal(chain.included.length, 1);
  assert.notEqual(meanwhile.state, 'not_paid');

  await w.service.recover();
  assert.equal(w.ledger.all().length, 1);
  assert.equal(w.ledger.all()[0]!.state, 'completed');
  assert.equal(w.ledger.all()[0]!.verifiedRef, chain.included[0]!.hash);
  // And after the chain has confirmed it: still one transfer.
  const after = await w.service.pay(report, '0.02', { intentId: 'order-1' });
  assert.equal(after.state, 'completed');
  assert.equal(after.reference, answer.reference);
  assert.equal(signed.length, 1);
  assert.equal(chain.included.length, 1);
});

test('a seller that says paid and moves nothing: failed only once the chain\'s time is past the deadline', async () => {
  const w = await world();
  shop.mode = 'lie';
  const answer = await w.service.pay(report, '0.02');
  assert.equal(answer.state, 'submitted', 'a receipt is the seller\'s word');
  assert.equal(chain.included.length, 0);
  await w.service.recover();
  assert.equal(w.ledger.all()[0]!.state, 'submitted', 'not failed while the transaction could still be included');
  chain.now += 3600;
  await w.service.recover();
  assert.equal(w.ledger.all()[0]!.state, 'failed');
  assert.equal(chain.included.length, 0);
});

test('a signer that does not sign on Tempo: nothing is paid, and the answer says why', async () => {
  const w = await world({ signer: { tempo: false } });
  const answer = await w.service.pay(report, '0.02');
  assert.equal(answer.state, 'not_paid');
  assert.match(answer.reason!, /does not sign on tempo-moderato/);
  assert.equal(w.ledger.all().length, 0);
  assert.equal(chain.included.length, 0);
  // A price can still be asked.
  assert.equal((await w.service.quote(report)).status, 'priced');
});

test('no signer at all: nothing is paid, and a price can still be asked', async () => {
  const w = await world();
  w.signer.close();
  const answer = await w.service.pay(report, '0.02');
  assert.equal(answer.state, 'not_paid');
  assert.equal(w.ledger.all().length, 0);
  assert.equal((await w.service.quote(report)).status, 'priced');
});

test('a service is given what it pays over x402 with, or what it pays over MPP with: with neither it is not made', () => {
  const made = () =>
    new PaymentService({ ledger: new Ledger(newLedgerPath(), MODERATO), developerPublicKey: developer.publicKey, signedPolicy: rule(), network: TEMPO, asset: OUSD, assetLabel: 'OUSD', decimals: 6, responsesDir: newResponsesDir(), log: () => {} });
  assert.throws(made, TypeError);
});

test('the tools are the same three, and say what the server pays in and over', async () => {
  const w = await world();
  const tools = toolDefinitions(w.service);
  assert.deepEqual(tools.map((tool) => tool.name), ['quote', 'pay', 'read']);
  const text = JSON.stringify(tools);
  assert.match(text, /OUSD/);
  assert.match(text, /MPP on Tempo/);
  assert.match(text, /fee_ceiling/, 'the price tool says what a fee the wallet pays does to the price');
  assert.doesNotMatch(text, /x402|USDC|payment-identifier/);
  assert.deepEqual(w.service.unit, { label: 'OUSD', decimals: 6, protocol: 'mpp' });
});

// --- The same refusal over both protocols ------------------------------------

test('the same out-of-rule payment is refused over x402 and over MPP, by two rules that differ only in the asset', async () => {
  // One rule cannot govern both: a rule names one asset, and USDC on Base and OUSD on Tempo are two.
  const base = new FakeChain();
  const facilitator = new FakeFacilitator(base);
  const x402Shop: Seller = await startSeller(facilitator, [
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
    { path: '/dear', price: '$0.50', payTo: seller, body: {} },
  ]);
  try {
    const running = await startSigner();
    const usdcRule = rule({ asset: 'USDC' });
    const link = signerLink({ url: running.url, network: networkNamed('base-sepolia'), signedPolicy: usdcRule, publicKey: developer.publicKey });
    const overX402 = new PaymentService({
      signer: link.signer,
      signerReady: link.ready,
      chain: base,
      ledger: new Ledger(newLedgerPath()),
      developerPublicKey: developer.publicKey,
      signedPolicy: usdcRule,
      network: BASE_SEPOLIA,
      asset: USDC,
      assetLabel: 'USDC',
      decimals: 6,
      httpTimeoutMs: 500,
      submitTimeoutMs: 1000,
      recoverEveryMs: 0,
      responsesDir: newResponsesDir(),
      log: () => {},
    });
    const overMpp = (await world()).service;
    assert.deepEqual({ ...usdcRule.policy, asset: 'OUSD' }, policy(), 'the two rules differ in the asset and in nothing else');

    for (const path of ['/pays-a-stranger', '/dear']) {
      const x = await overX402.pay(`${x402Shop.origin}${path}`, '1');
      const m = await overMpp.pay(`${shop.origin}${path}`, '1');
      assert.equal(x.state, 'rejected', `x402 ${path}`);
      assert.equal(m.state, 'rejected', `MPP ${path}`);
      // The engine's reason, word for word but for the name of the asset.
      assert.equal(m.reason!.replaceAll('OUSD', 'USDC'), x.reason, path);
    }
    assert.equal(typedDataSignatures, 0);
    assert.equal(signed.length, 0);
    assert.equal(facilitator.settleCalls, 0);
    assert.equal(chain.included.length, 0);
  } finally {
    x402Shop.close();
  }
});

// --- The real process --------------------------------------------------------

function files(signedPolicy: SignedPolicy = rule()) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-mpp-real-'));
  const policyFile = join(dir, 'policy.signed.json');
  const publicKeyFile = join(dir, 'developer.public.pem');
  writeFileSync(policyFile, JSON.stringify(signedPolicy));
  writeFileSync(publicKeyFile, developer.publicKey.export({ type: 'spki', format: 'pem' }));
  return { dir, policyFile, publicKeyFile, ledgerPath: join(dir, 'mcp.ledger.jsonl') };
}

const env = (f: ReturnType<typeof files>, more: Record<string, string> = {}) => {
  // The server is never handed a wallet key, in these tests or anywhere.
  const { EVM_PRIVATE_KEY: _a, EVM_PRIVATE_KEY_MAINNET: _b, ANCHOR_NETWORK: _c, RPC_URL: _d, LEDGER_PATH: _e, ...clean } = process.env as Record<string, string>;
  return { ...clean, ANCHOR_NETWORK: 'tempo-moderato', POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, LEDGER_PATH: f.ledgerPath, RPC_URL: chain.url, ...more };
};

type ToolAnswer = { json: Record<string, any>; text: string };
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }> };
  const text = result.content[0]!.text;
  return { json: JSON.parse(text) as Record<string, any>, text };
}

test('the real process on Tempo: an MCP client quotes and pays over MPP, and no output holds a key', REAL_PROCESS, async () => {
  const f = files();
  const running = await startSigner();
  const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], env: env(f, { RECOVER_EVERY_SECONDS: '1', ANCHOR_SIGNER_URL: running.url }), stderr: 'pipe' });
  onEnd(() => transport.close());
  let stderr = '';
  transport.stderr!.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(transport);
  const outputs: string[] = [];
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['quote', 'pay', 'read']);
    assert.match(client.getInstructions() ?? '', /MPP/);
    outputs.push(JSON.stringify(tools), client.getInstructions() ?? '');

    const quote = await call(client, 'quote', { url: report });
    assert.equal(quote.json.price, '0.01');
    assert.equal(quote.json.asset, 'OUSD');
    assert.equal(quote.json.pay_to, seller);
    assert.equal(quote.json.protocol, 'mpp');

    const refused = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '1' });
    assert.equal(refused.json.state, 'rejected');
    assert.equal(signed.length, 0);

    const paid = await call(client, 'pay', { url: report, max_amount: '0.02' });
    assert.ok(paid.json.state === 'submitted' || paid.json.state === 'completed', paid.text);
    assert.equal(paid.json.delivered, true);
    assert.deepEqual(JSON.parse(paid.json.content), { report: 'the answer is 42' });
    assert.equal(signed.length, 1);
    assert.equal(chain.included.length, 1);
    outputs.push(quote.text, refused.text, paid.text);
  } finally {
    await client.close();
  }
  // The ledger the process wrote: one payment refused, one made, over MPP, bound to Tempo.
  const ledger = Ledger.read(f.ledgerPath, MODERATO);
  assert.equal(ledger.length, 2);
  assert.equal(ledger[0]!.state, 'rejected');
  assert.equal(ledger[1]!.provider, 'mpp');
  assert.ok(ledger[1]!.state === 'submitted' || ledger[1]!.state === 'completed');
  assert.match(stderr, /on tempo-moderato \(tempo:42431\)/);
  assert.match(stderr, /over MPP/);
  assert.doesNotMatch(stderr, /REAL FUNDS/);
  for (const output of [...outputs, stderr]) assert.ok(!output.toLowerCase().includes(walletKey.slice(2).toLowerCase()), 'the wallet key is in no output');
});

test('the real process on Tempo does not start with a rule for another asset, or on a ledger of another network', REAL_PROCESS, () => {
  const usdc = files(rule({ asset: 'USDC' }));
  const wrongRule = runToEnd(process.execPath, [MAIN], { env: env(usdc), input: '' });
  assert.equal(wrongRule.status, 1);
  assert.match(wrongRule.stderr, /the rule is for the asset USDC, but this server pays in OUSD/);

  // A ledger that was bound to Base Sepolia by an x402 server is not taken over by a Tempo one.
  const f = files();
  new Ledger(f.ledgerPath, networkNamed('base-sepolia')).close();
  const wrongLedger = runToEnd(process.execPath, [MAIN], { env: env(f), input: '' });
  assert.equal(wrongLedger.status, 1);
  assert.match(wrongLedger.stderr, /not started/);
  assert.match(wrongLedger.stderr, /eip155:84532|base-sepolia/);
});
