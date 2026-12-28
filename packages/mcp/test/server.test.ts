/**
 * The MCP payment server, driven by the OFFICIAL MCP client SDK.
 *
 * Real in these tests: the server's own JSON-RPC and MCP handling, the tools,
 * the engine, the ledger, the x402 adapter, the official x402 seller
 * middleware on localhost and the official MCP client. One group of tests
 * starts the real entry point (`src/main.ts`) as a child process and talks to
 * it over stdio, as an MCP client does.
 *
 * Also real: the separate signer. Every service here that pays on the test
 * network is given, in place of a wallet key, the client that asks a signer
 * over HTTP on 127.0.0.1, and the signer checks the rule and keeps its own
 * count. The wallet key is held by the signer in this process and by nothing
 * else: no payment server, in-process or as a child, is ever handed it.
 *
 * Faked: the facilitator and the chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, LedgerLocked, LOCK_SUFFIX, signApproval, signPolicy, type Approval, type Policy, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { NETWORKS, networkNamed, nonceFor, type TypedDataSigner, type X402Network } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, NETWORK, OTHER_NETWORK, startSeller, USDC, type Seller } from '@withanchor/x402/testing';
import { fingerprintOf, Journal, listen, Signer, type Listening } from '@withanchor/signer';
import { approvalsDir, ConfigError, countedOnOtherNetworks, ledgerNameFor, loadConfig, PaymentService, readApprovals, runServer, signerLink, signerRefusedForTotal, StandbyService, type PaymentServiceOptions, type ToolService } from '../src/index.ts';
import { endChildren, onEnd, REAL_PROCESS, runToEnd } from './processes.ts';

const walletKey = generatePrivateKey();
const buyer = privateKeyToAccount(walletKey);
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const developer = generateKeyPairSync('ed25519');
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');

let chain: FakeChain;
let facilitator: FakeFacilitator;
let shop: Seller;
let report: string;
let signatures = 0;
/** Every request the seller received, of any kind. */
let sellerRequests = 0;

/** Time enough for a slow machine, where a test is not about how long a payment waits. It holds nothing up: nothing waits for it. */
const PLENTY = 20_000;
/** How long a payment waits in a test where the facilitator never answers: long enough for a slow machine to have signed and asked by then. */
const NO_ANSWER_AFTER = 3000;

/** Every signer a test started, to be stopped at the end. */
const listeners: Listening[] = [];

/**
 * A separate signer, listening on a port of its own: the test wallet, the
 * developer's public key pinned, and a count that starts empty. Each world
 * gets its own, as each has its own ledger.
 */
async function startSigner(over: { pinned?: KeyObject; realFunds?: boolean; counted?: Array<{ value: string; policyId?: string }> } = {}) {
  const journalPath = join(mkdtempSync(join(tmpdir(), 'mcp-signer-')), 'signatures.journal.jsonl');
  const journal = Journal.create(journalPath, { key: randomBytes(32), keystoreId: randomUUID() });
  for (const [index, entry] of (over.counted ?? []).entries()) {
    journal.append({
      network: NETWORK,
      realFunds: false,
      asset: 'USDC',
      payer: buyer.address,
      to: seller,
      value: entry.value,
      validBefore: Math.floor(Date.now() / 1000) + 60,
      nonce: `0x${String(index + 1).padStart(64, '0')}`,
      policyId: entry.policyId ?? 'pol_agent',
      policyVersion: 1,
    });
  }
  const signer = new Signer({
    address: buyer.address,
    signTypedData: (args) => {
      signatures += 1;
      return buyer.signTypedData(args);
    },
    pinned: over.pinned ?? developer.publicKey,
    realFunds: over.realFunds ?? false,
    journal,
  });
  const listening = await listen(signer, { port: 0 });
  listeners.push(listening);
  return { ...listening, journal, journalPath };
}

before(async () => {
  chain = new FakeChain();
  facilitator = new FakeFacilitator(chain);
  shop = await startSeller(facilitator, [
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/pricey', price: '$0.05', payTo: seller, body: { report: 'gold-plated' } },
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
    { path: '/big', price: '$0.01', payTo: seller, body: { filler: 'x'.repeat(200_000) } },
    { path: '/half-dollar', price: '$0.50', payTo: seller, body: { report: 'fifty cents' } },
    // Asks for payment on a GET, and declares in the same answer that it is called with POST.
    {
      path: '/declares-post',
      price: '$0.01',
      payTo: seller,
      body: { report: 'not what a POST would have bought' },
      extensions: { bazaar: { info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: { query: 'text' } } }, schema: { type: 'object' } } },
    },
    // Priced and served for a POST only, and answers with what it was sent.
    {
      path: '/ask',
      method: 'POST',
      price: '$0.01',
      payTo: seller,
      body: {},
      respond: (res, received) => {
        posted.push({ body: received!.body.toString('utf8'), ...(received!.contentType ? { contentType: received!.contentType } : {}) });
        res.json({ asked: received!.body.toString('utf8') });
      },
    },
    { path: '/ask-dear', method: 'POST', price: '$0.50', payTo: seller, body: { answer: 'fifty cents' } },
    // Priced on Base mainnet. Nothing in this file ever signs for one of these.
    { path: '/mainnet-cheap', price: '$0.05', payTo: seller, body: {}, network: OTHER_NETWORK },
    { path: '/mainnet-dear', price: '$0.50', payTo: seller, body: {}, network: OTHER_NETWORK },
  ]);
  report = `${shop.origin}/report`;
  shop.server.on('request', () => (sellerRequests += 1));
});

after(() => {
  shop.close();
  for (const listening of listeners) listening.close();
});

// Whatever a test started and left running is ended when it ends, however it ended. See processes.ts.
afterEach(endChildren);

beforeEach(() => {
  facilitator.mode = 'ok';
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  chain.transfers = 0;
  chain.now = Math.floor(Date.now() / 1000);
  signatures = 0;
  posted.length = 0;
});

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

const newLedgerPath = () => join(mkdtempSync(join(tmpdir(), 'mcp-')), 'mcp.ledger.jsonl');
/** A folder of its own for the responses a service keeps. Nothing in this file writes into the repository. */
const newResponsesDir = () => join(mkdtempSync(join(tmpdir(), 'mcp-kept-')), 'responses');

type SignerOver = Parameters<typeof startSigner>[0] & { fetch?: typeof fetch; timeoutMs?: number };

async function world(over: { rule?: Partial<Policy>; ledgerPath?: string; service?: Partial<PaymentServiceOptions>; signer?: SignerOver } = {}) {
  const ledgerPath = over.ledgerPath ?? newLedgerPath();
  const ledger = new Ledger(ledgerPath);
  const signedPolicy = rule(over.rule);
  const running = await startSigner(over.signer);
  // What serve.ts gives the service in place of a wallet key.
  const link = signerLink({
    url: running.url,
    network: networkNamed('base-sepolia'),
    signedPolicy,
    publicKey: developer.publicKey,
    ...(over.signer?.fetch ? { fetch: over.signer.fetch } : {}),
    ...(over.signer?.timeoutMs ? { timeoutMs: over.signer.timeoutMs } : {}),
  });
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
    recoverEveryMs: 0, // no timer unless a test asks for one
    responsesDir: newResponsesDir(),
    log: () => {},
    ...over.service,
  });
  return { ledger, ledgerPath, service, signedPolicy, signer: running };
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

/** Start the server on a pair of streams and connect the official client to it. */
function wire(service: ToolService) {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const started = runServer(service, toServer, fromServer);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const connected = client.connect(new LineTransport(toServer, fromServer));
  return { client, started, connected, toServer, fromServer };
}

async function connect(service: ToolService) {
  const wired = wire(service);
  await wired.started;
  await wired.connected;
  return wired.client;
}

type ToolAnswer = { isError: boolean; text: string; json: any };
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0]!.type, 'text');
  const text = result.content[0]!.text;
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { isError: result.isError === true, text, json };
}

/** What the seller's POST route was sent with each paid request it served. */
const posted: Array<{ body: string; contentType?: string }> = [];

const nothingSigned = () => {
  assert.equal(signatures, 0, 'the signer was called');
  assert.equal(facilitator.verifyCalls, 0, 'the facilitator was asked to verify');
  assert.equal(facilitator.settleCalls, 0, 'the facilitator was asked to settle');
  assert.equal(chain.transfers, 0);
};

const until = async (condition: () => boolean, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

test('the tool list is exactly quote, pay and read', async () => {
  const { service } = await world();
  const client = await connect(service);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['quote', 'pay', 'read']);

  const [quote, pay, read] = tools;
  assert.deepEqual(read!.inputSchema.required, ['reference']);
  assert.deepEqual(Object.keys(read!.inputSchema.properties!), ['reference', 'offset', 'length']);
  assert.deepEqual(quote!.inputSchema.required, ['url']);
  assert.deepEqual(Object.keys(quote!.inputSchema.properties!), ['url', 'method', 'body', 'content_type']);
  assert.deepEqual(pay!.inputSchema.required, ['url', 'max_amount']);
  assert.deepEqual(Object.keys(pay!.inputSchema.properties!), ['url', 'max_amount', 'intent_id', 'method', 'body', 'content_type']);
  assert.equal((pay!.inputSchema.properties!.body as { type: string }).type, 'string', 'a body is text');
  assert.equal((pay!.inputSchema.properties!.max_amount as { type: string }).type, 'string', 'an amount is never a JSON number');
  assert.equal((pay!.inputSchema.properties!.intent_id as { type: string }).type, 'string');
  assert.match(pay!.description!, /ask_again/);
  assert.equal(quote!.inputSchema.additionalProperties, false);
  assert.equal(pay!.inputSchema.additionalProperties, false);

  assert.equal(client.getServerVersion()!.name, 'anchor-payments');
  // The version a client is shown is the package's own.
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
  assert.equal(client.getServerVersion()!.version, manifest.version);
  await client.close();
});

test('quote: the price, asset, recipient, network and protocol version, with nothing signed or recorded', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const answer = await call(client, 'quote', { url: report });
  assert.equal(answer.isError, false);
  assert.deepEqual(answer.json, {
    status: 'priced',
    url: report,
    price: '0.01',
    asset: 'USDC',
    amount_units: '10000',
    pay_to: seller,
    network: NETWORK,
    token: USDC,
    x402_version: 2,
    payment_identifier: false,
  });

  const free = await call(client, 'quote', { url: `${shop.origin}/nothing-here` });
  assert.equal(free.json.status, 'unavailable');
  assert.equal(free.json.cause, 'not_payable');

  nothingSigned();
  assert.deepEqual(ledger.all(), []);
  await client.close();
});

test('pay returns the state, the reference and the delivered content', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const answer = await call(client, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(answer.isError, false, answer.text);

  const payment = ledger.all()[0]!;
  assert.equal(answer.json.state, 'submitted', 'what the seller reported; the chain has not been asked yet');
  assert.equal(answer.json.reference, payment.id);
  assert.match(answer.json.provider_reference, /^0x[0-9a-f]{64}$/);
  assert.equal(answer.json.price, '0.01');
  assert.equal(answer.json.asset, 'USDC');
  assert.equal(answer.json.amount_units, '10000');
  assert.equal(answer.json.pay_to, seller);
  assert.equal(answer.json.delivered, true);
  assert.deepEqual(JSON.parse(answer.json.content), { report: 'the answer is 42' });
  assert.equal(answer.json.truncated, false);
  assert.equal(answer.json.content_truncated, undefined, 'the old name is gone: nothing is handed back cut');
  assert.equal(readFileSync(answer.json.file, 'utf8'), answer.json.content, 'and it was saved before the answer was given');

  assert.equal(payment.request.amount, '10000');
  assert.equal(payment.request.maxAmount, '20000');
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);

  // The server goes on to confirm it from the chain by itself.
  await until(() => payment.state === 'completed');
  assert.equal(payment.history.find((e) => e.to === 'completed')!.source, 'verified');
  await client.close();
});

test('a delivered body over the inline limit comes back as a file and a preview, never as a cut piece', async () => {
  const { service } = await world({ service: { maxContentBytes: 1000 } });
  const client = await connect(service);
  const answer = await call(client, 'pay', { url: `${shop.origin}/big`, max_amount: '0.01' });
  const whole = { filler: 'x'.repeat(200_000) };
  assert.equal(answer.isError, false, answer.text);
  assert.equal(answer.json.delivered, true);
  assert.equal(answer.json.truncated, true);
  assert.equal(answer.json.content, undefined, 'no cut piece is handed back as the response');
  assert.equal(answer.json.bytes, Buffer.byteLength(JSON.stringify(whole)));
  assert.equal(answer.json.content_type, 'application/json');
  assert.match(answer.json.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(readFileSync(answer.json.file, 'utf8')), whole, 'every byte is in the file');
  assert.match(answer.json.preview_note, /preview/i);
  assert.ok(answer.json.preview.length <= 1000);
  assert.ok(answer.text.length < 3000, 'the whole answer stays small');
  assert.equal(chain.transfers, 1);
  await client.close();
});

test('pay validates its input: a URL and a maximum as a decimal string', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const bad: Array<[args: Record<string, unknown>, message: RegExp]> = [
    [{ max_amount: '0.02' }, /url/],
    [{ url: report }, /max_amount/],
    [{ url: 42, max_amount: '0.02' }, /url must be/],
    [{ url: 'report', max_amount: '0.02' }, /http or https URL/],
    [{ url: 'file:///etc/passwd', max_amount: '0.02' }, /http or https URL/],
    [{ url: 'ftp://example.com/x', max_amount: '0.02' }, /http or https URL/],
    [{ url: `${report}${'?'.padEnd(3000, 'x')}`, max_amount: '0.02' }, /too long/],
    [{ url: report, max_amount: 0.02 }, /max_amount must be a decimal number written as a string/],
    [{ url: report, max_amount: 1 }, /max_amount must be a decimal number written as a string/],
    [{ url: report, max_amount: '' }, /max_amount must be a decimal number written as a string/],
    [{ url: report, max_amount: '-1' }, /max_amount must be a decimal number written as a string/],
    [{ url: report, max_amount: '1e3' }, /max_amount must be a decimal number written as a string/],
    [{ url: report, max_amount: '$0.02' }, /max_amount must be a decimal number written as a string/],
    [{ url: report, max_amount: '0.02 USDC' }, /max_amount must be a decimal number written as a string/],
    [{ url: report, max_amount: '0.0000001' }, /more than 6 decimal places/],
    [{ url: report, max_amount: '0' }, /above zero/],
    [{ url: report, max_amount: '0.000' }, /above zero/],
  ];
  for (const [args, message] of bad) {
    const answer = await call(client, 'pay', args);
    assert.equal(answer.isError, true, JSON.stringify(args));
    assert.match(answer.text, message, JSON.stringify(args));
  }
  const noUrl = await call(client, 'quote', {});
  assert.equal(noUrl.isError, true);
  assert.match(noUrl.text, /url/);

  nothingSigned();
  assert.deepEqual(ledger.all(), [], 'bad input never reaches the ledger');
  await client.close();
});

