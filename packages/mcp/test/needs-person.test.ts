/**
 * One plain sentence when something needs the person.
 *
 * When a payment cannot be made for a reason only a person can fix, the
 * `pay` tool's note ends with one sentence in Anchor's own words and the one
 * command to run. Each test here reaches one such case through the real
 * path, as an MCP client does, and holds three things: the exact sentence,
 * that the note says to pass it on, and that the state, the outcome and
 * every other field of the answer are what they were before the sentence was
 * added. The sentences are written out here in full, not taken from the
 * code, so that a change of wording is a change of this file.
 *
 * Real: the tools, the service, the engine, the ledger, both adapters, the
 * link to the separate signer and the signer itself. Faked: the sellers, the
 * facilitator and the chains. No network is touched.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy, type Policy, type SignedPolicy } from '@withanchor/core';
import { signingHash, tempoChainReaderFor, type TempoTransfer } from '@withanchor/mpp';
import { FakeTempo, MODERATO, NETWORK as TEMPO, OUSD, startMppSeller, type MppSeller } from '@withanchor/mpp/testing';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, NETWORK, OTHER_NETWORK, startSeller, USDC, type Seller } from '@withanchor/x402/testing';
import { Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { askedNetworks } from '../src/asked-networks.ts';
import { PaymentService, runServer, sellerNotNamed, shortWallet, SIGNER_IS_OLD, signerIsOld, signerLink, tempoSignerLink, type PaymentServiceOptions, type RuleNeed, type ToolService } from '../src/index.ts';

/** Time enough for a slow machine, where a test is not about how long a payment waits. It holds nothing up: nothing waits for it. */
const PLENTY = 20_000;
/** How long a payment waits in a test where the facilitator never answers: long enough for a slow machine to have signed and asked by then. */
const NO_ANSWER_AFTER = 3000;

const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');

/** What every note says before the sentence, so that an agent knows whose it is. */
const PASS_ON = 'Pass this on to the person unchanged, and leave any command in it to them:';
/** Said of a rule, before the sentence: signing a new one is not all of it. */
/** A Tempo chain that is not on Anchor's list of networks. */
const OTHER_TEMPO_CHAIN = 4217;
const STATUS_SHOWS = 'the command for that is shown by: npx @withanchor/cli status';

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let tempo: FakeTempo;
let tempoShop: MppSeller;
let signatures = 0;
const listeners: Listening[] = [];
/** Every client a test connected, to be closed when it ends, however it ended. */
const clients: Client[] = [];

/** A separate signer on a port of its own. Each world gets one, with a count that starts where the test says. */
async function startSigner(over: { counted?: string; tempo?: boolean } = {}) {
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'needs-person-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  if (over.counted !== undefined) {
    journal.append({ network: NETWORK, realFunds: false, asset: 'USDC', payer: buyer.address, to: seller, value: over.counted, validBefore: Math.floor(Date.now() / 1000) + 60, nonce: `0x${'1'.padStart(64, '0')}`, policyId: 'pol_agent', policyVersion: 1 });
  }
  const signer = new Signer({
    address: buyer.address,
    signTypedData: (args) => {
      signatures += 1;
      return buyer.signTypedData(args);
    },
    ...(over.tempo
      ? {
          signTempoTransfer: (transfer: TempoTransfer) => {
            signatures += 1;
            return buyer.sign({ hash: signingHash(transfer) });
          },
        }
      : {}),
    pinned: developer.publicKey,
    realFunds: false,
    journal,
  });
  const listening = await listen(signer, { port: 0 });
  listeners.push(listening);
  return Object.assign(listening, { signer });
}

const rule = (over: Partial<Policy> = {}): SignedPolicy =>
  signPolicy(
    {
      id: 'pol_agent',
      version: 1,
      agentId: 'agent',
      asset: 'USDC',
      maxPerPayment: '20000', // 0.02
      maxTotal: '1000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
      ...over,
    },
    developer.privateKey,
  );

const scratch = (name: string) => mkdtempSync(join(tmpdir(), `needs-person-${name}-`));

