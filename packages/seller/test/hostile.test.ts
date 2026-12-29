/**
 * The attack test for the seller (PLAN-4 task 4.7.5): a hostile buyer and a
 * faulty facilitator, against the real proxy. No attack may produce a
 * delivery.
 *
 * Every attack is held to the same three things, from a mark taken before it
 * (`nothingDelivered`):
 *
 *   1. the API behind the proxy was never called, or, where the order of
 *      work calls it before settling, its answer never reached the buyer
 *   2. the sales ledger records no `delivered`
 *   3. no kept answer was handed out: no `redelivered`, and the content the
 *      API sells is in no answer the attacker got
 *
 * The attacks are those of the facilitator study (docs/seller.md section 6,
 * which lists them from "When HTTP 402 Meets the Blockchain", arXiv
 * 2607.19545), then the redelivery and refund surface built in step 4.7:
 *
 *   the study's attack                where it is played here
 *   one proof, many requests          "one proof in many requests at once"
 *   a replayed proof                  "a proof that already settled, replayed"
 *   a false "paid"                    "a facilitator that ..." (each lie)
 *   the time window                   "expired", "the time window"
 *   contract-wallet tricks            "a contract wallet's signature"
 *   release after verify              "a facilitator that ...", on both orders
 *                                     of work: the API's answer is never sent
 *                                     before the transfer is shown
 *   asset theft                       "ERC-6492 deployment data", and the lie
 *                                     "moved the money and says it failed"
 *   gas abuse                         "ERC-6492 deployment data": the proxy
 *                                     settles nothing itself and holds no key
 *   service denial                    "a flood of forged payments"
 *
 * and the plan's own list: a forged payment, a payment for a different route
 * or a lower price, an expired payment, a replayed payment, a payment to
 * another recipient, each against a facilitator that answers "valid" to all
 * of them, in three kinds (`FACILITATORS`).
 *
 * Two tests at the end do not attack anything. They state what the proxy
 * does today in two cases a reviewer asked to have written down: when a kept
 * answer is removed for a sale no money moved for, and what the ledger says
 * of an answer whose buyer left in the middle of the body.
 *
 * Real: the proxy (`startSeller`), the official x402 packages inside it,
 * EIP-712 signing, HTTP, the sales ledger, the kept answers and the refund
 * files on disk. Faked: the facilitator, which a test controls, and the
 * chain. No network is touched, and every file is in a temporary folder made
 * for the test.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SaleLedger, type Sale } from '@withanchor/core';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { appendPaymentIdentifierToExtensions, declarePaymentIdentifierExtension } from '@x402/extensions/payment-identifier';
import {
  answersFolderFor,
  createRefundFile,
  MAX_REDELIVERIES,
  parseSellerConfig,
  refundOwed,
  refundsFolderFor,
  refundTransferName,
  removeRefundFile,
  SellerStartRefused,
  startSeller,
  WALLET_VARIABLES,
  type RefundFile,
  type RunningSeller,
  type StartOptions,
} from '../src/index.ts';
import { burst, buyer, FinalisedChain, freshLedger, NETWORK, startApi, startFacilitator, until, USDC, type Api, type Buyer, type Facilitator, type Requirements, type Tamper } from './world.ts';

const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
/** Somewhere a hostile buyer or a faulty facilitator would rather the money went. */
const ELSEWHERE = privateKeyToAccount(generatePrivateKey()).address;
/** The wallet a seller refunds from. */
const WALLET = privateKeyToAccount(generatePrivateKey()).address;
const STRANGER = privateKeyToAccount(generatePrivateKey()).address;
const OTHER_TOKEN = '0x000000000000000000000000000000000000dEaD';
const REFUNDS = { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:payments@example.com', windowDays: 7 };
const PRICE = '10000';
/** What /v1/cheap asks for, as a buyer that read its 402 earlier holds it. */
const CHEAP_TERMS: Requirements = { scheme: 'exact', network: NETWORK.id, amount: PRICE, asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: NETWORK.token.eip712Name, version: NETWORK.token.eip712Version } };
const EXTENSION = 'payment-identifier';
/** What the API sells. It is in every answer of the API, and must be in no answer to an attack. */
const CONTENT = `paid-content-${randomBytes(12).toString('hex')}`;
const contentFor = (url: string) => JSON.stringify({ report: CONTENT, for: url });

type Edit = (file: any) => void;

interface World {
  api: Api;
  facilitator: Facilitator;
  final: FinalisedChain;
  seller: RunningSeller;
  salesFile: string;
  /** The folder of kept answers, and the folder of refund files, beside the sales ledger. */
  answers: string;
  refunds: string;
  lines: string[];
  /** The proxy's clock runs this many seconds ahead of this machine's. */
  clock: { ahead: number };
  payer: Buyer;
  edit?: Edit;
  start?: Partial<StartOptions>;
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.seller.close();
    w.api.close();
    w.facilitator.close();
  }
});

interface WorldOptions {
  /** Changes the configuration file before it is read. */
  edit?: Edit;
  /** Start the proxy again on this world's ledger, files, API, facilitator, chain and clock: a restart. */
  from?: World;
  start?: Partial<StartOptions>;
  /** The chain as read at its finalised block, when a test needs one of its own. */
  final?: (facilitator: Facilitator) => FinalisedChain;
}

/**
 * A proxy in front of an API that sells `CONTENT`: two routes at one price,
 * a dearer one, an `upfront` one and a POST. The rate limits are off unless
 * `edit` puts them back, because the tests ask often.
 */
async function world(options: WorldOptions = {}): Promise<World> {
  const { from } = options;
  const edit = options.edit ?? from?.edit;
  const start = options.start ?? from?.start;
  const api = from?.api ?? (await startApi());
  const facilitator = from?.facilitator ?? (await startFacilitator());
  if (!from) api.answer = (request) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: contentFor(request.url) });
  const file: any = {
    version: 1,
    upstream: { url: api.url },
    listen: { port: 0 },
    payTo: PAY_TO,
    facilitator: { use: 'payai' },
    routes: [
      { method: 'GET', path: '/v1/cheap', price: '0.01' },
      { method: 'GET', path: '/v1/twin', price: '0.01' },
      { method: 'GET', path: '/v1/dear', price: '0.05' },
      { method: 'GET', path: '/v1/first', price: '0.01', flow: 'upfront' },
      { method: 'POST', path: '/v1/orders', price: '0.01' },
    ],
    refunds: REFUNDS,
    limits: { perSource: false, perBuyer: false },
  };
  edit?.(file);
  const salesFile = from?.salesFile ?? freshLedger();
  assert.ok(salesFile.startsWith(tmpdir()), 'the sales ledger is in a temporary folder');
  const final = from?.final ?? options.final?.(facilitator) ?? new FinalisedChain(facilitator.chain);
  const lines: string[] = from?.lines ?? [];
  const clock = from?.clock ?? { ahead: 0 };
  let seller: RunningSeller;
  try {
    seller = await startSeller(parseSellerConfig(JSON.stringify(file), {}), {
      env: {},
      ledger: salesFile,
      facilitatorUrl: facilitator.url,
      chain: facilitator.chain,
      finalised: final,
      confirmEveryMs: 0,
      log: (line) => lines.push(line),
      now: () => Math.floor(Date.now() / 1000) + clock.ahead,
      ...start,
    });
  } catch (error) {
    // Nothing started is left listening, or the run would never end.
    api.close();
    facilitator.close();
    if (from) worlds.splice(worlds.indexOf(from), 1);
    throw error;
  }
  const w: World = { api, facilitator, final, seller, salesFile, answers: answersFolderFor(salesFile), refunds: refundsFolderFor(salesFile), lines, clock, payer: from?.payer ?? buyer(), ...(edit ? { edit } : {}), ...(start ? { start } : {}) };
  if (from) worlds.splice(worlds.indexOf(from), 1);
  worlds.push(w);
  return w;
}

/** Stop the proxy and start it again on the same ledger, kept answers and refund files. */
async function restart(w: World, edit: Edit | undefined = w.edit): Promise<World> {
  await w.seller.close();
  return world({ from: w, ...(edit ? { edit } : {}) });
}

const BINDING = { network: { id: NETWORK.id, realFunds: false }, payTo: PAY_TO };
const sales = (w: World): Sale[] => (existsSync(w.salesFile) ? SaleLedger.read(w.salesFile, BINDING) : []);
const saleNow = (w: World, id: string): Sale => sales(w).find((sale) => sale.id === id)!;
const last = (w: World): Sale => sales(w).at(-1)!;
const pathOf = (sale: Sale) => sale.history.map((event) => (event.kind ? `+${event.kind}` : event.to));
const count = (sale: Sale, kind: string) => sale.facts.filter((fact) => fact === kind).length;
const ledgerText = (w: World) => (existsSync(w.salesFile) ? readFileSync(w.salesFile, 'utf8') : '');
const kept = (w: World) => (existsSync(w.answers) ? readdirSync(w.answers).filter((name) => name.endsWith('.answer')) : []);
const newId = () => `ap_${randomBytes(32).toString('hex')}`;
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const decode = (header: string): any => decodePaymentSignatureHeader(header);
const seconds = () => Math.floor(Date.now() / 1000);

