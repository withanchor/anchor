/**
 * The MPP side of the seller's proxy (docs/seller.md section 11): sales in
 * OUSD on Tempo, over MPP's one-off charge, beside the x402 sales of
 * proxy.ts and from the same configuration.
 *
 * A buyer sends one signed Tempo transaction in its credential. The proxy
 * sends those bytes to the chain itself, exactly as they came. It builds no
 * transaction, signs nothing, holds no key and pays no fee.
 *
 * Every sale is written to this side's own sales ledger, one for the Tempo
 * network (S5), each line on disk before the call it guards (S3):
 *
 *   received   after the proxy's own checks, before the chain is asked
 *              anything. The reservation: the signed transaction is refused
 *              from now on, across restarts
 *   refused    the endpoint says the transaction is on the chain already,
 *              or that its transfer would fail. Nothing is sent
 *   verified   it is not on the chain, and its transfer would succeed.
 *              Before the API is called
 *   cancelled  the endpoint did not answer that; or the API failed; or the
 *              buyer had gone, or too little time was left, when it was time
 *              to send. Nothing was sent
 *   settling   before the transaction is sent, which it is once, to one
 *              endpoint, and never again
 *   claimed    the endpoint's receipt, at its latest block, shows the
 *              transaction succeeded with the exact transfer. Then `seen`
 *   unknown    anything else after `settling`. Nothing is delivered
 *   delivered  before the first byte of the answer
 *
 * `refused`, `verified` and `claimed` carry the ledger's source
 * `facilitator`, which for an MPP sale reads "the RPC endpoint the proxy
 * asked": the ledger's states, moves and sources are as they are for x402.
 *
 * A node that returns a hash has only taken the transaction into its pool,
 * so a returned hash moves nothing. `claimed` waits for the receipt. If it
 * did not, a buyer could have a transaction taken in that then fails, the
 * sale would end `unconfirmed`, and one unconfirmed sale stops the seller.
 *
 * Delivery is always by the proxy's own read of the receipt (S1), whatever
 * the configuration's `delivery` says: there is no facilitator whose word
 * could stand in for it.
 *
 * After `settling` the money may move whatever the answer says. An answer
 * from then on never carries a fresh challenge, because a buyer that paid
 * a fresh one would pay twice: it is `402` with the problem
 * `payment-outcome-unknown` and no `WWW-Authenticate`.
 *
 * The confirmer (S4) decides what the money did only from a read at the
 * finalised block, by the sale's own transaction hash, which is in its key
 * from its first line. Nothing is searched for. Tempo's public test
 * endpoint answers the `finalized` tag (asked on 24 December 2026), and
 * there it is the newest block, so a sale is confirmed on the confirmer's
 * next pass.
 *
 * Refunds and redelivery are x402 only in this release: nothing is kept
 * for an MPP sale, and a credential sent again is never delivered again.
 */
import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { SaleLedger, type DeliveryRecord, type Sale, type SaleRequest } from '@withanchor/core';
import type { MppNetwork } from '@withanchor/mpp';
import { keccak256 } from 'viem';
import type { SellerConfig, SellerRoute } from './config.ts';
import { headersFromApi, type Held } from './forward.ts';
import type { RateLimit } from './limits.ts';
import { challengeFor, checkCredential, MPP_API_FLOOR_SECONDS, MPP_RECEIPT_SECONDS, MPP_SEND_SECONDS, MPP_SETTLE_VALIDITY_SECONDS, mppSaleKeyParts, type MppTerms } from './mpp-checks.ts';
import { challengeSecret, SecretRefused } from './mpp-secret.ts';
import { bodyDigest, challengeHeader, parseCredential, problemDetails, receiptHeader, type MppProblem } from './mpp-wire.ts';
import { errorName, fingerprint, json, TimedOut, withTimeout } from './proxy-kit.ts';
import { RpcRefused, transferInReceipt, type BlockTag, type TempoReader, type TempoReceipt } from './tempo-rpc.ts';

type Hex = `0x${string}`;

/** How long after a transaction's deadline, in chain seconds, the confirmer still looks before it says the transaction never happened. */
export const MPP_DEADLINE_MARGIN_SECONDS = 30;
/** How long the receipt read waits before asking again for a receipt the chain does not have yet, in milliseconds. */
const RECEIPT_RETRY_MS = 250;