/** A payment service on the test network over x402, given what serve.ts gives it: a link to the signer in place of a key. */
async function world(over: { rule?: Partial<Policy>; signer?: Parameters<typeof startSigner>[0]; service?: Partial<PaymentServiceOptions> } = {}) {
  const ledger = new Ledger(join(scratch('ledger'), 'mcp.ledger.jsonl'));
  const signedPolicy = rule(over.rule);
  const running = await startSigner(over.signer);
  const link = signerLink({ url: running.url, network: networkNamed('base-sepolia'), signedPolicy, publicKey: developer.publicKey });
  const service = new PaymentService({
    signer: link.signer,
    signerReady: link.ready,
    chain,
    ledger,
    developerPublicKey: developer.publicKey,
    signedPolicy,
    network: NETWORK,
    asset: USDC,
    assetLabel: 'USDC',
    decimals: 6,
    httpTimeoutMs: PLENTY,
    submitTimeoutMs: PLENTY,
    recoverEveryMs: 0,
    responsesDir: join(scratch('kept'), 'responses'),
    log: () => {},
    ...over.service,
  });
  return { ledger, service, running, client: await connect(service) };
}

/** The same on the fake Tempo chain, over MPP. */
async function tempoWorld(over: { rule?: Partial<Policy> } = {}) {
  const ledger = new Ledger(join(scratch('tempo-ledger'), 'mcp.ledger.jsonl'), MODERATO);
  const signedPolicy = rule({ asset: 'OUSD', ...over.rule });
  const running = await startSigner({ tempo: true });
  const link = tempoSignerLink({ url: running.url, network: MODERATO, signedPolicy, publicKey: developer.publicKey });
  const service = new PaymentService({
    mpp: { signer: link.signer, chain: tempoChainReaderFor(MODERATO, tempo.url) },
    signerReady: link.ready,
    ledger,
    developerPublicKey: developer.publicKey,
    signedPolicy,
    network: TEMPO,
    asset: OUSD,
    assetLabel: 'OUSD',
    decimals: 6,
    httpTimeoutMs: PLENTY,
    submitTimeoutMs: PLENTY,
    recoverEveryMs: 0,
    responsesDir: join(scratch('tempo-kept'), 'responses'),
    log: () => {},
  });
  return { ledger, service, running, client: await connect(service) };
}

/** The official client's transport, over two plain streams of newline-delimited JSON. */
class LineTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly toServer: PassThrough;
  private readonly fromServer: PassThrough;
  constructor(toServer: PassThrough, fromServer: PassThrough) {
    this.toServer = toServer;
    this.fromServer = fromServer;
  }
  async start() {
    createInterface({ input: this.fromServer }).on('line', (line) => this.onmessage?.(JSON.parse(line) as JSONRPCMessage));
  }
  async send(message: JSONRPCMessage) {
    this.toServer.write(JSON.stringify(message) + '\n');
  }
  async close() {
    this.toServer.end();
    this.onclose?.();
  }
}

async function connect(service: ToolService): Promise<Client> {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const started = runServer(service, toServer, fromServer);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const connected = client.connect(new LineTransport(toServer, fromServer));
  await started;
  await connected;
  clients.push(client);
  return client;
}

/** What `pay` answered: its note, and every other field of it. */
async function pay(client: Client, args: Record<string, unknown>): Promise<{ note: string; rest: Record<string, unknown>; isError: boolean }> {
  const result = (await client.callTool({ name: 'pay', arguments: args })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  assert.equal(result.content.length, 1);
  const { note, ...rest } = JSON.parse(result.content[0]!.text) as { note: string } & Record<string, unknown>;
  return { note, rest, isError: result.isError === true };
}

const nothingSigned = () => {
  assert.equal(signatures, 0, 'the signer signed');
  assert.equal(facilitator.verifyCalls, 0, 'the facilitator was asked to verify');
  assert.equal(facilitator.settleCalls, 0, 'the facilitator was asked to settle');
  assert.equal(chain.transfers, 0);
  assert.equal(tempo.included.length, 0);
};

/** The one payment a ledger holds. */
const only = (ledger: Ledger) => {
  const all = ledger.all();
  assert.equal(all.length, 1);
  return all[0]!;
};

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
    { path: '/half-dollar', price: '$0.50', payTo: seller, body: {} },
    // Priced on Base, where funds are real. Nothing in this file signs for it.
    { path: '/on-base', price: '$0.01', payTo: seller, body: {}, network: OTHER_NETWORK },
  ]);
  tempo = await new FakeTempo().start();
  tempoShop = await startMppSeller(tempo, [
    { path: '/buyer-pays-fee', amount: '10000', recipient: seller, body: { report: 'the answer is 42' }, feePayer: false },
    { path: '/seller-pays-fee', amount: '10000', recipient: seller, body: { report: 'the answer is 42' } },
    { path: '/on-another-tempo', amount: '10000', recipient: seller, body: {}, chainId: OTHER_TEMPO_CHAIN },
  ]);
});

