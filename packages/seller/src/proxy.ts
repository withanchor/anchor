/**
 * The seller's proxy (docs/seller.md sections 2, 4, 5 and 6): a plain
 * `node:http` server in front of any HTTP API.
 *
 *   a listed free route    passed to the API and back, untouched
 *   a listed priced route  402 without a payment; with one, the proxy's own
 *                          checks, then the facilitator, then the API, in
 *                          the route's order of work
 *   anything else          404, and the API never sees it
 *
 * The protocol is the official packages': `x402HTTPResourceServer` builds
 * the 402 answer through the `HTTPAdapter` below, `x402ResourceServer`
 * builds each route's requirements and settles, `HTTPFacilitatorClient`
 * talks to the facilitator, and `ExactEvmScheme` is the scheme. The proxy
 * decodes the payment itself and runs its checks between the packages'
 * calls, so that nothing a facilitator says is asked before them.
 *
 * Before any of that, the limits (docs/seller.md section 6, "Limits"),
 * cheapest first, so that a request they refuse costs the seller no
 * facilitator call and no ledger line, and its payment is not used:
 *
 *   per source     every request, before anything else: 429
 *   size, time     a request body over `upstream.maxRequestBytes` (413), or
 *                  a request that takes longer than REQUEST_SECONDS to arrive
 *   block list     a payment from a blocked buyer address: 403
 *   already held   an authorisation the ledger holds: 402, before even its
 *                  signature is checked, so a flood of replays is cheap
 *   checks 1 to 6  as below
 *   per buyer      a new payment whose signature proves its buyer: 429.
 *                  Counted only here, so nobody can use up a buyer's
 *                  allowance with forged payments or with that buyer's own
 *                  payments replayed
 *
 * Every sale is written to the sales ledger (`SaleLedger` in core) by the
 * proxy's own code, between the packages' calls, never from a package hook
 * (a hook's errors can be ignored). Each line is on disk before the call it
 * guards (S3):
 *
 *   received   before /verify. This is check 7's reservation: a key the
 *              ledger holds is refused, across restarts, and a key in flight
 *              in this process is refused too
 *   verified   before the API is called
 *   settling   before /settle, which is asked once and never of another
 *              facilitator
 *   claimed    /settle's success, or `unknown` for anything else
 *   seen       the proxy's own read of the receipt, under `included`
 *   delivered  before the first byte of the answer
 *
 * Order of work for a priced route:
 *
 *   authorization (default)  checks, received, /verify, verified, call the
 *                            API and hold its answer, settling, /settle,
 *                            read the transfer, delivered, send. An API that
 *                            fails is passed back uncharged: the sale is
 *                            cancelled and /settle is never asked.
 *   upfront                  checks, received, /verify, verified, settling,
 *                            /settle, read the transfer, then call the API
 *                            and send. If the API fails then, money moved
 *                            and nothing was delivered: `delivery_failed`.
 *
 * A buyer that stops waiting (docs/seller.md section 5, "Time"). Settle is
 * never asked for a buyer whose connection has already closed: the sale is
 * cancelled and nothing is charged. On an `authorization` route the same
 * holds when less of the authorisation's validity is left than settling,
 * reading the receipt and a margin need (`SETTLE_VALIDITY_SECONDS`), which
 * is what a slow /verify can cause. Once settle is asked the money may
 * move whatever the buyer does; an answer that then cannot be sent,
 * because the connection has closed, is recorded as `delivery_failed` and
 * never as `delivered`.
 *
 * Redelivery (docs/redelivery.md sections 1 to 3). A 402 declares x402's
 * `payment-identifier` extension while there is room to keep an answer. A
 * buyer may then send an identifier with its payment. The proxy checks its
 * form, records only its SHA-256 with the sale, and takes it out of the
 * payment before any facilitator sees it. The sale's answer is written to
 * the proxy's own disk before /settle is asked (under `upfront`, as soon as
 * the API has answered), and kept for `redelivery.keepHours`.
 *
 * A request whose identifier belongs to a sale is a re-ask. It is looked up
 * before any payment check, and is never verified or settled, whatever
 * signature it carries. It is answered from the sale alone:
 *
 *   the kept answer   the same request, a sale settled by its route's
 *                     delivery rule (S1), within the keep time. Recorded as
 *                     `delivered` when nothing was sent before, and as
 *                     `redelivered` after that, at most MAX_REDELIVERIES
 *                     times in all (S2)
 *   409               another method, path, query or body
 *   503, Retry-After  the sale is still being settled or confirmed. For a
 *                     sale left `claimed` with no `seen` line, as by a proxy
 *                     stopped between the two, the `included` read is made
 *                     first, and the kept answer is sent if it shows the
 *                     transfer
 *   410               the keep time is over; a refund was started or made;
 *                     the seller has no answer to send; or it has been sent
 *                     again as often as it will be
 *   402               no money moved for the sale
 *
 * Delivery: under `included` (the default) the answer is sent only once the
 * proxy's own read of the settling transaction's receipt, at the latest
 * block, shows the exact transfer to the seller, in a transaction not
 * counted for another sale (S1). Under `facilitator`, on the facilitator's
 * word.
 *
 * The confirmer (S4) decides what the money did, only from a read of the
 * chain at the finalised block. A sale left `settling`, `claimed` or
 * `unknown` becomes `confirmed` when that read shows its transfer, in a
 * transaction not counted for another sale; `failed` when it shows no
 * transfer to the seller can ever happen; and, for a facilitator's claim,
 * `unconfirmed`. An unconfirmed sale is reported and stops every priced
 * route (503) until a person starts the proxy again; free routes go on. It
 * also closes refused and cancelled sales once they expire: `late_payment`
 * when the authorisation paid the seller anyway, `expired_unused` when it
 * did not.
 *
 * With `saleWebhookFromEnv`, a message about each sale goes to the seller's
 * webhook once its `confirmed` line is on disk, on both protocols
 * (sale-webhook.ts). Nothing here waits for it but the stop, for a few
 * seconds and after the ledgers are closed.
 *
 * On start the ledger is read: a sale left `received` or `verified` is
 * cancelled (settle was never asked), one left `settling`, `claimed` or
 * `unknown` goes to the confirmer, and a confirmed sale with nothing
 * delivered gets `delivery_failed`.
 *
 * MPP (docs/seller.md section 11). A configuration with `mpp` offers each
 * priced route over both protocols: a 402 then carries x402's terms and an
 * MPP challenge, or whichever of the two can be settled at that moment, and
 * 503 only when neither can. A request with an `Authorization: Payment`
 * credential is an MPP sale, and all of it is in mpp-sale.ts: its own
 * checks, its own sales ledger for the Tempo network, its own confirmer
 * pass. A request with both that and a PAYMENT-SIGNATURE is refused: one
 * request, one payment. A sale that ends unconfirmed on either ledger, or
 * a ledger that cannot be written, stops priced routes on both protocols.
 *
 * The proxy holds no key and refuses to start beside one. It never logs a
 * header, a query, a body or a credential: only methods, paths, statuses
 * and sale ids.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { SaleLedger, type DeliveryRecord, type Sale, type SaleRequest } from '@withanchor/core';
import { saleKey, type ChainReader, type TransferFound } from '@withanchor/x402';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, PAYMENT_REQUIRED_CACHE_CONTROL } from '@x402/core/http';
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer, type HTTPAdapter, type HTTPRequestContext, type RouteConfig } from '@x402/core/server';
import { VerifyError } from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { AnswerStore, answersFolderFor, MAX_REDELIVERIES } from './answers.ts';
import { BAZAAR, declarationFor, readRouteSchemas, SchemaRefused, type RouteDeclaration } from './bazaar.ts';
import { checkCoinbaseKey, coinbaseAuthHeaders, CoinbaseCredentialError } from './cdp.ts';
import { checkPayment } from './checks.ts';
import { BUYER_VALIDITY_SECONDS, HEADERS_SECONDS, RECEIPT_SECONDS, REQUEST_SECONDS, routeFor, SETTLE_SECONDS, SETTLE_VALIDITY_SECONDS, WALLET_VARIABLES, type SellerConfig, type SellerRoute } from './config.ts';
import { BodyTooLarge, callAndHold, callAndStream, headersForApi, headersFromApi, readRequestBody } from './forward.ts';
import { RateLimit, schemeOf, sourceOf } from './limits.ts';
import { realmOf } from './mpp-checks.ts';
import { MppStartRefused, startMppSide, type MppSide } from './mpp-sale.ts';
import { isPaymentAuthorization, problemDetails } from './mpp-wire.ts';
import { errorName, fingerprint, json, TimedOut, withTimeout } from './proxy-kit.ts';
import { hasRefundFile, readRefundFile, refundFileSales, refundsFolderFor, refundTransactionProblem, refundTransferProblem, saleReceived } from './refunds.ts';
import { saleWebhook, saleWebhookProblem, type SaleWebhook } from './sale-webhook.ts';
import { tempoRpcReader, type TempoReader } from './tempo-rpc.ts';

type Env = Readonly<Record<string, string | undefined>>;
type Hex = `0x${string}`;

/** How often the confirmer reads the chain, by default. A finalised block on Base trails by minutes, so more often buys nothing. */
export const CONFIRM_EVERY_MS = 60_000;
/**
 * The JSON Schema of the `anchor` extension's `info`, sent beside it in every 402 answer, as x402
 * version 2 extensions carry theirs: the seller's refund terms, when it delivers, and the order of work.
 */
const ANCHOR_EXTENSION_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    refunds: {
      type: 'object',
      properties: { terms: { type: 'string' }, contact: { type: 'string' }, windowDays: { type: 'integer', minimum: 0 } },
      required: ['terms', 'contact', 'windowDays'],
    },
    delivery: { type: 'string', enum: ['facilitator', 'included', 'finalised'] },
    flow: { type: 'string', enum: ['authorization', 'upfront'] },
    // Present while answers are kept: for how many hours from the sale, and how often one is sent again.
    redelivery: {
      type: 'object',
      properties: { keptHours: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 0 } },
      required: ['keptHours', 'limit'],
    },
  },
  required: ['refunds', 'delivery', 'flow'],
} as const;