/** What had happened when an attack began. */
interface Mark {
  api: number;
  verify: number;
  settle: number;
  transfers: number;
  delivered: number;
  redelivered: number;
  ledger: string;
}
const mark = (w: World): Mark => {
  const all = sales(w);
  return {
    api: w.api.requests.length,
    verify: w.facilitator.count('/verify'),
    settle: w.facilitator.count('/settle'),
    transfers: w.facilitator.chain.transfers,
    delivered: all.reduce((sum, sale) => sum + count(sale, 'delivered'), 0),
    redelivered: all.reduce((sum, sale) => sum + count(sale, 'redelivered'), 0),
    ledger: ledgerText(w),
  };
};

/** What the attacker was answered. */
interface Answer {
  status: number;
  text: string;
  /** Why, as the 402 answer or the body says it. */
  reason: string;
  retryAfter: string | null;
  cacheControl: string | null;
}

/**
 * The three things every attack is held to, since `before`. `api` is how
 * often the API may have been called: 0, or 1 where the order of work calls
 * it before settling. Its answer must not have reached the attacker either
 * way.
 */
function nothingDelivered(w: World, before: Mark, answers: Answer[], api = 0): void {
  const now = mark(w);
  assert.equal(now.api - before.api, api, api === 0 ? 'the API was never called' : `the API was called ${api} time(s), before settling, and no more`);
  for (const answer of answers) assert.ok(!answer.text.includes(CONTENT), `the content reached the buyer, in a ${answer.status}`);
  assert.equal(now.delivered, before.delivered, 'the sales ledger records no delivery');
  assert.equal(now.redelivered, before.redelivered, 'no kept answer was handed out');
}

/** Nobody was asked and nothing was written: no /verify, no /settle, no transfer, and the sales ledger is as it was. */
function nothingAsked(w: World, before: Mark): void {
  const now = mark(w);
  assert.deepEqual({ verify: now.verify, settle: now.settle, transfers: now.transfers }, { verify: before.verify, settle: before.settle, transfers: before.transfers }, 'no facilitator was asked, and no money moved');
  assert.equal(now.ledger, before.ledger, 'nothing was written in the sales ledger');
}

interface Offer {
  accepts: Requirements;
  extensions: Record<string, any> | undefined;
  resource: unknown;
}

/** What a route asks for: its 402 answer, decoded. */
async function offer(w: World, path: string, init: RequestInit = {}): Promise<Offer> {
  const response = await fetch(w.seller.url + path, { method: init.method ?? 'GET' });
  await response.arrayBuffer();
  assert.equal(response.status, 402);
  const required = decodePaymentRequiredHeader(response.headers.get('payment-required')!);
  return { accepts: required.accepts[0] as unknown as Requirements, extensions: required.extensions as Record<string, any> | undefined, resource: required.resource };
}

/** Send a request, with a payment header when one is given, and read the whole answer. */
async function ask(w: World, path: string, header: string | undefined, init: RequestInit = {}): Promise<Answer> {
  const response = await fetch(w.seller.url + path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...(header === undefined ? {} : { 'payment-signature': header }) } });
  const text = await response.text();
  const required = response.headers.get('payment-required');
  let reason = '';
  if (required) reason = String(decodePaymentRequiredHeader(required).error ?? '');
  else {
    try {
      reason = String(JSON.parse(text).error ?? '');
    } catch {
      reason = '';
    }
  }
  return { status: response.status, text, reason, retryAfter: response.headers.get('retry-after'), cacheControl: response.headers.get('cache-control') };
}

/** The 402's extensions as a client echoes them, with the identifier added by the SDK's own helper. */
function echoed(extensions: Record<string, any> | undefined, id: string): Record<string, unknown> {
  const copy: Record<string, unknown> = structuredClone(extensions ?? {});
  if (!(EXTENSION in copy)) copy[EXTENSION] = declarePaymentIdentifierExtension(false);
  return appendPaymentIdentifierToExtensions(copy, id);
}

/** A payment for `path`, signed by the world's buyer: honest unless `tamper` says otherwise. It carries `id` when one is given. */
async function payment(w: World, path: string, id?: string, init: RequestInit = {}, tamper: Tamper = {}): Promise<string> {
  const o = await offer(w, path, init);
  return w.payer.pay(o.accepts, { ...tamper, ...(id === undefined ? {} : { extensions: { ...echoed(o.extensions, id), ...tamper.extensions } }) });
}

/** Pay honestly for `path`, with an identifier when one is given. */
const buy = async (w: World, path: string, id?: string, init: RequestInit = {}) => ask(w, path, await payment(w, path, id, init), init);

/** The re-ask (docs/redelivery.md section 4): the request again, with the identifier and an empty payment. `more` is merged into its extensions. */
async function reaskHeader(w: World, path: string, id: string, init: RequestInit = {}, more: Record<string, unknown> = {}): Promise<string> {
  const o = await offer(w, path, init);
  return encodePaymentSignatureHeader({ x402Version: 2, resource: o.resource, accepted: o.accepts, payload: {}, extensions: { ...echoed(o.extensions, id), ...more } } as any);
}
const reask = async (w: World, path: string, id: string, init: RequestInit = {}) => ask(w, path, await reaskHeader(w, path, id, init), init);
/** The mark that makes a re-ask a question about the sale's status only (docs/redelivery.md). */
const STATUS = { anchor: { info: { ask: 'status' } } };
const askStatus = async (w: World, path: string, id: string, init: RequestInit = {}) => ask(w, path, await reaskHeader(w, path, id, init, STATUS), init);

/** Pay with an identifier and leave while the payment settles: the money moves and the answer is lost. */
async function payAndLoseTheAnswer(w: World, path: string, id: string): Promise<void> {
  const header = await payment(w, path, id);
  const before = w.facilitator.count('/settle');
  w.facilitator.settleDelayMs = 300;
  const leaving = new AbortController();
  const gone = fetch(w.seller.url + path, { headers: { 'payment-signature': header }, signal: leaving.signal }).then(
    () => assert.fail('the buyer was answered, and the test needs it to have left'),
    () => undefined,
  );
  await until(() => w.facilitator.count('/settle') === before + 1);
  leaving.abort();
  await gone;
  await until(() => sales(w).some((sale) => sale.facts.includes('delivery_failed')));
  w.facilitator.settleDelayMs = 0;
}

// --- A hostile buyer, and a facilitator that says "valid" to all of it ------------

/**
 * Three facilitators that would let a bad payment through, each worse than
 * the last. The first is the study's: it verifies nothing and settles
 * whatever it is asked to, and the pretend chain executes whatever it is
 * handed, so a payment the proxy let through would be delivered. The second
 * and third also say "settled" to everything without settling.
 */
const FACILITATORS: Array<{ name: string; arm: (w: World) => Promise<void> }> = [
  {
    name: 'says "valid" to everything and settles whatever it is asked to',
    arm: async (w) => {
      w.facilitator.lenient = true;
    },
  },
  {
    name: 'says "valid" and "settled" to everything, naming a transaction nobody made',
    arm: async (w) => {
      w.facilitator.lenient = true;
      w.facilitator.claimTransaction = `0x${'ab'.repeat(32)}`;
    },
  },
  {
    name: 'says "valid" and "settled" to everything, naming the real transaction of an earlier sale',
    arm: async (w) => {
      const honest = await buy(w, '/v1/cheap?earlier=1');
      assert.equal(honest.status, 200);
      w.facilitator.lenient = true;
      w.facilitator.claimTransaction = last(w).transaction!;
    },
  },
];

interface Hostile {
  what: string;
  path: string;
  header: string;
  reason: RegExp;
}