const MPP_UNAVAILABLE = 'payment unavailable: the Tempo endpoint is not answering. Nothing was charged, the transaction was not sent, and the API was not called';

export interface MppSideOptions {
  config: SellerConfig & { mpp: NonNullable<SellerConfig['mpp']> };
  /** This side's sales ledger: one file for the Tempo network, apart from the x402 one. */
  ledger: string;
  /** The file of the secret that binds challenges (mpp-secret.ts). */
  secret: string;
  /** What reads Tempo and sends to it. */
  reader: TempoReader;
  log: (line: string) => void;
  /** The time, in seconds. */
  now: () => number;
  /** Stop every priced route, on both protocols, until a person starts the proxy again. */
  stop: (why: string) => void;
  /** Told of each sale once its `confirmed` line is on disk. Returns at once and never throws. */
  sold: (sale: Sale) => void;
  /** Whether the proxy has been closed. */
  closed: () => boolean;
  perBuyer: RateLimit | undefined;
  blocked: ReadonlySet<string>;
  /** Time limits, in milliseconds. A test makes them shorter. */
  sendMs?: number;
  receiptMs?: number;
}

/** One request that carries an MPP credential, as the proxy hands it over. */
export interface MppRequest {
  res: ServerResponse;
  route: SellerRoute;
  method: string;
  /** Path and query, as received. */
  target: string;
  path: string;
  body: Buffer;
  /** The value of the `Authorization` header. */
  authorization: string;
  /** The request's host, already made safe (`realmOf`). */
  realm: string;
  /** Call the API and hold its answer, within `timeoutMs`. */
  callApi: (extra: Record<string, string>, timeoutMs: number) => Promise<Held>;
  /** Whether the buyer's connection has closed. */
  buyerGone: () => boolean;
}

export interface MppSide {
  network: MppNetwork;
  /**
   * Whether the endpoint has answered for the right chain. While it has
   * not, this asks it and waits for the answer, unless a try failed within
   * the last two seconds. For a request that needs the endpoint anyway: one
   * with an MPP credential, and the start.
   */
  ready(): Promise<boolean>;
  /**
   * The same, without waiting: how things stand now. While the endpoint has
   * not answered it is tried again behind the caller, so a request that
   * does not need Tempo (an unpaid one, an x402 payment) is never held up
   * by an endpoint that hangs.
   */
  readyNow(): boolean;
  isReady(): boolean;
  /** The `WWW-Authenticate` value for a request to a priced route: a fresh challenge. */
  challenge(route: SellerRoute, realm: string, body: Buffer): string;
  /** Take a request that carries a credential through to its answer. */
  sell(request: MppRequest): Promise<void>;
  /** One pass of the confirmer over this side's ledger. */
  confirmOnce(): Promise<void>;
  close(): void;
}

/** The MPP side must not start. The message is safe to print. */
export class MppStartRefused extends Error {}