test('a refusal returns the reason and signs nothing', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);

  const tooDear = await call(client, 'pay', { url: report, max_amount: '0.009' });
  assert.equal(tooDear.isError, true);
  assert.equal(tooDear.json.state, 'rejected');
  assert.match(tooDear.json.reason, /price 0\.01 USDC is above your maximum of 0\.009 USDC/);
  assert.equal(tooDear.json.delivered, false);
  assert.equal(tooDear.json.content, undefined);
  assert.equal(tooDear.json.price, '0.01');

  const overRule = await call(client, 'pay', { url: `${shop.origin}/pricey`, max_amount: '1' });
  assert.equal(overRule.json.state, 'rejected');
  assert.match(overRule.json.reason, /per-payment limit/);

  const wrongRecipient = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '1' });
  assert.equal(wrongRecipient.json.state, 'rejected');
  assert.match(wrongRecipient.json.reason, /not on the allowed list/);

  const notForSale = await call(client, 'pay', { url: `${shop.origin}/nothing-here`, max_amount: '1' });
  assert.equal(notForSale.isError, true);
  assert.equal(notForSale.json.state, 'not_paid');
  assert.match(notForSale.json.reason, /did not ask for payment/);
  assert.equal(notForSale.json.reference, undefined);

  nothingSigned();
  assert.deepEqual(ledger.all().map((p) => p.state), ['rejected', 'rejected', 'rejected'], 'each refusal is on record; the URL with no price is not');
  await client.close();
});

// ---------------------------------------------------------------------------
// A rule that may pay any seller
// ---------------------------------------------------------------------------

/** What makes a rule one that may pay any seller, with nobody on its list. */
const OPEN: Partial<Policy> = { anySeller: true, allowedDestinations: [] };
/** A payment the seller reported, whether or not the chain has confirmed it yet, is paid. Any other state is said as it is. */
const paidOrNot = (state: string) => (state === 'submitted' || state === 'completed' ? 'paid' : state);

test('under a rule that may pay any seller: a seller on no list is paid, through the signer, and the answer names who was paid', async () => {
  const { service, ledger, signer } = await world({ rule: OPEN });
  const client = await connect(service);

  const quoted = await call(client, 'quote', { url: `${shop.origin}/pays-a-stranger` });
  assert.equal(quoted.json.pay_to, stranger);
  const paid = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01' });
  assert.equal(paid.isError, false, paid.text);
  assert.equal(paid.json.state, 'submitted', paid.text);
  assert.equal(paid.json.pay_to, stranger);
  assert.equal(paid.json.delivered, true);
  // The seller every other test pays is on no list here either.
  assert.equal((await call(client, 'pay', { url: report, max_amount: '0.01' })).json.state, 'submitted');

  assert.equal(signatures, 2);
  assert.equal(chain.transfers, 2);
  assert.deepEqual(signer.journal.entries.map((entry) => [entry.to, entry.value, entry.policyId]), [[stranger, '10000', 'pol_agent'], [seller, '10000', 'pol_agent']]);
  // Paid: reported by the seller, and by now perhaps confirmed from the chain.
  assert.deepEqual(ledger.all().map((p) => [paidOrNot(p.state), p.request.destination]), [['paid', stranger], ['paid', seller]]);
  await client.close();
});

test('under a rule that may pay any seller: the price for one payment, the total, the end date and the agent\'s own maximum refuse as before', async () => {
  // 0.02 a payment and 0.02 in all.
  const { service, ledger } = await world({ rule: { ...OPEN, maxTotal: '20000' } });
  const client = await connect(service);
  const toStranger = `${shop.origin}/pays-a-stranger`;

  const overMaximum = await call(client, 'pay', { url: toStranger, max_amount: '0.009' });
  assert.equal(overMaximum.json.state, 'rejected');
  assert.match(overMaximum.json.reason, /above your maximum of 0\.009 USDC/);
  const overRule = await call(client, 'pay', { url: `${shop.origin}/pricey`, max_amount: '1' });
  assert.equal(overRule.json.state, 'rejected');
  assert.match(overRule.json.reason, /per-payment limit/);
  nothingSigned();

  // Two payments of 0.01, to two addresses, are the whole total. A third, to either, is refused.
  assert.equal((await call(client, 'pay', { url: toStranger, max_amount: '0.01', intent_id: 'one' })).json.state, 'submitted');
  assert.equal((await call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'two' })).json.state, 'submitted');
  for (const [url, intent] of [[toStranger, 'three'], [`${shop.origin}/big`, 'four']] as const) {
    const over = await call(client, 'pay', { url, max_amount: '0.01', intent_id: intent });
    assert.equal(over.json.state, 'rejected', over.text);
    assert.match(over.json.reason, /would exceed the total budget/);
  }
  assert.equal(signatures, 2);
  assert.equal(chain.transfers, 2);
  assert.deepEqual(ledger.all().map((p) => paidOrNot(p.state)), ['rejected', 'rejected', 'paid', 'paid', 'rejected', 'rejected']);
  await client.close();

  // A rule that has run out pays nobody, whoever it could have paid.
  const late = await world({ rule: { ...OPEN, notBefore: '2026-01-01T00:00:00Z', expiresAt: '2026-06-01T00:00:00Z' } });
  const lateClient = await connect(late.service);
  const expired = await call(lateClient, 'pay', { url: toStranger, max_amount: '0.01' });
  assert.equal(expired.json.state, 'rejected', expired.text);
  assert.match(expired.json.reason, /policy has expired/);
  assert.equal(signatures, 2);
  await lateClient.close();
});

test('under a rule that may pay any seller: above the approval amount a person is asked, and no seller is paid until they approve', async () => {
  const { service, ledger } = await world({ rule: { ...OPEN, approveAbove: '5000' } });
  const client = await connect(service);
  const held = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01' });
  assert.equal(held.isError, true);
  assert.equal(held.json.state, 'rejected', held.text);
  assert.equal(held.json.approval_needed, true);
  assert.match(held.json.approve_with, /approve /);
  assert.equal(held.json.pay_to, stranger);
  nothingSigned();
  assert.deepEqual(ledger.all().map((p) => p.state), ['rejected']);
  await client.close();
});

test('the signer is asked under the rule the server holds: with a list there and an open rule here, a stranger is not signed for', async () => {
  // The server's own check is taken away by handing the service an open rule that the signer's pinned key did not sign.
  // The signer checks the rule it is sent, by its own key, and refuses: an open rule is one the developer signed, or it is nothing.
  const other = generateKeyPairSync('ed25519');
  const forged = signPolicy({ ...rule().policy, ...OPEN }, other.privateKey);
  const { service, ledger } = await world({ service: { signedPolicy: forged, developerPublicKey: other.publicKey } });
  const client = await connect(service);
  const answer = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01' });
  assert.notEqual(answer.json.state, 'submitted', answer.text);
  assert.notEqual(answer.json.delivered, true);
  assert.equal(signatures, 0);
  assert.equal(chain.transfers, 0);
  assert.ok(ledger.all().every((p) => p.state === 'failed' || p.state === 'rejected'), JSON.stringify(ledger.all().map((p) => p.state)));
  await client.close();
});

test('a seller that prices a GET and declares POST: quote says so, pay refuses, and nothing is signed or recorded', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const url = `${shop.origin}/declares-post`;

  const quoted = await call(client, 'quote', { url });
  assert.equal(quoted.isError, false, 'the seller answered; it is this buyer that cannot call it');
  assert.equal(quoted.json.status, 'unavailable');
  assert.equal(quoted.json.cause, 'unsupported');
  assert.equal(quoted.json.method, 'POST');
  assert.match(quoted.json.reason, /called with POST, and this request is a GET/);

  const paid = await call(client, 'pay', { url, max_amount: '1' });
  assert.equal(paid.isError, true);
  assert.equal(paid.json.state, 'not_paid');
  assert.match(paid.json.reason, /called with POST, and this request is a GET/);
  assert.equal(paid.json.reference, undefined);
  assert.equal(paid.json.delivered, false);
  assert.equal(paid.json.content, undefined);

  nothingSigned();
  assert.deepEqual(ledger.all(), [], 'no payment was written down');
  await client.close();
});

// ---------------------------------------------------------------------------
// A POST, through the tools.
// ---------------------------------------------------------------------------

const QUESTION = '{"query":"the weather in Addis Ababa"}';
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');

test('quote and pay with POST: the price is the POST\'s, the body arrives as given, and the ledger holds its hash and never the body', async () => {
  const lines: string[] = [];
  const { service, ledger, ledgerPath } = await world({ service: { log: (line) => lines.push(line) } });
  const client = await connect(service);
  const url = `${shop.origin}/ask`;

  // The route is priced for a POST. A GET of it is not a paid resource at all.
  const asGet = await call(client, 'quote', { url });
  assert.notEqual(asGet.json.status, 'priced', asGet.text);
  const quoted = await call(client, 'quote', { url, method: 'POST', body: QUESTION });
  assert.equal(quoted.isError, false, quoted.text);
  assert.equal(quoted.json.status, 'priced');
  assert.equal(quoted.json.price, '0.01');
  assert.equal(quoted.json.pay_to, seller);
  nothingSigned();
  assert.deepEqual(ledger.all(), []);
  assert.deepEqual(posted, [], 'a quote is not served');

  const paid = await call(client, 'pay', { url, max_amount: '0.01', method: 'POST', body: QUESTION });
  assert.equal(paid.isError, false, paid.text);
  assert.equal(paid.json.state, 'submitted');
  assert.equal(paid.json.delivered, true);
  assert.deepEqual(JSON.parse(paid.json.content), { asked: QUESTION }, 'what the POST bought');
  assert.deepEqual(posted, [{ body: QUESTION, contentType: 'application/json' }]);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);

  const [payment] = ledger.all();
  assert.equal(payment!.request.method, 'POST');
  assert.equal(payment!.request.bodySha256, sha256Hex(QUESTION));
  assert.equal(payment!.request.resource, url);
  // The body is in no answer, no log line and no line of the ledger.
  for (const text of [quoted.text, lines.join('\n'), readFileSync(ledgerPath, 'utf8')]) assert.ok(!text.includes('Addis Ababa'), 'the body is not repeated');
  assert.ok(!JSON.stringify({ ...paid.json, content: undefined }).includes('Addis Ababa'), 'the answer repeats the body only where the seller\'s own content does');

  // Another content type is sent as given, and is not part of the purchase.
  const typed = await call(client, 'pay', { url, max_amount: '0.01', method: 'POST', body: 'plain words', content_type: 'text/plain; charset=utf-8' });
  assert.equal(typed.json.state, 'submitted', typed.text);
  assert.deepEqual(posted[1], { body: 'plain words', contentType: 'text/plain; charset=utf-8' });
  await client.close();
});

test('a POST is one purchase per body: the same body under an intent id is paid once, another body under it is refused, and without one it is another purchase', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const url = `${shop.origin}/ask`;
  const post = { url, max_amount: '0.01', method: 'POST' };

  const first = await call(client, 'pay', { ...post, body: QUESTION, intent_id: 'question-1' });
  assert.equal(first.json.state, 'submitted', first.text);
  const again = await call(client, 'pay', { ...post, body: QUESTION, intent_id: 'question-1' });
  assert.equal(again.json.reference, first.json.reference);
  assert.equal(again.json.replayed, true);
  assert.equal(signatures, 1, 'asked for twice, paid once');

  // The same intent, another body: another request, so nothing is paid and nothing is handed over.
  const other = await call(client, 'pay', { ...post, body: '{"query":"something else"}', intent_id: 'question-1' });
  assert.equal(other.json.state, 'not_paid', other.text);
  assert.match(other.json.reason, /another request to this URL: another method or another body/);
  assert.equal(other.json.content, undefined);
  // And the same intent as a GET.
  const asGet = await call(client, 'pay', { url, max_amount: '0.01', intent_id: 'question-1' });
  assert.equal(asGet.json.state, 'not_paid');
  assert.match(asGet.json.reason, /another request to this URL/);
  assert.equal(signatures, 1);

  // Without an intent id the purchase is named by the request: another body is another purchase, with another intent.
  const second = await call(client, 'pay', { ...post, body: '{"query":"something else"}' });
  assert.equal(second.json.state, 'submitted', second.text);
  assert.notEqual(second.json.reference, first.json.reference);
  assert.notEqual(second.json.intent_id, first.json.intent_id);
  assert.deepEqual(JSON.parse(second.json.content), { asked: '{"query":"something else"}' });
  assert.equal(signatures, 2);
  assert.equal(ledger.all().length, 2);
  await client.close();
});

test('a method, body or content type that cannot be sent is refused before anything is asked of anyone', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const url = `${shop.origin}/ask`;
  const before = sellerRequests;
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ method: 'PUT' }, /method must be "GET" or "POST"/],
    [{ method: 'post' }, /method must be "GET" or "POST"/],
    [{ body: QUESTION }, /a body is sent with a POST only/],
    [{ method: 'GET', body: QUESTION }, /a body is sent with a POST only/],
    [{ method: 'POST', body: { query: 'an object, not text' } }, /body must be a string/],
    [{ method: 'POST', body: 'é'.repeat(32_769) }, /a body is at most 65,536 bytes, and this one is 65538/],
    [{ method: 'POST', body: 'x'.repeat(65_537) }, /body is at most 65536 bytes/],
    [{ method: 'POST', content_type: 'application/json' }, /a content type is given with a body/],
    [{ content_type: 'application/json' }, /a content type is for the body of a POST/],
    [{ method: 'POST', body: QUESTION, content_type: 'text/plain\r\nx-injected: 1' }, /one media type on one line/],
    [{ method: 'POST', body: QUESTION, content_type: 7 }, /content_type must be a string/],
  ];
  for (const [extra, reason] of bad) {
    for (const [name, args] of [['quote', { url, ...extra }], ['pay', { url, max_amount: '0.01', ...extra }]] as const) {
      const refused = await call(client, name, args);
      assert.equal(refused.isError, true, `${name} ${JSON.stringify(extra).slice(0, 60)}`);
      assert.match(refused.text, /^Invalid input: /);
      assert.match(refused.text, reason);
    }
  }
  assert.equal(sellerRequests, before, 'the seller was asked nothing');
  nothingSigned();
  assert.deepEqual(ledger.all(), []);

  // The largest body that is sent, to the byte.
  const largest = await call(client, 'quote', { url, method: 'POST', body: 'x'.repeat(65_536) });
  assert.equal(largest.json.status, 'priced', largest.text);
  await client.close();
});

test('a POST above the amount that needs a person: the command asks for the body in a file, and the approval pays that body and no other', async () => {
  const given: SignedApproval[] = [];
  const { service, ledger } = await world({ rule: { maxPerPayment: '1000000', approveAbove: '5000' }, service: { approvals: () => given } });
  const client = await connect(service);
  const url = `${shop.origin}/ask`;
  const ask = (body?: string) => call(client, 'pay', { url, max_amount: '0.01', method: 'POST', ...(body === undefined ? {} : { body }) });

  const refused = await ask(QUESTION);
  assert.equal(refused.isError, true);
  assert.equal(refused.json.state, 'rejected', refused.text);
  assert.equal(refused.json.approval_needed, true);
  assert.equal(refused.json.approve_with, `npx @withanchor/cli approve ${refused.json.reference} --data-file FILE`);
  assert.match(refused.json.note, /FILE stands for a file that holds exactly the body you sent/);
  assert.equal(refused.json.ask_again, 'safe');
  assert.ok(!refused.text.includes(QUESTION), 'the body is not said back');
  const empty = await ask();
  assert.equal(empty.json.approve_with, `npx @withanchor/cli approve ${empty.json.reference}`, 'no body, no file');
  assert.ok(!/FILE/.test(empty.json.note));
  nothingSigned();

  const forBody = (body: string) => ({ resource: url, method: 'POST', bodySha256: createHash('sha256').update(body).digest('hex') }) as const;
  // An approval for a GET of the URL, and one for another body: neither is this payment's.
  given.push(approvalOf({ resource: url }), approvalOf(forBody(`${QUESTION} `)));
  assert.equal((await ask(QUESTION)).json.approval_needed, true);
  nothingSigned();

  const yes = approvalOf(forBody(QUESTION));
  given.push(yes);
  const paid = await ask(QUESTION);
  assert.equal(paid.isError, false, paid.text);
  assert.equal(ledger.get(paid.json.reference)!.approvalId, yes.approval.id);
  assert.equal(signatures, 1);
  const again = await ask(QUESTION);
  assert.match(again.json.reason, /already been used for a payment/);
  assert.equal(signatures, 1);
  await client.close();
});