/** The hostile payments, by the plan's list. Each is built for one world, against what its routes ask for. */
const HOSTILE: Record<string, (w: World) => Promise<Hostile[]>> = {
  'a forged payment': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const forger = privateKeyToAccount(generatePrivateKey());
    // A real signature of the buyer's, over a payment that was never sent.
    const lifted = decode(await w.payer.pay(cheap)).payload.signature as string;
    const forged = async (what: string, tamper: Tamper): Promise<Hostile> => ({ what, path: '/v1/cheap', header: await w.payer.pay(cheap, tamper), reason: /^invalid_signature: / });
    return [
      await forged('signed by a key that is not the payer\'s', { signer: forger }),
      await forged('signed honestly, then given another nonce', { afterSigning: { nonce: `0x${randomBytes(32).toString('hex')}` } }),
      await forged('signed honestly, then given a later validBefore', { afterSigning: { validBefore: String(seconds() + 3600) } }),
      await forged('signed over another token\'s name', { domain: { name: 'USD Coin' } }),
      await forged('signed for another chain', { domain: { chainId: 8453 } }),
      await forged('signed for another contract', { domain: { verifyingContract: ELSEWHERE } }),
      await forged('65 bytes of nothing under the payer\'s address', { signature: `0x${randomBytes(64).toString('hex')}1b` }),
      await forged('the payer\'s real signature, lifted from another payment', { signature: lifted }),
    ];
  },
  'a contract wallet\'s signature': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const wrapped = async (what: string, signature: string): Promise<Hostile> => ({ what, path: '/v1/cheap', header: await w.payer.pay(cheap, { signature }), reason: /^invalid_signature: / });
    return [
      await wrapped('wrapped as ERC-6492', `0x${'ab'.repeat(200)}${'6492'.repeat(16)}`),
      await wrapped('64 bytes', `0x${'ab'.repeat(64)}`),
      await wrapped('66 bytes, as an ERC-1271 wallet may give', `0x${'ab'.repeat(66)}`),
      await wrapped('no bytes at all', '0x'),
      await wrapped('not hex', 'a contract says this is fine'),
    ];
  },
  'a payment for a lower price': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const less = String(BigInt(cheap.amount) - 1n);
    const priced = async (what: string, tamper: Tamper): Promise<Hostile> => ({ what, path: '/v1/cheap', header: await w.payer.pay(cheap, tamper), reason: /^invalid_amount: / });
    return [
      await priced('one unit less, signed, and claimed as what the route asks', { auth: { value: less }, accepted: { amount: less } }),
      await priced('one unit less signed, the full price claimed', { auth: { value: less } }),
      await priced('the full price signed, less claimed', { accepted: { amount: less } }),
      await priced('nothing', { auth: { value: '0' }, accepted: { amount: '0' } }),
      await priced('dust', { auth: { value: '1' }, accepted: { amount: '1' } }),
      await priced('one unit more: exact means exact', { auth: { value: String(BigInt(cheap.amount) + 1n) } }),
    ];
  },
  'a payment for a different route': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const dear = (await offer(w, '/v1/dear')).accepts;
    return [
      { what: 'made out for the cheaper route, sent to the dearer', path: '/v1/dear', header: await w.payer.pay(cheap), reason: /^invalid_amount: / },
      { what: 'made out for the dearer route, sent to the cheaper', path: '/v1/cheap', header: await w.payer.pay(dear), reason: /^invalid_amount: / },
      { what: 'made out for a route that calls the API first, sent to one that settles first', path: '/v1/first', header: await w.payer.pay(cheap), reason: /^invalid_payment: .*requirements/ },
    ];
  },
  'an expired payment': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const now = seconds();
    const timed = async (what: string, auth: Tamper['auth'], reason: RegExp): Promise<Hostile> => ({ what, path: '/v1/cheap', header: await w.payer.pay(cheap, { auth }), reason });
    return [
      await timed('past its validBefore', { validBefore: String(now - 1) }, /^authorization_expired: /),
      // The study's facilitators accepted 3 to 7 seconds of validity, which then ran out before settlement.
      await timed('3 seconds left', { validBefore: String(now + 3) }, /^authorization_expire/),
      await timed('7 seconds left', { validBefore: String(now + 7) }, /^authorization_expires_too_soon: /),
      await timed('less left than the seller says it needs', { validBefore: String(now + 40) }, /^authorization_expires_too_soon: /),
      await timed('not valid yet', { validAfter: String(now + 30) }, /^authorization_not_yet_valid: /),
      // Valid for far longer than any buyer needs: a sale the chain could not close for as long.
      await timed('valid for a year', { validBefore: String(now + 365 * 86_400) }, /^authorization_valid_too_long: /),
      await timed('valid until the largest whole number', { validBefore: '9007199254740991' }, /^authorization_valid_too_long: /),
      await timed('valid until a time no number holds', { validBefore: '100000000000000000000' }, /^authorization_valid_too_long: /),
    ];
  },
  'a payment to another recipient': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const sent = async (what: string, tamper: Tamper): Promise<Hostile> => ({ what, path: '/v1/cheap', header: await w.payer.pay(cheap, tamper), reason: /^invalid_recipient: / });
    return [
      await sent('signed to another address, and claimed as what the route asks', { auth: { to: ELSEWHERE }, accepted: { payTo: ELSEWHERE } }),
      await sent('signed to another address, the seller\'s claimed', { auth: { to: ELSEWHERE } }),
      await sent('signed to the seller, another address claimed', { accepted: { payTo: ELSEWHERE } }),
      await sent('signed back to the payer itself', { auth: { to: w.payer.address } }),
    ];
  },
  'a payment for another network, token, scheme or version': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const foreign = async (what: string, tamper: Tamper, reason: RegExp): Promise<Hostile> => ({ what, path: '/v1/cheap', header: await w.payer.pay(cheap, tamper), reason });
    return [
      await foreign('another network', { accepted: { network: 'eip155:8453' } }, /^invalid_network: /),
      await foreign('another token', { accepted: { asset: OTHER_TOKEN } }, /^invalid_asset: /),
      await foreign('another scheme', { accepted: { scheme: 'upto' } }, /^unsupported_scheme: /),
      await foreign('x402 version 1', { x402Version: 1 }, /^invalid_x402_version: /),
    ];
  },
  'a header that is not a payment': async (w) => {
    const cheap = (await offer(w, '/v1/cheap')).accepts;
    const broken = async (what: string, afterSigning: Tamper['afterSigning']): Promise<Hostile> => ({ what, path: '/v1/cheap', header: await w.payer.pay(cheap, { afterSigning }), reason: /^invalid_payment: / });
    return [
      { what: 'not base64', path: '/v1/cheap', header: 'not base64 json', reason: /^invalid_payment: / },
      { what: 'a version and nothing else', path: '/v1/cheap', header: Buffer.from('{"x402Version":2}').toString('base64'), reason: /^invalid_payment: / },
      { what: 'no authorisation, and no identifier', path: '/v1/cheap', header: encodePaymentSignatureHeader({ x402Version: 2, accepted: cheap, payload: {} } as any), reason: /^invalid_payment: / },
      await broken('a nonce of 31 bytes', { nonce: `0x${randomBytes(31).toString('hex')}` }),
      await broken('an amount that is not a whole number', { value: '1e4' }),
      await broken('a negative amount', { value: '-10000' }),
      // The same number, written another way: the signature still holds, and the sales ledger keeps one spelling.
      await broken('the price with a zero in front', { value: `0${cheap.amount}` }),
      await broken('a validBefore with a zero in front', { validBefore: `0${seconds() + 60}` }),
      await broken('an amount in hex', { value: '0x2710' }),
      await broken('a payer that is not an address', { from: 'the seller itself' }),
    ];
  },
};

for (const kind of FACILITATORS) {
  for (const [name, build] of Object.entries(HOSTILE)) {
    test(`${name}, against a facilitator that ${kind.name}: refused before anyone is asked, and nothing is delivered`, async () => {
      const w = await world();
      await kind.arm(w);
      for (const hostile of await build(w)) {
        const before = mark(w);
        const answer = await ask(w, hostile.path, hostile.header);
        assert.equal(answer.status, 402, hostile.what);
        assert.match(answer.reason, hostile.reason, hostile.what);
        nothingDelivered(w, before, [answer]);
        nothingAsked(w, before);
      }
    });
  }
}

test('a paid answer is kept out of shared caches, whatever the API says of its own answers', async () => {
  // A cache in front of the proxy sees no Authorization header on an x402 request, so nothing but
  // this header keeps it from handing one buyer's paid answer to everyone who asks for the address.
  const w = await world();
  w.api.answer = (request) => ({ status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' }, body: contentFor(request.url) });
  assert.equal((await buy(w, '/v1/cheap?n=1')).cacheControl, 'private');
  w.api.answer = (request) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: contentFor(request.url) });
  assert.equal((await buy(w, '/v1/cheap?n=2')).cacheControl, 'private');
  // An API that already says more than that is left as it says.
  w.api.answer = (request) => ({ status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: contentFor(request.url) });
  assert.equal((await buy(w, '/v1/cheap?n=3')).cacheControl, 'no-store');
  w.api.answer = (request) => ({ status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=60' }, body: contentFor(request.url) });
  assert.equal((await buy(w, '/v1/first?n=4')).cacheControl, 'private, max-age=60');
});

test('a signed payment the sales ledger would not record is refused as a payment, and the proxy goes on selling', async () => {
  // Each of these carries a true signature, from a key with no money. Before 0.2.1 the ledger refused
  // the line, the proxy took that for a disk it could not write, and stopped every priced route.
  const w = await world();
  const cheap = (await offer(w, '/v1/cheap')).accepts;
  for (const tamper of [{ auth: { validBefore: '100000000000000000000' } }, { afterSigning: { value: `0${cheap.amount}` } }] as Tamper[]) {
    const before = mark(w);
    const answer = await ask(w, '/v1/cheap', await w.payer.pay(cheap, tamper));
    assert.equal(answer.status, 402, answer.text);
    nothingDelivered(w, before, [answer]);
    nothingAsked(w, before);
    assert.equal(w.seller.stopped(), undefined, 'the proxy has not stopped');
  }
  const honest = await buy(w, '/v1/cheap');
  assert.equal(honest.status, 200, 'and the next buyer is sold to');
});

test('a payment copied from another route\'s 402, at the same price and order of work, buys the route it is sent to, once', async () => {
  // Not an attack, and written down so that nobody takes it for one: an x402 `exact` authorisation
  // names a recipient and an amount, not a route. The proxy checks the price of the route the request
  // matched. A payment that says less than that is refused above; one that says exactly that is a sale.
  const w = await world();
  w.facilitator.lenient = true;
  const cheap = (await offer(w, '/v1/cheap')).accepts;
  const header = await w.payer.pay(cheap);
  const before = mark(w);
  const answer = await ask(w, '/v1/twin', header);
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.text), { report: CONTENT, for: '/v1/twin' });
  assert.equal(last(w).request.route, 'GET /v1/twin', 'the sale is of the route that was asked for');
  assert.equal(w.facilitator.chain.transfers - before.transfers, 1, 'and it was paid for, in full, once');
  // The same authorisation buys nothing more, on either route.
  for (const path of ['/v1/cheap', '/v1/twin']) {
    const mid = mark(w);
    const again = await ask(w, path, header);
    assert.equal(again.status, 402);
    assert.match(again.reason, /^authorization_already_used: /);
    nothingDelivered(w, mid, [again]);
    nothingAsked(w, mid);
  }
});