/** x402's own extension for a buyer's identifier of a payment, and the form it gives one. */
const PAYMENT_IDENTIFIER = 'payment-identifier';
const IDENTIFIER_FORM = /^[a-zA-Z0-9_-]{16,128}$/;
/** The extension as a seller declares it: not required, with the extension's standard schema. */
const PAYMENT_IDENTIFIER_DECLARATION = {
  info: { required: false },
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { required: { type: 'boolean' }, id: { type: 'string', minLength: 16, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' } },
    required: ['required'],
  },
} as const;

/**
 * The identifier a payment carries, if it carries one. `bad`: it carries
 * something under that name that is not in the extension's form.
 */
function identifierIn(payment: unknown): { kind: 'none' } | { kind: 'bad' } | { kind: 'id'; id: string } {
  const info = (payment as any)?.extensions?.[PAYMENT_IDENTIFIER]?.info;
  if (typeof info !== 'object' || info === null || info.id === undefined) return { kind: 'none' };
  return typeof info.id === 'string' && IDENTIFIER_FORM.test(info.id) ? { kind: 'id', id: info.id } : { kind: 'bad' };
}

/**
 * The payment as a facilitator may see it: without the identifier. Whoever
 * holds the identifier can fetch that one answer, so it goes no further than
 * this proxy. What is left under the extension's name is its declaration,
 * as a buyer that knows nothing of identifiers echoes it.
 */
function withoutIdentifier<T>(payment: T): T {
  const extensions = (payment as any)?.extensions;
  const extension = extensions?.[PAYMENT_IDENTIFIER];
  if (typeof extension !== 'object' || extension === null || typeof extension.info !== 'object' || extension.info === null || !('id' in extension.info)) return payment;
  const { id: _id, ...info } = extension.info;
  return { ...(payment as any), extensions: { ...extensions, [PAYMENT_IDENTIFIER]: { ...extension, info } } };
}

/** What the ledger records of an identifier: its SHA-256, never the identifier. */
const identifierRecord = (id: string) => `sha256:${createHash('sha256').update(id, 'utf8').digest('hex')}`;

/** How long a buyer is asked to wait before it asks again for a sale a request is still working on, in seconds. */
const IN_FLIGHT_RETRY_SECONDS = 5;
/** How far before its `received` line the confirmer looks for a sale's transfer, in chain seconds: clocks differ. */
const SEARCH_MARGIN_SECONDS = 600;
/**
 * How long the `included` read waits before asking again for a receipt the
 * chain does not have yet, in milliseconds: a tenth of the receipt's time
 * limit when that is shorter. Base makes a block every 2 seconds.
 */
const RECEIPT_RETRY_MS = 500;

/** What the confirmer reads, at the finalised block. `transferTo` is what bears out a refund. */
export type FinalisedReader = Pick<ChainReader, 'transferIn' | 'transferTo' | 'authorizationUsed' | 'findAuthorizationUse' | 'latestBlockTime'>;

export interface StartOptions {
  /** Where the API's credential, Coinbase's credential and any wallet key would be. Read once, at start. */
  env: Env;
  /**
   * The seller's sales ledger: `sales.ledger.jsonl`. `sell start` puts it
   * beside the configuration on a test network, and in the `funds` folder
   * where funds are real. One writer: a second proxy on it does not start.
   */
  ledger: string;
  /**
   * The folder of kept answers (docs/redelivery.md section 2). Default: beside
   * the sales ledger and named for it (`answersFolderFor`).
   */
  answers?: string;
  /**
   * The folder of refund files (docs/refunds.md section 3), which `sell
   * refund` writes and the proxy only reads. Default: beside the sales ledger
   * and named for it (`refundsFolderFor`).
   */
  refunds?: string;
  /**
   * For tests: the address of the facilitator to call instead of the named
   * one's. Everything else about the named facilitator still holds,
   * Coinbase's credential included. `sell start` never sets it.
   */
  facilitatorUrl?: string;
  /** Reads a transaction's receipt for the `included` delivery. Default: the network's public endpoint, at the latest block. */
  chain?: Pick<ChainReader, 'transferIn'>;
  /** What the confirmer reads. Default: the network's public endpoint, at the finalised block, on every network. */
  finalised?: FinalisedReader;
  /** How often the confirmer runs, in milliseconds; it also runs once at start. 0: only when `confirm()` is called, not even at start. Default `CONFIRM_EVERY_MS`. */
  confirmEveryMs?: number;
  /** Where the proxy's lines go. Default: standard error. */
  log?: (line: string) => void;
  /** The time, in seconds. Default: this machine's clock. */
  now?: () => number;
  /** For tests: shorter limits for settling, for the receipt read, for a request to arrive and for the sale webhook, in milliseconds. */
  limits?: { settleMs?: number; receiptMs?: number; requestMs?: number; webhookMs?: number };
  /**
   * For a configuration with `mpp`, and required by one: where the MPP side
   * keeps what is its own (docs/seller.md section 11).
   *
   *   ledger  the sales ledger of the Tempo network. Another file than
   *           `ledger`: a sales ledger belongs to one network (S5)
   *   secret  the file of the secret that binds challenges. The proxy makes
   *           it at its first start and never prints it
   *   reader  for tests: what reads Tempo and sends to it. Default: the
   *           network's public endpoint
   *   limits  for tests: shorter limits for the send and the receipt read,
   *           in milliseconds
   */
  mpp?: { ledger: string; secret: string; reader?: TempoReader; limits?: { sendMs?: number; receiptMs?: number } };
}

export interface RunningSeller {
  /** `http://<host>:<port>`, with no trailing slash. */
  url: string;
  server: Server;
  /** Whether the facilitator has answered and priced routes are open. */
  ready(): boolean;
  /** Whether the Tempo endpoint has answered for the configured chain, so that MPP payments are taken. False without `mpp`. */
  mppReady(): boolean;
  /** Why priced routes are stopped, if they are: a sale ended unconfirmed, or the ledger could not be written. Until a person starts the proxy again. */
  stopped(): string | undefined;
  /** Run the confirmer once, now, and wait for it. Runs after any pass already under way. */
  confirm(): Promise<void>;
  close(): Promise<void>;
}

/** The proxy must not start. The message is safe to print. */
export class SellerStartRefused extends Error {}

/** Answers to a buyer that are the proxy's own. */
const PAYMENT_UNAVAILABLE = 'payment unavailable: the facilitator is not answering. Nothing was charged and the API was not called';
const PAYMENTS_STOPPED = 'payment unavailable: this seller has stopped taking payments until a person looks at it. Nothing was charged and the API was not called';

/** Paths that could reach somewhere else once the API normalises them. Refused before any route is matched. */
function unsafePath(path: string): boolean {
  if (!path.startsWith('/') || path.includes('\\') || path.includes('//')) return true;
  if (/%(2e|2f|5c|00)/i.test(path)) return true;
  // A dot segment, also with a path parameter behind it ("..;x"), which some servers read as "..".
  return path.split('/').some((segment) => /^\.{1,2}(;|$)/.test(segment));
}

/**
 * The official server warns, for every route that declares `bazaar`, that a
 * wildcard pattern gets made-up parameter names. The proxy matches every
 * path itself and hands the package one route that takes any path, so the
 * warning is about a pattern no seller wrote, and nothing it describes is
 * sent. While `work` runs that one line is dropped; every other line the
 * packages print goes through as before.
 */
const WILDCARD_WARNING = 'Wildcard (*) patterns with bazaar discovery extensions';
let quietDepth = 0;
let warnBefore: typeof console.warn | undefined;
function withoutWildcardWarning<T>(work: () => T): T {
  if (quietDepth++ === 0) {
    const warn = console.warn;
    warnBefore = warn;
    console.warn = (...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].includes(WILDCARD_WARNING)) return;
      warn(...args);
    };
  }
  const restore = () => {
    if (--quietDepth === 0 && warnBefore) {
      console.warn = warnBefore;
      warnBefore = undefined;
    }
  };
  let result: T;
  try {
    result = work();
  } catch (error) {
    restore();
    throw error;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}

/** The nonce in a sale's key: network, token, payer, nonce (`saleKey` in the x402 package). */
const nonceOf = (sale: Sale) => sale.request.key.split('|')[3] as Hex;