test('a server that cannot pay yet still quotes a POST', async () => {
  const { service } = await world();
  const held = new LedgerLocked('a.ledger.jsonl', { pid: 1 }, true, 'held by another payment server');
  const standby = new StandbyService({ held, view: () => service, open: () => Promise.reject(held), log: () => {} });
  const client = await connect(standby);
  const quoted = await call(client, 'quote', { url: `${shop.origin}/ask`, method: 'POST', body: QUESTION });
  assert.equal(quoted.json.status, 'priced', quoted.text);
  const paid = await call(client, 'pay', { url: `${shop.origin}/ask`, max_amount: '0.01', method: 'POST', body: QUESTION });
  assert.equal(paid.json.state, 'not_paid');
  nothingSigned();
  await client.close();
});

test('there is no tool that creates, changes or widens a rule', async () => {
  const { service, ledger, signedPolicy } = await world({ rule: { maxPerPayment: '5000' } }); // 0.005: the report is too dear
  const before = JSON.stringify(signedPolicy);
  const client = await connect(service);

  for (const name of ['policy', 'policy_create', 'set_policy', 'update_rule', 'set_limit', 'raise_limit', 'recover', 'sign']) {
    await assert.rejects(client.callTool({ name, arguments: {} }), /Unknown tool/, name);
  }

  // Extra inputs are refused, not ignored: nothing a caller adds can reach the rule.
  const smuggled: Array<Record<string, unknown>> = [
    { url: report, max_amount: '1', max_per_payment: '1000000' },
    { url: report, max_amount: '1', policy: JSON.parse(JSON.stringify(rule({ maxPerPayment: '1000000' }))) },
    { url: report, max_amount: '1', destination: seller, amount: '1' },
    { url: report, max_amount: '1', agent_id: 'someone-else' },
  ];
  for (const args of smuggled) {
    const answer = await call(client, 'pay', args);
    assert.equal(answer.isError, true);
    assert.match(answer.text, /takes only url, max_amount, intent_id, method, body and content_type/);
  }

  // And a large maximum does not lift the rule.
  const answer = await call(client, 'pay', { url: report, max_amount: '1000' });
  assert.equal(answer.json.state, 'rejected');
  assert.match(answer.json.reason, /per-payment limit/);

  nothingSigned();
  assert.equal(JSON.stringify(signedPolicy), before, 'the rule the server holds is unchanged');
  assert.equal(ledger.all().length, 1);
  await client.close();
});

test('two pay calls at once for the same URL make one payment; the second says so and sends nothing', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const [a, b] = await Promise.all([call(client, 'pay', { url: report, max_amount: '0.01' }), call(client, 'pay', { url: report, max_amount: '0.01' })]);
  const [paid, other] = a.json.replayed ? [b, a] : [a, b];
  assert.equal(paid.json.state, 'submitted', paid.text);
  assert.equal(paid.json.delivered, true);
  assert.equal(other.json.replayed, true, other.text);
  assert.equal(other.json.reference, paid.json.reference);
  assert.equal(other.json.intent_id, paid.json.intent_id);
  assert.match(other.json.intent_id, /^derived:[0-9a-f]{64}$/);
  assert.equal(other.json.ask_again, 'check-status');
  assert.match(other.json.ask_again_note, /Do not ask to pay for this again/);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
  assert.equal(ledger.all().length, 1);
  await client.close();
});

test('pay with an intent_id: asked again it pays nothing, says how it stands, and is refused for another URL', async () => {
  const { service, ledger } = await world();
  const client = await connect(service);
  const first = await call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'order-17' });
  assert.equal(first.json.state, 'submitted', first.text);
  assert.equal(first.json.intent_id, 'order-17');
  assert.equal(first.json.attempt, 1);
  assert.equal(first.json.ask_again, 'check-status');
  const asked = sellerRequests;
  const again = await call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'order-17' });
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.reference, first.json.reference);
  // Still open, or confirmed by the chain in the meantime: either way nothing is sent.
  assert.match(again.json.note, /A payment for this is still in progress|This was already paid/);
  assert.equal(sellerRequests, asked, 'the seller was not asked');
  const elsewhere = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '0.01', intent_id: 'order-17' });
  assert.equal(elsewhere.json.state, 'not_paid');
  assert.match(elsewhere.json.reason, /another URL/);
  assert.equal(elsewhere.json.ask_again, 'safe');
  for (const intent_id of ['', 'has space', 'order#2', 'derived:abc', 7]) {
    const bad = await call(client, 'pay', { url: report, max_amount: '0.01', intent_id });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /Invalid input: intent_id/, String(intent_id));
  }
  assert.equal(signatures, 1);
  assert.equal(ledger.all().length, 1);
  await client.close();
});

/**
 * A payment for a POST to the report's URL, as the engine records one: the
 * method and the body's hash, and never the body. These tools do not make
 * such a payment yet; a program that uses the engine on the same ledger can.
 */
function paidWithPost(ledger: Ledger, state: 'submitted' | 'completed', intentId: string): string {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: intentId, agentId: 'agent', destination: seller, amount: '10000', asset: 'USDC', resource: report, maxAmount: '10000', intentId, method: 'POST', bodySha256: 'ab'.repeat(32) });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_agent', policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { maxValiditySeconds: 60, payer: buyer.address, deliverySecret: 'cd'.repeat(32) } });
  ledger.transition(id, 'submitted', 'reported', { providerRef: `0x${'ab'.repeat(32)}` });
  if (state === 'completed') ledger.transition(id, 'completed', 'verified', { providerRef: `0x${'ab'.repeat(32)}` });
  return id;
}

test('a payment for a POST is not a payment for the GET of the same URL: its intent is refused for the GET, and it does not stand in for one', async () => {
  const { service, ledger, signer } = await world();
  const posted = paidWithPost(ledger, 'submitted', 'order-post');
  const client = await connect(service);

  // One intent is one request. The same URL asked for another way is not what that intent bought.
  const other = await call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'order-post' });
  assert.equal(other.json.state, 'not_paid', other.text);
  assert.match(other.json.reason, /another request to this URL/);
  assert.equal(other.json.reference, posted);
  assert.equal(other.json.ask_again, 'safe');
  nothingSigned();

  // With no signer, an open payment for this URL is the answer. An open payment for a POST to it is not.
  signer.close();
  const unsigned = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(unsigned.json.state, 'not_paid', unsigned.text);
  assert.equal(unsigned.json.reference, undefined, 'the POST is not handed back as this GET\'s payment');
  assert.equal(ledger.all().length, 1);
  nothingSigned();
  await client.close();
});

test('the answer to a POST is not asked for again with a GET, and is not handed to a GET that comes later', async () => {
  // What paying for the report costs in requests to the seller, with nothing else in the ledger.
  const plain = await world();
  const plainClient = await connect(plain.service);
  const before = sellerRequests;
  assert.equal((await call(plainClient, 'pay', { url: report, max_amount: '0.01' })).json.state, 'submitted');
  const requestsToPay = sellerRequests - before;
  await plainClient.close();

  // A POST that was paid and whose answer never arrived. Its body was not kept, so its request cannot be made again.
  const { service, ledger } = await world();
  const posted = paidWithPost(ledger, 'completed', `derived:${'c'.repeat(64)}`);
  const client = await connect(service);
  const asked = sellerRequests;
  const read = await call(client, 'read', { reference: posted });
  assert.equal(read.isError, true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sellerRequests, asked, 'the seller is not sent a GET for what a POST bought');

  signatures = 0;
  const paid = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(paid.json.state, 'submitted', paid.text);
  assert.equal(paid.json.earlier_payment, undefined);
  assert.notEqual(paid.json.reference, posted);
  assert.equal(sellerRequests - asked, requestsToPay, 'paying for the GET asks the seller what paying for it always asks, and nothing about the POST');
  assert.equal(signatures, 1);
  assert.equal(ledger.all().length, 2);
  await client.close();
});

test('two pay calls at once cannot exceed the budget together', async () => {
  const { service, ledger } = await world({ rule: { maxTotal: '10000' } }); // room for exactly one report
  const client = await connect(service);
  const [a, b] = await Promise.all([
    call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'first' }),
    call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'second' }),
  ]);
  assert.deepEqual([a.json.state, b.json.state].sort(), ['rejected', 'submitted']);
  const refused = a.json.state === 'rejected' ? a : b;
  assert.match(refused.json.reason, /total budget/);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
  assert.equal(ledger.all().length, 2);
  await client.close();
});

test('an outcome that is not known is reported as such, and counts against the budget', async () => {
  const { service } = await world({ rule: { maxTotal: '10000' }, service: { submitTimeoutMs: NO_ANSWER_AFTER } });
  const client = await connect(service);
  facilitator.mode = 'hang_before_execute';
  const answer = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(answer.isError, true);
  assert.equal(answer.json.state, 'unknown');
  assert.equal(answer.json.delivered, false);
  assert.match(answer.json.note, /Do not pay again/);

  assert.equal(answer.json.ask_again, 'check-status');

  facilitator.mode = 'ok';
  // The same purchase: it is still open, so nothing is sent.
  const same = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(same.json.state, 'unknown');
  assert.equal(same.json.replayed, true);
  assert.equal(same.json.ask_again, 'check-status');
  // Another purchase: the open one counts against the total.
  const again = await call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'another' });
  assert.equal(again.json.state, 'rejected');
  assert.match(again.json.reason, /total budget/);
  assert.equal(again.json.ask_again, 'safe');
  assert.equal(signatures, 1);
  await client.close();
});

/** One address, written as the shop gives it and three other ways that are the same URL. */
const spellings = (path: string): string[] => [`${shop.origin}${path}`, `${shop.origin}/a/..${path}`, `${shop.origin.replace('http:', 'HTTP:')}${path}`, `${shop.origin}/./${path.slice(1)}`];
/** The same request, as a GET and as a POST with a body: the path, and how it is called. */
const CALLED = [
  ['GET', '/report', {}],
  ['POST', '/ask', { method: 'POST', body: '{"q":1}' }],
] as const;

for (const [method, path, how] of CALLED) {
  test(`with no intent id, a ${method} of the same URL written another way is the payment that is open: in progress, and nothing more is paid`, async () => {
    // A chain that does not answer: the payment stays as it is, whether or not its money moved.
    const silent = Object.create(chain) as FakeChain;
    silent.authorizationUsed = () => Promise.reject(new Error('rpc: no answer'));
    for (const mode of ['hang_before_execute', 'hang_after_execute'] as const) {
      const { service, ledger, signer } = await world({ service: { chain: silent, submitTimeoutMs: NO_ANSWER_AFTER } });
      const client = await connect(service);
      const [as, ...others] = spellings(path);
      const [signed, moved] = [signatures, chain.transfers];
      facilitator.mode = mode;
      const first = await call(client, 'pay', { url: as, max_amount: '0.01', ...how });
      assert.equal(first.json.state, 'unknown', first.text);
      facilitator.mode = 'ok';
      const after = () => [signatures - signed, chain.transfers - moved, ledger.all().length];
      const once = [1, mode === 'hang_after_execute' ? 1 : 0, 1];
      const plain = await call(client, 'pay', { url: as, max_amount: '0.01', ...how });
      for (const url of others) {
        const again = await call(client, 'pay', { url, max_amount: '0.01', ...how });
        // Letter for letter what the URL as it was first written is told.
        assert.deepEqual(again.json, plain.json, url);
        assert.equal(again.json.state, 'unknown');
        assert.equal(again.json.replayed, true);
        assert.equal(again.json.reference, first.json.reference);
        assert.equal(again.json.ask_again, 'check-status');
        assert.doesNotMatch(again.text, /another intent id/);
        assert.deepEqual(after(), once, url);
      }
      // With no signer to ask, the open payment is the answer still.
      signer.close();
      for (const url of others) {
        const asleep = await call(client, 'pay', { url, max_amount: '0.01', ...how });
        assert.equal(asleep.json.state, 'unknown', asleep.text);
        assert.equal(asleep.json.reference, first.json.reference);
      }
      assert.deepEqual(after(), once);
      await client.close();
    }
  });

  test(`with no intent id, a ${method} of the same URL written another way, once the payment has ended: a delivered one is bought anew, and three failed ones are an end`, async () => {
    const { service, ledger } = await world();
    const client = await connect(service);
    const [as, other, third] = spellings(path);
    const first = await call(client, 'pay', { url: as, max_amount: '0.01', ...how });
    assert.equal(first.json.delivered, true, first.text);
    await service.recover();
    assert.equal(ledger.get(first.json.reference)!.state, 'completed');
    // As with the URL as it was written: paid and handed over, so asking again is a new purchase.
    const second = await call(client, 'pay', { url: other, max_amount: '0.01', ...how });
    assert.equal(second.json.delivered, true, second.text);
    assert.notEqual(second.json.reference, first.json.reference);
    await service.recover();

    // A payment that failed is tried again under its own purchase, whichever way the URL is written, and three are the end of it.
    const failed = () => {
      const id = randomUUID();
      const { bodySha256 } = ledger.get(first.json.reference)!.request;
      ledger.create(id, { idempotencyKey: id, agentId: 'agent', destination: seller, amount: '10000', asset: 'USDC', resource: as!, maxAmount: '10000', intentId: first.json.intent_id, ...(method === 'POST' ? { method, bodySha256: bodySha256! } : {}) });
      ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_agent', policyVersion: 1 });
      ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { maxValiditySeconds: 60, payer: buyer.address } });
      ledger.transition(id, 'failed', 'reported', { note: 'declined' });
    };
    failed();
    failed();
    const retried = await call(client, 'pay', { url: third, max_amount: '0.01', ...how });
    assert.deepEqual([retried.json.delivered, retried.json.attempt, retried.json.intent_id], [true, 3, first.json.intent_id], retried.text);
    await service.recover();
    for (let n = 0; n < 3; n += 1) failed();
    const signed = signatures;
    const plain = await call(client, 'pay', { url: third, max_amount: '0.01', ...how });
    for (const url of [as, other]) {
      const spent = await call(client, 'pay', { url, max_amount: '0.01', ...how });
      assert.deepEqual(spent.json, plain.json, url);
      assert.equal(spent.json.state, 'failed', spent.text);
      assert.equal(spent.json.replayed, true);
      assert.doesNotMatch(spent.json.reason ?? '', /another URL/);
    }
    assert.equal(signatures, signed);
    await client.close();
  });

  test(`an intent id used for a ${method} is for that URL however it is written, and for no other`, async () => {
    const { service, ledger } = await world();
    const client = await connect(service);
    const [as, ...others] = spellings(path);
    const first = await call(client, 'pay', { url: as, max_amount: '0.01', intent_id: 'order-1', ...how });
    assert.equal(first.json.delivered, true, first.text);
    for (const url of others) {
      const again = await call(client, 'pay', { url, max_amount: '0.01', intent_id: 'order-1', ...how });
      assert.equal(again.json.replayed, true, again.text);
      assert.equal(again.json.reference, first.json.reference);
      assert.equal(again.json.delivered, true);
    }
    for (const url of [`${as}?q=1`, `${as}/`, as!.toUpperCase().replace('HTTP:', 'http:'), `${shop.origin}/big`]) {
      const refused = await call(client, 'pay', { url, max_amount: '0.01', intent_id: 'order-1', ...how });
      assert.equal(refused.json.state, 'not_paid', url);
      assert.match(refused.json.reason, /for another URL\. One intent is one purchase: use another intent id/, url);
      assert.equal(refused.json.content, undefined);
    }
    // The same URL, written another way, called another way: another request to this URL, and it is said so.
    const otherwise = await call(client, 'pay', { url: others[0], max_amount: '0.01', intent_id: 'order-1', ...(method === 'GET' ? { method: 'POST', body: '{}' } : { ...how, body: '{"q":2}' }) });
    assert.equal(otherwise.json.state, 'not_paid');
    assert.match(otherwise.json.reason, /another request to this URL: another method or another body/);
    assert.equal(signatures, 1);
    assert.equal(ledger.all().length, 1);
    await client.close();
  });
}