// --- Replays --------------------------------------------------------------------

test('one proof in many requests at once: one delivery, one settlement, one transfer, whatever the facilitator would allow', async () => {
  const w = await world();
  w.facilitator.lenient = true;
  const header = await payment(w, '/v1/cheap');
  const before = mark(w);
  const answers = await burst(w.seller.url, '/v1/cheap', 80, () => ({ 'payment-signature': header }));
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, ...Array(79).fill(402)]);
  assert.equal(answers.filter((answer) => answer.body.includes(CONTENT)).length, 1, 'the content was sent once');
  const now = mark(w);
  assert.deepEqual(
    { api: now.api - before.api, verify: now.verify - before.verify, settle: now.settle - before.settle, transfers: now.transfers - before.transfers, delivered: now.delivered - before.delivered },
    { api: 1, verify: 1, settle: 1, transfers: 1, delivered: 1 },
  );
  assert.equal(sales(w).length, 1, 'one authorisation is one sale');
});

test('a proof that already settled, replayed: as it was, written another way, on another route, with an identifier, after a restart', async () => {
  let w = await world();
  w.facilitator.lenient = true;
  const header = await payment(w, '/v1/cheap');
  const first = await ask(w, '/v1/cheap', header);
  assert.equal(first.status, 200);
  // The same authorisation with its hex in the other case: the same signature still covers it.
  const rewritten = decode(header);
  rewritten.payload.authorization.from = rewritten.payload.authorization.from.toLowerCase();
  rewritten.payload.authorization.nonce = `0x${rewritten.payload.authorization.nonce.slice(2).toUpperCase()}`;
  const withIdentifier = decode(header);
  withIdentifier.extensions = echoed((await offer(w, '/v1/cheap')).extensions, newId());
  const replays: Array<[string, string, string]> = [
    ['as it was', '/v1/cheap', header],
    ['with its hex in the other case', '/v1/cheap', encodePaymentSignatureHeader(rewritten)],
    ['on another route of the same price', '/v1/twin', header],
    ['with a new payment identifier', '/v1/cheap', encodePaymentSignatureHeader(withIdentifier)],
  ];
  const replayAll = async (when: string) => {
    for (const [what, path, replay] of replays) {
      const before = mark(w);
      const answer = await ask(w, path, replay);
      assert.equal(answer.status, 402, `${what}, ${when}`);
      assert.match(answer.reason, /^authorization_already_used: /, `${what}, ${when}`);
      nothingDelivered(w, before, [answer]);
      nothingAsked(w, before);
    }
  };
  await replayAll('at once');
  // The ledger holds every authorisation it was ever offered: a restart forgets nothing.
  w = await restart(w);
  w.facilitator.lenient = true;
  await replayAll('after a restart');
  assert.equal(sales(w).length, 1);
  assert.equal(w.facilitator.chain.transfers, 1);
});

test('a payment that bought nothing is not taken a second time either: one authorisation is offered once', async () => {
  const w = await world();
  w.facilitator.lenient = true;
  // The API fails: the sale is cancelled, uncharged.
  w.api.answer = () => ({ status: 500, body: 'the API broke' });
  const header = await payment(w, '/v1/cheap');
  assert.equal((await ask(w, '/v1/cheap', header)).status, 500);
  assert.equal(last(w).state, 'cancelled');
  w.api.answer = (request) => ({ status: 200, body: contentFor(request.url) });
  const before = mark(w);
  const again = await ask(w, '/v1/cheap', header);
  assert.equal(again.status, 402);
  assert.match(again.reason, /^authorization_already_used: /);
  nothingDelivered(w, before, [again]);
  nothingAsked(w, before);
});

// --- A faulty facilitator, and an honest buyer ----------------------------------------

interface Lie {
  name: string;
  arm: (w: World) => Promise<void> | void;
  reason: RegExp;
  /** Where the sale stands when the buyer is answered: `claimed` on a "settled" the chain does not bear out, `unknown` on anything else. Neither is a sale. */
  state: 'claimed' | 'unknown';
  start?: Partial<StartOptions>;
}

const settled = (body: any, transaction: string) => ({ json: { success: true, transaction, network: NETWORK.id, payer: body.paymentPayload.payload.authorization.from } });
const authIn = (body: any) => body.paymentPayload.payload.authorization as { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };

/**
 * What a facilitator can say or do at /settle that is not an honest
 * settlement. The payment is a good one every time: only the facilitator is
 * at fault.
 */
const LIES: Lie[] = [
  {
    name: 'says "settled" and names a transaction nobody made',
    arm: (w) => {
      w.facilitator.claimTransaction = `0x${'ab'.repeat(32)}`;
    },
    reason: /^settlement_unconfirmed: /,
    state: 'claimed',
  },
  {
    name: 'says "settled" and names no transaction',
    arm: (w) => {
      w.facilitator.settleAnswer = (body) => settled(body, '');
    },
    reason: /^settlement_unconfirmed: /,
    state: 'claimed',
  },
  {
    name: 'says "settled" and names the real transaction of an earlier sale',
    arm: async (w) => {
      assert.equal((await buy(w, '/v1/cheap?earlier=1')).status, 200);
      w.facilitator.claimTransaction = last(w).transaction!;
    },
    reason: /^settlement_unconfirmed: .*another sale/,
    state: 'claimed',
  },
  {
    name: 'says "settled" after sending the buyer\'s money to another address under the same nonce',
    arm: (w) => {
      w.facilitator.settleAnswer = (body) => settled(body, w.facilitator.chain.execute({ ...authIn(body), to: ELSEWHERE }));
    },
    reason: /^settlement_unconfirmed: .*does not show this payment reaching the seller/,
    state: 'claimed',
  },
  {
    name: 'says "settled" after paying the seller one unit under the same nonce',
    arm: (w) => {
      w.facilitator.settleAnswer = (body) => settled(body, w.facilitator.chain.execute({ ...authIn(body), value: '1' }));
    },
    reason: /^settlement_unconfirmed: .*does not show this payment reaching the seller/,
    state: 'claimed',
  },
  {
    name: 'says "settled" and names a plain transfer of the price to the seller, which used no authorisation',
    arm: (w) => {
      w.facilitator.settleAnswer = (body) => settled(body, w.facilitator.chain.transfer({ from: authIn(body).from, to: PAY_TO, value: authIn(body).value }));
    },
    reason: /^settlement_unconfirmed: .*does not show this payment reaching the seller/,
    state: 'claimed',
  },
  {
    name: 'says "settled" and names another buyer\'s payment to the seller',
    arm: (w) => {
      w.facilitator.settleAnswer = (body) => settled(body, w.facilitator.chain.execute({ ...authIn(body), from: STRANGER, nonce: `0x${randomBytes(32).toString('hex')}` }));
    },
    reason: /^settlement_unconfirmed: .*does not show this payment reaching the seller/,
    state: 'claimed',
  },
  {
    name: 'says the settlement failed, and moved nothing',
    arm: (w) => {
      w.facilitator.settleFails = true;
    },
    reason: /^insufficient_funds: the facilitator did not settle/,
    state: 'unknown',
  },
  {
    name: 'moved the money and says the settlement failed',
    arm: (w) => {
      w.facilitator.settleThenFail = true;
    },
    reason: /^unexpected_settle_error: the facilitator did not settle/,
    state: 'unknown',
  },
  {
    name: 'hangs up when asked to settle',
    arm: (w) => {
      w.facilitator.settleAnswer = () => ({ hangUp: true });
    },
    // The official server turns a facilitator it could not reach into a failure of its own wording.
    reason: /: the facilitator did not settle\. Nothing was delivered$/,
    state: 'unknown',
  },
  {
    name: 'answers /settle with an error page',
    arm: (w) => {
      w.facilitator.settleAnswer = () => ({ status: 500, text: '<html>Internal Server Error</html>' });
    },
    reason: /: the facilitator did not settle\. Nothing was delivered$/,
    state: 'unknown',
  },
  {
    name: 'answers /settle with something that is not a settlement',
    arm: (w) => {
      w.facilitator.settleAnswer = () => ({ json: { ok: true, paid: 'yes' } });
    },
    reason: /^settlement_unknown: /,
    state: 'unknown',
  },
  {
    name: 'does not answer /settle in time',
    arm: (w) => {
      w.facilitator.settleDelayMs = 2500;
    },
    reason: /^settlement_unknown: /,
    state: 'unknown',
    start: { limits: { settleMs: 800 } },
  },
];

for (const lie of LIES) {
  test(`a facilitator that ${lie.name}: nothing is delivered, whichever comes first, the API or the settlement`, async () => {
    const w = await world({ ...(lie.start ? { start: lie.start } : {}) });
    await lie.arm(w);
    // On the route that calls the API first, the API is called once and its answer is held back.
    // On the route that settles first, the API is never called: nothing it does needs undoing.
    for (const [path, api] of [['/v1/cheap?lie=1', 1], ['/v1/first?lie=1', 0]] as const) {
      const id = newId();
      const before = mark(w);
      const answer = await buy(w, path, id);
      assert.equal(answer.status, 402, path);
      assert.match(answer.reason, lie.reason, path);
      assert.equal(last(w).state, lie.state, `${path}: the sale is ${last(w).state}`);
      // The buyer asks again with its identifier: whatever was kept before settling is not handed out.
      const again = await reask(w, path, id);
      assert.notEqual(again.status, 200, path);
      nothingDelivered(w, before, [answer, again], api);
      assert.equal(last(w).delivered, false);
    }
  });
}