after(() => {
  shop.close();
  tempoShop.close();
  tempo.close();
  for (const listening of listeners) listening.close();
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
});

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.balance = 10n ** 30n;
  chain.now = Math.floor(Date.now() / 1000);
  tempo.now = Math.floor(Date.now() / 1000);
  tempo.included.length = 0;
  tempo.balances.clear();
  signatures = 0;
});

// ---------------------------------------------------------------------------
// The signer
// ---------------------------------------------------------------------------

test('no signer is running: start it', async () => {
  const { client, ledger, running } = await world();
  running.close();
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
  assert.equal(
    note,
    `No payment was made: there is no signer to sign it. Nothing was signed, sent or recorded. ${PASS_ON} ` +
      'The signer is not running, so a person has to start it at a terminal: npx @withanchor/cli signer',
  );
  // Everything else is as it was.
  const { reason, ...others } = rest;
  assert.match(String(reason), /^the signer at http:\/\/127\.0\.0\.1:\d+ does not answer: .*\. A person starts it in a terminal$/);
  assert.deepEqual(others, { state: 'not_paid', delivered: false, ask_again: 'safe', ask_again_note: 'Safe to ask again: nothing was paid. It will say the same until a person starts the signer.' });
  assert.equal(isError, true);
  assert.equal(ledger.all().length, 0);
  nothingSigned();
});

test('the signer is paused: lift it', async () => {
  const { client, ledger, running } = await world();
  const paused = running.signer.pause();
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
  assert.equal(
    note,
    `No payment was made: payments are paused. Nothing was signed, sent or recorded. ${PASS_ON} ` +
      'Payments are paused, so a person has to lift the pause at a terminal: npx @withanchor/cli resume',
  );
  assert.deepEqual(rest, {
    state: 'not_paid',
    reason: `payments are paused, since ${paused.at}: the signer at ${running.url} signs nothing until a person resumes it`,
    delivered: false,
    ask_again: 'safe',
    ask_again_note: 'Safe to ask again: nothing was paid. It will say the same until a person lifts the pause.',
  });
  assert.equal(isError, true);
  assert.equal(ledger.all().length, 0);
  nothingSigned();
});

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

test('the rule has ended: sign a new one', async () => {
  const { client, ledger } = await world({ rule: { expiresAt: '2026-06-01T00:00:00Z' } });
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
  assert.equal(
    note,
    `Refused before anything was signed. Nothing was paid. ${PASS_ON} ` +
      `The rule ended at 2026-06-01T00:00:00Z, so a person has to sign a new one at a terminal; ${STATUS_SHOWS}`,
  );
  const payment = only(ledger);
  assert.deepEqual(rest, {
    state: 'rejected',
    intent_id: payment.request.intentId,
    ask_again: 'safe',
    ask_again_note: rest.ask_again_note,
    reason: 'policy has expired',
    reference: payment.id,
    price: '0.01',
    asset: 'USDC',
    amount_units: '10000',
    pay_to: seller,
    delivered: false,
  });
  assert.match(String(rest.ask_again_note), /^Safe to ask again: /);
  assert.equal(isError, true);
  nothingSigned();
});