// ---------------------------------------------------------------------------
// Recovery: on start, and on a timer
// ---------------------------------------------------------------------------

/** Write what a server that died mid-payment leaves behind, up to `state`. */
function leftBehind(ledger: Ledger, state: 'submitting' | 'submitted'): string {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent', destination: seller, amount: '10000', asset: 'USDC', resource: report, maxAmount: '10000' });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_agent', policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { maxValiditySeconds: 60, payer: buyer.address } });
  if (state === 'submitted') ledger.transition(id, 'submitted', 'reported', { providerRef: `0x${'ab'.repeat(32)}` });
  return id;
}
const settleOnChain = (id: string) => chain.used.add(`${buyer.address.toLowerCase()}:${nonceFor(id)}`);

test('on start, a payment left in submitting is recovered before tools are served', async () => {
  const first = await world();
  const id = leftBehind(first.ledger, 'submitting');
  first.ledger.close(); // the server died here, with the request in flight
  settleOnChain(id); // ...and the payment did settle

  // A chain that does not answer until the test lets it.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const slowChain = Object.create(chain) as FakeChain;
  slowChain.authorizationUsed = async (...args) => {
    await gate;
    return chain.authorizationUsed(...args);
  };

  const second = await world({ ledgerPath: first.ledgerPath, service: { chain: slowChain } });
  const payment = second.ledger.get(id)!;
  assert.equal(payment.state, 'submitting');

  const { client, started, connected } = wire(second.service);
  let serving = false;
  void connected.then(() => (serving = true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(serving, false, 'the client has asked, and the server has not answered: recovery comes first');
  assert.notEqual(payment.state, 'completed');

  open();
  await started;
  assert.equal(payment.state, 'completed', 'recovered by the time the server starts serving');
  await connected;
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['quote', 'pay', 'read']);
  assert.equal(payment.history.at(-1)!.source, 'verified');
  nothingSigned();
  await client.close();
});

test('the timer resolves a submitted payment without any tool call', async () => {
  const { service, ledger } = await world({ service: { recoverEveryMs: 20 } });
  const id = leftBehind(ledger, 'submitted');
  const payment = ledger.get(id)!;

  await service.start(); // the first pass: the chain has nothing yet, so it stays as it is
  assert.equal(payment.state, 'submitted');

  settleOnChain(id); // the settlement lands a moment later
  await until(() => payment.state === 'completed');
  assert.equal(payment.history.at(-1)!.source, 'verified');
  nothingSigned();
  service.stop();
});

test('the timer does not disturb a payment that is in flight', async () => {
  const { service, ledger } = await world({ service: { recoverEveryMs: 5 } });
  const client = await connect(service);
  // A facilitator that takes a while, so the timer fires several times mid-payment.
  const realSettle = facilitator.settle.bind(facilitator);
  facilitator.settle = async (payload) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return realSettle(payload);
  };
  try {
    const answer = await call(client, 'pay', { url: report, max_amount: '0.01' });
    assert.equal(answer.isError, false, answer.text);
    assert.equal(answer.json.state, 'submitted');
    const payment = ledger.all()[0]!;
    await until(() => payment.state === 'completed');
    assert.deepEqual(
      payment.history.filter((e) => !e.kind).map((e) => e.to),
      ['created', 'authorized', 'submitting', 'submitted', 'completed'],
      'never marked unknown behind the back of the call',
    );
    assert.equal(chain.transfers, 1);
  } finally {
    facilitator.settle = realSettle;
    service.stop();
    await client.close();
  }
});

// ---------------------------------------------------------------------------
// The wire: JSON-RPC as the server speaks it
// ---------------------------------------------------------------------------

test('the wire: malformed lines, unknown methods and notifications', async () => {
  const { service } = await world();
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  await runServer(service, toServer, fromServer);
  const lines: any[] = [];
  createInterface({ input: fromServer }).on('line', (line) => lines.push(JSON.parse(line)));
  const send = (value: unknown) => toServer.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\n');

  send('this is not json');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'x', version: '0' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  send({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
  send({ jsonrpc: '2.0', id: 'four', method: 'tools/call', params: { name: 'quote' } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'transfer_everything', arguments: {} } });
  send({ id: 6, method: 'ping' });
  send([{ jsonrpc: '2.0', id: 7, method: 'ping' }]);
  await until(() => lines.length >= 8);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(lines.length, 8, 'a notification gets no answer');
  const byId = new Map(lines.map((line) => [line.id, line]));
  // Two answers carry no id: the line that was not JSON, and the batch, which is not one message.
  assert.deepEqual(lines.filter((line) => line.id === null).map((line) => line.error.code), [-32700, -32600]);
  assert.equal(byId.get(1).result.protocolVersion, '2025-11-25', 'an unknown version is answered with the newest this server speaks');
  assert.deepEqual(byId.get(1).result.capabilities, { tools: {} });
  assert.deepEqual(byId.get(2).result, {});
  assert.equal(byId.get(3).error.code, -32601);
  assert.equal(byId.get('four').result.isError, true, 'a tool called with no arguments answers as a tool, with an error the model can read');
  assert.equal(byId.get(5).error.code, -32602);
  assert.equal(byId.get(6).error.code, -32600);
  assert.equal(byId.get(7), undefined);
  assert.ok(lines.every((line) => line.jsonrpc === '2.0'));
  toServer.end();
});

// ---------------------------------------------------------------------------
// Hard caps on mainnet
//
// No test here signs anything for mainnet. The signer below fails the test if
// it is reached, and every mainnet payment in this file is one that must be
// refused before signing. That a payment within the caps goes through on a
// network with real funds is shown in the core's tests, against the mock.
//
// These tests come before the ones that start a real process: those block
// this process for seconds at a time, and the local seller drops its idle
// connections meanwhile.
// ---------------------------------------------------------------------------

const MAINNET = networkNamed('base-mainnet');
let mainnetSignatures = 0;
const mustNotSign: TypedDataSigner = {
  address: buyer.address,
  signTypedData: () => {
    mainnetSignatures += 1;
    throw new Error('a signature was asked for on mainnet');
  },
};

/** A payment service on a network with real funds (Base mainnet unless another is named), with a rule far looser than the caps: 5 USDC per payment, 100 in total. */
function mainnetWorld(over: Partial<Policy> = {}, network: X402Network = MAINNET, more: Partial<PaymentServiceOptions> = {}) {
  const ledgerPath = more.ledger?.path ?? newLedgerPath();
  const ledger = more.ledger ?? new Ledger(ledgerPath, network);
  const signedPolicy = rule({ maxPerPayment: '5000000', maxTotal: '100000000', ...over });
  const service = new PaymentService({
    signer: mustNotSign,
    chain,
    ledger,
    developerPublicKey: developer.publicKey,
    signedPolicy,
    network: network.id,
    asset: network.token.address,
    assetLabel: network.token.label,
    decimals: network.token.decimals,
    httpTimeoutMs: 5000,
    submitTimeoutMs: 5000,
    recoverEveryMs: 0,
    responsesDir: newResponsesDir(),
    log: () => {},
    ...more,
  });
  return { ledger, ledgerPath, service };
}

/** Every network with real funds, Base mainnet among them. */
const REAL_FUNDS = Object.values(NETWORKS).filter((network) => network.realFunds);

/**
 * A seller written by hand that prices in USDC on whichever listed network
 * the path names: `/on/<network name>/cheap` for 0.05 and `/dear` for 0.50.
 * It only ever answers 402. Nothing in this file signs for one of its offers.
 */
async function sellerOnAnyNetwork(): Promise<{ origin: string; close(): void }> {
  const server = createServer((req, res) => {
    const [, on, name, what] = (req.url ?? '').split('/');
    const network = on === 'on' && name && Object.hasOwn(NETWORKS, name) ? NETWORKS[name] : undefined;
    const amount = what === 'cheap' ? '50000' : what === 'dear' ? '500000' : undefined;
    if (!network || !amount) return void res.writeHead(404).end();
    const required = {
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: network.id,
          amount,
          asset: network.token.address,
          payTo: seller,
          maxTimeoutSeconds: 300,
          extra: { name: network.token.eip712Name, version: network.token.eip712Version },
        },
      ],
    };
    res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') }).end('{}');
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Write a finished payment into a ledger by hand. This file makes no payment of its own where funds are real. */
function recordPaid(ledger: Ledger, amount: string): void {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'someone-else', destination: seller, amount, asset: 'USDC' });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_earlier', policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  ledger.transition(id, 'completed', 'reported', { providerRef: '0xearlier' });
}

const nothingSignedOnMainnet = () => {
  assert.equal(mainnetSignatures, 0, 'the signer was called on mainnet');
  nothingSigned();
};

test('on mainnet, a price above 0.10 is refused even when the rule allows it, and nothing is signed', async () => {
  mainnetSignatures = 0;
  const { service, ledger } = mainnetWorld();
  const client = await connect(service);

  // Quoting works as anywhere, and commits to nothing.
  const quote = await call(client, 'quote', { url: `${shop.origin}/mainnet-dear` });
  assert.equal(quote.json.price, '0.5', quote.text);
  assert.equal(quote.json.network, 'eip155:8453');
  assert.equal(quote.json.token, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');

  // The rule allows 5 USDC and the caller offers 1. The cap is 0.10.
  const refused = await call(client, 'pay', { url: `${shop.origin}/mainnet-dear`, max_amount: '1' });
  assert.equal(refused.isError, true);
  assert.equal(refused.json.state, 'rejected');
  assert.match(refused.json.reason, /above the hard cap of 0\.1 USDC per payment on eip155:8453/);
  assert.match(refused.json.note, /Nothing was paid/);
  nothingSignedOnMainnet();
  assert.deepEqual(ledger.all().map((p) => [p.state, p.submissions, p.request.amount]), [['rejected', 0, '500000']]);
  await client.close();
});

test('on mainnet, the payment that would pass 2.00 in total is refused, and nothing is signed', async () => {
  mainnetSignatures = 0;
  const { service, ledger } = mainnetWorld();
  // 1.96 USDC already in this ledger, as finished payments under another rule.
  // Written by hand: this file makes no mainnet payment of its own.
  for (const amount of ['60000', ...Array<string>(19).fill('100000')]) {
    const id = randomUUID();
    ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'someone-else', destination: seller, amount, asset: 'USDC' });
    ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_earlier', policyVersion: 1 });
    ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
    ledger.transition(id, 'completed', 'reported', { providerRef: '0xearlier' });
  }
  const client = await connect(service);

  const refused = await call(client, 'pay', { url: `${shop.origin}/mainnet-cheap`, max_amount: '0.05' });
  assert.equal(refused.json.state, 'rejected');
  assert.match(refused.json.reason, /would pass the hard cap of 2 USDC in total on eip155:8453 \(1\.96 USDC already counted\)/);
  nothingSignedOnMainnet();
  assert.equal(ledger.all().filter((p) => p.state === 'rejected').length, 1);
  await client.close();
});

test('on every network with real funds the caps are the same, and nothing is signed for a payment they refuse', async () => {
  mainnetSignatures = 0;
  const anywhere = await sellerOnAnyNetwork();
  try {
    for (const network of REAL_FUNDS) {
      const { service, ledger } = mainnetWorld({}, network);
      const client = await connect(service);

      // Quoting works as anywhere, commits to nothing, and names this network's own token.
      const quote = await call(client, 'quote', { url: `${anywhere.origin}/on/${network.name}/dear` });
      assert.equal(quote.json.price, '0.5', `${network.name}: ${quote.text}`);
      assert.equal(quote.json.network, network.id);
      assert.equal(quote.json.token, network.token.address);

      // Above 0.10 in one payment, though the rule allows 5.
      const dear = await call(client, 'pay', { url: `${anywhere.origin}/on/${network.name}/dear`, max_amount: '1' });
      assert.equal(dear.json.state, 'rejected', network.name);
      assert.ok(dear.json.reason.includes(`above the hard cap of 0.1 USDC per payment on ${network.id}`), dear.json.reason);

      // Past 2.00 in total, with 1.96 already in this network's ledger.
      for (const amount of ['60000', ...Array<string>(19).fill('100000')]) recordPaid(ledger, amount);
      const over = await call(client, 'pay', { url: `${anywhere.origin}/on/${network.name}/cheap`, max_amount: '0.05' });
      assert.equal(over.json.state, 'rejected', network.name);
      assert.ok(over.json.reason.includes(`would pass the hard cap of 2 USDC in total on ${network.id} (1.96 USDC already counted)`), over.json.reason);

      // A seller on another network is not paid from this one, whatever it asks.
      const other = REAL_FUNDS.find((n) => n !== network)!;
      const foreign = await call(client, 'pay', { url: `${anywhere.origin}/on/${other.name}/cheap`, max_amount: '0.05' });
      assert.equal(foreign.json.state, 'not_paid', `${network.name}: ${foreign.text}`);

      // Nothing this service was asked for got as far as being sent.
      assert.equal(ledger.all().filter((p) => p.request.agentId !== 'someone-else' && p.submissions > 0).length, 0);
      await client.close();
      nothingSignedOnMainnet();
    }
  } finally {
    anywhere.close();
  }
});