/** Start the proxy for a checked configuration. Refuses with `SellerStartRefused`. */
export async function startSeller(config: SellerConfig, options: StartOptions): Promise<RunningSeller> {
  const { env } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const settleMs = options.limits?.settleMs ?? SETTLE_SECONDS * 1000;
  const receiptMs = options.limits?.receiptMs ?? RECEIPT_SECONDS * 1000;
  const requestMs = options.limits?.requestMs ?? REQUEST_SECONDS * 1000;

  // No key, anywhere in reach. The value is never read, quoted or checked for shape.
  for (const name of WALLET_VARIABLES) {
    if (env[name] !== undefined) {
      throw new SellerStartRefused(`${name} is set where the proxy starts. The proxy holds the receiving address only and never a key; it does not start beside one. Remove ${name} from its environment`);
    }
  }

  // The API's own credential: read once, here, and held only in this closure.
  const apiHeaders: Record<string, string> = {};
  for (const [header, variable] of Object.entries(config.upstream.headersFromEnv)) {
    const value = env[variable];
    if (value === undefined || value === '') throw new SellerStartRefused(`upstream.headersFromEnv names ${variable}, and it is not set where the proxy starts`);
    apiHeaders[header] = value;
  }

  // Who is told of a confirmed sale. Its URL is read once, here, and is never quoted.
  let webhook: SaleWebhook | undefined;
  if (config.saleWebhookFromEnv !== undefined) {
    const value = env[config.saleWebhookFromEnv] ?? '';
    const problem = saleWebhookProblem(value);
    if (problem !== undefined) throw new SellerStartRefused(`saleWebhookFromEnv names ${config.saleWebhookFromEnv}, and its value cannot be used: ${problem}`);
    webhook = saleWebhook({ url: value, log, timeoutMs: options.limits?.webhookMs });
    log(`anchor seller: a message goes to the webhook at ${webhook.host} for each sale the chain confirms`);
  }

  // How each priced route is called, from its own configuration (bazaar.ts). A
  // schema file that cannot be used stops the start here, before anything is
  // asked or opened; a schema that is left out is said once, and the route
  // still takes payments.
  const declarations = new Map<SellerRoute, RouteDeclaration>();
  for (const [index, route] of config.routes.entries()) {
    if (route.free) continue;
    try {
      const declaration = declarationFor(route, readRouteSchemas(config.file, route, `routes[${index}]`));
      declarations.set(route, declaration);
      for (const problem of declaration.problems) log(`anchor seller: ${route.method} ${route.path}: ${problem}`);
    } catch (error) {
      if (error instanceof SchemaRefused) throw new SellerStartRefused(error.message);
      throw error;
    }
  }

  const facilitatorUrl = options.facilitatorUrl ?? config.facilitator.url;
  let createAuthHeaders: Awaited<ReturnType<typeof coinbaseAuthHeaders>> | undefined;
  if (config.facilitator.use === 'coinbase') {
    // The key is set, it signs, and Coinbase accepts it: all three before any request is taken.
    try {
      createAuthHeaders = await coinbaseAuthHeaders(facilitatorUrl, env);
      await checkCoinbaseKey(facilitatorUrl, createAuthHeaders, config.network);
    } catch (error) {
      if (error instanceof CoinbaseCredentialError) throw new SellerStartRefused(error.message);
      throw new SellerStartRefused(`the CDP API key could not be checked (${errorName(error)})`);
    }
    log(`anchor seller: Coinbase's facilitator accepted the CDP API key`);
  }
  const facilitator = new HTTPFacilitatorClient({ url: facilitatorUrl, timeoutMs: settleMs, ...(createAuthHeaders ? { createAuthHeaders } : {}) });
  const resourceServer = new x402ResourceServer(facilitator).register(config.network.id as `${string}:${string}`, new ExactEvmScheme());

  let chain = options.chain;
  let finalised = options.finalised;
  if (!chain || !finalised) {
    const { rpcChainReader } = await import('@withanchor/x402');
    const reader = (blockTag: 'latest' | 'finalized') => rpcChainReader(config.network.rpcUrl, { chainId: config.network.chainId, chainName: config.network.name, logRange: config.network.logRange, blockTag });
    // At the latest block: this read decides delivery, and a finalised block trails by minutes on Base.
    chain ??= reader('latest');
    // At the finalised block, on every network: what the money did is decided only there (S4).
    finalised ??= reader('finalized');
  }
  const transferIn = chain.transferIn?.bind(chain);
  if (config.delivery === 'included' && !transferIn) throw new SellerStartRefused('delivery "included" needs a chain reader that reads a transaction\'s receipt');
  const final = finalised;
  if (!final.transferIn) throw new SellerStartRefused('the confirmer needs a chain reader that reads a transaction\'s receipt at the finalised block');

  // The sales ledger: one writer, one network, one receiving address, for ever (S5).
  let ledger: SaleLedger;
  try {
    ledger = new SaleLedger(options.ledger, { network: { id: config.network.id, realFunds: config.network.realFunds }, payTo: config.payTo });
  } catch (error) {
    throw new SellerStartRefused(`the sales ledger did not open: ${(error as Error).message}`);
  }

  // The kept answers (docs/redelivery.md section 2): a folder beside the ledger, one file for each sale.
  const keepHours = config.redelivery.keepHours;
  const keeping = keepHours > 0;
  const answersFolder = options.answers ?? answersFolderFor(options.ledger);
  let answers: AnswerStore | undefined;
  // Turned off, a folder that is there is still opened, once, so that what was kept before is removed.
  if (keeping || existsSync(answersFolder)) {
    try {
      answers = new AnswerStore(answersFolder, config.redelivery.maxTotalBytes);
    } catch (error) {
      ledger.close();
      throw new SellerStartRefused(`the folder of kept answers, ${answersFolder}, could not be opened (${errorName(error)}). Set "redelivery": { "keepHours": 0 } to keep none`);
    }
  }
  /** What the ledger records of an identifier -> the sale it belongs to. The first sale under an identifier is the sale. */
  const byIdentifier = new Map<string, string>();
  for (const sale of ledger.sales()) {
    const recorded = sale.request.paymentIdentifier;
    if (recorded !== undefined && !byIdentifier.has(recorded)) byIdentifier.set(recorded, sale.id);
  }
  /** Whether a 402 may promise to keep an answer: keeping is on, and one more answer of the largest size is sure to fit. */
  const promising = () => keeping && answers !== undefined && answers.hasRoomFor(config.upstream.maxResponseBytes);
  const receivedAt = (sale: Sale) => Math.floor(Date.parse(sale.history[0]!.at) / 1000);
  /** How long a buyer is asked to wait for a sale only the confirmer can decide: one pass of it. */
  const confirmerSeconds = Math.max(IN_FLIGHT_RETRY_SECONDS, Math.ceil((options.confirmEveryMs || CONFIRM_EVERY_MS) / 1000));
  const noMoneyMoved = (sale: Sale) => sale.state === 'refused' || sale.state === 'cancelled' || sale.state === 'failed' || sale.state === 'unconfirmed';
  /**
   * Remove the kept answers that are no longer owed to anyone (the table in
   * docs/redelivery.md section 2): the keep time is over, the sale was
   * refunded, or it ended without settling and its authorisation can no
   * longer be used. Run at start and after each pass of the confirmer.
   */
  const sweepAnswers = () => {
    if (!answers) return;
    for (const saleId of answers.saleIds()) {
      const sale = ledger.sale(saleId);
      const remove =
        !keeping ||
        !sale ||
        now() > receivedAt(sale) + keepHours * 3600 ||
        sale.facts.includes('refunded') ||
        (noMoneyMoved(sale) && now() > sale.request.validBefore + SEARCH_MARGIN_SECONDS);
      if (remove) answers.remove(saleId);
    }
  };
  sweepAnswers();
  if (keeping) {
    log(
      `anchor seller: paid answers are kept for ${keepHours} hour${keepHours === 1 ? '' : 's'} in ${answersFolder}, up to ${config.redelivery.maxTotalBytes} bytes together, not encrypted, ` +
        `for buyers that send a payment identifier: a buyer that lost its answer is sent it again, free, at most ${MAX_REDELIVERIES} times. ` +
        (config.redelivery.stated ? '' : 'Your configuration does not mention this, so it is on by default. ') +
        'To keep none, set "redelivery": { "keepHours": 0 }',
    );
  } else {
    log('anchor seller: paid answers are not kept ("redelivery": { "keepHours": 0 }): a buyer that loses an answer cannot be sent it again');
  }

  /** Why priced routes are stopped. Set once; only a new start clears it. */
  let stoppedBecause: string | undefined;
  const stop = (why: string) => {
    if (stoppedBecause !== undefined) return;
    stoppedBecause = why;
    log(`anchor seller: STOPPED taking payments. ${why} Priced routes answer 503 and free routes go on. Look at the sale, then start the proxy again`);
  };
  /** Sales a request is working on in this process. The confirmer leaves them alone, and check 7 refuses their key. */
  const inFlight = new Set<string>();
  /** Transactions counted for a sale, by a `seen` read or a confirmation, so one transaction never pays for two. */
  const counted = new Map<string, string>();
  for (const sale of ledger.sales()) {
    for (const event of sale.history) {
      if ((event.kind === 'seen' || (event.kind === undefined && event.to === 'confirmed')) && event.transaction) counted.set(event.transaction.toLowerCase(), sale.id);
    }
  }
  /** Sales the closing check could not settle in this run, so it does not ask again. */
  const leftOpen = new Set<string>();

  /** Every write goes through here: a ledger that cannot be written stops the taking of payments. */
  const write = <T>(act: () => T): T => {
    try {
      return act();
    } catch (error) {
      stop(`The sales ledger could not be written (${errorName(error)}).`);
      throw error;
    }
  };

  // What a restart finds (docs/seller.md section 4, "After a crash").
  let cancelled = 0;
  for (const sale of ledger.sales()) {
    if (sale.state === 'received' || sale.state === 'verified') {
      write(() => ledger.move(sale.id, 'cancelled', 'proxy', { note: 'the proxy stopped before settling; settle was never asked' }));
      cancelled += 1;
    } else if (sale.state === 'confirmed' && !sale.delivered && !sale.facts.includes('delivery_failed')) {
      write(() => ledger.record(sale.id, 'delivery_failed', 'proxy', { note: 'found confirmed with nothing delivered when the proxy started' }));
      log(`anchor seller: ${sale.id} was paid and nothing was delivered: listed for redelivery or refund`);
    }
  }
  if (cancelled > 0) log(`anchor seller: ${cancelled} sale${cancelled === 1 ? '' : 's'} the proxy stopped before settling ${cancelled === 1 ? 'was' : 'were'} cancelled; settle was never asked`);
  const unconfirmedBefore = ledger.sales().filter((sale) => sale.state === 'unconfirmed');
  for (const sale of unconfirmedBefore) log(`anchor seller: ${sale.id} ended unconfirmed: ${sale.request.facilitator} claimed a settlement${sale.transaction ? ` in ${sale.transaction}` : ''} that the chain does not show. It is not counted in earnings`);

  const refundText = `Refunds: ${config.refunds.terms} Ask within ${config.refunds.windowDays} days: ${config.refunds.contact}`;
  /** What the package is told about each priced route: one route, matching any path, because the proxy has already matched it. */
  const routeConfig = (route: SellerRoute, promise: boolean): RouteConfig => ({
    accepts: {
      scheme: 'exact',
      network: config.network.id as `${string}:${string}`,
      payTo: config.payTo,
      price: { amount: route.amount!, asset: config.network.token.address, extra: { name: config.network.token.eip712Name, version: config.network.token.eip712Version } },
      maxTimeoutSeconds: BUYER_VALIDITY_SECONDS,
      ...(route.flow === 'upfront' ? { extra: { paymentFlow: 'upfront' } } : {}),
    },
    description: route.description ? `${route.description} ${refundText}` : refundText,
    ...(route.mimeType ? { mimeType: route.mimeType } : {}),
    // An x402 version 2 extension keeps its data under `info`, described by `schema`. The official
    // client copies it into the payment, and PayAI refuses a payment whose extension has no `info`.
    extensions: {
      anchor: {
        info: { refunds: config.refunds, delivery: config.delivery, flow: route.flow, ...(promise ? { redelivery: { keptHours: keepHours, limit: MAX_REDELIVERIES } } : {}) },
        schema: ANCHOR_EXTENSION_SCHEMA,
      },
      // Declared only while an answer can be promised to be kept: a buyer sends an identifier to a seller that declares this, and to no other.
      ...(promise ? { [PAYMENT_IDENTIFIER]: PAYMENT_IDENTIFIER_DECLARATION } : {}),
      // How the route is called: its method, and its input and answer where the configuration gives them.
      [BAZAAR]: declarations.get(route)!.extension,
    },
  });
  const priced = config.routes.filter((route) => !route.free);
  /**
   * What the body of a 402 answer says, for a caller with no x402 client:
   * what the route costs and how it is paid for, in plain words. Nothing in
   * it is needed to pay, and nothing in it is the terms: those are in the
   * PAYMENT-REQUIRED header only, where a client reads them.
   */
  const networkSaid = `${config.network.name} (${config.network.id})${config.network.realFunds ? '' : ', a test network'}`;
  const anchorSaid = (route: SellerRoute): string =>
    route.method === 'GET'
      ? " With Anchor's command line, once it is set up (https://withanchor.dev): npx @withanchor/cli fetch <this URL>"
      : route.method === 'POST'
        ? " With Anchor's command line, once it is set up (https://withanchor.dev): npx @withanchor/cli fetch <this URL> --data '<the body>'"
        : '';
  const said = new Map(
    priced.map((route) => [
      route,
      {
        price: `${route.price} ${config.token}`,
        network: networkSaid,
        payTo: config.payTo,
        request: `${route.method} ${route.path}`,
        ...(route.description ? { description: route.description } : {}),
        refunds: refundText,
        howToPay:
          `This route is paid for with x402, version 2: one signed ${config.token} authorisation, and nothing by hand. The exact terms are in the PAYMENT-REQUIRED header sent with this, as base64 JSON. An x402 client reads them, signs, and sends the same request again with a PAYMENT-SIGNATURE header.${anchorSaid(route)}` +
          (config.mpp
            ? ` It can also be paid for over MPP, in ${config.mpp.network.token.label} on ${config.mpp.network.name}: when that is on offer, its terms are the Payment challenge in the WWW-Authenticate header, and an MPP client answers it with one signed Tempo transaction in an Authorization header.`
            : ''),
        ...(config.mpp
          ? { mpp: { price: `${route.price} ${config.mpp.network.token.label}`, network: `${config.mpp.network.name} (${config.mpp.network.id})${config.mpp.network.realFunds ? '' : ', a test network'}`, payTo: config.mpp.payTo } }
          : {}),
      },
    ]),
  );
  /** Each priced route twice: promising to keep the answer, and not. A request is answered by the one that is true when it arrives. */
  const httpServers = withoutWildcardWarning(() => new Map(priced.map((route) => [route, { promising: new x402HTTPResourceServer(resourceServer, routeConfig(route, true)), plain: new x402HTTPResourceServer(resourceServer, routeConfig(route, false)) }])));

  // The facilitator's list of what it supports is needed to build any 402.
  // Asked at start; while it does not answer, priced routes answer 503 and
  // it is asked again, at most every few seconds.
  let ready = false;
  let lastTry = 0;
  let trying: Promise<boolean> | undefined;
  const initialise = (): Promise<boolean> => {
    if (ready) return Promise.resolve(true);
    if (trying) return trying;
    if (Date.now() - lastTry < 2000 && lastTry !== 0) return Promise.resolve(false);
    lastTry = Date.now();
    trying = (async () => {
      try {
        for (const servers of httpServers.values()) {
          await withoutWildcardWarning(() => servers.promising.initialize());
          await withoutWildcardWarning(() => servers.plain.initialize());
        }
        ready = true;
        log(`anchor seller: the facilitator (${config.facilitator.use}) answered; priced routes are open`);
      } catch (error) {
        log(`anchor seller: the facilitator (${config.facilitator.use}) did not answer (${errorName(error)}); priced routes answer 503 until it does`);
      }
      trying = undefined;
      return ready;
    })();
    return trying;
  };

  const token = config.network.token.address;

  /**
   * The `included` read: `transaction`'s receipt at the latest block, asked
   * again while the chain has none, for at most `receiptMs` in all. A
   * facilitator can answer /settle with the hash a moment before the
   * transaction is in a block (on Base on 16 December 2026, by half a
   * second), so one read is not enough. A receipt that does not show the
   * transfer is an answer, and the first one is final. Throws when the chain
   * could not be read, or when its first answer did not come in time.
   */
  const receiptIn = async (from: Hex, value: string, nonce: Hex, transaction: Hex): Promise<TransferFound | 'no_receipt' | undefined> => {
    const until = Date.now() + receiptMs;
    const pause = Math.min(RECEIPT_RETRY_MS, receiptMs / 10);
    let answer: TransferFound | 'no_receipt' | undefined;
    do {
      if (answer === 'no_receipt') await sleep(Math.max(0, Math.min(pause, until - Date.now())));
      try {
        answer = await withTimeout(transferIn!(token, from, config.payTo, value, nonce, transaction), Math.max(0, until - Date.now()));
      } catch (error) {
        // Cut short by the limit after the chain had said it has no receipt: that is still its answer.
        if (error instanceof TimedOut && answer === 'no_receipt') return answer;
        throw error;
      }
    } while (answer === 'no_receipt' && !closed && Date.now() < until);
    return answer;
  };

  /**
   * The `included` read, made when the buyer asks again, for a sale left
   * `claimed` with the transaction the facilitator named and no `seen` line:
   * what a proxy stopped between the two leaves. It is the first time's read
   * (S1), made later: the same payer, amount, nonce and transaction, at the
   * latest block, and never of a transaction counted for another sale. The
   * sale is in flight meanwhile, so many re-asks at once make one read, and
   * the confirmer leaves it alone. Nothing is asked of a facilitator and
   * nothing is sent to the chain. Returns undefined when the sale is to be
   * looked at again (`seen` is written, or the confirmer decided it first),
   * or the seconds a buyer is asked to wait.
   */
  const readAgain = async (sale: Sale): Promise<number | undefined> => {
    const transaction = sale.transaction as Hex;
    const other = counted.get(transaction.toLowerCase());
    if (other !== undefined && other !== sale.id) return confirmerSeconds;
    let found: TransferFound | 'no_receipt' | undefined;
    inFlight.add(sale.id);
    try {
      found = await receiptIn(sale.request.payer as Hex, sale.request.authorised, nonceOf(sale), transaction);
    } catch {
      found = 'no_receipt'; // the chain could not be read: it is asked again when the buyer next asks
    } finally {
      inFlight.delete(sale.id);
    }
    // No receipt yet: it may be there in a moment. A receipt without the transfer: only the confirmer can decide.
    if (found === 'no_receipt' || closed) return IN_FLIGHT_RETRY_SECONDS;
    if (!found) return confirmerSeconds;
    // Unless the confirmer, already at work on it when the read began, has decided it meanwhile.
    if (sale.state === 'claimed' && !sale.facts.includes('seen')) {
      write(() => ledger.record(sale.id, 'seen', 'chain', { transaction, block: found.block, finalised: false }));
      counted.set(transaction.toLowerCase(), sale.id);
    }
    return undefined;
  };

  /**
   * One pass of the confirmer over the ledger (S4). Every decision is from a
   * read at the finalised block; a sale the chain cannot decide yet, or that
   * cannot be read, stays where it is.
   */
  const confirmOnce = async (): Promise<void> => {
    if (closed) return;
    const open = (sale: Sale) => sale.state === 'settling' || sale.state === 'claimed' || sale.state === 'unknown';
    const closable = (sale: Sale) =>
      (sale.state === 'refused' || sale.state === 'cancelled') && !leftOpen.has(sale.id) && !sale.facts.includes('late_payment') && !sale.facts.includes('expired_unused');
    const todo = ledger.sales().filter((sale) => !inFlight.has(sale.id) && (open(sale) || closable(sale)));
    // Nothing to decide: the chain is not asked.
    if (todo.length === 0) return;
    let chainTime: number;
    try {
      chainTime = await final.latestBlockTime();
    } catch (error) {
      log(`anchor seller: the confirmer could not read the chain at the finalised block (${errorName(error)}); it tries again`);
      return;
    }
    for (const sale of todo) {
      if (closed) return;
      if (inFlight.has(sale.id)) continue;
      try {
        if (open(sale)) await decide(sale, chainTime);
        else await closeOut(sale, chainTime);
      } catch (error) {
        if (closed) return;
        log(`anchor seller: the confirmer could not decide ${sale.id} (${errorName(error)}); it tries again`);
      }
    }
  };

  /**
   * Where, at the finalised block, this sale's authorisation paid the seller
   * exactly its amount. A transaction with no receipt at the finalised block
   * yet has not paid there, and the confirmer looks again on a later pass.
   */
  const paidIn = async (sale: Sale, transaction: Hex): Promise<TransferFound | undefined> => {
    const found = await final.transferIn!(token, sale.request.payer as Hex, config.payTo, sale.request.authorised, nonceOf(sale), transaction);
    return found === 'no_receipt' ? undefined : found;
  };

  /** The transaction that used this sale's authorisation, at the finalised block, if the chain shows one. */
  const usedIn = async (sale: Sale): Promise<{ used: boolean; transaction?: Hex }> => {
    const used = await final.authorizationUsed(token, sale.request.payer as Hex, nonceOf(sale));
    if (!used) return { used };
    const received = Math.floor(Date.parse(sale.history[0]!.at) / 1000) - SEARCH_MARGIN_SECONDS;
    const transaction = await final.findAuthorizationUse(token, sale.request.payer as Hex, nonceOf(sale), received, sale.request.validBefore);
    return { used, ...(transaction ? { transaction } : {}) };
  };

  const decide = async (sale: Sale, chainTime: number): Promise<void> => {
    const claim = sale.state === 'claimed';
    // The transaction the facilitator named first; then whatever the chain says used the authorisation.
    let transaction = sale.transaction as Hex | undefined;
    let found = transaction ? await paidIn(sale, transaction) : undefined;
    let spentElsewhere = false;
    if (!found) {
      const use = await usedIn(sale);
      if (use.used) {
        if (!use.transaction) return log(`anchor seller: ${sale.id}: its authorisation is used and the chain search did not find where; it tries again`);
        found = await paidIn(sale, use.transaction);
        if (found) transaction = use.transaction;
        else spentElsewhere = true;
      } else if (chainTime <= sale.request.validBefore) {
        return; // it can still be used: not decided yet
      }
    }
    if (found && transaction) {
      const other = counted.get(transaction.toLowerCase());
      if (other === undefined || other === sale.id) {
        write(() => ledger.move(sale.id, 'confirmed', 'chain', { transaction, logIndex: found!.logIndex, block: found!.block, finalised: true, settled: sale.request.authorised }));
        counted.set(transaction.toLowerCase(), sale.id);
        log(`anchor seller: ${sale.id} confirmed at the finalised block, in ${transaction}`);
        if (!sale.delivered && !sale.facts.includes('delivery_failed')) {
          write(() => ledger.record(sale.id, 'delivery_failed', 'proxy', { note: 'paid, and nothing was delivered' }));
          log(`anchor seller: ${sale.id} was paid and nothing was delivered: listed for redelivery or refund`);
        }
        // Last: whatever the sale's lines are, they are on disk by now.
        webhook?.sold(sale, config.network);
        return;
      }
      if (!claim) return log(`anchor seller: ${sale.id}: the chain shows it paid in ${transaction}, which is counted for ${other}; it is left for a person`);
      unconfirmed(sale, `the transaction ${transaction} is counted for another sale, ${other}`);
      return;
    }
    // No transfer to the seller can happen now: the authorisation expired unused, or paid someone else.
    const why = spentElsewhere ? 'its authorisation was used without paying this seller' : 'its authorisation expired unused';
    if (claim) unconfirmed(sale, why);
    else {
      write(() => ledger.move(sale.id, 'failed', 'chain', { finalised: true, note: why }));
      log(`anchor seller: ${sale.id} failed at the finalised block: ${why}. Nothing moved to this seller`);
    }
  };

  const unconfirmed = (sale: Sale, why: string) => {
    write(() => ledger.move(sale.id, 'unconfirmed', 'chain', { finalised: true, ...(sale.transaction ? { transaction: sale.transaction } : {}), note: why }));
    const claimed = `${sale.request.facilitator} claimed it settled${sale.transaction ? ` in ${sale.transaction}` : ''}, and at the finalised block ${why}`;
    log(`anchor seller: ${sale.id} ended UNCONFIRMED (settlement_unconfirmed): ${claimed}. ${sale.delivered ? 'Its answer was sent.' : 'Nothing was delivered.'} It is not counted in earnings`);
    stop(`Sale ${sale.id} ended unconfirmed: ${claimed}.`);
  };

  /** The closing check of a refused or cancelled sale, once its authorisation has expired at the finalised block. */
  const closeOut = async (sale: Sale, chainTime: number): Promise<void> => {
    if (chainTime <= sale.request.validBefore) return;
    const use = await usedIn(sale);
    if (!use.used) {
      write(() => ledger.record(sale.id, 'expired_unused', 'chain', { finalised: true }));
      return;
    }
    const found = use.transaction ? await paidIn(sale, use.transaction) : undefined;
    if (found && use.transaction) {
      write(() => ledger.record(sale.id, 'late_payment', 'chain', { finalised: true, transaction: use.transaction, block: found.block, amount: sale.request.authorised }));
      log(`anchor seller: ${sale.id} was ${sale.state}, and its authorisation paid this seller anyway, in ${use.transaction}: nothing was delivered, listed for refund`);
      return;
    }
    leftOpen.add(sale.id);
    log(`anchor seller: ${sale.id} was ${sale.state}; its authorisation was used${use.transaction ? ` in ${use.transaction}` : ''} without paying this seller`);
  };

  /**
   * The refunds a person started (docs/refunds.md section 3). `sell refund`
   * leaves a file for each, and writes nothing in the ledger: this proxy is
   * its one writer. A file is a claim. For each one the chain is read at the
   * finalised block, and `refund_sent` and `refunded` are written only for a
   * transfer of exactly what the sale received, in its token, to the address
   * that paid, made after the sale, in a transaction the ledger names for
   * nothing else, and, for a refund made through the signer, from the wallet
   * the file names. A file the chain does not bear out writes nothing, and
   * neither does one the chain cannot be asked about yet.
   */
  const refundsFolder = options.refunds ?? refundsFolderFor(options.ledger);
  /** What was last said of each refund file, so that a file that stays wrong is reported once and not on every pass. */
  const saidOfRefund = new Map<string, string>();
  const settleRefund = async (saleId: string): Promise<void> => {
    const sale = ledger.sale(saleId);
    if (sale?.facts.includes('refunded')) return;
    const file = readRefundFile(refundsFolder, saleId);
    if (file === undefined) return;
    const say = (line: string) => {
      const key = `${JSON.stringify(file)}|${line}`;
      if (saidOfRefund.get(saleId) === key) return;
      saidOfRefund.set(saleId, key);
      log(line);
    };
    const no = (why: string) => say(`anchor seller: ${saleId}: its refund file cannot be used: ${why}. Nothing is written for it`);
    if ('problem' in file) return no(file.problem);
    if (!sale) return no('the sales ledger holds no such sale');
    const received = saleReceived(sale);
    if ('refused' in received) {
      if (received.later) return say(`anchor seller: ${saleId}: a refund was started, and the sale is still being confirmed. The refund is looked at once it is`);
      return no(`the sale cannot be refunded: ${received.refused}`);
    }
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    if (file.network !== config.network.id) return no(`it is for another network, ${file.network}, and this ledger is of ${config.network.id}`);
    if (!same(file.asset, token)) return no(`it is for another token, ${file.asset}, and the sale was paid in ${token}`);
    if (!same(file.buyer, received.buyer)) return no(`it names another buyer, ${file.buyer}, than the address that paid, ${received.buyer}`);
    if (file.amount !== received.amount) return no(`it says ${file.amount} and the sale received ${received.amount}: a refund is all of it`);
    // A pass that was cut short between the two lines: the transaction is the one the ledger already names.
    const sent = sale.history.find((event) => event.kind === 'refund_sent');
    const transaction = sent?.transaction ?? file.transaction;
    // Started, and no transfer is named yet: there is nothing to look for.
    if (transaction === undefined) return;
    const used = refundTransactionProblem(sale, ledger.sales(), transaction);
    if (used !== undefined) return no(`${transaction}: ${used}`);
    if (!final.transferTo) return no('this proxy\'s chain reader cannot read a transfer at the finalised block');
    const found = await final.transferTo(token, received.buyer as Hex, received.amount, transaction as Hex);
    // No receipt at the finalised block yet: not an answer. It is asked again on the next pass.
    if (found === 'no_receipt') return;
    if (found === undefined) return no(`at the finalised block, ${transaction} does not show ${received.amount} of ${token} reaching ${received.buyer}`);
    const wrong = refundTransferProblem(received, file, found);
    if (wrong !== undefined) return no(`${transaction}: ${wrong}`);
    if (closed) return;
    if (!sent) write(() => ledger.record(saleId, 'refund_sent', 'proxy', { transaction, amount: received.amount }));
    write(() => ledger.record(saleId, 'refunded', 'chain', { finalised: true, transaction, block: found.block, amount: received.amount }));
    log(`anchor seller: ${saleId} refunded: ${received.amount} to ${received.buyer} in ${transaction}, from ${found.from}, at the finalised block`);
  };
  const settleRefunds = async (): Promise<void> => {
    if (closed) return;
    let started: string[];
    try {
      started = refundFileSales(refundsFolder);
    } catch (error) {
      return log(`anchor seller: the folder of refund files, ${refundsFolder}, could not be read (${errorName(error)}); it tries again`);
    }
    for (const saleId of started) {
      if (closed) return;
      try {
        await settleRefund(saleId);
      } catch (error) {
        if (closed) return;
        log(`anchor seller: the refund of ${saleId} could not be checked (${errorName(error)}); it tries again`);
      }
    }
  };

  let closed = false;
  let pass: Promise<void> = Promise.resolve();
  /** One pass: the confirmer, the refunds a person started, then the kept answers that what was decided, or the time, has made removable. */
  const onePass = async (): Promise<void> => {
    try {
      await confirmOnce();
      await mppSide?.confirmOnce();
      await settleRefunds();
    } finally {
      if (!closed) sweepAnswers();
    }
  };
  const confirm = (): Promise<void> => (pass = pass.then(onePass, onePass));

  // The limits, in memory, for this process. A restart starts them afresh.
  const { limits } = config;
  const perSource = limits.perSource === false ? undefined : new RateLimit(limits.perSource);
  const perBuyer = limits.perBuyer === false ? undefined : new RateLimit(limits.perBuyer);
  const blocked = new Set(limits.blockedBuyers);

  // The MPP side: its own secret, its own ledger, and what a restart finds in that ledger.
  let mppSide: MppSide | undefined;
  if (config.mpp) {
    try {
      if (!options.mpp) throw new MppStartRefused('the configuration has "mpp", and the proxy was not told where the sales ledger for it and the secret that binds its challenges are kept');
      mppSide = startMppSide({
        config: config as SellerConfig & { mpp: NonNullable<SellerConfig['mpp']> },
        ledger: options.mpp.ledger,
        secret: options.mpp.secret,
        reader: options.mpp.reader ?? tempoRpcReader(config.mpp.network.rpcUrl),
        log,
        now,
        stop,
        sold: (sale) => webhook?.sold(sale, config.mpp!.network),
        closed: () => closed,
        perBuyer,
        blocked,
        ...(options.mpp.limits?.sendMs === undefined ? {} : { sendMs: options.mpp.limits.sendMs }),
        ...(options.mpp.limits?.receiptMs === undefined ? {} : { receiptMs: options.mpp.limits.receiptMs }),
      });
    } catch (error) {
      ledger.close();
      if (error instanceof MppStartRefused) throw new SellerStartRefused(error.message);
      throw error;
    }
  }

  const server = createServer({
    // A request, and its headers, must arrive within these, or the connection is closed (408).
    requestTimeout: requestMs,
    headersTimeout: Math.min(HEADERS_SECONDS * 1000, requestMs),
    connectionsCheckingInterval: Math.min(1000, Math.max(50, Math.floor(requestMs / 4))),
  }, (req, res) => {
    handle(req, res).catch((error) => {
      log(`anchor seller: ${req.method} ${pathOf(req)} failed inside the proxy (${errorName(error)})`);
      if (!res.headersSent) json(res, 500, { error: 'the proxy failed; nothing was charged' });
      else res.destroy();
    });
  });

  const pathOf = (req: IncomingMessage) => (req.url ?? '/').split('?')[0]!;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const target = req.url ?? '/';
    const path = target.split('?')[0]!;
    // The limit per source, before anything else: nothing is read, matched, asked or written.
    if (perSource) {
      const forwarded = req.headers['x-forwarded-for'];
      const source = sourceOf(req.socket.remoteAddress ?? '', Array.isArray(forwarded) ? forwarded.join(', ') : forwarded, limits.forwardedFrom);
      const taken = perSource.take(source);
      if (!taken.ok) {
        if (taken.firstRefusal) log(`anchor seller: ${method} ${path} 429 (rate limit per source); more from this source are not logged until it is let through again`);
        return json(res, 429, { error: `too many requests from this source: ${perSource.rule.requests} in ${perSource.rule.seconds} seconds. Nothing was charged, and a payment sent with this request was not used` }, { 'retry-after': String(taken.retryAfterSeconds) });
      }
    }
    if (unsafePath(path)) return json(res, 400, { error: 'this path is not taken here' });
    const route = routeFor(config, method, path);
    if (!route) {
      log(`anchor seller: ${method} ${path} 404 (not a listed route)`);
      return json(res, 404, { error: 'not found' });
    }
    let body: Buffer;
    try {
      body = await readRequestBody(req, config.upstream.maxRequestBytes);
    } catch (error) {
      if (error instanceof BodyTooLarge) return json(res, 413, { error: `the request body is larger than ${config.upstream.maxRequestBytes} bytes` }, { connection: 'close' });
      throw error;
    }
    const call = (extra: Record<string, string>) => ({
      url: config.upstream.url + target,
      method,
      headers: headersForApi(req.headers, { ...apiHeaders, ...extra }),
      body,
      timeoutMs: config.upstream.timeoutSeconds * 1000,
    });

    if (route.free) {
      const result = await callAndStream(call({}), res);
      if ('why' in result) json(res, result.why === 'timeout' ? 504 : 502, { error: result.why === 'timeout' ? 'the API did not answer in time' : 'the API could not be reached' });
      log(`anchor seller: ${method} ${path} ${'status' in result ? result.status : result.why} (free)`);
      return;
    }

    if (stoppedBecause !== undefined) {
      log(`anchor seller: ${method} ${path} 503 (stopped taking payments)`);
      return json(res, 503, { error: PAYMENTS_STOPPED });
    }
    const header = typeof req.headers['payment-signature'] === 'string' ? req.headers['payment-signature'] : undefined;
    // An MPP credential, when this seller takes MPP. Without `mpp` the header is nobody's: it is not a payment here, and never reaches the API.
    const sentAuthorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const credential = mppSide !== undefined && isPaymentAuthorization(sentAuthorization) ? sentAuthorization : undefined;
    if (credential !== undefined && header !== undefined) {
      log(`anchor seller: ${method} ${path} 400 (an x402 payment and an MPP credential in one request)`);
      return json(res, 400, { error: 'one request carries one payment: this one has both a PAYMENT-SIGNATURE header and an Authorization: Payment credential. Nothing was charged, and neither was used' });
    }
    /**
     * Whether the buyer's connection has closed, so that nothing more can be
     * sent on it. Behind a front server this is the front's connection: the
     * proxy sees a buyer leave only if the front closes its own when the
     * buyer does.
     */
    const buyerGone = () => res.destroyed || req.socket.destroyed;
    // Each protocol is open while what settles it answers: the facilitator for x402, the Tempo endpoint for MPP.
    // Only a request that carries an MPP credential waits for the Tempo endpoint. Every other, an x402 payment
    // among them, is told how things stand now, and an endpoint that has not answered is tried again behind it.
    const [x402Ready, mppReady] = await Promise.all([initialise(), mppSide ? (credential !== undefined ? mppSide.ready() : mppSide.readyNow()) : false]);
    if (!x402Ready && !mppReady) {
      log(`anchor seller: ${method} ${path} 503 (${mppSide ? 'neither the facilitator nor the Tempo endpoint is answering' : 'the facilitator is not answering'})`);
      return json(res, 503, { error: PAYMENT_UNAVAILABLE }, { 'retry-after': '10' });
    }
    const realm = realmOf(typeof req.headers.host === 'string' ? req.headers.host : undefined, `${config.listen.host}:${config.listen.port}`);
    if (credential !== undefined) {
      if (!mppReady) {
        log(`anchor seller: ${method} ${path} 503 (the Tempo endpoint is not answering)`);
        return json(res, 503, { error: 'payment unavailable: the Tempo endpoint is not answering. Nothing was charged, the transaction was not sent, and the API was not called' }, { 'retry-after': '10' });
      }
      return mppSide!.sell({
        res,
        route,
        method,
        target,
        path,
        body,
        authorization: credential,
        realm,
        callApi: (extra, timeoutMs) => callAndHold({ ...call(extra), timeoutMs, maxBytes: config.upstream.maxResponseBytes }),
        buyerGone,
      });
    }
    /** The MPP challenge for this request, while MPP payments can be settled. */
    const mppOffer: Record<string, string> = mppReady ? { 'www-authenticate': mppSide!.challenge(route, realm, body) } : {};
    if (!x402Ready) {
      if (header !== undefined) {
        log(`anchor seller: ${method} ${path} 503 (the facilitator is not answering)`);
        return json(res, 503, { error: PAYMENT_UNAVAILABLE }, { 'retry-after': '10' });
      }
      // The facilitator is not answering and the Tempo endpoint is: the route is on offer over MPP alone.
      const text = JSON.stringify({ ...problemDetails('payment-required', 'payment is required for this route'), ...said.get(route) });
      res.writeHead(402, { 'content-type': 'application/problem+json', 'content-length': String(Buffer.byteLength(text)), 'cache-control': 'no-store', ...mppOffer });
      res.end(text);
      log(`anchor seller: ${method} ${path} 402 (no payment; MPP only, the facilitator is not answering)`);
      return;
    }
    // What this request is told about kept answers, decided once, as it arrives.
    const declared = routeConfig(route, promising());
    const httpServer = httpServers.get(route)![PAYMENT_IDENTIFIER in declared.extensions! ? 'promising' : 'plain'];
    const proto = req.headers['x-forwarded-proto'];
    const scheme = schemeOf(req.socket.remoteAddress ?? '', Array.isArray(proto) ? proto.join(', ') : proto, limits.forwardedFrom);
    const adapter: HTTPAdapter = {
      // The package never sees a payment header: the proxy decodes and checks it itself.
      getHeader: (name) => {
        const lower = name.toLowerCase();
        if (lower === 'payment-signature' || lower === 'x-payment') return undefined;
        const value = req.headers[lower];
        return Array.isArray(value) ? value.join(', ') : value;
      },
      getMethod: () => method,
      getPath: () => path,
      getUrl: () => `${scheme}://${req.headers.host ?? `${config.listen.host}:${config.listen.port}`}${path}`,
      getAcceptHeader: () => String(req.headers.accept ?? ''),
      getUserAgent: () => String(req.headers['user-agent'] ?? ''),
    };
    const context: HTTPRequestContext = { adapter, path, method };

    if (header === undefined) {
      const result = await httpServer.processHTTPRequest(context);
      if (result.type !== 'payment-error') throw new Error(`the package did not ask for payment on a priced route (${result.type})`);
      const { status, headers, body: answer, isHtml } = result.response;
      // With an MPP challenge beside it, the body also carries the Problem Details fields an MPP client looks for.
      const problem = mppReady ? problemDetails('payment-required', 'payment is required for this route') : {};
      const text = isHtml ? String(answer) : JSON.stringify({ ...problem, error: 'payment required', ...said.get(route) });
      res.writeHead(status, { ...headers, ...mppOffer, 'content-length': String(Buffer.byteLength(text)) });
      res.end(text);
      log(`anchor seller: ${method} ${path} ${status} (no payment)`);
      return;
    }

    // The requirements and the resource, as the package builds them, for any 402 below.
    const options = { scheme: 'exact', ...(declared.accepts as object) } as never;
    const requirements = await resourceServer.buildPaymentRequirementsFromOptions([options], context);
    const resource = { url: adapter.getUrl(), description: declared.description ?? '', mimeType: declared.mimeType ?? '' };
    const paymentRequired = async (reason: string, saleId?: string) => {
      // The promise as it stands now: it may have ended while this request was at work.
      const answer = await resourceServer.createPaymentRequiredResponse(requirements, resource, reason, routeConfig(route, promising()).extensions);
      json(res, 402, { error: reason, ...said.get(route) }, { 'payment-required': encodePaymentRequiredHeader(answer), 'cache-control': PAYMENT_REQUIRED_CACHE_CONTROL });
      log(`anchor seller: ${method} ${path} 402 (${reason.split(':')[0]})${saleId ? ` ${saleId}` : ''}`);
    };

    let payment: ReturnType<typeof decodePaymentSignatureHeader>;
    try {
      payment = decodePaymentSignatureHeader(header);
    } catch {
      return paymentRequired('invalid_payment: the PAYMENT-SIGNATURE header does not hold a payment');
    }

    // The buyer's identifier, before any payment check. One the ledger knows
    // makes this a re-ask, answered from that sale alone: it is never verified
    // or settled, whatever signature came with it.
    const named = keeping ? identifierIn(payment) : ({ kind: 'none' } as const);
    if (named.kind === 'bad') {
      log(`anchor seller: ${method} ${path} 400 (a payment identifier that is not in the extension's form)`);
      return json(res, 400, { error: 'invalid_payment_identifier: a payment identifier is 16 to 128 letters, digits, hyphens and underscores. Nothing was charged, and the payment sent with it was not used' });
    }
    const identifier = named.kind === 'id' ? identifierRecord(named.id) : undefined;
    /** A re-ask that asks what became of the sale, and not for its answer: `ask: "status"` under the `anchor` extension. */
    const statusOnly = (payment as any)?.extensions?.anchor?.info?.ask === 'status';
    /** The sale this request's identifier belongs to, if the ledger has one. */
    const known = () => (identifier === undefined ? undefined : byIdentifier.get(identifier));
    {
      const saleId = known();
      if (saleId !== undefined) return reask(saleId);
    }
    // No facilitator sees the identifier.
    const forFacilitator = withoutIdentifier(payment);

    /**
     * Answer a re-ask (docs/redelivery.md section 3). Everything from the
     * look at the sale to the line in the ledger happens in one turn, so a
     * thousand of these at once write one `delivered` line and at most
     * MAX_REDELIVERIES `redelivered` ones. The one wait in it is the read of
     * a receipt (`readAgain`), and the sale is looked at afresh after it,
     * from the top, so that still holds.
     */
    async function reask(saleId: string): Promise<void> {
      const sale = ledger.sale(saleId)!;
      const gone = (reason: string, why: string, more: Record<string, unknown> = {}) => {
        log(`anchor seller: ${method} ${path} 410 (${why}) ${saleId}`);
        return json(res, 410, { error: reason, ...more });
      };
      // Another request under the same identifier: nothing is sent, and nothing is said about the sale.
      if (fingerprint(method, target, body) !== sale.request.fingerprint) {
        log(`anchor seller: ${method} ${path} 409 (a payment identifier used for a different request) ${saleId}`);
        return json(res, 409, { error: 'payment_identifier_conflict: this payment identifier was used for a different request: another method, path, query or body. Nothing is sent for it, and nothing was charged' });
      }
      // A refund, started or made.
      const refund = [...sale.history].reverse().find((event) => event.kind === 'refunded' || event.kind === 'refund_sent');
      if (refund) {
        return gone(
          `refunded: this sale ${refund.kind === 'refunded' ? 'was refunded' : 'is being refunded'}, so its answer is not sent again. Asking again will not help`,
          refund.kind === 'refunded' ? 'refunded' : 'a refund was started',
          { refund: { ...(refund.transaction ? { transaction: refund.transaction } : {}), ...(refund.amount ? { amount: refund.amount } : {}), confirmed: refund.kind === 'refunded' }, refunds: config.refunds },
        );
      }
      // A refund that a person started, of which the ledger has no line yet (docs/refunds.md section 1): from the
      // moment its file is there the kept answer is not handed out, whether or not the file can be read. What the
      // file says of the transfer is passed on as a pointer, never as a fact: the buyer checks the chain itself.
      if (hasRefundFile(refundsFolder, saleId)) {
        const file = readRefundFile(refundsFolder, saleId);
        const pointer = file !== undefined && !('problem' in file) ? { ...(file.transaction ? { transaction: file.transaction } : {}), amount: file.amount } : {};
        return gone('refunded: this sale is being refunded, so its answer is not sent again. Asking again will not help', 'a refund was started', {
          refund: { ...pointer, confirmed: false },
          refunds: config.refunds,
        });
      }
      // Asked for the sale's status only (docs/redelivery.md, "Asking for the sale's status only"): there is no
      // refund to speak of, and that is all that is said. No content: the kept answer is not read, nothing is
      // written, and it does not count as sending the answer again.
      if (statusOnly) {
        log(`anchor seller: ${method} ${path} 204 (asked whether the sale was refunded: no refund) ${saleId}`);
        res.writeHead(204);
        res.end();
        return;
      }
      const unavailable = (why: string) =>
        gone(`answer_unavailable: this sale was paid and the seller has no answer to send for it. Asking again will not help. ${refundText}`, why, { refunds: config.refunds });
      if (noMoneyMoved(sale)) {
        // Its authorisation paid the seller anyway, after the sale was refused or cancelled: money moved, and there is no answer.
        if (sale.facts.includes('late_payment')) return unavailable('paid late, and nothing to send');
        return paymentRequired('payment_identifier_not_paid: this payment identifier belongs to a sale for which no money moved, so there is no answer to send. A new payment carries a new identifier', saleId);
      }
      // Not settled by the route's own delivery rule yet: the same bar as the first time (S1).
      const settled = sale.state === 'confirmed' || (sale.state === 'claimed' && (sale.request.delivery === 'facilitator' || sale.facts.includes('seen')));
      if (inFlight.has(saleId) || !settled) {
        let seconds = inFlight.has(saleId) ? IN_FLIGHT_RETRY_SECONDS : confirmerSeconds;
        // Claimed and not settled is `included` with no `seen`: with a transaction named, the proxy's own read is made now, once.
        if (!inFlight.has(saleId) && sale.state === 'claimed' && sale.transaction !== undefined) {
          const wait = await readAgain(sale);
          if (wait === undefined) return reask(saleId);
          seconds = wait;
        }
        log(`anchor seller: ${method} ${path} 503 (the sale is still being settled or confirmed) ${saleId}`);
        return json(res, 503, { error: `sale_in_progress: this payment is still being settled or confirmed. Nothing more was charged. Ask again in ${seconds} seconds, with the same identifier` }, { 'retry-after': String(seconds) });
      }
      if (now() > receivedAt(sale) + keepHours * 3600) {
        return gone(`answer_expired: the answer was kept for ${keepHours} hour${keepHours === 1 ? '' : 's'} after the sale, and that time is over. It is gone, and asking again will not help. ${refundText}`, 'the keep time is over');
      }
      const sentAgain = sale.facts.filter((fact) => fact === 'redelivered').length;
      if (sentAgain >= MAX_REDELIVERIES) {
        return gone(`redelivery_limit: this sale's answer has been sent again ${MAX_REDELIVERIES} times, the most it is sent again. Asking again will not help`, 'sent again as often as it is');
      }
      const kept = answers?.read(saleId);
      // Nothing kept, or what is on disk is not what was kept, or not what was delivered (S2): there is nothing to send.
      if (!kept || (sale.delivery !== undefined && sale.delivery.sha256 !== kept.sha256)) return unavailable('paid, and no answer is kept');
      if (buyerGone()) return;
      const delivery: DeliveryRecord = { bytes: kept.body.length, sha256: kept.sha256, complete: true };
      const first = !sale.delivered;
      write(() => ledger.record(saleId, first ? 'delivered' : 'redelivered', 'proxy', { delivery, status: kept.status }));
      res.writeHead(kept.status, { ...kept.headers, 'content-length': String(kept.body.length) });
      res.end(kept.body);
      log(`anchor seller: ${method} ${path} ${kept.status} ${first ? 'delivered' : 'sent again'} from the kept answer ${saleId}`);
    }

    // The block list, by the address the payment names. Naming a blocked
    // address is refused whoever signed it: that hurts nobody but the sender.
    const claimed = (payment as any)?.payload?.authorization;
    const claimedFrom = typeof claimed?.from === 'string' ? claimed.from.toLowerCase() : undefined;
    if (claimedFrom !== undefined && blocked.has(claimedFrom)) {
      log(`anchor seller: ${method} ${path} 403 (blocked buyer)`);
      return json(res, 403, { error: 'this buyer\'s payments are not taken here. Nothing was charged' });
    }
    // An authorisation the ledger already holds is refused before its
    // signature is checked: a replay costs a lookup, not a signature
    // recovery. The same look is made again below, after the checks.
    let early: string | undefined;
    try {
      early = typeof claimed?.nonce === 'string' && claimedFrom !== undefined ? saleKey(config.network.id, token, claimedFrom, claimed.nonce) : undefined;
    } catch {
      early = undefined; // not well formed: the checks below say why
    }
    const heldEarly = early === undefined ? undefined : ledger.byKey(early);
    if (heldEarly) return paymentRequired('authorization_already_used: this authorisation was already offered here; a payment buys one call', heldEarly.id);

    // Checks 1 to 6.
    const checked = await checkPayment(payment, route, config, now());
    if (!checked.ok) return paymentRequired(checked.reason);
    const matched = resourceServer.findMatchingRequirements(requirements, payment);
    if (!matched) return paymentRequired('invalid_payment: the payment does not accept this route\'s requirements');

    // Check 7 and the reservation, in one turn: nothing runs between the look
    // and the write. The ledger holds every key it was ever offered, across
    // restarts, and the `received` line is on disk before /verify (S3).
    const { authorization } = checked;
    const held = ledger.byKey(checked.key);
    if (held) return paymentRequired('authorization_already_used: this authorisation was already offered here; a payment buys one call', held?.id);
    // The limit per buyer: only a new payment, signed by its buyer, counts.
    if (perBuyer) {
      const taken = perBuyer.take(authorization.from.toLowerCase());
      if (!taken.ok) {
        if (taken.firstRefusal) log(`anchor seller: ${method} ${path} 429 (rate limit per buyer); more from this buyer are not logged until it is let through again`);
        return json(res, 429, {
          error: `too many payments from this buyer address: ${perBuyer.rule.requests} in ${perBuyer.rule.seconds} seconds. Nothing was charged; this payment was not used, and may be sent again after Retry-After while it is still valid`,
        }, { 'retry-after': String(taken.retryAfterSeconds) });
      }
    }
    const request: SaleRequest = {
      key: checked.key,
      route: `${route.method} ${route.path}`,
      fingerprint: fingerprint(method, target, body),
      payer: authorization.from,
      payTo: config.payTo,
      asset: token,
      authorised: authorization.value,
      validBefore: Number(authorization.validBefore),
      facilitator: config.facilitator.use,
      delivery: config.delivery,
      flow: route.flow,
      ...(identifier === undefined ? {} : { paymentIdentifier: identifier }),
    };
    // The identifier again, in the same turn as the write: of two payments that
    // arrive together under one identifier the first is the sale, and the
    // second is answered from it.
    {
      const saleId = known();
      if (saleId !== undefined) return reask(saleId);
    }
    let sale: Sale;
    try {
      sale = write(() => ledger.receive(request));
    } catch {
      return json(res, 503, { error: PAYMENT_UNAVAILABLE });
    }
    if (identifier !== undefined) byIdentifier.set(identifier, sale.id);
    const saleId = sale.id;
    const sold = route;
    inFlight.add(saleId);
    try {
      await sell(saleId);
    } finally {
      inFlight.delete(saleId);
    }

    async function sell(saleId: string): Promise<void> {
      // The facilitator's /verify, in both orders of work.
      let verified;
      try {
        verified = await facilitator.verify(forFacilitator, matched!);
      } catch (error) {
        if (error instanceof VerifyError) {
          write(() => ledger.move(saleId, 'refused', 'facilitator', { note: error.invalidReason ?? 'invalid_payment' }));
          return paymentRequired(`${error.invalidReason ?? 'invalid_payment'}: the facilitator refused the payment`, saleId);
        }
        write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `the facilitator did not answer /verify (${errorName(error)}); settle was never asked` }));
        log(`anchor seller: ${method} ${path} 503 (the facilitator did not verify: ${errorName(error)}) ${saleId}`);
        return json(res, 503, { error: PAYMENT_UNAVAILABLE }, { 'retry-after': '10' });
      }
      if (!verified.isValid) {
        write(() => ledger.move(saleId, 'refused', 'facilitator', { note: verified.invalidReason ?? 'invalid_payment' }));
        return paymentRequired(`${verified.invalidReason ?? 'invalid_payment'}: the facilitator refused the payment`, saleId);
      }
      // On disk before the API is called (S3).
      write(() => ledger.move(saleId, 'verified', 'facilitator'));

      const forApi = () => call({ 'Anchor-Sale': saleId });
      const hold = () => callAndHold({ ...forApi(), maxBytes: config.upstream.maxResponseBytes });
      const transport = { request: context };

      /** Settle once. Undefined when the money is not shown to have moved to the seller: the answer must not be sent. */
      /** Keep the answer for a buyer that sent an identifier. False when it does not fit or could not be written. */
      const keepAnswer = (answer: { status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }): boolean =>
        answers !== undefined && answers.keep(saleId, { status: answer.status, headers: headersFromApi(answer.headers, true) as Record<string, string | string[]>, body: answer.body });

      const settle = async (phase: 'after-handler' | 'before-handler', toKeep?: { status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }): Promise<Record<string, string> | undefined> => {
        // A buyer that has already gone is not charged: there is nobody to send the answer to.
        if (buyerGone()) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: 'the buyer\'s connection had closed before settling; settle was never asked' }));
          log(`anchor seller: ${method} ${path} the buyer had gone before settling; not settled, nothing charged ${saleId}`);
          return undefined;
        }
        // Nor is one whose authorisation has too little validity left to settle, read the transfer and
        // answer in time: a slow /verify can leave that. Asked of the API-first order of work only; under
        // `upfront` the API's time is still to come, and the check on arrival has allowed for all of it.
        const left = Number(authorization.validBefore) - now();
        if (phase === 'after-handler' && left < SETTLE_VALIDITY_SECONDS) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `too little validity was left to settle (${left} of ${SETTLE_VALIDITY_SECONDS} seconds); settle was never asked` }));
          await paymentRequired(
            `authorization_expires_too_soon: when the API had answered, less of its validity was left than the ${SETTLE_VALIDITY_SECONDS} seconds this seller needs to settle and read the transfer. Nothing was charged`,
            saleId,
          );
          return undefined;
        }
        // The answer a buyer's identifier asks to be kept is on disk before /settle is asked, so that a
        // crash after the money moves cannot lose it. With no room for it the promise cannot be kept,
        // and the sale is not made.
        if (toKeep && identifier !== undefined && !keepAnswer(toKeep)) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: 'there was no room to keep the answer the buyer was promised; settle was never asked' }));
          await paymentRequired(
            'answer_cannot_be_kept: this seller has no room left to keep the answer your payment identifier asked it to keep, so the sale was not made. Nothing was charged. Pay again: the 402 says whether answers are kept now',
            saleId,
          );
          return undefined;
        }
        // On disk before /settle is asked, which it is once, of this facilitator only (S3).
        write(() => ledger.move(saleId, 'settling', 'proxy'));
        let settled;
        try {
          // No response headers are passed: an API must not be able to change what is settled.
          settled = await httpServer.processSettlement(forFacilitator, matched!, declared.extensions, transport, undefined, undefined, phase);
        } catch (error) {
          write(() => ledger.move(saleId, 'unknown', 'proxy', { note: `the facilitator did not answer /settle (${errorName(error)})` }));
          await paymentRequired(`settlement_unknown: the facilitator did not answer the settlement (${errorName(error)}). Nothing was delivered`, saleId);
          return undefined;
        }
        if (!settled.success) {
          // A failure is not a fact about the chain: money may have moved anyway. Only a finalised read decides (S4).
          write(() => ledger.move(saleId, 'unknown', 'proxy', { note: `the facilitator answered ${String(settled.errorReason).slice(0, 80)}` }));
          await paymentRequired(`${settled.errorReason}: the facilitator did not settle. Nothing was delivered`, saleId);
          return undefined;
        }
        const transaction = String(settled.transaction ?? '');
        const named = /^0x[0-9a-fA-F]{64}$/.test(transaction);
        write(() => ledger.move(saleId, 'claimed', 'facilitator', named ? { transaction } : { note: 'the facilitator named no transaction' }));
        if (config.delivery === 'facilitator') return settled.headers;
        if (!named) {
          await paymentRequired('settlement_unconfirmed: the facilitator named no transaction. Nothing was delivered', saleId);
          return undefined;
        }
        const other = counted.get(transaction.toLowerCase());
        if (other !== undefined && other !== saleId) {
          await paymentRequired('settlement_unconfirmed: the transaction the facilitator named already paid for another sale. Nothing was delivered', saleId);
          return undefined;
        }
        let found: TransferFound | 'no_receipt' | undefined;
        try {
          found = await receiptIn(authorization.from, sold.amount!, authorization.nonce, transaction as Hex);
        } catch {
          await paymentRequired('settlement_unconfirmed: the transaction could not be read from the chain in time. Nothing was delivered', saleId);
          return undefined;
        }
        if (found === 'no_receipt') {
          await paymentRequired('settlement_unconfirmed: the chain showed no receipt for the transaction in time. Nothing was delivered', saleId);
          return undefined;
        }
        if (!found) {
          await paymentRequired('settlement_unconfirmed: the transaction does not show this payment reaching the seller. Nothing was delivered', saleId);
          return undefined;
        }
        write(() => ledger.record(saleId, 'seen', 'chain', { transaction, block: found!.block, finalised: false }));
        counted.set(transaction.toLowerCase(), saleId);
        return settled.headers;
      };

      /**
       * Written before the first byte (S1, S2): a sale is delivered once. An
       * answer that cannot be sent, because the buyer's connection has
       * closed, is not a delivery: the sale records `delivery_failed`.
       */
      const send = (answer: { status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }, paymentHeaders: Record<string, string>) => {
        if (buyerGone()) {
          write(() => ledger.record(saleId, 'delivery_failed', 'proxy', { note: 'the buyer\'s connection had closed before the answer could be sent' }));
          log(`anchor seller: ${method} ${path} the buyer had gone when the answer was ready: paid and not delivered, listed for redelivery or refund ${saleId}`);
          return;
        }
        const delivery: DeliveryRecord = { bytes: answer.body.length, sha256: createHash('sha256').update(answer.body).digest('hex'), complete: true };
        write(() => ledger.record(saleId, 'delivered', 'proxy', { delivery, status: answer.status }));
        res.writeHead(answer.status, { ...headersFromApi(answer.headers, true), ...paymentHeaders, 'content-length': String(answer.body.length) });
        res.end(answer.body);
        log(`anchor seller: ${method} ${path} ${answer.status} delivered ${saleId}`);
      };
      const apiFailed = (why: 'timeout' | 'too_large' | 'unreachable') =>
        why === 'timeout'
          ? json(res, 504, { error: 'the API did not answer in time' })
          : why === 'too_large'
            ? json(res, 502, { error: `the API's answer is larger than ${config.upstream.maxResponseBytes} bytes` })
            : json(res, 502, { error: 'the API could not be reached' });

      if (sold.flow === 'authorization') {
        const answer = await hold();
        if (!answer.ok) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `the API failed (${answer.why}); settle was never asked` }));
          apiFailed(answer.why);
          log(`anchor seller: ${method} ${path} ${answer.why} from the API; not settled, nothing charged ${saleId}`);
          return;
        }
        if (answer.status >= 400) {
          // The API's own failure, passed back as it is. Settle is never asked.
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `the API answered ${answer.status}; settle was never asked` }));
          res.writeHead(answer.status, { ...headersFromApi(answer.headers, true), 'content-length': String(answer.body.length) });
          res.end(answer.body);
          log(`anchor seller: ${method} ${path} ${answer.status} from the API; not settled, nothing charged ${saleId}`);
          return;
        }
        const paid = await settle('after-handler', answer);
        if (!paid) return;
        send(answer, paid);
        return;
      }

      // upfront: settle first, then call the API.
      const paid = await settle('before-handler');
      if (!paid) return;
      const answer = await hold();
      if (!answer.ok) {
        write(() => ledger.record(saleId, 'delivery_failed', 'proxy', { note: `the API failed after settling (${answer.why})` }));
        apiFailed(answer.why);
        log(`anchor seller: ${method} ${path} ${answer.why} from the API after settling: paid and not delivered ${saleId}`);
        return;
      }
      if (answer.status >= 400) {
        write(() => ledger.record(saleId, 'delivery_failed', 'proxy', { note: `the API answered ${answer.status} after settling` }));
        res.writeHead(answer.status, { ...headersFromApi(answer.headers, true), ...paid, 'content-length': String(answer.body.length) });
        res.end(answer.body);
        log(`anchor seller: ${method} ${path} ${answer.status} from the API after settling: paid and not delivered ${saleId}`);
        return;
      }
      // Kept as soon as the API has answered. The money has moved, so with no room the answer is sent all the same, and not kept.
      if (identifier !== undefined && !keepAnswer(answer)) log(`anchor seller: ${method} ${path} there was no room to keep the answer; it is sent and cannot be sent again ${saleId}`);
      send(answer, paid);
    }
  }

  await initialise();
  await mppSide?.ready();
  server.listen(config.listen.port, config.listen.host);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  } catch (error) {
    ledger.close();
    mppSide?.close();
    throw error;
  }
  const address = server.address() as AddressInfo;
  const url = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;
  log(
    `anchor seller: listening on ${url}, in front of the API, on ${config.network.name}, paid to ${config.payTo}, through ${config.facilitator.use}${options.facilitatorUrl ? ' (address replaced for a test)' : ''}` +
      (config.mpp ? `; and over MPP on ${config.mpp.network.name}, paid in ${config.mpp.network.token.label} to ${config.mpp.payTo}` : ''),
  );

  // The confirmer: once now, for whatever a restart left open, then on its
  // timer. With 0 it runs only when confirm() is called, start included.
  const every = options.confirmEveryMs ?? CONFIRM_EVERY_MS;
  if (every > 0) void confirm();
  const timer = every > 0 ? setInterval(() => void confirm(), every) : undefined;
  timer?.unref();

  return {
    url,
    server,
    ready: () => ready,
    mppReady: () => mppSide?.isReady() ?? false,
    stopped: () => stoppedBecause,
    confirm,
    close: async () => {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      await pass.catch(() => {});
      // A request still at work writes nothing more: every write after this throws, and the work stops there.
      ledger.close();
      mppSide?.close();
      await webhook?.close();
    },
  };
}