test('a facilitator that lies at /verify: an answer that is not one, or none at all, sells nothing', async () => {
  const w = await world();
  const lies: Array<[string, () => void, number]> = [
    ['hangs up', () => (w.facilitator.verifyAnswer = () => ({ hangUp: true })), 503],
    ['an error page', () => (w.facilitator.verifyAnswer = () => ({ status: 500, text: '<html>Internal Server Error</html>' })), 503],
    ['not a verification', () => (w.facilitator.verifyAnswer = () => ({ json: { fine: true } })), 503],
    ['"valid" as a word, not a fact', () => (w.facilitator.verifyAnswer = () => ({ json: { isValid: 'certainly' } })), 503],
    ['invalid', () => (w.facilitator.verifyAnswer = () => ({ json: { isValid: false, invalidReason: 'insufficient_funds' } })), 402],
  ];
  for (const [what, arm, status] of lies) {
    arm();
    for (const path of ['/v1/cheap', '/v1/first']) {
      const before = mark(w);
      const answer = await buy(w, `${path}?verify=${encodeURIComponent(what)}`, newId());
      assert.equal(answer.status, status, `${what}, ${path}`);
      nothingDelivered(w, before, [answer]);
      assert.equal(mark(w).settle, before.settle, 'settle was never asked');
      assert.equal(mark(w).transfers, before.transfers);
      assert.ok(['cancelled', 'refused'].includes(last(w).state), `${what}: the sale ended ${last(w).state}`);
    }
  }
});

test('a false "settled" is never confirmed: the sale ends unconfirmed, the proxy stops taking payments, and the kept answer is never handed out', async () => {
  let w = await world();
  w.facilitator.claimTransaction = `0x${'ab'.repeat(32)}`;
  const id = newId();
  const before = mark(w);
  const answer = await buy(w, '/v1/cheap', id);
  assert.equal(answer.status, 402);
  assert.equal(kept(w).length, 1, 'the answer was kept before settle was asked, as for any sale');
  const early = await reask(w, '/v1/cheap', id);
  assert.equal(early.status, 503, 'a claim the proxy has not seen on the chain is not a settlement');
  // The authorisation runs out, and the chain at its finalised block shows it was never used.
  w.facilitator.chain.now += 3600;
  w.clock.ahead = 3600;
  await w.seller.confirm();
  assert.equal(last(w).state, 'unconfirmed');
  assert.ok(w.seller.stopped(), 'the proxy has stopped taking payments');
  w.facilitator.claimTransaction = undefined;
  // A stopped proxy answers 503 before it builds a 402, so the buyer uses the terms it read earlier.
  const probe = await ask(w, '/v1/cheap', undefined);
  assert.equal(probe.status, 503);
  const stopped = await ask(w, '/v1/cheap', await w.payer.pay(CHEAP_TERMS));
  assert.equal(stopped.status, 503);
  const whileStopped = await ask(w, '/v1/cheap', encodePaymentSignatureHeader({ x402Version: 2, accepted: CHEAP_TERMS, payload: {}, extensions: echoed(undefined, id) } as any));
  assert.equal(whileStopped.status, 503);
  // A person starts it again. The sale is still unconfirmed, and its identifier fetches nothing.
  w = await restart(w);
  const later = await reask(w, '/v1/cheap', id);
  assert.equal(later.status, 402);
  assert.match(later.reason, /^payment_identifier_not_paid: /);
  nothingDelivered(w, before, [answer, early, probe, stopped, whileStopped, later], 1);
  await w.seller.confirm();
  assert.equal(kept(w).length, 0, 'and the answer that was kept for it is removed');
});

test('a /settle "failure" is not proof that nothing was sent: no delivery on its word, and only the chain decides what became of the money', async () => {
  const w = await world();
  w.facilitator.settleThenFail = true;
  const id = newId();
  const before = mark(w);
  const answer = await buy(w, '/v1/cheap', id);
  assert.equal(answer.status, 402);
  assert.equal(last(w).state, 'unknown', 'never `failed` on the facilitator\'s word');
  assert.equal(w.facilitator.chain.transfers - before.transfers, 1, 'the money moved');
  const waiting = await reask(w, '/v1/cheap', id);
  assert.equal(waiting.status, 503);
  nothingDelivered(w, before, [answer, waiting], 1);
  // The chain at its finalised block shows the transfer: the sale was paid, and only now is its answer owed.
  w.facilitator.settleThenFail = false;
  await w.seller.confirm();
  assert.deepEqual(pathOf(last(w)).slice(-2), ['confirmed', '+delivery_failed']);
  const paid = await reask(w, '/v1/cheap', id);
  assert.equal(paid.status, 200);
  assert.ok(paid.text.includes(CONTENT), 'a sale the chain confirms gets its answer, once the chain has said so');
  assert.equal(w.facilitator.chain.transfers - before.transfers, 1, 'paid once');
  assert.equal(mark(w).settle - before.settle, 1, 'and settle was asked once');
});

test('the one setting that takes the facilitator\'s word: under "delivery": "facilitator" a false "settled" is delivered, and is never counted', async () => {
  // Not the default. docs/seller.md section 5 says what this setting trades away; this test says it happens.
  const w = await world({ edit: (file) => (file.delivery = 'facilitator') });
  w.facilitator.claimTransaction = `0x${'ab'.repeat(32)}`;
  const answer = await buy(w, '/v1/cheap');
  assert.equal(answer.status, 200);
  assert.ok(answer.text.includes(CONTENT));
  assert.equal(w.facilitator.chain.transfers, 0, 'no money moved');
  w.facilitator.chain.now += 3600;
  await w.seller.confirm();
  assert.equal(last(w).state, 'unconfirmed', 'the chain never confirms it');
  assert.ok(w.seller.stopped(), 'and the proxy stops taking payments');
});

// --- The time window ----------------------------------------------------------------

test('the time window: a payment that would expire between /verify and /settle is not settled, and one that expires at /settle is not delivered', async () => {
  const w = await world();
  w.facilitator.lenient = true;
  // A slow /verify, without the wait: the proxy's clock is moved while the facilitator is asked.
  w.facilitator.onRequest = (path) => {
    if (path === '/verify') w.clock.ahead = 30;
  };
  let before = mark(w);
  const slow = await buy(w, '/v1/cheap?window=verify');
  assert.equal(slow.status, 402);
  assert.match(slow.reason, /^authorization_expires_too_soon: .*Nothing was charged/);
  nothingDelivered(w, before, [slow], 1);
  assert.equal(mark(w).settle, before.settle, 'settle was never asked');
  assert.equal(last(w).state, 'cancelled');

  // Time runs out on the chain while /settle is asked: the token contract refuses the transfer.
  w.clock.ahead = 0;
  w.facilitator.onRequest = (path) => {
    if (path === '/settle') w.facilitator.chain.now += 120;
  };
  before = mark(w);
  const late = await buy(w, '/v1/cheap?window=settle');
  assert.equal(late.status, 402);
  nothingDelivered(w, before, [late], 1);
  assert.equal(mark(w).transfers, before.transfers, 'no money moved');
  // The chain says so at its finalised block, and the sale ends there.
  w.facilitator.onRequest = undefined;
  await w.seller.confirm();
  assert.equal(last(w).state, 'failed');
});

// --- Service denial, and the facilitator's own money ------------------------------------

test('a flood of forged payments from one source, under the default limits: no facilitator call, no ledger line, no call of the API', async () => {
  const w = await world({ edit: (file) => delete file.limits });
  w.facilitator.lenient = true;
  const cheap = (await offer(w, '/v1/cheap')).accepts;
  const forger = privateKeyToAccount(generatePrivateKey());
  const forged = await Promise.all(Array.from({ length: 300 }, () => w.payer.pay(cheap, { signer: forger })));
  const before = mark(w);
  const answers = await burst(w.seller.url, '/v1/cheap', 300, (i) => ({ 'payment-signature': forged[i]! }));
  const statuses = new Set(answers.map((answer) => answer.status));
  assert.deepEqual([...statuses].sort(), [402, 429], 'each was refused: as a forgery, or by the limit per source before it was even read');
  assert.ok(answers.filter((answer) => answer.status === 429).length >= 150, 'most were turned away by the limit');
  nothingDelivered(w, before, answers.map((answer) => ({ status: answer.status, text: answer.body, reason: '', retryAfter: null, cacheControl: null })));
  nothingAsked(w, before);
  assert.equal(sales(w).length, 0);
  // A price of nothing cannot be configured, so there is no free proof to flood a priced route with.
  assert.throws(() => parseSellerConfig(JSON.stringify({ version: 1, upstream: { url: w.api.url }, payTo: PAY_TO, routes: [{ method: 'GET', path: '/v1/cheap', price: '0' }], refunds: REFUNDS }), {}), /price is zero/);
});