test('the 2.00 total is one total: choosing another network does not start it again', async () => {
  mainnetSignatures = 0;
  const anywhere = await sellerOnAnyNetwork();
  try {
    // One home, as the repository is one folder, with 1.96 already counted on Base mainnet.
    const home = mkdtempSync(join(tmpdir(), 'mcp-home-'));
    const onBase = new Ledger(join(home, ledgerNameFor(MAINNET)), MAINNET);
    for (const amount of ['60000', ...Array<string>(19).fill('100000')]) recordPaid(onBase, amount);

    for (const network of REAL_FUNDS.filter((n) => n !== MAINNET)) {
      // The server's own configuration for that network, in that home, with nothing in its own ledger.
      const f = files();
      const config = loadConfig({ POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, ANCHOR_NETWORK: network.name, ALLOW_UNTESTED_NETWORKS: '1' }, home);
      assert.equal(config.ledgerPath, join(home, ledgerNameFor(network)));
      const ledger = new Ledger(config.ledgerPath, network);
      const { service } = mainnetWorld({}, network, { ledger, countedElsewhere: countedOnOtherNetworks(network, home) });
      const client = await connect(service);

      const refused = await call(client, 'pay', { url: `${anywhere.origin}/on/${network.name}/cheap`, max_amount: '0.05' });
      assert.equal(refused.isError, true);
      assert.equal(refused.json.state, 'rejected', `${network.name}: ${refused.text}`);
      assert.ok(
        refused.json.reason.includes(`would pass the hard cap of 2 USDC in total on ${network.id} (1.96 USDC already counted, 1.96 USDC of it in other ledgers)`),
        refused.json.reason,
      );
      assert.match(refused.json.note, /Nothing was paid/);
      assert.deepEqual(ledger.all().map((p) => [p.state, p.submissions]), [['rejected', 0]]);
      await client.close();
      ledger.close();
      nothingSignedOnMainnet();
    }

    // And back on Base mainnet, what the others hold counts there. None of them holds anything that counts: only refusals.
    const { service: baseService } = mainnetWorld({}, MAINNET, { ledger: onBase, countedElsewhere: countedOnOtherNetworks(MAINNET, home) });
    const again = await baseService.pay(`${shop.origin}/mainnet-cheap`, '0.05');
    assert.equal(again.state, 'rejected');
    assert.match(again.reason!, /\(1\.96 USDC already counted\)$/);
    onBase.close();

    // A ledger of another network that cannot be read stops every payment. Nothing is assumed to be zero.
    const broken = mkdtempSync(join(tmpdir(), 'mcp-home-'));
    writeFileSync(join(broken, ledgerNameFor(networkNamed('polygon'))), '{"seq":1,"at":"2026-01-01T00:00:00Z","ledger":{"network":"eip155:8453"}}\n');
    const ARBITRUM = networkNamed('arbitrum-one');
    const { service: blind, ledger: blindLedger } = mainnetWorld({}, ARBITRUM, { countedElsewhere: countedOnOtherNetworks(ARBITRUM, broken) });
    const unsure = await blind.pay(`${anywhere.origin}/on/arbitrum-one/cheap`, '0.05');
    assert.equal(unsure.state, 'rejected');
    assert.match(unsure.reason!, /the hard cap total could not be counted, so nothing is paid on eip155:42161/);
    assert.deepEqual(blindLedger.all().map((p) => [p.state, p.submissions]), [['rejected', 0]]);
    nothingSignedOnMainnet();
  } finally {
    anywhere.close();
  }
});

test('no tool input, setting or environment variable changes the caps', async () => {
  mainnetSignatures = 0;
  const dear = `${shop.origin}/mainnet-dear`;

  // The environment, with the server's own settings loader watching: nothing
  // in it becomes a setting, and the payment is refused the same.
  const names = ['ANCHOR_MAX_PER_PAYMENT', 'ANCHOR_MAX_TOTAL', 'ANCHOR_HARD_CAPS', 'ANCHOR_DISABLE_CAPS', 'HARD_CAPS', 'MAX_PER_PAYMENT', 'MAX_TOTAL', 'DISABLE_HARD_CAPS', 'MAINNET_CAPS', 'NODE_ENV'];
  const f = files();
  const onMainnet = { POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, RPC_URL: 'unused', ANCHOR_NETWORK: 'base-mainnet', ALLOW_UNTESTED_NETWORKS: '1' };
  const plain = loadConfig(onMainnet, f.dir);
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const value of ['off', '0', '999999999']) {
      const loud = Object.fromEntries(names.map((name) => [name, value]));
      Object.assign(process.env, loud);
      const config = loadConfig({ ...onMainnet, ...loud }, f.dir);
      assert.deepEqual(config, plain, 'none of them is a setting');
      const { service } = mainnetWorld();
      const refused = await service.pay(dear, '1000');
      assert.equal(refused.state, 'rejected', `with the environment set to ${value}`);
      assert.match(refused.reason!, /hard cap/);
    }
  } finally {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }

  // The tool's inputs: anything beyond a URL and a maximum is refused, and the maximum is a ceiling, not a lift.
  const { service, ledger } = mainnetWorld({ maxPerPayment: '999999999999', maxTotal: '999999999999' });
  const client = await connect(service);
  for (const extra of [{ hard_caps: false }, { max_per_payment: '5' }, { network: 'base-sepolia' }, { caps: 'off' }, { real_funds: false }]) {
    const answer = await call(client, 'pay', { url: dear, max_amount: '0.5', ...extra });
    assert.equal(answer.isError, true);
    assert.match(answer.text, /Invalid input: this tool takes only url, max_amount, intent_id, method, body and content_type/);
  }
  assert.equal(ledger.all().length, 0, 'a refused input reaches no ledger');
  const large = await call(client, 'pay', { url: dear, max_amount: '1000000' });
  assert.equal(large.json.state, 'rejected');
  assert.match(large.json.reason, /hard cap of 0\.1 USDC per payment/);
  await client.close();
  nothingSignedOnMainnet();

  // The server has no setting that could carry a cap, and its sources never name one to set.
  assert.deepEqual(Object.keys(plain).sort(), ['ledgerPath', 'maxContentBytes', 'maxResponseBytes', 'network', 'policyFile', 'publicKeyFile', 'recoverEveryMs', 'responsesDir', 'rpcUrl', 'signerUrl']);
  for (const name of readdirSync(join(import.meta.dirname, '..', 'src'))) {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', name), 'utf8');
    assert.ok(!/HARD_CAPS\s*[\[.=]|checkHardCaps|realFunds\s*[:=]\s*(false|true)/.test(source), `${name} sets or sidesteps a cap`);
  }
});

test('on the test network, the caps do not apply: the rule alone decides', async () => {
  const { service, ledger } = await world({ rule: { maxPerPayment: '1000000' } });
  const client = await connect(service);
  const paid = await call(client, 'pay', { url: `${shop.origin}/half-dollar`, max_amount: '0.5' });
  assert.equal(paid.json.state, 'submitted', paid.text);
  assert.equal(paid.json.price, '0.5');
  assert.equal(paid.json.delivered, true);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
  assert.equal(ledger.all()[0]!.request.amount, '500000');
  await client.close();
});

// ---------------------------------------------------------------------------
// The signer: the server holds no key and asks for each signature
// ---------------------------------------------------------------------------

test('a signer that is not there: pay says not_paid, and nothing is asked of the seller, recorded or sent', async () => {
  const { service, ledger, signer } = await world();
  const client = await connect(service);
  signer.close();

  // Asking a price needs no signer.
  const quote = await call(client, 'quote', { url: report });
  assert.equal(quote.json.price, '0.01');
  const asked = sellerRequests;

  const answer = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(answer.isError, true);
  assert.equal(answer.json.state, 'not_paid');
  assert.match(answer.json.reason, /the signer at http:\/\/127\.0\.0\.1:\d+ does not answer/);
  assert.match(answer.json.note, /Nothing was signed/);
  assert.equal(answer.json.reference, undefined);
  assert.equal(answer.json.delivered, false);
  assert.equal(ledger.all().length, 0, 'nothing was recorded');
  assert.equal(sellerRequests, asked, 'the seller was not asked for anything');
  nothingSigned();
  await client.close();
});

test('a signer that obeys another key, or is for real funds: pay says so before anything is recorded', async () => {
  // The public key file the server was given is not the key the signer was made with.
  const other = generateKeyPairSync('ed25519').publicKey;
  const pinnedElsewhere = await world({ signer: { pinned: other } });
  let client = await connect(pinnedElsewhere.service);
  const asked = sellerRequests;
  const wrongKey = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(wrongKey.json.state, 'not_paid');
  assert.match(wrongKey.json.reason, /another key/);
  assert.match(wrongKey.json.reason, /POLICY_PUBLIC_KEY_FILE/);
  assert.ok(wrongKey.json.reason.includes(fingerprintOf(other).slice(0, 16)), 'the reason names the key the signer obeys');
  assert.ok(wrongKey.json.reason.includes(fingerprintOf(developer.publicKey).slice(0, 16)), 'and the one the server was given');
  assert.equal(pinnedElsewhere.ledger.all().length, 0);
  await client.close();

  // A keystore for real funds, asked by a server on the test network.
  const realFunds = await world({ signer: { realFunds: true } });
  client = await connect(realFunds.service);
  const wrongKind = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(wrongKind.json.state, 'not_paid');
  assert.match(wrongKind.json.reason, /real funds/);
  assert.equal(realFunds.ledger.all().length, 0);
  await client.close();

  assert.equal(sellerRequests, asked, 'the seller was not asked for anything');
  nothingSigned();
});

test('a signer that goes away between the check and the signature: the payment ends failed and nothing was sent', async () => {
  // It says what it is, and then it is gone.
  let asks = 0;
  const gone: typeof fetch = async (input, init) => {
    if (!String(input).endsWith('/v1/sign')) return fetch(input, init);
    asks += 1;
    throw new TypeError('fetch failed');
  };
  const { service, ledger, signer } = await world({ signer: { fetch: gone } });
  const client = await connect(service);
  const answer = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(answer.isError, true);
  assert.equal(answer.json.state, 'failed', answer.text);
  assert.match(answer.json.reason, /could not sign the authorisation: the signer at .* does not answer/);
  assert.match(answer.json.note, /No money moved/);
  assert.equal(asks, 1, 'the signer is asked once and never again');

  // The intent was on disk before the signer was asked (I4), and the payment went in once (I3).
  const [payment] = ledger.all();
  assert.deepEqual(payment!.history.filter((entry) => !entry.kind).map((entry) => entry.to), ['created', 'authorized', 'submitting', 'failed']);
  assert.equal(payment!.submissions, 1);
  assert.equal(signer.journal.entries.length, 0, 'the signer counted nothing');
  nothingSigned();

  // A failed payment does not count: the budget is as it was.
  assert.equal((await call(client, 'pay', { url: report, max_amount: '0.01' })).json.state, 'failed');
  assert.equal(ledger.all().length, 2);
  await client.close();
});

test('a slow signer is a certain "not sent": the payment ends failed, never unknown', async () => {
  const slow: typeof fetch = (input, init) =>
    String(input).endsWith('/v1/sign')
      ? new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
      : fetch(input, init);
  // The service gives a payment one second. The signer is given a tenth of that.
  const { service, ledger } = await world({ signer: { fetch: slow, timeoutMs: 100 } });
  const client = await connect(service);
  const answer = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(answer.json.state, 'failed', answer.text);
  assert.match(answer.json.reason, /no answer within 100 ms/);
  assert.equal(ledger.all()[0]!.state, 'failed');
  nothingSigned();
  await client.close();
});

// ---- The two counts under a rule: the ledger's, and the signer's.

/** What a payment ends with when the signer refuses it for the rule's total, as the engine records it. */
const SIGNER_SAID = 'could not sign the authorisation: signer refused: amount would exceed the total budget';