/** Open the MPP side: the secret, the ledger, and what a restart finds in it. Throws `MppStartRefused`. */
export function startMppSide(options: MppSideOptions): MppSide {
  const { config, reader, log, now, stop } = options;
  const { network, payTo } = config.mpp;
  const token = network.token.address.toLowerCase() as Hex;
  const sendMs = options.sendMs ?? MPP_SEND_SECONDS * 1000;
  const receiptMs = options.receiptMs ?? MPP_RECEIPT_SECONDS * 1000;
  /** The endpoint, as the ledger names it: its host, never a path or a key in one. */
  const endpoint = `tempo-rpc:${hostOf(network.rpcUrl)}`;

  let secret: Buffer;
  try {
    const made = challengeSecret(options.secret);
    secret = made.secret;
    if (made.created) log(`anchor seller: made the secret that binds MPP challenges, in ${options.secret}. It is not a wallet key and moves no money. Keep it out of version control`);
  } catch (error) {
    if (error instanceof SecretRefused) throw new MppStartRefused(error.message);
    throw error;
  }

  // One writer, one network, one receiving address, for ever (S5).
  let ledger: SaleLedger;
  try {
    ledger = new SaleLedger(options.ledger, { network: { id: network.id, realFunds: network.realFunds }, payTo });
  } catch (error) {
    throw new MppStartRefused(`the sales ledger for ${network.name} did not open: ${(error as Error).message}`);
  }

  const write = <T>(act: () => T): T => {
    try {
      return act();
    } catch (error) {
      stop(`The sales ledger for ${network.name} could not be written (${errorName(error)}).`);
      throw error;
    }
  };

  /** What the payer signed -> the sale. Tempo's own replay protection goes by this hash, and so does S2 here. */
  const bySignedHash = new Map<string, string>();
  /** The transaction's hash -> the sale: a replay of the same bytes is refused before its signature is looked at. */
  const byTransaction = new Map<string, string>();
  /** Sales a request is working on in this process. The confirmer leaves them alone. */
  const inFlight = new Set<string>();
  /** Challenges a sale was made under in this run, until they expire. In memory only. */
  const usedChallenges = new Map<string, number>();
  /** Sales the closing check could not settle in this run. */
  const leftOpen = new Set<string>();

  const partsOf = (sale: Sale) => {
    const parts = mppSaleKeyParts(sale.request.key);
    if (!parts) throw new Error(`${sale.id} is not an MPP sale: its key is not one`);
    return parts;
  };

  // What a restart finds.
  let cancelled = 0;
  try {
    for (const sale of ledger.sales()) {
      const parts = mppSaleKeyParts(sale.request.key);
      if (!parts) throw new MppStartRefused(`the sales ledger for ${network.name} holds a sale, ${sale.id}, that is not an MPP sale. It is not this proxy's ledger for ${network.name}`);
      bySignedHash.set(parts.signedHash, sale.id);
      byTransaction.set(parts.transaction, sale.id);
      if (sale.state === 'received' || sale.state === 'verified') {
        write(() => ledger.move(sale.id, 'cancelled', 'proxy', { note: 'the proxy stopped before the transaction was sent; it was never sent' }));
        cancelled += 1;
      } else if (sale.state === 'confirmed' && !sale.delivered && !sale.facts.includes('delivery_failed')) {
        write(() => ledger.record(sale.id, 'delivery_failed', 'proxy', { note: 'found confirmed with nothing delivered when the proxy started' }));
        log(`anchor seller: ${sale.id} was paid over MPP and nothing was delivered: listed by sell earnings`);
      }
    }
  } catch (error) {
    ledger.close();
    throw error;
  }
  if (cancelled > 0) log(`anchor seller: ${cancelled} MPP sale${cancelled === 1 ? '' : 's'} the proxy stopped before sending ${cancelled === 1 ? 'was' : 'were'} cancelled; the transaction was never sent`);
  for (const sale of ledger.sales().filter((one) => one.state === 'unconfirmed')) {
    log(`anchor seller: ${sale.id} ended unconfirmed: ${sale.request.facilitator} showed a transfer${sale.transaction ? ` in ${sale.transaction}` : ''} that the chain does not show at its final block. It is not counted in earnings`);
  }

  // The endpoint must be of the configured chain before anything is offered. After a try that failed, the
  // next is at least two seconds later, counted from when the try ended: one that hangs takes longer than that.
  let ready = false;
  let lastFailed = 0;
  let trying: Promise<boolean> | undefined;
  const becomeReady = (): Promise<boolean> => {
    if (ready) return Promise.resolve(true);
    if (trying) return trying;
    if (options.closed() || (lastFailed !== 0 && Date.now() - lastFailed < 2000)) return Promise.resolve(false);
    trying = (async () => {
      try {
        const chainId = await withTimeout(reader.chainId(), sendMs);
        if (chainId === network.chainId) {
          ready = true;
          log(`anchor seller: the Tempo endpoint for ${network.name} answered; priced routes take MPP payments in ${network.token.label}`);
        } else {
          log(`anchor seller: the Tempo endpoint answered for chain ${chainId}, and ${network.name} is chain ${network.chainId}; no MPP payment is taken`);
        }
      } catch (error) {
        log(`anchor seller: the Tempo endpoint for ${network.name} did not answer (${errorName(error)}); no MPP payment is taken until it does`);
      }
      if (!ready) lastFailed = Date.now();
      trying = undefined;
      return ready;
    })();
    return trying;
  };
  /** Whether MPP payments can be taken now, without waiting: when they cannot, the endpoint is tried again behind the request that asked. */
  const readyNow = (): boolean => {
    if (!ready) void becomeReady();
    return ready;
  };

  const termsFor = (route: SellerRoute, realm: string, body: Buffer): MppTerms => ({
    network,
    payTo,
    amount: route.mppAmount!,
    realm,
    route: `${route.method} ${route.path}`,
    ...(body.length > 0 ? { digest: bodyDigest(body) } : {}),
  });
  const challenge = (route: SellerRoute, realm: string, body: Buffer): string => challengeHeader(challengeFor(secret, termsFor(route, realm, body), now()));

  /** The receipt of `transaction` at the latest block, asked again while the chain has none, for at most `receiptMs` in all. */
  const receiptOf = async (transaction: Hex): Promise<TempoReceipt | 'no_receipt'> => {
    const until = Date.now() + receiptMs;
    const pause = Math.min(RECEIPT_RETRY_MS, receiptMs / 10);
    let answer: TempoReceipt | 'no_receipt' | undefined;
    do {
      if (answer === 'no_receipt') await sleep(Math.max(0, Math.min(pause, until - Date.now())));
      try {
        answer = await withTimeout(reader.receipt(transaction, 'latest'), Math.max(0, until - Date.now()));
      } catch (error) {
        if (error instanceof TimedOut && answer === 'no_receipt') return answer;
        throw error;
      }
    } while (answer === 'no_receipt' && !options.closed() && Date.now() < until);
    return answer;
  };

  async function sell(request: MppRequest): Promise<void> {
    const { res, route, method, path, body } = request;
    const terms = termsFor(route, request.realm, body);
    /** A 402 with a problem. `fresh`: with a new challenge, which is safe only while nothing was sent. */
    const problem = (type: MppProblem, detail: string, fresh: boolean, saleId?: string) => {
      const text = JSON.stringify(problemDetails(type, detail));
      res.writeHead(402, {
        'content-type': 'application/problem+json',
        'content-length': String(Buffer.byteLength(text)),
        'cache-control': 'no-store',
        ...(fresh ? { 'www-authenticate': challengeHeader(challengeFor(secret, terms, now())) } : {}),
      });
      res.end(text);
      log(`anchor seller: ${method} ${path} 402 (MPP ${type})${saleId ? ` ${saleId}` : ''}`);
    };
    /** The answer for a transaction the ledger already holds: never a second sale, never a second delivery. */
    const again = (saleId: string) => {
      const sale = ledger.sale(saleId);
      // Sent, or with another request that may yet send it: the money may move, so there is no fresh challenge to pay a second time under.
      if (sale && (sale.state === 'settling' || sale.state === 'unknown' || inFlight.has(saleId))) {
        return problem('payment-outcome-unknown', 'this transaction is with the chain, or on its way there, and what became of it is not known yet. Nothing more was charged. Do not pay again: the seller decides from the chain', false, saleId);
      }
      if (sale && (sale.state === 'claimed' || sale.state === 'confirmed') && !sale.delivered) {
        return problem('invalid-challenge', 'this transaction paid this seller and nothing was delivered for it: the seller owes it back, and it buys nothing further here. Nothing more was charged', true, saleId);
      }
      return problem('invalid-challenge', 'this transaction was already offered here; a payment buys one call. Nothing more was charged', true, saleId);
    };

    // The same bytes again: refused by a lookup, before any signature is recovered.
    const early = earlyTransaction(request.authorization);
    const heldEarly = early === undefined ? undefined : byTransaction.get(early);
    if (heldEarly) return again(heldEarly);

    // Checks 1 to 7. Nothing written, nobody asked.
    const need = MPP_SETTLE_VALIDITY_SECONDS + (route.flow === 'authorization' ? MPP_API_FLOOR_SECONDS : 0);
    const checked = await checkCredential(request.authorization, terms, secret, now(), need);
    if (!checked.ok) return problem(checked.problem, checked.detail, true);

    // Check 8 and the reservation, in one turn: nothing runs between the look and the write.
    if (options.blocked.has(checked.payer)) {
      log(`anchor seller: ${method} ${path} 403 (blocked buyer)`);
      return json(res, 403, { error: 'this buyer\'s payments are not taken here. Nothing was charged' });
    }
    const held = bySignedHash.get(checked.signedHash) ?? ledger.byKey(checked.key)?.id;
    if (held) return again(held);
    for (const [id, expires] of usedChallenges) if (expires <= now()) usedChallenges.delete(id);
    if (usedChallenges.has(checked.challenge.id)) return problem('invalid-challenge', 'this challenge was already paid under; one challenge is for one payment. Nothing was charged. Ask again for a fresh one', true);
    if (options.perBuyer) {
      const taken = options.perBuyer.take(checked.payer);
      if (!taken.ok) {
        if (taken.firstRefusal) log(`anchor seller: ${method} ${path} 429 (rate limit per buyer); more from this buyer are not logged until it is let through again`);
        return json(res, 429, {
          error: `too many payments from this buyer address: ${options.perBuyer.rule.requests} in ${options.perBuyer.rule.seconds} seconds. Nothing was charged; this transaction was not sent, and may be offered again after Retry-After while it is still valid`,
        }, { 'retry-after': String(taken.retryAfterSeconds) });
      }
    }
    const saleRequest: SaleRequest = {
      key: checked.key,
      route: `${route.method} ${route.path}`,
      fingerprint: fingerprint(method, request.target, body),
      payer: checked.payer,
      payTo,
      asset: token,
      authorised: route.mppAmount!,
      validBefore: checked.validBefore,
      facilitator: endpoint,
      // Always the proxy's own read of the receipt, whatever the configuration says.
      delivery: 'included',
      flow: route.flow,
    };
    let sale: Sale;
    try {
      sale = write(() => ledger.receive(saleRequest));
    } catch {
      return json(res, 503, { error: MPP_UNAVAILABLE });
    }
    const saleId = sale.id;
    bySignedHash.set(checked.signedHash, saleId);
    byTransaction.set(checked.transaction, saleId);
    usedChallenges.set(checked.challenge.id, Math.floor(Date.parse(checked.challenge.expires) / 1000));
    inFlight.add(saleId);
    /** Set once `settling` is on disk: from then on the money may move, and no answer says it did not. */
    let maySettle = false;
    try {
      await run();
    } catch (error) {
      // Before the send, the proxy's own answer for a failure inside it is true: nothing was charged.
      if (!maySettle) throw error;
      log(`anchor seller: ${method} ${path} failed inside the proxy after the transaction was sent (${errorName(error)}); nothing was delivered ${saleId}`);
      if (res.headersSent) res.destroy();
      else problem('payment-outcome-unknown', 'the transaction was sent and what became of it is not known. Nothing was delivered. Do not pay again: the seller decides from the chain, and a payment that arrived with nothing delivered is owed back', false, saleId);
    } finally {
      inFlight.delete(saleId);
    }

    async function run(): Promise<void> {
      if (!checked.ok) return;
      const { payer, raw, transaction, validBefore } = checked;
      // Is it on the chain already, and would its transfer succeed? The endpoint's answers are claims.
      let onChain: TempoReceipt | 'no_receipt';
      let would = false;
      try {
        onChain = await withTimeout(reader.receipt(transaction, 'latest'), sendMs);
        if (onChain === 'no_receipt') would = await withTimeout(reader.wouldSucceed(payer, checked.call.to, checked.call.data), sendMs);
      } catch (error) {
        write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `the Tempo endpoint did not answer (${errorName(error)}); the transaction was never sent` }));
        log(`anchor seller: ${method} ${path} 503 (the Tempo endpoint did not answer: ${errorName(error)}) ${saleId}`);
        return json(res, 503, { error: MPP_UNAVAILABLE }, { 'retry-after': '10' });
      }
      if (onChain !== 'no_receipt') {
        write(() => ledger.move(saleId, 'refused', 'facilitator', { note: 'the transaction is on the chain already; this proxy did not send it' }));
        return problem('invalid-challenge', 'this transaction is on the chain already, sent by someone other than this seller. Nothing is delivered for it here. If it paid this seller, the seller owes it back', true, saleId);
      }
      if (!would) {
        write(() => ledger.move(saleId, 'refused', 'facilitator', { note: 'the endpoint says the transfer would fail' }));
        return problem('verification-failed', `the chain says this transfer would fail now: the wallet may not hold the ${network.token.label} for it. Nothing was charged and the transaction was not sent`, true, saleId);
      }
      // On disk before the API is called (S3).
      write(() => ledger.move(saleId, 'verified', 'facilitator'));

      /** Send the buyer's transaction, once. Undefined when the money is not shown to have moved: the answer must not be sent. */
      const settle = async (): Promise<Record<string, string> | undefined> => {
        if (request.buyerGone()) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: 'the buyer\'s connection had closed before the transaction was sent; it was never sent' }));
          log(`anchor seller: ${method} ${path} the buyer had gone before the transaction was sent; not sent, nothing charged ${saleId}`);
          return undefined;
        }
        const left = validBefore - now();
        if (left < MPP_SETTLE_VALIDITY_SECONDS) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `too little validity was left to send the transaction (${left} of ${MPP_SETTLE_VALIDITY_SECONDS} seconds); it was never sent` }));
          problem('verification-failed', `when it was time to send the transaction, less of its validity was left than the ${MPP_SETTLE_VALIDITY_SECONDS} seconds this seller needs. It was not sent and nothing was charged. Sign one that lasts longer`, true, saleId);
          return undefined;
        }
        const outcomeUnknown = (note: string) => {
          write(() => ledger.move(saleId, 'unknown', 'proxy', { note }));
          problem('payment-outcome-unknown', 'the transaction was sent and what became of it is not known. Nothing was delivered. Do not pay again: the seller decides from the chain, and a payment that arrived with nothing delivered is owed back', false, saleId);
          return undefined;
        };
        // On disk before the send, which happens once (S3). The specification's broadcast-pending record.
        write(() => ledger.move(saleId, 'settling', 'proxy', { transaction }));
        maySettle = true;
        let named: string;
        try {
          named = await withTimeout(reader.send(raw), sendMs);
        } catch (error) {
          return outcomeUnknown(error instanceof RpcRefused ? `the endpoint refused the transaction (code ${error.code})` : `the endpoint did not answer the send (${errorName(error)})`);
        }
        if (named.toLowerCase() !== transaction) return outcomeUnknown('the endpoint named another transaction than the one it was sent');
        let receipt: TempoReceipt | 'no_receipt';
        try {
          receipt = await receiptOf(transaction);
        } catch (error) {
          return outcomeUnknown(`the receipt could not be read in time (${errorName(error)})`);
        }
        if (receipt === 'no_receipt') return outcomeUnknown('the chain showed no receipt for the transaction in time');
        if (!transferInReceipt(receipt, token, payer, payTo, route.mppAmount!)) return outcomeUnknown(receipt.success ? 'the receipt does not show the transfer to the seller' : 'the receipt shows the transaction failed');
        // The endpoint's claim, then the proxy's own look at it, as two lines.
        write(() => ledger.move(saleId, 'claimed', 'facilitator', { transaction }));
        write(() => ledger.record(saleId, 'seen', 'chain', { transaction, block: receipt.block, finalised: false }));
        return { 'payment-receipt': receiptHeader({ reference: transaction, timestamp: new Date(now() * 1000).toISOString() }) };
      };

      /** The answer's headers: the API's, the receipt, and a cache rule that keeps a paid answer out of shared caches. */
      const headersOf = (answer: { headers: IncomingHttpHeaders; body: Buffer }, paid: Record<string, string>) => {
        const fromApi = headersFromApi(answer.headers, true);
        const theirs = String(fromApi['cache-control'] ?? '').toLowerCase();
        return { ...fromApi, ...paid, ...(theirs.includes('private') || theirs.includes('no-store') ? {} : { 'cache-control': 'private' }), 'content-length': String(answer.body.length) };
      };
      /** Written before the first byte (S1, S2): a sale is delivered once. */
      const send = (answer: { status: number; headers: IncomingHttpHeaders; body: Buffer }, paid: Record<string, string>) => {
        if (request.buyerGone()) {
          write(() => ledger.record(saleId, 'delivery_failed', 'proxy', { note: 'the buyer\'s connection had closed before the answer could be sent' }));
          log(`anchor seller: ${method} ${path} the buyer had gone when the answer was ready: paid over MPP and not delivered ${saleId}`);
          return;
        }
        const delivery: DeliveryRecord = { bytes: answer.body.length, sha256: createHash('sha256').update(answer.body).digest('hex'), complete: true };
        write(() => ledger.record(saleId, 'delivered', 'proxy', { delivery, status: answer.status }));
        res.writeHead(answer.status, headersOf(answer, paid));
        res.end(answer.body);
        log(`anchor seller: ${method} ${path} ${answer.status} delivered (MPP) ${saleId}`);
      };
      const apiFailed = (why: 'timeout' | 'too_large' | 'unreachable', paid: Record<string, string> = {}) =>
        why === 'timeout'
          ? json(res, 504, { error: 'the API did not answer in time' }, paid)
          : why === 'too_large'
            ? json(res, 502, { error: `the API's answer is larger than ${config.upstream.maxResponseBytes} bytes` }, paid)
            : json(res, 502, { error: 'the API could not be reached' }, paid);

      if (route.flow === 'authorization') {
        // The API is given what the transaction leaves beyond the time to send it, up to its own limit.
        const apiMs = Math.min(config.upstream.timeoutSeconds, validBefore - now() - MPP_SETTLE_VALIDITY_SECONDS) * 1000;
        if (apiMs < 1000) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: 'too little validity was left to call the API and then send the transaction; it was never sent' }));
          return problem('verification-failed', 'too little of the transaction\'s validity was left to call the API and then send it. It was not sent and nothing was charged. Sign one that lasts longer', true, saleId);
        }
        const answer = await request.callApi({ 'Anchor-Sale': saleId }, apiMs);
        if (!answer.ok) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `the API failed (${answer.why}); the transaction was never sent` }));
          apiFailed(answer.why);
          log(`anchor seller: ${method} ${path} ${answer.why} from the API; the transaction was not sent, nothing charged ${saleId}`);
          return;
        }
        if (answer.status >= 400) {
          write(() => ledger.move(saleId, 'cancelled', 'proxy', { note: `the API answered ${answer.status}; the transaction was never sent` }));
          res.writeHead(answer.status, { ...headersFromApi(answer.headers, true), 'content-length': String(answer.body.length) });
          res.end(answer.body);
          log(`anchor seller: ${method} ${path} ${answer.status} from the API; the transaction was not sent, nothing charged ${saleId}`);
          return;
        }
        const paid = await settle();
        if (!paid) return;
        send(answer, paid);
        return;
      }

      // upfront: send the transaction first, then call the API.
      const paid = await settle();
      if (!paid) return;
      const answer = await request.callApi({ 'Anchor-Sale': saleId }, config.upstream.timeoutSeconds * 1000);
      if (!answer.ok) {
        write(() => ledger.record(saleId, 'delivery_failed', 'proxy', { note: `the API failed after the transaction was sent (${answer.why})` }));
        apiFailed(answer.why, paid);
        log(`anchor seller: ${method} ${path} ${answer.why} from the API after the payment: paid over MPP and not delivered ${saleId}`);
        return;
      }
      if (answer.status >= 400) {
        write(() => ledger.record(saleId, 'delivery_failed', 'proxy', { note: `the API answered ${answer.status} after the transaction was sent` }));
        res.writeHead(answer.status, { ...headersFromApi(answer.headers, true), ...paid, 'content-length': String(answer.body.length) });
        res.end(answer.body);
        log(`anchor seller: ${method} ${path} ${answer.status} from the API after the payment: paid over MPP and not delivered ${saleId}`);
        return;
      }
      send(answer, paid);
    }
  }

  /**
   * One pass of the confirmer (S4). Every decision is from the receipt of
   * the sale's own transaction, read at the finalised block. The chain's
   * time is read first, so a transaction with no receipt is only ever
   * called dead by a read made after its deadline.
   */
  const confirmOnce = async (): Promise<void> => {
    if (options.closed()) return;
    const at: BlockTag = 'finalized';
    const open = (sale: Sale) => sale.state === 'settling' || sale.state === 'claimed' || sale.state === 'unknown';
    const closable = (sale: Sale) =>
      (sale.state === 'refused' || sale.state === 'cancelled') && !leftOpen.has(sale.id) && !sale.facts.includes('late_payment') && !sale.facts.includes('expired_unused');
    const todo = ledger.sales().filter((sale) => !inFlight.has(sale.id) && (open(sale) || closable(sale)));
    if (todo.length === 0) return;
    let chainTime: number;
    try {
      chainTime = await reader.blockTime(at);
    } catch (error) {
      log(`anchor seller: the confirmer could not read ${network.name} (${errorName(error)}); it tries again`);
      return;
    }
    for (const sale of todo) {
      if (options.closed()) return;
      try {
        const { transaction, payer } = partsOf(sale);
        const pastDeadline = chainTime > sale.request.validBefore + MPP_DEADLINE_MARGIN_SECONDS;
        // A refused or cancelled sale is closed only once its transaction can no longer be included.
        if (!open(sale) && !pastDeadline) continue;
        const receipt = await reader.receipt(transaction, at);
        if (options.closed()) return;
        const transfer = receipt === 'no_receipt' ? undefined : transferInReceipt(receipt, token, payer, payTo, sale.request.authorised);
        if (!open(sale)) {
          if (transfer && receipt !== 'no_receipt') {
            write(() => ledger.record(sale.id, 'late_payment', 'chain', { finalised: true, transaction, block: receipt.block, amount: sale.request.authorised }));
            log(`anchor seller: ${sale.id} was ${sale.state}, and its transaction paid this seller anyway, in ${transaction}: someone else sent it. Nothing was delivered; it is owed back`);
          } else {
            write(() => ledger.record(sale.id, 'expired_unused', 'chain', { finalised: true }));
          }
          continue;
        }
        if (transfer && receipt !== 'no_receipt') {
          write(() => ledger.move(sale.id, 'confirmed', 'chain', { transaction, logIndex: transfer.logIndex, block: receipt.block, finalised: true, settled: sale.request.authorised }));
          log(`anchor seller: ${sale.id} confirmed on ${network.name}, in ${transaction}`);
          if (!sale.delivered && !sale.facts.includes('delivery_failed')) {
            write(() => ledger.record(sale.id, 'delivery_failed', 'proxy', { note: 'paid, and nothing was delivered' }));
            log(`anchor seller: ${sale.id} was paid over MPP and nothing was delivered: listed by sell earnings, and owed back`);
          }
          options.sold(sale);
          continue;
        }
        // No transfer. With a receipt, the transaction ran and did not pay: one signed transaction is included at most once.
        if (receipt === 'no_receipt' && !pastDeadline) continue;
        const why = receipt === 'no_receipt' ? 'its transaction was never included, and its deadline has passed' : 'its transaction was included without the transfer to this seller';
        if (sale.state === 'claimed') {
          write(() => ledger.move(sale.id, 'unconfirmed', 'chain', { finalised: true, transaction, note: why }));
          const claimed = `${sale.request.facilitator} showed a receipt with the transfer in ${transaction}, and at the final block ${why}`;
          log(`anchor seller: ${sale.id} ended UNCONFIRMED (settlement_unconfirmed): ${claimed}. ${sale.delivered ? 'Its answer was sent.' : 'Nothing was delivered.'} It is not counted in earnings`);
          stop(`Sale ${sale.id} ended unconfirmed: ${claimed}.`);
        } else {
          write(() => ledger.move(sale.id, 'failed', 'chain', { finalised: true, note: why }));
          log(`anchor seller: ${sale.id} failed on ${network.name}: ${why}. Nothing moved to this seller`);
        }
      } catch (error) {
        if (options.closed()) return;
        log(`anchor seller: the confirmer could not decide ${sale.id} (${errorName(error)}); it tries again`);
      }
    }
  };

  return {
    network,
    ready: becomeReady,
    readyNow,
    isReady: () => ready,
    challenge,
    sell,
    confirmOnce,
    close: () => ledger.close(),
  };
}

/** The transaction hash of the bytes a credential carries, or undefined when it carries none that can be hashed. Believes nothing. */
function earlyTransaction(authorization: string): string | undefined {
  const parsed = parseCredential(authorization);
  if (!parsed.ok) return undefined;
  const signature = parsed.credential.payload.signature;
  if (typeof signature !== 'string' || !/^0x(?:[0-9a-fA-F]{2}){1,1024}$/.test(signature)) return undefined;
  return keccak256(signature.toLowerCase() as Hex);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown';
  }
}