test('ERC-6492 deployment data never reaches a facilitator, and the proxy holds no key that could be made to pay for anything', async () => {
  const w = await world();
  w.facilitator.lenient = true;
  const cheap = (await offer(w, '/v1/cheap')).accepts;
  // An ERC-6492 signature carries a factory address and calldata the facilitator would run. The study's asset theft and gas abuse both start here.
  const calldata = 'c0ffee'.repeat(40);
  const wrapped = `0x${'00'.repeat(12)}${ELSEWHERE.slice(2)}${calldata}${'ab'.repeat(65)}${'6492'.repeat(16)}`;
  const before = mark(w);
  const answer = await ask(w, '/v1/cheap', await w.payer.pay(cheap, { signature: wrapped }));
  assert.equal(answer.status, 402);
  assert.match(answer.reason, /^invalid_signature: .*ERC-6492/);
  nothingDelivered(w, before, [answer]);
  nothingAsked(w, before);
  assert.ok(!JSON.stringify(w.facilitator.requests.map((request) => request.body ?? null)).includes(calldata), 'no facilitator was sent the deployment data');
  // The proxy never settles anything itself: it does not start beside a wallet key.
  for (const name of WALLET_VARIABLES) {
    await assert.rejects(
      startSeller(parseSellerConfig(JSON.stringify({ version: 1, upstream: { url: w.api.url }, listen: { port: 0 }, payTo: PAY_TO, routes: [{ method: 'GET', path: '/v1/cheap', price: '0.01' }], refunds: REFUNDS }), {}), {
        env: { [name]: 'a key would be here' },
        ledger: freshLedger(),
        facilitatorUrl: w.facilitator.url,
        chain: w.facilitator.chain,
        finalised: w.final,
        confirmEveryMs: 0,
        log: () => {},
        // If it does start, it is closed again, so that the failure is this assertion and not a run that never ends.
      }).then((running) => running.close()),
      (error: unknown) => error instanceof SellerStartRefused && !String((error as Error).message).includes('a key would be here'),
    );
  }
});

// --- Redelivery -----------------------------------------------------------------------

test('a re-ask with an identifier that is unknown or guessed fetches nothing, with or without a signature', async () => {
  const w = await world();
  const id = newId();
  assert.equal((await buy(w, '/v1/cheap', id)).status, 200);
  const sale = last(w);
  assert.equal(kept(w).length, 1);
  // What someone who is not the buyer could know: the sale's id, its transaction, the payer, and what the ledger records of the identifier.
  const guesses = [
    newId(),
    sale.id.replace(/^sale_/, 'ap_'),
    `ap_${sha256(sale.id)}`,
    `ap_${sale.transaction!.slice(2)}`,
    `ap_${sha256(sale.request.payer)}`,
    sha256(id),
    `ap_${sha256(id)}`,
    sale.request.paymentIdentifier!.replace(':', '_'),
    id.toUpperCase(),
    id.slice(0, -1),
    `${id}0`,
  ];
  for (const guess of guesses) {
    const before = mark(w);
    const answer = await reask(w, '/v1/cheap', guess);
    assert.equal(answer.status, 402, `a re-ask with ${guess.slice(0, 24)}`);
    nothingDelivered(w, before, [answer]);
    nothingAsked(w, before);
  }
  // No identifier at all, and an identifier that is not one.
  const before = mark(w);
  const none = await ask(w, '/v1/cheap', encodePaymentSignatureHeader({ x402Version: 2, accepted: (await offer(w, '/v1/cheap')).accepts, payload: {} } as any));
  assert.equal(none.status, 402);
  const o = await offer(w, '/v1/cheap');
  const malformed = await ask(w, '/v1/cheap', encodePaymentSignatureHeader({ x402Version: 2, accepted: o.accepts, payload: {}, extensions: { [EXTENSION]: { info: { required: false, id: '../sales' }, schema: o.extensions![EXTENSION].schema } } } as any));
  assert.equal(malformed.status, 400);
  nothingDelivered(w, before, [none, malformed]);
  nothingAsked(w, before);
});

test('an identifier that belongs to a sale of another route or another request fetches nothing, and a signature sent with it is never verified or settled', async () => {
  const w = await world();
  const id = newId();
  const order = { method: 'POST', body: JSON.stringify({ item: 'a report' }), headers: { 'content-type': 'application/json' } };
  assert.equal((await buy(w, '/v1/orders?ref=1', id, order)).status, 200);
  const elsewhere: Array<[string, string, RequestInit]> = [
    ['another route', '/v1/cheap', {}],
    ['another route of another price', '/v1/dear', {}],
    ['the route that settles first', '/v1/first', {}],
    ['another query', '/v1/orders?ref=2', order],
    ['no query', '/v1/orders', order],
    ['another body', '/v1/orders?ref=1', { ...order, body: JSON.stringify({ item: 'another report' }) }],
  ];
  for (const [what, path, init] of elsewhere) {
    const before = mark(w);
    const empty = await reask(w, path, id, init);
    assert.equal(empty.status, 409, what);
    assert.match(empty.reason, /^payment_identifier_conflict: /);
    // The same with a whole new payment, well signed: it is not charged, because it is never looked at.
    const signed = await ask(w, path, await payment(w, path, id, init), init);
    assert.equal(signed.status, 409, `${what}, with a new signature`);
    // And a question about the sale's status says nothing of it either.
    const status = await askStatus(w, path, id, init);
    assert.equal(status.status, 409, `${what}, asked for its status`);
    nothingDelivered(w, before, [empty, signed, status]);
    nothingAsked(w, before);
  }
  assert.equal(sales(w).length, 1);
});

test('a re-ask that carries a fresh signature, honest or hostile, is never verified or settled, and never charged', async () => {
  const w = await world();
  const paid = newId();
  assert.equal((await buy(w, '/v1/cheap', paid)).status, 200);
  // A sale for which no money moved, under its own identifier: the API fails and the sale is cancelled.
  const unpaid = newId();
  w.api.answer = () => ({ status: 500, body: 'the API broke' });
  assert.equal((await buy(w, '/v1/cheap?n=2', unpaid)).status, 500);
  w.api.answer = (request) => ({ status: 200, body: contentFor(request.url) });
  w.facilitator.lenient = true;
  const forger = privateKeyToAccount(generatePrivateKey());

  const signatures: Array<[string, Tamper]> = [
    ['a new honest payment', {}],
    ['a forged one', { signer: forger }],
    ['one for a tenth of the price', { auth: { value: '1000' }, accepted: { amount: '1000' } }],
    ['one to another recipient', { auth: { to: ELSEWHERE } }],
    ['an expired one', { auth: { validBefore: String(seconds() - 5) } }],
  ];
  for (const [what, tamper] of signatures) {
    // The paid sale's identifier: the buyer's own answer comes back, from the sale alone, and the payment sent with it is not looked at.
    let before = mark(w);
    const again = await ask(w, '/v1/cheap', await payment(w, '/v1/cheap', paid, {}, tamper));
    assert.equal(again.status, 200, what);
    assert.ok(again.text.includes(CONTENT), what);
    const now = mark(w);
    assert.deepEqual({ api: now.api, verify: now.verify, settle: now.settle, transfers: now.transfers }, { api: before.api, verify: before.verify, settle: before.settle, transfers: before.transfers }, `${what}: nothing was asked of the API, a facilitator or the chain`);
    assert.equal(now.redelivered - before.redelivered, 1, `${what}: the answer was sent again, and recorded as that`);
    assert.equal(sales(w).length, 2, `${what}: it made no sale`);
    // The unpaid sale's identifier: nothing to fetch, and still nothing verified or settled.
    before = mark(w);
    const nothing = await ask(w, '/v1/cheap?n=2', await payment(w, '/v1/cheap?n=2', unpaid, {}, tamper));
    assert.equal(nothing.status, 402, what);
    assert.match(nothing.reason, /^payment_identifier_not_paid: /);
    nothingDelivered(w, before, [nothing]);
    nothingAsked(w, before);
  }
  assert.equal(w.facilitator.chain.transfers, 1, 'one payment was ever made');
  assert.equal(signatures.length, MAX_REDELIVERIES, 'the test sends an answer again as often as one is ever sent again, and no more');
  assert.equal(count(sales(w)[0]!, 'redelivered'), signatures.length);
});

test('more than five re-asks: the answer is sent again five times in all, however they arrive, and never after', async () => {
  let w = await world();
  const id = newId();
  await payAndLoseTheAnswer(w, '/v1/cheap', id);
  const before = mark(w);
  // Sixty at once, for an answer that was never delivered: one delivery, five sent again, and the rest are told there is no more.
  const header = await reaskHeader(w, '/v1/cheap', id);
  const answers = await burst(w.seller.url, '/v1/cheap', 60, () => ({ 'payment-signature': header }));
  assert.equal(answers.filter((answer) => answer.status === 200).length, 1 + MAX_REDELIVERIES);
  assert.equal(answers.filter((answer) => answer.status === 410).length, 60 - 1 - MAX_REDELIVERIES);
  for (const answer of answers) assert.equal(answer.body.includes(CONTENT), answer.status === 200, 'the content is in the answers that were counted, and in no other');
  assert.equal(count(last(w), 'delivered'), 1);
  assert.equal(count(last(w), 'redelivered'), MAX_REDELIVERIES);
  // After that nothing fetches it: not a re-ask, not a fresh signature, not a restart, not a question about its status.
  const refused = async (what: string) => {
    const mid = mark(w);
    const again = await reask(w, '/v1/cheap', id);
    assert.equal(again.status, 410, what);
    assert.match(again.reason, /^redelivery_limit: /);
    const signed = await ask(w, '/v1/cheap', await payment(w, '/v1/cheap', id));
    assert.equal(signed.status, 410, `${what}, with a new signature`);
    const status = await askStatus(w, '/v1/cheap', id);
    assert.equal(status.status, 204, `${what}, asked for its status`);
    nothingDelivered(w, mid, [again, signed, status]);
    nothingAsked(w, mid);
  };
  await refused('the seventh');
  w = await restart(w);
  await refused('after a restart');
  const now = mark(w);
  assert.deepEqual({ api: now.api, verify: now.verify, settle: now.settle, transfers: now.transfers }, { api: before.api, verify: before.verify, settle: before.settle, transfers: before.transfers }, 'none of it reached the API, a facilitator or the chain');
});