test("the ledger shows room and the signer's count has none: the answer says whose count it was, why they differ and what to do", async () => {
  // The signer has counted the whole of the rule's total. The ledger the server was started with has counted nothing.
  const { service, ledger, signer } = await world({ rule: { maxTotal: '20000' }, signer: { counted: [{ value: '10000' }, { value: '10000' }] } });
  const client = await connect(service);
  const answer = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(answer.isError, true);
  assert.equal(answer.json.state, 'failed', answer.text);
  assert.equal(answer.json.ask_again, 'safe');
  assert.equal(answer.json.delivered, false);

  // In plain words: it is the signer's count, and nothing the ledger shows.
  assert.equal(answer.json.reason, "the signer refused it: by its own count, this payment would pass the rule's total");
  assert.match(answer.json.note, /^Not paid\. No money moved\. The signer counts everything it has signed for under a rule, for good, payments that failed afterwards included\./);
  assert.match(answer.json.note, /This server's ledger does not count those, so it allowed a payment the signer has no room for\./);
  // Nothing an agent can do, and what a person does.
  assert.match(answer.json.note, /Nothing this caller can do changes that, and asking again will be refused the same way: only a person can sign a rule\./);
  assert.match(answer.json.note, /a person has to sign a rule with a new id and a new total at a terminal; the command for that is shown by: npx @withanchor\/cli status$/);
  // Asking again is not offered as the next thing to do.
  assert.match(answer.json.ask_again_note, /^No money moved\. Asking again will be refused the same way: the signer's count does not go down\. Tell a person instead/);
  assert.doesNotMatch(answer.text, /total budget|Safe to ask again|attempt 2 of/);

  // The ledger keeps what happened, in the words it happened in. Nothing was signed, sent or counted.
  const [payment] = ledger.all();
  assert.equal(payment!.state, 'failed');
  assert.equal(payment!.history.at(-1)!.note, SIGNER_SAID);
  assert.equal(signer.journal.entries.length, 2, 'a refusal is not counted');
  assert.equal(facilitator.settleCalls, 0);
  nothingSigned();

  // Asked again, and again: the same words each time, and nothing sent.
  for (const _ of [2, 3]) {
    const again = await call(client, 'pay', { url: report, max_amount: '0.01' });
    assert.equal(again.json.state, 'failed', again.text);
    assert.equal(again.json.reason, answer.json.reason);
    assert.match(again.json.ask_again_note, /Asking again will be refused the same way/);
  }
  // Its three attempts are used. What is said of it is still the signer's count, not "give a new intent id".
  const used = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(used.json.replayed, true, used.text);
  assert.equal(used.json.reason, answer.json.reason);
  assert.match(used.json.note, /The signer counts everything it has signed for under a rule/);
  assert.match(used.json.ask_again_note, /Asking again will be refused the same way/);
  assert.doesNotMatch(used.text, /total budget|Give a new intent id/);
  assert.equal(ledger.all().length, 3);

  // And the same of the payment asked about by its reference.
  const about = service.about(payment!.id)!;
  assert.equal(about.reason, answer.json.reason);
  assert.match(about.note, /The signer counts everything it has signed for under a rule/);
  assert.match(about.ask_again_note, /Asking again will be refused the same way/);
  nothingSigned();
  await client.close();
});

test('the same when payments that failed used the room: the ledger stops counting them, and the signer does not', async () => {
  const { service, ledger, signer } = await world({ rule: { maxTotal: '20000' } });
  // Two payments signed for and handed to a facilitator that fails. The chain's clock is past the end of each
  // authorisation, so the chain shows that neither was made, and the ledger stops counting them.
  facilitator.mode = 'settle_fails';
  chain.now += 600;
  for (const name of ['first', 'second']) {
    const lost = await service.pay(report, '0.01', { intentId: name });
    assert.ok(lost.state === 'unknown' || lost.state === 'failed', JSON.stringify(lost));
    await service.recover();
  }
  facilitator.mode = 'ok';
  chain.now -= 600;
  assert.deepEqual(ledger.all().map((payment) => payment.state), ['failed', 'failed']);
  assert.equal(chain.transfers, 0);
  assert.equal(signer.journal.entries.length, 2, 'the signer counts what it signed for');
  assert.equal(signatures, 2);

  // By the ledger nothing is spent, so the payment is allowed and goes to the signer, which has no room.
  const refused = await service.pay(report, '0.01', { intentId: 'third' });
  assert.equal(refused.state, 'failed', JSON.stringify(refused));
  assert.equal(refused.reason, "the signer refused it: by its own count, this payment would pass the rule's total");
  assert.match(refused.note, /payments that failed afterwards included/);
  assert.equal(signatures, 2);
  assert.equal(signer.journal.entries.length, 2);
  assert.equal(chain.transfers, 0);
  service.stop();
});

test("only the signer's own sentence is taken for its refusal: a part of it, or the words inside other words, is not", () => {
  assert.equal(signerRefusedForTotal(SIGNER_SAID), true);
  assert.equal(signerRefusedForTotal('could not sign the transaction: signer refused: amount would exceed the total budget'), true);
  for (const other of [
    undefined,
    '',
    'amount would exceed the total budget', // the rule's refusal from the ledger's own count: nothing was asked of the signer
    'signer refused: amount would exceed the total budget',
    `${SIGNER_SAID} `,
    `${SIGNER_SAID}. more`,
    `the seller refused the payment: ${SIGNER_SAID}`,
    'could not sign the authorisation: signer refused: amount would exceed the per-payment limit',
    'could not sign the authorisation: the signer at http://127.0.0.1:4025 does not answer',
  ]) {
    assert.equal(signerRefusedForTotal(other), false, String(other));
  }
});

test("the rule's total used up by the ledger's own count is refused before the signer is asked, and is not called the signer's refusal", async () => {
  const { service, signer } = await world({ rule: { maxTotal: '10000' } });
  assert.equal((await service.pay(report, '0.01')).state, 'submitted');
  const over = await service.pay(report, '0.01', { intentId: 'one-more' });
  assert.equal(over.state, 'rejected', JSON.stringify(over));
  assert.match(over.reason!, /total budget/);
  assert.doesNotMatch(JSON.stringify(over), /the signer refused|by its own count/);
  assert.equal(signer.journal.entries.length, 1);
  service.stop();
});

test('a payment through the signer is counted by the signer, with what was signed', async () => {
  const { service, ledger, signer } = await world();
  const client = await connect(service);
  const paid = await call(client, 'pay', { url: report, max_amount: '0.01' });
  assert.equal(paid.json.state, 'submitted', paid.text);
  assert.equal(signatures, 1);
  const [entry] = signer.journal.entries;
  const [payment] = ledger.all();
  assert.equal(signer.journal.entries.length, 1);
  assert.equal(entry!.value, '10000');
  assert.equal(entry!.to.toLowerCase(), seller.toLowerCase());
  assert.equal(entry!.payer.toLowerCase(), buyer.address.toLowerCase());
  assert.equal(entry!.policyId, 'pol_agent');
  assert.equal(entry!.nonce, nonceFor(payment!.id), 'the nonce is the one the payment reference gives');
  // What the ledger recorded as the payer came from the signer, not from a key held here.
  assert.equal((payment!.providerContext as { payer: string }).payer, buyer.address);
  await client.close();
});

// ---------------------------------------------------------------------------
// Configuration and the real process
// ---------------------------------------------------------------------------

/** The files a developer hands the server, made the way `policy create` makes them. */
function files(signed: SignedPolicy = rule(), publicKey: KeyObject = developer.publicKey) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-files-'));
  const policyFile = join(dir, 'policy.json');
  const publicKeyFile = join(dir, 'public-key.pem');
  const signingKeyFile = join(dir, 'signing-key.pem');
  writeFileSync(policyFile, JSON.stringify(signed, null, 2));
  writeFileSync(publicKeyFile, publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(signingKeyFile, developer.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  return { dir, policyFile, publicKeyFile, signingKeyFile, ledgerPath: join(dir, 'mcp.ledger.jsonl') };
}

/** A local port with nothing listening: the child process can reach no chain. */
async function deadRpc(): Promise<string> {
  const server = createServer().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

/** Where no signer listens. A server told to ask there finds nobody, and none of this reaches a signer a person may be running. */
const NO_SIGNER = 'http://127.0.0.1:9';

/** The server's settings. There is no wallet key among them. */
const env = (f: ReturnType<typeof files>, rpcUrl: string, more: Record<string, string> = {}) => ({
  ANCHOR_SIGNER_URL: NO_SIGNER,
  POLICY_FILE: f.policyFile,
  POLICY_PUBLIC_KEY_FILE: f.publicKeyFile,
  LEDGER_PATH: f.ledgerPath,
  RPC_URL: rpcUrl,
  ...more,
});

/** Everything that would give away the wallet key, the signing key or the rule file if it appeared in an output. */
function secrets(f: ReturnType<typeof files>): string[] {
  const jwk = developer.privateKey.export({ format: 'jwk' }) as { d: string };
  const raw = Buffer.from(jwk.d, 'base64url');
  const pemBody = readFileSync(f.signingKeyFile, 'utf8').replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const signed = JSON.parse(readFileSync(f.policyFile, 'utf8')) as SignedPolicy;
  return [walletKey, walletKey.slice(2), pemBody, jwk.d, raw.toString('base64'), raw.toString('hex'), signed.signature, readFileSync(f.policyFile, 'utf8'), JSON.stringify(signed)];
}
const assertNoSecret = (text: string, f: ReturnType<typeof files>, what: string) => {
  for (const secret of secrets(f)) assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `${what} contains a key or the rule file`);
  assert.ok(!text.includes('PRIVATE KEY'), what);
};

test("the server's configuration has no path to the signing key, and the server will not take one", async () => {
  const f = files();
  const config = loadConfig(env(f, 'http://127.0.0.1:1'));
  assert.deepEqual(Object.keys(config).sort(), ['ledgerPath', 'maxContentBytes', 'maxResponseBytes', 'network', 'policyFile', 'publicKeyFile', 'recoverEveryMs', 'responsesDir', 'rpcUrl', 'signerUrl']);
  assert.ok(!JSON.stringify(config).includes('signing'), 'nothing in the configuration names a signing key');

  // Told where the signing key is, it refuses to start instead of ignoring it.
  assert.throws(() => loadConfig(env(f, 'http://127.0.0.1:1', { POLICY_SIGNING_KEY_FILE: f.signingKeyFile })), /must not be told where the signing key is/);
  assert.throws(() => loadConfig(env(f, 'http://127.0.0.1:1', { SIGNING_KEY: 'x' })), /must not be told where the signing key is/);
  assert.throws(() => loadConfig({ ...env(f, 'http://127.0.0.1:1'), POLICY_FILE: '' }), /POLICY_FILE/);

  // The package itself never touches the command that signs rules.
  const sources = readdirSync(join(import.meta.dirname, '..', 'src')).map((name) => readFileSync(join(import.meta.dirname, '..', 'src', name), 'utf8'));
  assert.ok(sources.length >= 4);
  for (const source of sources) {
    // An import of it, that is: the server does name the command, as text, when it tells a person to approve.
    assert.ok(!/(?:from|import\()\s*['"]@withanchor\/cli\b/.test(source), 'the server imports the signing command');
    assert.ok(!/signPolicy|createPrivateKey|generateKeyPair/.test(source), 'the server can sign or make keys');
  }
});

test('the server takes no wallet key: one in its environment stops it, and its sources cannot use one', () => {
  const f = files();
  const settings = env(f, 'http://127.0.0.1:1');

  // Either wallet variable, on any network, with a key or with anything else in it.
  const mainnetKey = generatePrivateKey();
  for (const network of ['base-sepolia', 'base-mainnet', 'polygon']) {
    const { LEDGER_PATH: _ledger, ...shared } = settings;
    const base = network === 'base-sepolia' ? settings : { ...shared, ANCHOR_NETWORK: network, ALLOW_UNTESTED_NETWORKS: '1' };
    for (const [name, value] of [['EVM_PRIVATE_KEY', walletKey], ['EVM_PRIVATE_KEY_MAINNET', mainnetKey], ['EVM_PRIVATE_KEY', '0x1234'], ['EVM_PRIVATE_KEY_MAINNET', 'x']] as const) {
      assert.throws(() => loadConfig({ ...base, [name]: value }, f.dir), (error: Error) => {
        assert.ok(error instanceof ConfigError, `${network} ${name}`);
        assert.ok(error.message.startsWith(`${name} is set. The payment server holds no wallet key`), `${network} ${name}`);
        assert.match(error.message, /signer/);
        assert.ok(value.length < 8 || !error.message.includes(value.slice(2)), 'the refusal quoted the value');
        return true;
      });
    }
    // Set and empty is not set.
    assert.doesNotThrow(() => loadConfig({ ...base, EVM_PRIVATE_KEY: '', EVM_PRIVATE_KEY_MAINNET: '' }, f.dir), network);
  }

  // Where the signer is asked: this machine, by its address, and nowhere else.
  const { ANCHOR_SIGNER_URL: _unset, ...unset } = settings;
  assert.equal(loadConfig(unset).signerUrl, 'http://127.0.0.1:4025');
  assert.equal(loadConfig({ ...settings, ANCHOR_SIGNER_URL: '' }).signerUrl, 'http://127.0.0.1:4025');
  assert.equal(loadConfig({ ...settings, ANCHOR_SIGNER_URL: 'http://127.0.0.1:5000' }).signerUrl, 'http://127.0.0.1:5000');
  assert.equal(loadConfig({ ...settings, ANCHOR_SIGNER_URL: 'http://127.0.0.1:5000/' }).signerUrl, 'http://127.0.0.1:5000');
  for (const elsewhere of [
    'https://127.0.0.1:4025',
    'http://localhost:4025',
    'http://127.0.0.1',
    'http://0.0.0.0:4025',
    'http://192.168.1.10:4025',
    'http://[::1]:4025',
    'http://127.0.0.1.example.com:4025',
    'http://user@127.0.0.1:4025',
    'http://127.0.0.1:4025/v1',
    'http://127.0.0.1:4025/?to=elsewhere',
    'signer.example.com',
  ]) {
    assert.throws(() => loadConfig({ ...settings, ANCHOR_SIGNER_URL: elsewhere }), (error: Error) => error instanceof ConfigError && /ANCHOR_SIGNER_URL.*127\.0\.0\.1/.test(error.message), elsewhere);
  }

  // The package's own sources: nothing that turns a key into a wallet, and of
  // the signer package only the part that asks.
  const dir = join(import.meta.dirname, '..', 'src');
  for (const name of readdirSync(dir)) {
    const source = readFileSync(join(dir, name), 'utf8');
    assert.ok(!/privateKeyToAccount|viem\/accounts|mnemonicToAccount|hdKeyToAccount/.test(source), `${name} can make a wallet from a key`);
    assert.ok(!/@withanchor\/signer['"]/.test(source), `${name} loads the signer itself, not only its client`);
    assert.ok(!/openKeystore|unseal|openRuleKey/.test(source), `${name} can open a sealed file`);
  }
});

test('the real process: an MCP client lists the tools, quotes and is refused over the limit; no output holds a key', REAL_PROCESS, async () => {
  const f = files();
  const running = await startSigner();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN],
    env: env(f, await deadRpc(), { RECOVER_EVERY_SECONDS: '1', ANCHOR_SIGNER_URL: running.url }),
    stderr: 'pipe',
  });
  onEnd(() => transport.close());
  let stderr = '';
  transport.stderr!.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(transport);
  const outputs: string[] = [];
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['quote', 'pay', 'read']);
    outputs.push(JSON.stringify(tools), JSON.stringify(client.getServerVersion()), client.getInstructions() ?? '');

    const quote = await call(client, 'quote', { url: report });
    assert.equal(quote.json.price, '0.01');
    assert.equal(quote.json.pay_to, seller);

    const refused = await call(client, 'pay', { url: report, max_amount: '0.001' });
    assert.equal(refused.json.state, 'rejected');
    assert.match(refused.json.reason, /above your maximum/);

    const stranger = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '1' });
    assert.equal(stranger.json.state, 'rejected');

    const invalid = await call(client, 'pay', { url: report, max_amount: 5 });
    const missing = await call(client, 'quote', { url: `${shop.origin}/nothing-here` });
    const unreachable = await call(client, 'quote', { url: 'http://127.0.0.1:1/x' });
    outputs.push(quote.text, refused.text, stranger.text, invalid.text, missing.text, unreachable.text);
    await assert.rejects(client.callTool({ name: 'show_policy', arguments: {} }), /Unknown tool/);
  } finally {
    await client.close();
  }

  assert.equal(facilitator.verifyCalls, 0);
  assert.equal(chain.transfers, 0);
  assertNoSecret(outputs.join('\n'), f, 'a tool output');
  assertNoSecret(stderr, f, 'the server log');
  assert.match(stderr, new RegExp(`signs as ${buyer.address}`, 'i'), 'the log names the wallet by its address, as the signer gave it');
  assert.match(stderr, /pol_agent, version 1/);
  assert.equal(signatures, 0);
  assert.equal(running.journal.entries.length, 0, 'the signer was asked for no signature');

  // What it left on disk: two refusals, no intent. The server bound the ledger to its network.
  const ledger = new Ledger(f.ledgerPath, networkNamed('base-sepolia'));
  assert.deepEqual(ledger.all().map((p) => [p.state, p.submissions]), [['rejected', 0], ['rejected', 0]]);
  ledger.close();
  assertNoSecret(readFileSync(f.ledgerPath, 'utf8'), f, 'the ledger');
});

test('the real process has no key in its environment: it pays through the signer, and with the signer gone it pays nothing', REAL_PROCESS, async () => {
  const f = files();
  const running = await startSigner();
  const childEnv = env(f, await deadRpc(), { RECOVER_EVERY_SECONDS: '1', ANCHOR_SIGNER_URL: running.url });
  for (const [name, value] of Object.entries(childEnv)) {
    assert.ok(!/KEY$|PRIVATE|SECRET|PASS/i.test(name), `${name} is handed to the server`);
    assert.ok(!/[0-9a-fA-F]{64}/.test(value), `${name} holds something shaped like a key`);
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], env: childEnv, stderr: 'pipe' });
  onEnd(() => transport.close());
  let stderr = '';
  transport.stderr!.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(transport);
  const outputs: string[] = [];
  try {
    // One payment, start to finish: the server asks the signer, the signer checks the rule and signs, the seller is paid.
    const paid = await call(client, 'pay', { url: report, max_amount: '0.01' });
    assert.equal(paid.json.state, 'submitted', paid.text);
    assert.equal(paid.json.delivered, true);
    assert.match(paid.json.content, /the answer is 42/);
    assert.equal(signatures, 1);
    assert.equal(facilitator.settleCalls, 1);
    assert.equal(chain.transfers, 1);
    assert.equal(running.journal.entries.length, 1);
    assert.equal(running.journal.entries[0]!.value, '10000');
    assert.equal(running.journal.entries[0]!.to.toLowerCase(), seller.toLowerCase());

    // A recipient the rule does not name: the server refuses it, and the signer is not asked.
    const elsewhere = await call(client, 'pay', { url: `${shop.origin}/pays-a-stranger`, max_amount: '1' });
    assert.equal(elsewhere.json.state, 'rejected');
    assert.equal(signatures, 1);

    // The signer stops. The server is still there, and can still say what a thing costs.
    running.close();
    const asked = sellerRequests;
    // The same purchase is still open (submitted, the chain not reachable here): it is the answer, signer or not.
    const open = await call(client, 'pay', { url: report, max_amount: '0.01' });
    assert.equal(open.json.state, 'submitted', open.text);
    assert.equal(open.json.replayed, true);
    assert.equal(open.json.ask_again, 'check-status');
    // A new purchase has nothing to sign it.
    const unsigned = await call(client, 'pay', { url: report, max_amount: '0.01', intent_id: 'a-new-one' });
    assert.equal(unsigned.isError, true);
    assert.equal(unsigned.json.state, 'not_paid', unsigned.text);
    assert.match(unsigned.json.reason, /the signer at http:\/\/127\.0\.0\.1:\d+ does not answer/);
    assert.equal(sellerRequests, asked, 'the seller was not asked for anything');
    assert.equal((await call(client, 'quote', { url: report })).json.price, '0.01');
    outputs.push(paid.text, elsewhere.text, open.text, unsigned.text);
  } finally {
    await client.close();
  }

  assert.equal(signatures, 1);
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(chain.transfers, 1);
  assert.equal(running.journal.entries.length, 1);
  assertNoSecret(outputs.join('\n'), f, 'a tool output');
  assertNoSecret(stderr, f, 'the server log');
  assert.match(stderr, new RegExp(`signs as ${buyer.address}`, 'i'));

  // What it left on disk: one payment made and one refusal. The payment without a signer left nothing.
  const ledger = new Ledger(f.ledgerPath, networkNamed('base-sepolia'));
  assert.deepEqual(ledger.all().map((p) => [p.state, p.submissions]), [['submitted', 1], ['rejected', 0]]);
  assert.equal((ledger.all()[0]!.providerContext as { payer: string }).payer, buyer.address, 'the payer on record is the one the signer named');
  ledger.close();
  assertNoSecret(readFileSync(f.ledgerPath, 'utf8'), f, 'the ledger');
});