test('the rule ends within a day: the payment is made all the same, and its note says to sign a new one', async () => {
  const now = Date.now();
  const ends = new Date(Math.floor(now / 1000) * 1000 + 3_600_000);
  const { client, ledger } = await world({ rule: { notBefore: new Date(now - 3 * 86_400_000).toISOString(), expiresAt: ends.toISOString() } });
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
  const warning =
    ` ${PASS_ON} The rule ends at ${ends.toISOString().replace('.000Z', 'Z')}, within a day, ` +
    `and nothing is paid after that until a person signs a new one at a terminal; ${STATUS_SHOWS}`;
  assert.equal(note, `Paid: the seller reported the transaction. The server confirms it on the chain by itself. Do not pay again for this.${warning}`);
  // It never stops, delays or fails a payment: this one was signed, sent and delivered.
  const payment = only(ledger);
  assert.equal(isError, false);
  assert.equal(rest.state, 'submitted');
  assert.equal(rest.ask_again, 'check-status');
  assert.equal(rest.delivered, true);
  assert.equal(rest.reason, undefined);
  assert.equal(rest.reference, payment.id);
  assert.match(String(rest.content), /the answer is 42/);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);

  // A refusal under that rule is not given the warning as well: one sentence, for what stopped it.
  const refused = await pay(client, { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01' });
  assert.doesNotMatch(refused.note, /The rule ends at/);
});

test('a rule with more than a day left says nothing of its end, and one signed for less than a day says it from its first payment', async () => {
  const now = Date.now();
  const paid = 'Paid: the seller reported the transaction. The server confirms it on the chain by itself. Do not pay again for this.';
  const long = await world({ rule: { notBefore: new Date(now - 86_400_000).toISOString(), expiresAt: new Date(now + 86_400_000 + 60_000).toISOString() } });
  assert.equal((await pay(long.client, { url: `${shop.origin}/report`, max_amount: '0.01' })).note, paid);
  const day = await world({ rule: { notBefore: new Date(now - 60_000).toISOString(), expiresAt: new Date(now - 60_000 + 86_400_000).toISOString() } });
  assert.match((await pay(day.client, { url: `${shop.origin}/report`, max_amount: '0.01' })).note, /The rule ends at \S+, within a day, /);
});

test('the rule names its sellers, and this one is not among them: add it', async () => {
  const { client, ledger } = await world();
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01' });
  assert.equal(
    note,
    `Refused before anything was signed. Nothing was paid. ${PASS_ON} ` +
      `The rule does not name ${stranger}, the address this seller is paid at, so it is paid only if a person adds it to the rule at a terminal; ${STATUS_SHOWS}`,
  );
  const payment = only(ledger);
  assert.deepEqual(rest, {
    state: 'rejected',
    intent_id: payment.request.intentId,
    ask_again: 'safe',
    ask_again_note: rest.ask_again_note,
    reason: `destination ${stranger} is not on the allowed list`,
    reference: payment.id,
    price: '0.01',
    asset: 'USDC',
    amount_units: '10000',
    pay_to: stranger,
    delivered: false,
  });
  assert.equal(isError, true);
  nothingSigned();
});

test("the rule's total is used up, by the ledger's count: sign a new one", async () => {
  // Room for one payment of 0.01 and no more.
  const { client, ledger } = await world({ rule: { maxTotal: '15000' } });
  const first = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01', intent_id: 'first' });
  assert.equal(first.rest.state, 'submitted');
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01', intent_id: 'second' });
  assert.equal(
    note,
    `Refused before anything was signed. Nothing was paid. ${PASS_ON} ` +
      `The rule has 0.005 USDC left of its total, too little for a payment of 0.01 USDC, so a person has to sign a rule with a new total at a terminal; ${STATUS_SHOWS}`,
  );
  const payment = ledger.all().at(-1)!;
  assert.deepEqual(rest, {
    state: 'rejected',
    intent_id: 'second',
    ask_again: 'safe',
    ask_again_note: rest.ask_again_note,
    reason: 'amount would exceed the total budget',
    reference: payment.id,
    price: '0.01',
    asset: 'USDC',
    amount_units: '10000',
    pay_to: seller,
    delivered: false,
  });
  assert.equal(isError, true);
  assert.equal(signatures, 1, 'only the first was signed');
});

test("the rule's total is used up, by the signer's count: sign a rule under a new id", async () => {
  // The signer has signed for the whole total already, in payments this ledger does not count.
  const { client, ledger } = await world({ rule: { maxTotal: '20000' }, signer: { counted: '20000' } });
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
  assert.equal(
    note,
    'Not paid. No money moved. The signer counts everything it has signed for under a rule, for good, payments that failed afterwards included. ' +
      `This server's ledger does not count those, so it allowed a payment the signer has no room for. ` +
      `Nothing this caller can do changes that, and asking again will be refused the same way: only a person can sign a rule. ${PASS_ON} ` +
      `By the signer's own count too little is left of the rule's total, so a person has to sign a rule with a new id and a new total at a terminal; ${STATUS_SHOWS}`,
  );
  const payment = only(ledger);
  assert.deepEqual(rest, {
    state: 'failed',
    intent_id: payment.request.intentId,
    attempt: 1,
    ask_again: 'safe',
    ask_again_note:
      "No money moved. Asking again will be refused the same way: the signer's count does not go down. Tell a person instead: only a person can sign a rule the signer has room under, " +
      'and "npx @withanchor/cli status" shows them the command.',
    reason: "the signer refused it: by its own count, this payment would pass the rule's total",
    reference: payment.id,
    price: '0.01',
    asset: 'USDC',
    amount_units: '10000',
    pay_to: seller,
    delivered: false,
  });
  assert.equal(isError, true);
  nothingSigned();
});

/** The two refusals of a signer from before 0.2.0, as it wrote them and as they end a payment, with Base's id. */
const OLD_SIGNER_SAYS = [
  'amount is above the hard cap of 0.1 USDC per payment on eip155:8453',
  'amount would pass the hard cap of 2 USDC in total on eip155:8453 (1.99 USDC already counted)',
];
const AT_THE_SIGNER = 'could not sign the authorisation: signer refused: ';

test("the signer that runs is from before 0.2.0 and holds to that version's limits: stop it and start it again", async () => {
  for (const refused of OLD_SIGNER_SAYS) {
    const { client, ledger, running } = await world();
    running.signer.sign = async () => ({ outcome: 'refused', reason: refused });
    const sentence =
      `${PASS_ON} The signer that is running is from an earlier version of Anchor and holds to that version's own limits, 0.10 USDC a payment and 2.00 USDC in all, ` +
      'so a person has to stop it with Ctrl+C in the terminal it runs in, and start it again there: npx @withanchor/cli signer';
    const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
    assert.equal(note, `Not paid. No money moved. ${sentence}`);
    assert.equal(rest.state, 'failed');
    assert.equal(rest.reason, `${AT_THE_SIGNER}${refused}`, 'what the signer said stays what it is');
    assert.equal(rest.ask_again, 'safe');
    assert.equal(isError, true);
    assert.equal(only(ledger).state, 'failed');
    // Asked until its attempts are used: what is on record says the same.
    for (let i = 0; i < 2; i++) await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
    const used = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
    assert.equal(used.rest.replayed, true);
    assert.ok(used.note.endsWith(sentence), used.note);
    assert.equal(ledger.all().length, 3);
    nothingSigned();
  }
});

test("only an old signer's whole refusal is taken for one: a part of it, or the words inside other words, is not", () => {
  for (const refused of OLD_SIGNER_SAYS) assert.equal(signerIsOld(AT_THE_SIGNER + refused), true, refused);
  assert.equal(signerIsOld(`${AT_THE_SIGNER}amount would pass the hard cap of 2 USDC in total on eip155:137 (2 USDC already counted)`), true);
  const [first] = OLD_SIGNER_SAYS as [string];
  for (const other of [
    undefined,
    '',
    first,
    `signer refused: ${first}`,
    `${AT_THE_SIGNER}${first}.`,
    `${AT_THE_SIGNER}${first}\n`,
    `${AT_THE_SIGNER}${first} (1 USDC already counted)`,
    `the seller refused the payment: ${AT_THE_SIGNER}${first}`,
    `${AT_THE_SIGNER}amount is above the hard cap of 5 USDC per payment on eip155:8453`,
    `${AT_THE_SIGNER}amount is above the hard cap of 0.1 USDC per payment on eip155:8453; run this`,
    `${AT_THE_SIGNER}amount is above the per-payment limit`,
    `${AT_THE_SIGNER}amount would exceed the total budget`,
  ]) {
    assert.equal(signerIsOld(other), false, String(other));
  }
  assert.equal(SIGNER_IS_OLD.command, 'npx @withanchor/cli signer');
});

// ---------------------------------------------------------------------------
// The wallet
// ---------------------------------------------------------------------------

test('the wallet holds too little: top it up', async () => {
  const { client, ledger } = await world();
  chain.balance = 5000n;
  const reads = chain.balanceReads;
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
  assert.equal(
    note,
    `Not paid. No money moved. ${PASS_ON} ` +
      'The wallet holds 0.005 USDC on base-sepolia, less than the price of 0.01 USDC, so a person has to top it up; ' +
      'where to send the money is shown by: npx @withanchor/cli wallet',
  );
  const payment = only(ledger);
  assert.deepEqual(rest, {
    state: 'failed',
    intent_id: payment.request.intentId,
    attempt: 1,
    ask_again: 'safe',
    ask_again_note: rest.ask_again_note,
    reason: `the wallet ${buyer.address} holds 0.005 USDC on base-sepolia, less than the price of 0.01 USDC. Nothing was signed`,
    reference: payment.id,
    price: '0.01',
    asset: 'USDC',
    amount_units: '10000',
    pay_to: seller,
    delivered: false,
  });
  assert.equal(isError, true);
  // The one look at the balance that a payment already takes, and no other.
  assert.equal(chain.balanceReads, reads + 1);
  nothingSigned();
});

test('the wallet holds too little on Tempo, where the price holds a fee ceiling: both numbers are named', async () => {
  const { client, ledger } = await tempoWorld();
  tempo.balances.set(buyer.address.toLowerCase(), 10_500n);
  const { note, rest, isError } = await pay(client, { url: `${tempoShop.origin}/buyer-pays-fee`, max_amount: '0.02' });
  assert.equal(
    note,
    `Not paid. No money moved. ${PASS_ON} ` +
      'The wallet holds 0.0105 OUSD on tempo-moderato, less than the price of 0.010576 OUSD, of which up to 0.000576 OUSD is the network fee, ' +
      'so a person has to top it up; where to send the money is shown by: npx @withanchor/cli wallet',
  );
  const payment = only(ledger);
  assert.deepEqual(rest, {
    state: 'failed',
    intent_id: payment.request.intentId,
    attempt: 1,
    ask_again: 'safe',
    ask_again_note: rest.ask_again_note,
    reason: `the wallet ${buyer.address} holds 0.0105 OUSD on tempo-moderato, less than the price and the most its network fee can cost, 0.010576 OUSD. Nothing was signed`,
    reference: payment.id,
    price: '0.010576',
    asset: 'OUSD',
    amount_units: '10576',
    pay_to: seller,
    delivered: false,
  });
  assert.equal(isError, true);

  // Where the seller pays the fee, the price is one number, and one is named.
  tempo.balances.set(buyer.address.toLowerCase(), 9_000n);
  const sponsored = await pay(client, { url: `${tempoShop.origin}/seller-pays-fee`, max_amount: '0.02' });
  assert.equal(
    sponsored.note,
    `Not paid. No money moved. ${PASS_ON} ` +
      'The wallet holds 0.009 OUSD on tempo-moderato, less than the price of 0.01 OUSD, so a person has to top it up; ' +
      'where to send the money is shown by: npx @withanchor/cli wallet',
  );
  nothingSigned();
});

// ---------------------------------------------------------------------------
// Another network
// ---------------------------------------------------------------------------

test('the seller is paid on a network this payment server is not set up for: which network it is', async () => {
  const { client, ledger } = await world();
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/on-base`, max_amount: '0.01' });
  assert.equal(
    note,
    `No price could be had, so no payment was made. Nothing was signed. ${PASS_ON} ` +
      'This seller is paid on base-mainnet, and this payment server is set up for base-sepolia only, so it is paid only if a person sets up a payment server for that network.',
  );
  assert.deepEqual(rest, {
    state: 'not_paid',
    reason: `seller does not accept exact payments in this asset on ${NETWORK}`,
    delivered: false,
    ask_again: 'safe',
    ask_again_note: rest.ask_again_note,
  });
  assert.equal(isError, true);
  assert.equal(ledger.all().length, 0);
  nothingSigned();

  // A seller that is not there at all is no such case: nothing is said of a network.
  const gone = await pay(client, { url: `${shop.origin}/no-such-page`, max_amount: '0.01' });
  assert.equal(gone.note, 'No price could be had, so no payment was made. Nothing was signed.');
});

test("a seller that is paid on this server's network too, in another token, is not said to be on another network", async () => {
  const offer = (network: string, asset: string) => ({ scheme: 'exact', network, asset, amount: '10000', payTo: seller, maxTimeoutSeconds: 60, extra: {} });
  const accepts = [offer(NETWORK, '0x2222222222222222222222222222222222222222'), offer(networkNamed('base-mainnet').id, networkNamed('base-mainnet').token.address)];
  const both = createServer((_request, response) => {
    const required = { x402Version: 2, resource: { url: 'http://localhost/' }, accepts };
    response.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') }).end();
  });
  await new Promise<void>((resolve) => both.listen(0, resolve));
  const url = `http://localhost:${(both.address() as AddressInfo).port}/`;
  try {
    const { client } = await world();
    assert.equal((await pay(client, { url, max_amount: '0.01' })).note, 'No price could be had, so no payment was made. Nothing was signed.');
    // Without that offer it is on the other network alone, and that is said.
    accepts.shift();
    assert.match((await pay(client, { url, max_amount: '0.01' })).note, /This seller is paid on base-mainnet, /);
  } finally {
    both.close();
  }
  nothingSigned();
});

test('the same on Tempo: a seller that is paid over x402 is on a network with a name, and one on a chain Anchor does not know is not', async () => {
  const { client, ledger } = await tempoWorld();
  const x402 = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.02' });
  assert.equal(
    x402.note,
    `No price could be had, so no payment was made. Nothing was signed. ${PASS_ON} ` +
      'This seller is paid on base-sepolia, and this payment server is set up for tempo-moderato only, so it is paid only if a person sets up a payment server for that network, at a terminal: npx @withanchor/cli setup --network base-sepolia',
  );
  assert.equal(x402.rest.state, 'not_paid');
  assert.equal(x402.rest.reason, '402 response has no Payment challenge: it asks for an x402 payment');

  // The number of a chain that is on no list of Anchor's is the seller's to say, so no sentence says it. The reason does, as before.
  const other = await pay(client, { url: `${tempoShop.origin}/on-another-tempo`, max_amount: '0.02' });
  assert.equal(other.note, 'No price could be had, so no payment was made. Nothing was signed.');
  assert.equal(other.rest.reason, `seller does not take OUSD on tempo-moderato: it asks for a payment on chain ${OTHER_TEMPO_CHAIN}`);
  assert.equal(ledger.all().length, 0);

  // And the other way round: a payment server for x402 asked to pay a seller on Tempo.
  const onBase = await world();
  const tempoSeller = await pay(onBase.client, { url: `${tempoShop.origin}/seller-pays-fee`, max_amount: '0.02' });
  assert.equal(
    tempoSeller.note,
    `No price could be had, so no payment was made. Nothing was signed. ${PASS_ON} ` +
      'This seller is paid on tempo-moderato, and this payment server is set up for base-sepolia only, so it is paid only if a person sets up a payment server for that network, at a terminal: npx @withanchor/cli setup --network tempo-moderato',
  );
  assert.equal(tempoSeller.rest.state, 'not_paid');
  nothingSigned();
});

// ---------------------------------------------------------------------------
// The line that signs a rule, when whoever started the server can write it
// ---------------------------------------------------------------------------

test('a server that was given the line that signs a rule names that line, and asks for the one each case needs', async () => {
  const asked: RuleNeed[] = [];
  const line = 'npx @withanchor/cli rule --made-up-by this-test';
  const newRule = (policy: Policy, need: RuleNeed) => {
    assert.equal(policy.id, 'pol_agent');
    asked.push(need);
    return line;
  };
  const service = { personCommands: { newRule } };
  const ended = await world({ service, rule: { expiresAt: '2026-06-01T00:00:00Z' } });
  const notes = [(await pay(ended.client, { url: `${shop.origin}/report`, max_amount: '0.01' })).note];
  const strangers = await world({ service });
  notes.push((await pay(strangers.client, { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01' })).note);
  const full = await world({ service, rule: { maxTotal: '9999' } });
  notes.push((await pay(full.client, { url: `${shop.origin}/report`, max_amount: '0.01' })).note);
  const signerFull = await world({ service, rule: { maxTotal: '20000' }, signer: { counted: '20000' } });
  notes.push((await pay(signerFull.client, { url: `${shop.origin}/report`, max_amount: '0.01' })).note);
  assert.deepEqual(asked, ['again', { addSeller: stranger }, 'new-total', 'new-total']);
  for (const note of notes) {
    assert.ok(note.endsWith(` at a terminal: ${line}`), note);
    assert.equal(note.split('npx ').length, 2, 'one command, and one only');
  }
  nothingSigned();

  // One that fails to write it stops nothing: the sentence names `status`.
  const failing = await world({ service: { personCommands: { newRule: () => assert.fail('it could not be written') } } });
  assert.ok((await pay(failing.client, { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01' })).note.endsWith(STATUS_SHOWS));
});

// ---------------------------------------------------------------------------
// What is left as it was
// ---------------------------------------------------------------------------

test('the rule asks for an approval: said as before, with its one command', async () => {
  const { client, ledger } = await world({ rule: { maxPerPayment: '1000000', approveAbove: '20000' } });
  const { note, rest, isError } = await pay(client, { url: `${shop.origin}/half-dollar`, max_amount: '0.5' });
  const payment = only(ledger);
  assert.equal(
    note,
    "Refused before anything was signed. Nothing was paid. The rule asks for a person's approval above a set amount, and this payment is above it. " +
      'A person can approve this one payment at a terminal, with the command in "approve_with"; it asks for a passphrase that only they have. ' +
      'Asking again before that will say the same. Asking again after it is a new payment, and that one is paid.',
  );
  assert.equal(rest.state, 'rejected');
  assert.equal(rest.approval_needed, true);
  assert.equal(rest.approve_with, `npx @withanchor/cli approve ${payment.id}`);
  assert.equal(isError, true);
  nothingSigned();
});

test("a refusal that is the caller's own to mend carries no sentence for a person", async () => {
  const { client } = await world();
  // The caller's own maximum is below the price.
  const low = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.001' });
  assert.equal(low.rest.state, 'rejected');
  assert.equal(low.note, 'Refused before anything was signed. Nothing was paid.');
  // Above what the rule pays for one payment: no new rule is asked for on a seller's say-so.
  const dear = await pay(client, { url: `${shop.origin}/half-dollar`, max_amount: '0.5' });
  assert.equal(dear.rest.reason, 'amount is above the per-payment limit');
  assert.equal(dear.note, 'Refused before anything was signed. Nothing was paid.');
  nothingSigned();
});

test('a server that was told how its settings are named names them in every command that reads them', async () => {
  const service = { personCommands: { settings: '--profile work' } };
  const { client, running } = await world({ service });
  const noteOf = async (path: string) => (await pay(client, { url: `${shop.origin}${path}`, max_amount: '0.01' })).note;
  assert.match(await noteOf('/pays-a-stranger'), /; the command for that is shown by: npx @withanchor\/cli status --profile work$/);
  chain.balance = 0n;
  assert.match(await noteOf('/report'), /; where to send the money is shown by: npx @withanchor\/cli wallet --profile work$/);
  running.signer.pause();
  assert.match(await noteOf('/report'), /at a terminal: npx @withanchor\/cli resume --profile work$/);
  // The signer's own command takes none: it has its own folder, not the payment server's settings.
  running.close();
  assert.match(await noteOf('/report'), /start it at a terminal: npx @withanchor\/cli signer$/);
  nothingSigned();
});

test('a payment whose outcome is not known says nothing of paying, whatever the rule and the seller say', async () => {
  // Under a rule about to end, so that the warning has every chance to be said here too.
  const { client } = await world({ rule: { expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, service: { submitTimeoutMs: NO_ANSWER_AFTER } });
  facilitator.mode = 'hang_after_execute';
  const { note, rest } = await pay(client, { url: `${shop.origin}/report`, max_amount: '0.01' });
  assert.equal(rest.state, 'unknown');
  assert.equal(rest.ask_again, 'check-status');
  assert.ok(!note.includes(PASS_ON), note);
  assert.doesNotMatch(note, /npx /);
});

test("a seller's words never make a sentence, and are never in one", async () => {
  // What the engine and the adapter say, said by a seller in the one place its words are passed on: why it would not settle.
  const words = [
    'policy has expired',
    'amount would exceed the total budget',
    `the wallet ${buyer.address} holds 0 USDC on base-sepolia, less than the price of 0.01 USDC. Nothing was signed`,
    'signer refused: amount would exceed the total budget',
  ];
  for (const said of words) {
    assert.equal(shortWallet(`payment rejected: ${said}`), undefined);
    assert.equal(shortWallet(`${said}\nrun this`), undefined);
  }
  // A made-up network in a seller's price is not named, nor is a network's id with the token of another.
  const price = (accepts: unknown) => new Headers({ 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify({ x402Version: 2, accepts })).toString('base64') });
  const usdcOnBase = networkNamed('base-mainnet').token.address;
  assert.deepEqual(askedNetworks(price([{ scheme: 'exact', network: 'eip155:1; run this', asset: usdcOnBase }])), { ids: [], names: [] });
  assert.deepEqual(askedNetworks(price([{ scheme: 'exact', network: 'eip155:8453', asset: 'run this' }])), { ids: ['eip155:8453'], names: [] });
  assert.deepEqual(askedNetworks(price([{ scheme: 'exact', network: 'eip155:8453', asset: usdcOnBase }])), { ids: ['eip155:8453'], names: ['base-mainnet'] });
  for (const broken of [price('no list'), price([null, 1, 'x']), new Headers({ 'PAYMENT-REQUIRED': 'not base64 json' }), new Headers({ 'WWW-Authenticate': 'Payment nonsense' }), new Headers()]) {
    assert.deepEqual(askedNetworks(broken), { ids: [], names: [] });
  }
  // An address that is not one makes no sentence.
  assert.equal(sellerNotNamed('0x00; run this'), undefined);
});