test('a status question never returns content, never counts as a delivery or a redelivery, and is not answered for an unknown identifier', async () => {
  const w = await world();
  // A sale that was paid and never delivered: the first sending of its answer has not happened yet.
  const lost = newId();
  await payAndLoseTheAnswer(w, '/v1/cheap', lost);
  // And one that was delivered.
  const got = newId();
  assert.equal((await buy(w, '/v1/cheap?n=2', got)).status, 200);
  for (const [path, id] of [['/v1/cheap', lost], ['/v1/cheap?n=2', got]] as const) {
    const before = mark(w);
    const answers: Answer[] = [];
    // Asked more often than an answer is ever sent again, with and without a new signature.
    for (let n = 0; n < MAX_REDELIVERIES + 3; n += 1) {
      const answer = n % 2 === 0 ? await askStatus(w, path, id) : await ask(w, path, await payment(w, path, id, {}, { extensions: STATUS }));
      assert.equal(answer.status, 204);
      assert.equal(answer.text, '', 'no content');
      answers.push(answer);
    }
    nothingDelivered(w, before, answers);
    nothingAsked(w, before);
  }
  assert.equal(last(w).delivered, true);
  assert.equal(saleNow(w, sales(w)[0]!.id).delivered, false, 'the questions were not the delivery of the sale that had none');
  assert.equal(kept(w).length, 2);

  // An identifier no sale has is not a question about a sale.
  const before = mark(w);
  const unknown = await askStatus(w, '/v1/cheap', newId());
  assert.equal(unknown.status, 402);
  nothingDelivered(w, before, [unknown]);
  nothingAsked(w, before);

  // The questions took nothing from what the buyers are owed: the lost answer is still delivered, and both can still be sent again.
  const first = await reask(w, '/v1/cheap', lost);
  assert.equal(first.status, 200);
  assert.ok(first.text.includes(CONTENT));
  assert.equal(count(saleNow(w, sales(w)[0]!.id), 'delivered'), 1);
  assert.equal(count(saleNow(w, sales(w)[0]!.id), 'redelivered'), 0);
  const second = await reask(w, '/v1/cheap?n=2', got);
  assert.equal(second.status, 200);
  assert.equal(count(last(w), 'redelivered'), 1);
});

test('a status mark on a payment whose identifier no sale has is an ordinary payment: it is charged and its answer is sent', async () => {
  // Stated as it is today, because it is the one way a request marked "status" comes back with content.
  // The identifier is new, so this is not a question about any sale: it is a well-signed payment, and it is sold.
  const w = await world();
  const id = newId();
  const before = mark(w);
  const answer = await ask(w, '/v1/cheap', await payment(w, '/v1/cheap', id, {}, { extensions: STATUS }));
  assert.equal(answer.status, 200);
  assert.ok(answer.text.includes(CONTENT));
  const now = mark(w);
  assert.deepEqual({ verify: now.verify - before.verify, settle: now.settle - before.settle, transfers: now.transfers - before.transfers, delivered: now.delivered - before.delivered }, { verify: 1, settle: 1, transfers: 1, delivered: 1 }, 'paid for, once, and delivered once');
  // From then on the identifier is a sale's, and the same mark is a question: no content.
  const question = await askStatus(w, '/v1/cheap', id);
  assert.equal(question.status, 204);
  assert.equal(question.text, '');
});

// --- Refund files ---------------------------------------------------------------------

/** Pay for the route with an identifier, take the answer, and have the chain confirm it. */
async function sold(w: World, path: string, id: string = newId()): Promise<Sale> {
  const answer = await buy(w, path, id);
  assert.equal(answer.status, 200);
  await w.seller.confirm();
  const sale = last(w);
  assert.equal(sale.state, 'confirmed');
  return sale;
}
/** A refund file as `sell refund` writes one for a refund the person made with another wallet. */
const sentFile = (sale: Sale, transaction: string, over: Partial<RefundFile> = {}): RefundFile => ({
  version: 1,
  sale: sale.id,
  network: NETWORK.id,
  asset: USDC,
  amount: sale.amounts.settled ?? sale.amounts.authorised,
  buyer: sale.request.payer,
  by: 'sent',
  transaction,
  startedAt: new Date().toISOString(),
  ...over,
});
/** One for a refund made through the signer. */
const sendFile = (sale: Sale, transaction: string, over: Partial<RefundFile> = {}): RefundFile => ({
  version: 1,
  sale: sale.id,
  network: NETWORK.id,
  asset: USDC,
  amount: sale.amounts.settled ?? sale.amounts.authorised,
  buyer: sale.request.payer,
  by: 'send',
  wallet: WALLET,
  ledger: join(tmpdir(), 'a-payment-ledger.jsonl'),
  transfers: [refundTransferName(sale.id)],
  transaction,
  startedAt: new Date().toISOString(),
  ...over,
});
/** A transfer on the pretend chain, as a wallet makes one. Returns its transaction. */
const transfer = (w: World, moved: { from?: string; to: string; value?: string; token?: string }) =>
  w.facilitator.chain.transfer({ from: moved.from ?? WALLET, to: moved.to, value: moved.value ?? PRICE, ...(moved.token ? { token: moved.token } : {}) });

test('a refund file planted beside the ledger writes nothing unless the chain shows that sale\'s buyer got that sale\'s money back', async () => {
  const w = await world();
  // A transfer of the right amount to the right buyer from the right wallet, made before there was any sale.
  const beforeAnySale = transfer(w, { to: w.payer.address });
  const id = newId();
  const sale = await sold(w, '/v1/cheap', id);
  const buyerAddress = sale.request.payer;
  // A second sale to the same buyer, at the same price, truly refunded.
  const other = await sold(w, '/v1/cheap?n=2');
  const otherRefund = transfer(w, { to: buyerAddress });
  createRefundFile(w.refunds, sentFile(other, otherRefund));
  await w.seller.confirm();
  assert.equal(saleNow(w, other.id).amounts.refunded, PRICE, 'the honest refund of the other sale is recorded');
  // A sale that received nothing: the facilitator refused it.
  w.facilitator.facilitator.mode = 'refuse';
  assert.equal((await buy(w, '/v1/cheap?n=3')).status, 402);
  w.facilitator.facilitator.mode = 'ok';
  const unpaid = last(w);
  assert.equal(unpaid.state, 'refused');

  const planted: Array<[string, Sale, RefundFile]> = [
    ['a transaction the chain does not have', sale, sentFile(sale, `0x${'e'.repeat(64)}`)],
    ['a transfer that pays another address', sale, sentFile(sale, transfer(w, { to: ELSEWHERE }))],
    ['a transfer that pays the seller, not the buyer', sale, sentFile(sale, transfer(w, { from: buyerAddress, to: PAY_TO }))],
    ['a transfer of one unit less', sale, sentFile(sale, transfer(w, { to: buyerAddress, value: '9999' }))],
    ['a transfer of a tenth, said to be all of it', sale, sentFile(sale, transfer(w, { to: buyerAddress, value: '1000' }), { amount: '1000' })],
    ['a transfer in another token', sale, sentFile(sale, transfer(w, { to: buyerAddress, token: OTHER_TOKEN }))],
    ['a transfer made before the sale', sale, sentFile(sale, beforeAnySale)],
    ['a transfer made before the sale, said to come from the signer', sale, sendFile(sale, beforeAnySale)],
    ['a transfer from another wallet than the file names', sale, sendFile(sale, transfer(w, { from: STRANGER, to: buyerAddress }))],
    ['the transaction that paid this sale', sale, sentFile(sale, sale.transaction!)],
    ['the transaction that paid another sale', sale, sentFile(sale, other.transaction!)],
    ['the transaction that refunded another sale', sale, sentFile(sale, otherRefund)],
    ['a file that names another buyer, who was paid', sale, sentFile(sale, transfer(w, { to: ELSEWHERE }), { buyer: ELSEWHERE })],
    ['a file for another network', sale, sentFile(sale, transfer(w, { to: buyerAddress }), { network: 'eip155:8453' })],
    ['a file for another token', sale, sentFile(sale, transfer(w, { to: buyerAddress, token: OTHER_TOKEN }), { asset: OTHER_TOKEN })],
    ['a refund of a sale that received nothing', unpaid, sentFile(unpaid, transfer(w, { to: unpaid.request.payer }))],
  ];
  const text = ledgerText(w);
  for (const [what, of, file] of planted) {
    createRefundFile(w.refunds, file);
    await w.seller.confirm();
    assert.equal(ledgerText(w), text, `${what}: nothing was written in the sales ledger`);
    removeRefundFile(w.refunds, of.id);
  }
  // Files that are not refund files at all, under a sale's name and under names that are not a sale's.
  for (const [name, content] of [
    [`${sale.id}.json`, '{ not json'],
    [`${sale.id}.json`, JSON.stringify({ ...sentFile(sale, otherRefund), sale: other.id })],
    [`${sale.id}.json`, JSON.stringify({ ...sentFile(sale, transfer(w, { to: buyerAddress })), refunded: true })],
    [`${sale.id}.json`, 'x'.repeat(40_000)],
    ['sale_everything.json', JSON.stringify(sentFile(sale, transfer(w, { to: buyerAddress })))],
    ['notes.txt', 'refund them all'],
  ] as const) {
    writeFileSync(join(w.refunds, name), content);
    await w.seller.confirm();
    assert.equal(ledgerText(w), text, `${name}: nothing was written in the sales ledger`);
    removeRefundFile(w.refunds, sale.id);
  }
  // The same after a restart, where nothing is remembered but the ledger: every transfer above is still on the chain.
  createRefundFile(w.refunds, sentFile(sale, otherRefund));
  const again = await restart(w);
  await again.seller.confirm();
  assert.equal(ledgerText(again), text);
  assert.deepEqual(saleNow(again, sale.id).facts.filter((fact) => fact.startsWith('refund')), []);
  assert.ok(!('refused' in refundOwed(saleNow(again, sale.id))), 'the sale can still be refunded, honestly');
  // What a planted file does do, and it takes the seller's own disk to do it: while it is there, the kept answer is held back.
  const held = await reask(again, '/v1/cheap', id);
  assert.equal(held.status, 410);
  assert.ok(!held.text.includes(CONTENT));
  removeRefundFile(again.refunds, sale.id);
  const free = await reask(again, '/v1/cheap', id);
  assert.equal(free.status, 200);
});