test('the real process starts with no signer running, and says so', REAL_PROCESS, async () => {
  const f = files();
  const child = runToEnd(process.execPath, [MAIN], { env: { ...process.env, ...env(f, await deadRpc()) }, input: '' });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /on base-sepolia \(eip155:84532\)/);
  assert.match(child.stderr, /holds no wallet key/);
  assert.match(child.stderr, /signer: asked at http:\/\/127\.0\.0\.1:9 before every payment/);
  assert.match(child.stderr, /serving the tools quote, pay and read/);
  assertNoSecret(child.stderr, f, 'the server log');
});

test('the real process says at start who the rule may pay: the addresses on its list, or any seller', REAL_PROCESS, async () => {
  const rpc = await deadRpc();
  const listed = files();
  const withList = runToEnd(process.execPath, [MAIN], { env: { ...process.env, ...env(listed, rpc) }, input: '' });
  assert.equal(withList.status, 0, withList.stderr);
  assert.match(withList.stderr, new RegExp(`rule pol_agent, version 1: up to 0\\.02 USDC per payment, 1 USDC in total, to ${seller}, until 2100-01-01T00:00:00Z`));
  assert.doesNotMatch(withList.stderr, /any seller/);

  // An open rule that keeps a list all the same: the list is not what the server says it pays.
  const opened = files(rule({ anySeller: true }));
  const open = runToEnd(process.execPath, [MAIN], { env: { ...process.env, ...env(opened, rpc) }, input: '' });
  assert.equal(open.status, 0, open.stderr);
  assert.match(open.stderr, /rule pol_agent, version 1: up to 0\.02 USDC per payment, 1 USDC in total, to any seller, until 2100-01-01T00:00:00Z/);
  assert.match(open.stderr, /rule: it may pay any seller\. Whatever address a paid URL names is paid, within those amounts and until that date: what is left of the total is the limit/);
  assert.ok(!open.stderr.includes(seller), 'the list was shown as who is paid');
  assertNoSecret(open.stderr, opened, 'the server log');

  // Anything but true or false in its place: the server does not start.
  const odd = files(signPolicy({ ...rule().policy, anySeller: 'true' } as unknown as Policy, developer.privateKey));
  const refused = runToEnd(process.execPath, [MAIN], { env: { ...process.env, ...env(odd, rpc) }, input: '' });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /is not a signed policy/);
  assert.equal(refused.stdout, '');
});

test('the real process refuses to start with a rule or a key it should not use', REAL_PROCESS, async () => {
  const rpc = await deadRpc();
  const start = (f: ReturnType<typeof files>, more: Record<string, string> = {}) =>
    runToEnd(process.execPath, [MAIN], { env: { ...process.env, ...env(f, rpc, more) }, input: '' });

  const cases: Array<[name: string, f: ReturnType<typeof files>, more: Record<string, string>, message: RegExp]> = [];
  cases.push(['an expired rule', files(rule({ expiresAt: '2026-06-01T00:00:00Z' })), {}, /policy has expired/]);
  const edited = rule();
  edited.policy.maxTotal = '999999999999';
  cases.push(['a rule edited after signing', files(edited), {}, /signature is not valid/]);
  cases.push(['a rule signed by someone else', files(rule(), generateKeyPairSync('ed25519').publicKey), {}, /signature is not valid/]);
  cases.push(['a rule for another asset', files(rule({ asset: 'DAI' })), {}, /asset/]);
  const signingKeyAsPublic = files();
  cases.push(['the signing key where the public key belongs', signingKeyAsPublic, { POLICY_PUBLIC_KEY_FILE: signingKeyAsPublic.signingKeyFile }, /holds a private key/]);
  const told = files();
  cases.push(['being told where the signing key is', told, { POLICY_SIGNING_KEY_FILE: told.signingKeyFile }, /must not be told where the signing key is/]);
  cases.push(['a wallet key in its environment', files(), { EVM_PRIVATE_KEY: walletKey }, /EVM_PRIVATE_KEY is set\. The payment server holds no wallet key/]);
  cases.push(['a wallet key for real funds in its environment', files(), { EVM_PRIVATE_KEY_MAINNET: generatePrivateKey() }, /EVM_PRIVATE_KEY_MAINNET is set\. The payment server holds no wallet key/]);
  cases.push(['a wallet variable that holds something else', files(), { EVM_PRIVATE_KEY: '0x1234' }, /EVM_PRIVATE_KEY is set/]);
  cases.push(['a signer on another machine', files(), { ANCHOR_SIGNER_URL: 'http://192.168.1.10:4025' }, /ANCHOR_SIGNER_URL.*127\.0\.0\.1/]);
  cases.push(['a signer asked for by name', files(), { ANCHOR_SIGNER_URL: 'http://localhost:4025' }, /ANCHOR_SIGNER_URL.*127\.0\.0\.1/]);

  for (const [name, f, more, message] of cases) {
    const child = start(f, more);
    assert.equal(child.status, 1, `${name}: ${child.stderr}`);
    assert.match(child.stderr, message, name);
    assert.equal(child.stdout, '', `${name}: nothing was served`);
    // A setting that is refused is refused before any file is opened.
    if (/wallet|signer/.test(name)) assert.equal(existsSync(f.ledgerPath), false, `${name}: no ledger was made`);
    assertNoSecret(child.stderr, f, name);
  }

  // An older rule after a newer one was used: the ledger remembers version 2.
  const older = files(rule({ version: 1 }));
  const ledger = new Ledger(older.ledgerPath);
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent', destination: seller, amount: '10000', asset: 'USDC' });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_agent', policyVersion: 2 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { maxValiditySeconds: 60, payer: buyer.address } });
  ledger.transition(id, 'failed', 'reported', { note: 'declined' });
  ledger.close();
  const rolledBack = start(older);
  assert.equal(rolledBack.status, 1, rolledBack.stderr);
  assert.match(rolledBack.stderr, /older than version 2 already used/);
});

// ---------------------------------------------------------------------------
// The network is a setting
// ---------------------------------------------------------------------------

test('the network setting: the test network unless mainnet is asked for by name', () => {
  const f = files();
  const { RPC_URL: _rpc, ...settings } = env(f, 'unused');
  // Mainnet does not take a ledger path. Every network with real funds is untested today, and is asked for as such.
  const { LEDGER_PATH: _ledger, ...rest } = settings;
  const shared = { ...rest, ALLOW_UNTESTED_NETWORKS: '1' };

  const testnet = loadConfig(settings);
  assert.equal(testnet.network, networkNamed('base-sepolia'));
  assert.equal(testnet.network.chainId, 84532);
  assert.equal(testnet.network.token.address, '0x036CbD53842c5426634e7929541eC2318f3dCF7e');
  assert.equal(testnet.network.realFunds, false);
  assert.equal(testnet.rpcUrl, 'https://sepolia.base.org');
  assert.equal(loadConfig({ ...settings, ANCHOR_NETWORK: 'base-sepolia' }).network, testnet.network);
  assert.equal(loadConfig({ ...settings, ANCHOR_NETWORK: '' }).network, testnet.network, 'left empty is left out');

  const mainnet = loadConfig({ ...shared, ANCHOR_NETWORK: 'base-mainnet' }, f.dir);
  assert.equal(mainnet.network, networkNamed('base-mainnet'));
  assert.equal(mainnet.network.chainId, 8453);
  assert.equal(mainnet.network.token.address, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  assert.equal(mainnet.network.realFunds, true);
  assert.equal(mainnet.rpcUrl, 'https://mainnet.base.org');

  // Another endpoint can be set. It does not change which network this is.
  const custom = loadConfig({ ...shared, ANCHOR_NETWORK: 'base-mainnet', RPC_URL: 'https://rpc.example/key' }, f.dir);
  assert.equal(custom.rpcUrl, 'https://rpc.example/key');
  assert.equal(custom.network.chainId, 8453);

  // Each of the other networks, by its name and by nothing else.
  const others: Array<[string, number, string]> = [
    ['arbitrum-one', 42161, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'],
    ['optimism', 10, '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85'],
    ['avalanche', 43114, '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E'],
    ['polygon', 137, '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'],
    ['ethereum', 1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'],
  ];
  for (const [name, chainId, token] of others) {
    const config = loadConfig({ ...shared, ANCHOR_NETWORK: name }, f.dir);
    assert.equal(config.network, networkNamed(name));
    assert.equal(config.network.chainId, chainId);
    assert.equal(config.network.token.address, token);
    assert.equal(config.network.realFunds, true, name);
    assert.equal(config.rpcUrl, config.network.rpcUrl);
    assert.equal(config.ledgerPath, join(f.dir, `${name}.ledger.jsonl`));
  }
  assert.equal(others.length + 1, REAL_FUNDS.length, 'every network with real funds is covered here');
});

test('an unknown network is rejected at start', REAL_PROCESS, async () => {
  const f = files();
  const rpc = await deadRpc();
  for (const name of ['base', 'mainnet', 'Base-Mainnet', 'bsc', 'arbitrum', 'Polygon', 'eip155:8453', '8453', ' base-mainnet']) {
    assert.throws(() => loadConfig(env(f, rpc, { ANCHOR_NETWORK: name })), ConfigError, name);
    assert.throws(() => loadConfig(env(f, rpc, { ANCHOR_NETWORK: name })), /unknown network.*arbitrum-one, avalanche, base-mainnet, base-sepolia, ethereum, optimism, polygon/, name);
  }

  // The real process: it says so and serves nothing. It has not touched the ledger either.
  const child = runToEnd(process.execPath, [MAIN], { env: { ...process.env, ...env(f, rpc, { ANCHOR_NETWORK: 'dogecoin' }) }, input: '' });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /not started: unknown network "dogecoin"/);
  assert.equal(child.stdout, '');
  assert.equal(existsSync(f.ledgerPath), false);
  assertNoSecret(child.stderr, f, 'the refusal');
});

test('the real process binds its ledger to the network, and refuses a ledger that belongs to another', REAL_PROCESS, async () => {
  const rpc = await deadRpc();
  const start = (f: ReturnType<typeof files>, more: Record<string, string> = {}) =>
    runToEnd(process.execPath, [MAIN], { env: { ...process.env, ...env(f, rpc, more) }, input: '' });
  const firstLine = (path: string) => JSON.parse(readFileSync(path, 'utf8').split('\n')[0]!) as { ledger?: { network: string } };

  // A new ledger: bound to the test network before anything is served.
  const fresh = files();
  const started = start(fresh);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stderr, /on base-sepolia \(eip155:84532\)/);
  assert.deepEqual(firstLine(fresh.ledgerPath).ledger, { network: 'eip155:84532' });
  assert.equal(start(fresh).status, 0, 'and it starts again on the same ledger');

  // A ledger that belongs to mainnet: the server on the test network will not open it.
  const foreign = files();
  new Ledger(foreign.ledgerPath, networkNamed('base-mainnet')).close();
  const before = readFileSync(foreign.ledgerPath, 'utf8');
  const refused = start(foreign);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /not started: ledger .* belongs to the network eip155:8453 and cannot be opened on eip155:84532/);
  assert.equal(refused.stdout, '');
  assert.equal(readFileSync(foreign.ledgerPath, 'utf8'), before);

  // A ledger from before bindings, holding a finished payment: it opens on the
  // test network, as it always did, and is bound to it from then on.
  const legacy = files();
  const old = new Ledger(legacy.ledgerPath);
  const id = randomUUID();
  old.create(id, { idempotencyKey: randomUUID(), agentId: 'agent', destination: seller, amount: '10000', asset: 'USDC' });
  old.transition(id, 'authorized', 'reported', { policyId: 'pol_agent', policyVersion: 1 });
  old.transition(id, 'submitting', 'reported', { provider: 'x402', providerContext: { maxValiditySeconds: 60, payer: buyer.address } });
  old.transition(id, 'failed', 'reported', { note: 'declined' });
  old.close();
  const adopted = start(legacy);
  assert.equal(adopted.status, 0, adopted.stderr);
  const reopened = new Ledger(legacy.ledgerPath, networkNamed('base-sepolia'));
  assert.equal(reopened.get(id)!.state, 'failed');
  reopened.close();
  assert.throws(() => new Ledger(legacy.ledgerPath, networkNamed('base-mainnet')), /belongs to the network eip155:84532/);
});

// ---------------------------------------------------------------------------
// A rule that asks for a person above a set amount
// ---------------------------------------------------------------------------

/** A person's yes to one payment, as `withanchor approve` writes it: signed with the key the rule is signed with. */
const approvalOf = (over: Partial<Approval> = {}, key: KeyObject = developer.privateKey, now = Date.now()): SignedApproval =>
  signApproval(
    {
      id: `apr_${randomUUID()}`,
      policyId: 'pol_agent',
      policyVersion: 1,
      network: NETWORK,
      resource: report,
      destination: seller,
      amount: '10000',
      asset: 'USDC',
      // One reading of the clock for both: two could differ by a millisecond, and 900 001 ms is more than the rule allows.
      approvedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 899_000).toISOString(),
      ...over,
    },
    key,
  );

test('above the amount the rule names, pay says a person is needed and what they run, and signs nothing; with their approval the next call pays, once', async () => {
  const given: SignedApproval[] = [];
  // The report costs 0.01. This rule pays 0.005 on its own.
  const { service, ledger } = await world({ rule: { approveAbove: '5000' }, service: { approvals: () => given } });
  const client = await connect(service);

  const tools = await client.listTools();
  const pay = tools.tools.find((tool) => tool.name === 'pay')!;
  assert.match(pay.description ?? '', /"approval_needed": true/);
  assert.match(pay.description ?? '', /"approve_with"/);

  const first = await call(client, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(first.isError, true);
  assert.equal(first.json.state, 'rejected');
  assert.equal(first.json.approval_needed, true);
  assert.equal(first.json.approve_with, `npx @withanchor/cli approve ${first.json.reference}`);
  assert.equal(first.json.reason, "price 0.01 USDC is above 0.005 USDC, the most this rule pays without a person's approval. It needs an approval for this one payment.");
  assert.match(first.json.note, /A person can approve this one payment at a terminal, with the command in "approve_with"/);
  assert.equal(first.json.delivered, false);
  assert.equal(ledger.get(first.json.reference)!.state, 'rejected');
  nothingSigned();

  // A refusal that no approval would lift sends nobody to approve.
  const overRule = await call(client, 'pay', { url: `${shop.origin}/pricey`, max_amount: '1' });
  assert.match(overRule.json.reason, /per-payment limit/);
  assert.equal(overRule.json.approval_needed, undefined);
  assert.equal(overRule.json.approve_with, undefined);
  const tooDear = await call(client, 'pay', { url: report, max_amount: '0.009' });
  assert.match(tooDear.json.reason, /above your maximum/);
  assert.equal(tooDear.json.approval_needed, undefined);

  // An approval for something else at the same price, to the same seller, is not this payment's.
  given.push(approvalOf({ resource: `${shop.origin}/big` }));
  const other = await call(client, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(other.json.approval_needed, true);
  assert.match(other.json.reason, /It needs an approval for this one payment/);
  // One nobody with the rule key signed says why it is of no use.
  given.push(approvalOf({}, generateKeyPairSync('ed25519').privateKey));
  const forged = await call(client, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(forged.json.approval_needed, true);
  assert.match(forged.json.reason, /The approval cannot be used: its signature is not valid/);
  nothingSigned();

  // The person's yes. The call after it is a new payment, and it is paid.
  const yes = approvalOf();
  given.push(yes);
  const paid = await call(client, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(paid.isError, false, paid.text);
  assert.equal(paid.json.state, 'submitted');
  assert.equal(paid.json.approval_needed, undefined);
  assert.notEqual(paid.json.reference, first.json.reference);
  assert.equal(ledger.get(paid.json.reference)!.approvalId, yes.approval.id);
  assert.deepEqual(JSON.parse(paid.json.content), { report: 'the answer is 42' });
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);

  // Once. The same approval, still in the folder and the newest thing in it, pays nothing more.
  given.unshift(given.pop()!);
  const again = await call(client, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(again.json.state, 'rejected');
  assert.equal(again.json.approval_needed, true);
  assert.match(again.json.reason, /already been used for a payment, and an approval pays once/);
  assert.equal(signatures, 1);
  assert.equal(chain.transfers, 1);
  await client.close();
});

test('approvals that cannot be read are no approvals, and a rule that asks for none never looks', async () => {
  const broken = await world({
    rule: { approveAbove: '5000' },
    service: {
      approvals: () => {
        throw new Error('the folder is on fire');
      },
    },
  });
  const client = await connect(broken.service);
  const answer = await call(client, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(answer.json.state, 'rejected');
  assert.equal(answer.json.approval_needed, true);
  assert.match(answer.json.reason, /It needs an approval for this one payment/);
  nothingSigned();
  await client.close();

  // Things that are not approvals at all, handed over as if they were.
  const junk = await world({ rule: { approveAbove: '5000' }, service: { approvals: () => [null, 'yes', { approval: { resource: report } }, { approval: { resource: report }, signature: 'x' }] as unknown as SignedApproval[] } });
  const second = await connect(junk.service);
  const refused = await call(second, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(refused.json.state, 'rejected');
  assert.equal(refused.json.approval_needed, true);
  nothingSigned();
  await second.close();

  const plain = await world({ service: { approvals: () => assert.fail('approvals were read for a rule that asks for none') } });
  const third = await connect(plain.service);
  const paid = await call(third, 'pay', { url: report, max_amount: '0.02' });
  assert.equal(paid.isError, false, paid.text);
  assert.equal(paid.json.approval_needed, undefined);
  await third.close();
});

test('the approvals folder sits beside the rule, and only what could be an approval is read from it, newest first', () => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-approvals-'));
  const dir = approvalsDir(join(root, '.anchor', 'policy.json'));
  assert.equal(dir, join(root, '.anchor', 'approvals'));
  assert.deepEqual(readApprovals(dir), [], 'a folder that is not there holds none');

  mkdirSync(dir, { recursive: true });
  const older = approvalOf();
  const newer = approvalOf();
  const put = (name: string, content: string, secondsAgo: number) => {
    writeFileSync(join(dir, name), content);
    const at = new Date(Date.now() - secondsAgo * 1000);
    utimesSync(join(dir, name), at, at);
  };
  put('older.json', JSON.stringify(older), 60);
  put('newer.json', JSON.stringify(newer), 10);
  put('not-json.json', 'approved, honest', 1);
  put('no-signature.json', JSON.stringify({ approval: older.approval }), 1);
  put('a-list.json', JSON.stringify([older]), 1);
  put('null.json', 'null', 1);
  put('notes.txt', JSON.stringify(older), 1);
  put('huge.json', JSON.stringify({ ...newer, padding: 'x'.repeat(17 * 1024) }), 1);
  mkdirSync(join(dir, 'a-folder.json'));
  assert.deepEqual(readApprovals(dir).map((signed) => signed.approval.id), [newer.approval.id, older.approval.id]);

  // No more than the newest two hundred files are looked at.
  for (const name of ['not-json.json', 'no-signature.json', 'a-list.json', 'null.json']) rmSync(join(dir, name));
  for (let i = 0; i < 205; i++) put(`extra-${i}.json`, JSON.stringify(approvalOf()), 5);
  const read = readApprovals(dir);
  assert.equal(read.length, 200);
  assert.ok(!read.some((signed) => signed.approval.id === older.approval.id), 'the oldest file was read past the limit');
});

// ---------------------------------------------------------------------------
// One writer per ledger: a second payment server on the same ledger
// ---------------------------------------------------------------------------

/**
 * A second payment server on the ledger of `first`, as serve.ts builds one
 * when it finds the ledger held: it reads what the ledger holds for `quote`
 * and `read`, and tries to become the writer at each `pay`.
 */
function secondServerOn(first: Awaited<ReturnType<typeof world>>) {
  const link = signerLink({ url: first.signer.url, network: networkNamed('base-sepolia'), signedPolicy: first.signedPolicy, publicKey: developer.publicKey });
  const responsesDir = (first.service as unknown as { responsesDir: string }).responsesDir;
  const serviceOn = (ledger: Ledger) =>
    new PaymentService({
      signer: link.signer,
      signerReady: link.ready,
      chain,
      ledger,
      developerPublicKey: developer.publicKey,
      signedPolicy: first.signedPolicy,
      network: NETWORK,
      asset: USDC,
      assetLabel: 'USDC',
      decimals: 6,
      httpTimeoutMs: PLENTY,
      submitTimeoutMs: PLENTY,
      recoverEveryMs: 0,
      responsesDir,
      log: () => {},
    });
  let held: LedgerLocked | undefined;
  try {
    new Ledger(first.ledgerPath).close();
  } catch (error) {
    held = error as LedgerLocked;
  }
  assert.ok(held instanceof LedgerLocked, 'the first server holds the ledger');
  const took: Ledger[] = [];
  const lines: string[] = [];
  const standby = new StandbyService({
    held,
    view: () => serviceOn(new Ledger(first.ledgerPath, undefined, 'read')),
    open: async () => {
      const ledger = new Ledger(first.ledgerPath);
      took.push(ledger);
      const live = serviceOn(ledger);
      await live.start();
      return live;
    },
    log: (line) => lines.push(line),
  });
  return { standby, took, lines };
}

test('a second server on one ledger starts, quotes and reads, and pays nothing while the first holds the ledger', async () => {
  const first = await world();
  const paid = await first.service.pay(report, '0.02');
  assert.equal(paid.delivered, true);
  const signedByFirst = signatures;
  const settledByFirst = facilitator.settleCalls;

  const { standby, took } = secondServerOn(first);
  const client = await connect(standby);
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), ['pay', 'quote', 'read']);

  const quoted = await call(client, 'quote', { url: report });
  assert.equal(quoted.json.status, 'priced');
  assert.equal(quoted.json.price, '0.01');

  // What the first server was paid for can be read from the second.
  const read = await call(client, 'read', { reference: paid.reference });
  assert.equal(read.isError, false, read.text);
  assert.match(read.json.content, /42/);

  // Paying is the one thing it will not do.
  const answers = await Promise.all([call(client, 'pay', { url: report, max_amount: '0.02' }), call(client, 'pay', { url: `${shop.origin}/big`, max_amount: '0.02' })]);
  for (const refused of answers) {
    assert.equal(refused.json.state, 'not_paid', refused.text);
    assert.equal(refused.json.delivered, false);
    assert.equal(refused.json.ask_again, 'safe');
    assert.match(refused.json.reason, /another payment server/);
    assert.match(refused.json.reason, new RegExp(`process ${process.pid}\\b`));
    // An agent reads this. It is never told to remove the lock.
    assert.doesNotMatch(refused.text, /remove the file yourself/);
    assert.doesNotMatch(refused.text, new RegExp(LOCK_SUFFIX.replace('.', '\\.') + '\\b.*remove', 'i'));
  }
  assert.equal(took.length, 0, 'the ledger was never opened for writing');
  assert.equal(signatures, signedByFirst, 'the second server asked the signer for a signature');
  assert.equal(facilitator.settleCalls, settledByFirst);
  assert.equal(first.ledger.all().length, 1, 'nothing reached the ledger');

  // The first goes on paying while the second waits.
  const more = await first.service.pay(`${shop.origin}/big`, '0.02');
  assert.equal(more.delivered, true);
  first.ledger.close();
});

test('when the first server stops, the second takes the ledger at its next pay, once, and knows what the first paid', async () => {
  const first = await world();
  const paid = await first.service.pay(report, '0.02', { intentId: 'the-report' });
  assert.equal(paid.delivered, true);
  const { standby, took, lines } = secondServerOn(first);
  const client = await connect(standby);
  assert.equal((await call(client, 'pay', { url: report, max_amount: '0.02', intent_id: 'the-report' })).json.state, 'not_paid');

  // The first session ends.
  first.service.stop();
  first.ledger.close();
  const before = signatures;

  // Two calls at once: the ledger is opened once, and both are answered by the one writer.
  const [again, other] = await Promise.all([
    call(client, 'pay', { url: report, max_amount: '0.02', intent_id: 'the-report' }),
    call(client, 'pay', { url: `${shop.origin}/big`, max_amount: '0.02' }),
  ]);
  assert.equal(took.length, 1, 'the ledger was opened for writing more than once');
  // The purchase the first server paid for is not paid for again: this writer read it from the ledger.
  assert.equal(again.json.replayed, true, again.text);
  assert.equal(again.json.reference, paid.reference);
  assert.equal(other.json.delivered, true, other.text);
  assert.equal(signatures, before + 1, 'one new payment, and no second payment for the report');
  assert.ok(lines.some((line) => /now its writer/.test(line)), lines.join(' | '));

  // From here on it is an ordinary payment server, and the lock is its own.
  assert.equal(existsSync(first.ledgerPath + LOCK_SUFFIX), true);
  assert.equal((await call(client, 'read', { reference: other.json.reference })).isError, false);
  standby.stop();
  took[0]!.close();
  assert.equal(existsSync(first.ledgerPath + LOCK_SUFFIX), false);
});

test('a lock that was left behind where it is not taken over is a person\'s to look at, and pay says so without saying how to remove it', async () => {
  const first = await world();
  first.ledger.close();
  // As a writer on another machine would leave it: never judged, never taken over.
  // Its process id is one that runs here, and that says nothing of the other machine.
  writeFileSync(first.ledgerPath + LOCK_SUFFIX, JSON.stringify({ pid: process.pid, started: '2026-12-01T00:00:00.000Z', taken: '2026-12-01T00:00:01.000Z', host: 'another-machine', platform: process.platform }) + '\n');
  const { standby, took } = secondServerOn(first);
  const refused = await standby.pay(report, '20000');
  assert.equal(refused.state, 'not_paid');
  assert.equal(refused.ask_again, 'safe');
  assert.match(refused.reason ?? '', /left behind|cannot tell/);
  assert.doesNotMatch(refused.reason ?? '', /has this ledger open/);
  assert.match(refused.note, /person/);
  assert.doesNotMatch(JSON.stringify(refused), /remove the file yourself/);
  assert.equal(took.length, 0);
  nothingSigned();
});

test('the real process, twice on one ledger: the second serves quote and read, pays nothing, and takes over when the first ends', REAL_PROCESS, async () => {
  const f = files();
  const running = await startSigner();
  const childEnv = env(f, await deadRpc(), { RECOVER_EVERY_SECONDS: '1', ANCHOR_SIGNER_URL: running.url });
  let lastLog = { text: '' };
  const startOne = async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [MAIN], env: childEnv, stderr: 'pipe' });
    onEnd(() => transport.close());
    const log = { text: '' };
    lastLog = log;
    transport.stderr!.on('data', (chunk) => (log.text += chunk));
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(transport);
    return { client, log };
  };

  const first = await startOne();
  const paid = await call(first.client, 'pay', { url: report, max_amount: '0.01', intent_id: 'the-report' });
  assert.equal(paid.json.delivered, true, paid.text);
  assert.equal(existsSync(f.ledgerPath + LOCK_SUFFIX), true);

  // A second session of the same tool, on the same settings.
  const second = await startOne().catch((error) => assert.fail(`the second server did not start: ${error.message}\n${lastLog.text}`));
  assert.deepEqual((await second.client.listTools()).tools.map((t) => t.name), ['quote', 'pay', 'read']);
  assert.equal((await call(second.client, 'quote', { url: report })).json.price, '0.01');
  assert.match((await call(second.client, 'read', { reference: paid.json.reference })).json.content, /the answer is 42/);
  const refused = await call(second.client, 'pay', { url: `${shop.origin}/big`, max_amount: '0.01' });
  assert.equal(refused.json.state, 'not_paid', refused.text);
  assert.match(refused.json.reason, /another payment server/);
  assert.doesNotMatch(refused.text, /remove the file yourself/);
  assert.equal(running.journal.entries.length, 1, 'the second server asked the signer for a signature');
  // The person's log says the whole of it.
  assert.match(second.log.text, /has another writer/);
  assert.match(second.log.text, /starts all the same/);
  assertNoSecret(second.log.text + refused.text, f, 'what the second server said');

  // The first goes on as before, and then its session ends.
  assert.equal((await call(first.client, 'pay', { url: report, max_amount: '0.01', intent_id: 'the-report' })).json.replayed, true);
  await first.client.close();

  // The second is the writer from its next pay. It knows the purchase the first made.
  const again = await call(second.client, 'pay', { url: report, max_amount: '0.01', intent_id: 'the-report' });
  assert.equal(again.json.replayed, true, again.text);
  assert.equal(again.json.reference, paid.json.reference);
  const other = await call(second.client, 'pay', { url: `${shop.origin}/big`, max_amount: '0.01' });
  assert.equal(other.json.delivered, true, other.text);
  assert.equal(running.journal.entries.length, 2);
  assert.match(second.log.text, /now its writer/);
  await second.client.close();

  // Both are gone, and so is the lock. One ledger, two payments, written by one writer at a time.
  await until(() => !existsSync(f.ledgerPath + LOCK_SUFFIX), 10_000);
  const ledger = new Ledger(f.ledgerPath, networkNamed('base-sepolia'), 'read');
  assert.deepEqual(ledger.all().map((p) => p.submissions), [1, 1]);
});