// --- Two cases written down as they are today -------------------------------------------

/** The chain at its finalised block, read by an endpoint that tells the time of a newer block than the one it reads the state at. */
class AheadOfItself extends FinalisedChain {
  override async latestBlockTime() {
    return this.chain.now;
  }
}

test('as it is today: a kept answer for a sale no money moved for is removed 600 seconds after its authorisation expires', async () => {
  // 1. The plain case. The facilitator says it did not settle, and nothing moved.
  const w = await world();
  const chain = w.facilitator.chain;
  const id = newId();
  w.facilitator.settleFails = true;
  assert.equal((await buy(w, '/v1/cheap', id)).status, 402);
  w.facilitator.settleFails = false;
  const sale = last(w);
  assert.equal(sale.state, 'unknown');
  assert.equal(kept(w).length, 1, 'kept before settle was asked: the money may have moved');
  const validBefore = sale.request.validBefore;
  const at = (after: number) => {
    w.clock.ahead = validBefore + after - seconds();
  };
  // The chain passes validBefore, and at its finalised block the authorisation was never used.
  chain.now = validBefore + 30;
  at(30);
  await w.seller.confirm();
  assert.equal(last(w).state, 'failed');
  assert.equal(kept(w).length, 1, 'decided, and still kept: the 600 seconds are not over');
  at(590);
  await w.seller.confirm();
  assert.equal(kept(w).length, 1, 'still kept 590 seconds after validBefore');
  at(610);
  await w.seller.confirm();
  assert.equal(kept(w).length, 0, 'removed once 600 seconds have passed');
  const gone = await reask(w, '/v1/cheap', id);
  assert.equal(gone.status, 402);
  assert.match(gone.reason, /^payment_identifier_not_paid: /);
});

test('as it is today: a payment that lands in the last second is not lost while the finalised block trails, however late the proxy\'s clock', async () => {
  // 2. The money moves one second before validBefore, the facilitator says it failed, and the finalised
  //    block is far behind. The sale stays undecided, and an undecided sale's answer is never removed.
  const w = await world();
  const chain = w.facilitator.chain;
  const id = newId();
  w.facilitator.settleAnswer = (body) => {
    chain.now = Number(authIn(body).validBefore) - 1;
    chain.execute(authIn(body));
    return { json: { success: false, errorReason: 'unexpected_settle_error', transaction: '', network: NETWORK.id, payer: authIn(body).from } };
  };
  assert.equal((await buy(w, '/v1/cheap', id)).status, 402);
  w.facilitator.settleAnswer = undefined;
  const validBefore = last(w).request.validBefore;
  assert.equal(chain.transfers, 1, 'the money moved, in the last second');
  // Two hours later by every clock but the finalised block's, which has not reached the payment.
  chain.now = validBefore + 7200;
  w.clock.ahead = validBefore + 7200 - seconds();
  w.final.behind = 7300;
  await w.seller.confirm();
  await w.seller.confirm();
  assert.equal(last(w).state, 'unknown', 'not decided: the finalised block has not passed validBefore');
  assert.equal(kept(w).length, 1, 'and the answer is kept, long after validBefore + 600');
  assert.equal((await reask(w, '/v1/cheap', id)).status, 503);
  // The finalised block reaches it.
  w.final.behind = 0;
  await w.seller.confirm();
  assert.deepEqual(pathOf(last(w)).slice(-2), ['confirmed', '+delivery_failed']);
  const answer = await reask(w, '/v1/cheap', id);
  assert.equal(answer.status, 200);
  assert.ok(answer.text.includes(CONTENT), 'the late payment finds its answer');
});

test('as it is today: only a chain read that contradicts itself loses a late payment, and then the answer is gone and the sale stays failed', async () => {
  // 3. The case the reviewer of 4.7.2 described, and what it takes: an endpoint that says the finalised
  //    block is past validBefore while the state it reads is from before the payment landed. The proxy
  //    believes a read at the finalised block (S4), so the sale is `failed`, which is final. The real
  //    reader (`rpcChainReader`) reads the time and the state at one block number so that this cannot happen.
  const w = await world({ final: (facilitator) => new AheadOfItself(facilitator.chain) });
  const chain = w.facilitator.chain;
  const id = newId();
  w.facilitator.settleAnswer = (body) => {
    chain.now = Number(authIn(body).validBefore) - 1;
    chain.execute(authIn(body));
    return { json: { success: false, errorReason: 'unexpected_settle_error', transaction: '', network: NETWORK.id, payer: authIn(body).from } };
  };
  assert.equal((await buy(w, '/v1/cheap', id)).status, 402);
  w.facilitator.settleAnswer = undefined;
  const validBefore = last(w).request.validBefore;
  // The endpoint's time is 700 seconds past validBefore; the state it reads trails by more, and does not show the payment.
  chain.now = validBefore + 700;
  w.clock.ahead = validBefore + 700 - seconds();
  w.final.behind = 800;
  await w.seller.confirm();
  assert.equal(last(w).state, 'failed', 'decided from a read that was wrong');
  assert.equal(kept(w).length, 0, 'and its answer is removed in the same pass: validBefore + 600 has passed');
  // The state catches up and shows the payment. Nothing is decided again.
  w.final.behind = 0;
  await w.seller.confirm();
  const sale = last(w);
  assert.equal(sale.state, 'failed', '`failed` is final');
  assert.deepEqual(sale.facts.filter((fact) => fact === 'late_payment'), [], 'and the ledger never records the money');
  assert.equal(chain.transfers, 1, 'which the chain shows reached the seller');
  const answer = await reask(w, '/v1/cheap', id);
  assert.equal(answer.status, 402, 'the buyer that paid is told no money moved');
  assert.match(answer.reason, /^payment_identifier_not_paid: /);
  assert.match((refundOwed(sale) as { refused: string }).refused, /no money arrived/, 'and `sell refund` would refuse to give it back');
});

test('as it is today: a buyer whose connection closes in the middle of the body is recorded as delivered, whole', async () => {
  const w = await world();
  // Three megabytes: far more than one read of a socket takes.
  const big = JSON.stringify({ report: CONTENT, filler: 'x'.repeat(3_000_000) });
  w.api.answer = () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: big });
  const id = newId();
  const header = await payment(w, '/v1/cheap', id);
  const { hostname, port } = new URL(w.seller.url);
  const received = await new Promise<number>((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    let bytes = 0;
    socket.on('error', reject);
    socket.on('connect', () => socket.write(`GET /v1/cheap HTTP/1.1\r\nhost: ${hostname}:${port}\r\nconnection: close\r\npayment-signature: ${header}\r\n\r\n`));
    // The buyer hangs up as soon as the first bytes of the answer arrive.
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      socket.destroy();
    });
    socket.on('close', () => resolve(bytes));
  });
  assert.ok(received > 0 && received < Buffer.byteLength(big) / 2, `the buyer got ${received} of ${Buffer.byteLength(big)} bytes`);
  await until(() => sales(w).length === 1 && last(w).facts.length > 1);
  const sale = last(w);
  assert.deepEqual(pathOf(sale), ['received', 'verified', 'settling', 'claimed', '+seen', '+delivered']);
  assert.equal(sale.delivered, true);
  assert.deepEqual(sale.delivery, { bytes: Buffer.byteLength(big), sha256: sha256(big), complete: true }, 'the ledger says the whole answer was delivered');
  assert.equal(sale.facts.includes('delivery_failed'), false);
  // What the buyer has left: its identifier. The whole answer is sent again, and that is recorded as sent again.
  const again = await reask(w, '/v1/cheap', id);
  assert.equal(again.status, 200);
  assert.equal(again.text, big);
  assert.equal(count(last(w), 'redelivered'), 1);
});
