/**
 * Anchor for plain code: fetch a URL, and pay for it if it asks to be paid.
 *
 *   const anchor = await openAnchor();
 *   const response = await anchor.fetch('https://example.com/report', { maxAmount: '0.01' });
 *   console.log(await response.text());
 *   await anchor.close();
 *
 * It is the payment server without the protocol. It reads the same settings,
 * loads the same signed rule, keeps the same ledger, pays through the same
 * engine and asks the same separate signer for each signature. It holds no
 * wallet key and no key that signs a rule, and nothing given to `fetch`
 * reaches the rule.
 *
 *   A URL that does not ask for payment   is returned as it came. Nothing is
 *                                         recorded.
 *   A URL that asks for payment           is paid once, if the price is at
 *                                         most `maxAmount` and the rule
 *                                         allows the recipient and the
 *                                         amount. The paid response comes
 *                                         back.
 *   Anything else                         throws `PaymentError`, which says
 *                                         whether money moved.
 *
 * A call with an `idempotencyKey` that already has a payment makes no
 * request and no payment. It hands back what that payment bought, read from
 * the file it was kept in and checked against the hash the ledger recorded.
 * A key belongs to the URL it paid for: given with another URL it throws,
 * unpaid.
 *
 * The paid response is written to disk, whole, before it is handed over, in
 * `.anchor/responses/` beside the ledger. What is returned is read from
 * that file: its status is 200 and its content type is the one it was saved
 * as. Other headers of the seller's answer are not kept.
 *
 * Only GET, and only on a test network. Where funds are real, payments are
 * made by the payment server and by nothing else.
 */
import { createHash } from 'node:crypto';
import { openAsBlob, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Ledger, loadPolicyForStart, unitsFromDecimal, type Payment } from '@withanchor/core';
import { approvalsDir, ConfigError, keptFileFor, loadConfig, mediaTypeOfKept, PaymentService, readApprovals, RESPONSES_FOLDER, signerLink, type PayAnswer } from '@withanchor/mcp';
import { chainReaderFor, type ChainReader } from '@withanchor/x402';

export interface AnchorOptions {
  /** The settings: the ones the payment server reads (see its `config.ts`). Default: this process's environment. */
  env?: Record<string, string | undefined>;
  /** How the seller is reached. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** How the chain is read, for recovery. Default: the network's RPC endpoint. */
  chain?: ChainReader;
  /** Where log lines go. Default: nowhere. Never a key. */
  log?: (line: string) => void;
  /** Give up on the seller after this long. Default 30 seconds. */
  httpTimeoutMs?: number;
  /** Give up waiting for a payment's outcome after this long, and record it as unknown. Default 60 seconds. */
  submitTimeoutMs?: number;
}

export interface FetchOptions {
  /** The most to pay, in whole tokens, as a decimal string such as `"0.05"`. A string, not a number: an amount never passes through a float. */
  maxAmount: string;
  /**
   * One key, one payment. A second call with the same key does not pay
   * again: it returns what the first one bought. A key is for one URL; with
   * another URL it is an error, and nothing is paid. Left out, every call
   * that meets a price is a new payment.
   */
  idempotencyKey?: string;
}

/** What was paid for a response. */
export interface PaymentInfo {
  /** The payment's id in the ledger. */
  reference: string;
  state: Payment['state'];
  /** The price as people write it, e.g. `0.01`. */
  price: string;
  asset: string;
  /** The same price in the token's smallest unit. */
  amountUnits: string;
  payTo: string;
  /** The provider's own reference: for x402, the transaction hash once one is known. */
  providerReference?: string;
  /** True when the idempotency key already had this payment and nothing was paid now. */
  replayed: boolean;
  /** Where the whole response is kept. */
  file?: string;
  /** SHA-256 of the response, in hex. */
  sha256?: string;
}

/** A response, with the payment that bought it. `payment` is absent when the URL asked for none. */
export type PaidResponse = Response & { payment?: PaymentInfo };

/**
 * The URL asked for payment and no paid response can be handed over.
 *
 * `paid` says which side of the line this is. False: nothing was paid, and
 * it is safe to try again with a new key. True: the money moved, or may
 * have, and the content is not here; paying again would pay twice.
 */
export class PaymentError extends Error {
  readonly state: PayAnswer['state'];
  /** True when money moved or may have moved. */
  readonly paid: boolean;
  readonly reason?: string;
  /** The payment's id in the ledger, when one was recorded. */
  readonly reference?: string;
  /** Where what did arrive is kept, when some of it did. */
  readonly file?: string;
  /**
   * Set when the payment was refused for want of a person's approval and for
   * nothing else: the command a person runs at a terminal to approve this
   * one payment. After it, fetch again with a new key or none: a key that
   * was refused stays refused.
   */
  readonly approveWith?: string;
  constructor(message: string, about: { state: PayAnswer['state']; paid: boolean; reason?: string; reference?: string; file?: string; approveWith?: string }) {
    super(message);
    this.name = 'PaymentError';
    this.state = about.state;
    this.paid = about.paid;
    this.reason = about.reason;
    this.reference = about.reference;
    this.file = about.file;
    this.approveWith = about.approveWith;
  }
}

export interface Anchor {
  /** Fetch a URL with GET, paying for it under the rule if it asks, at most `maxAmount`. */
  fetch(url: string, options: FetchOptions): Promise<PaidResponse>;
  /** Ask the chain once more about anything still open, then let go of the ledger. */
  close(): Promise<void>;
}

/** States in which the money has moved or may have: not to be paid for again. */
const MAY_HAVE_PAID = new Set<PayAnswer['state']>(['authorized', 'submitting', 'unknown', 'submitted', 'completed']);

function checked(url: unknown, options: unknown): { url: string; maxAmount: string; idempotencyKey?: string } {
  if (typeof url !== 'string' || url.length > 2048) throw new TypeError('anchor.fetch: the URL must be a string');
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new TypeError('anchor.fetch: the URL must be an http or https URL');
  if (typeof options !== 'object' || options === null) throw new TypeError('anchor.fetch: give { maxAmount }, the most to pay, as a decimal string such as "0.05"');
  const extra = Object.keys(options).filter((key) => key !== 'maxAmount' && key !== 'idempotencyKey');
  // A method, a body or headers would be dropped without a word otherwise.
  if (extra.length > 0) throw new TypeError(`anchor.fetch: takes only maxAmount and idempotencyKey, not ${extra.slice(0, 3).join(', ')}. It makes GET requests`);
  const { maxAmount, idempotencyKey } = options as Record<string, unknown>;
  // A number is refused even when it looks harmless: amounts never pass through a float.
  if (typeof maxAmount !== 'string' || maxAmount.length > 60 || !/^\d+(\.\d+)?$/.test(maxAmount)) {
    throw new TypeError('anchor.fetch: maxAmount must be a decimal number written as a string, such as "0.05"');
  }
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !/^[\x21-\x7E]{1,200}$/.test(idempotencyKey))) {
    throw new TypeError('anchor.fetch: idempotencyKey must be 1 to 200 printable characters with no spaces');
  }
  return { url, maxAmount, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) };
}

/**
 * Open Anchor with the payment server's settings. Checks the rule, opens the
 * ledger, and asks the chain about every payment an earlier run left open
 * before it returns.
 *
 * Throws `ConfigError` for settings that cannot be used, and `PolicyNotUsable`
 * for a rule that is expired, edited or signed by another key.
 */
export async function openAnchor(options: AnchorOptions = {}): Promise<Anchor> {
  const config = loadConfig(options.env ?? process.env);
  const { network } = config;
  const { token } = network;
  if (network.realFunds) {
    throw new ConfigError(`on ${network.name} funds are real, and real funds are paid by the payment server only. This wrapper pays on a test network`);
  }
  const log = options.log ?? (() => {});
  const doFetch = options.fetch ?? fetch;
  const httpTimeoutMs = options.httpTimeoutMs ?? 30_000;
  // Beside the ledger, wherever this process was started.
  const responsesDir = join(dirname(resolve(config.ledgerPath)), RESPONSES_FOLDER);

  const ledger = new Ledger(config.ledgerPath, network);
  const closing = new AbortController();
  let service: PaymentService;
  try {
    const { signedPolicy, publicKey } = loadPolicyForStart({ policyPath: config.policyFile, publicKeyPath: config.publicKeyFile, ledger });
    if (signedPolicy.policy.asset !== token.label) throw new ConfigError(`the rule is for the asset ${signedPolicy.policy.asset}, but ${network.name} is paid in ${token.label}`);
    const link = signerLink({ url: config.signerUrl, network, signedPolicy, publicKey, signal: closing.signal });
    service = new PaymentService({
      signer: link.signer,
      signerReady: link.ready,
      chain: options.chain ?? chainReaderFor(network, config.rpcUrl),
      ledger,
      developerPublicKey: publicKey,
      signedPolicy,
      network: network.id,
      asset: token.address,
      assetLabel: token.label,
      decimals: token.decimals,
      recoverEveryMs: config.recoverEveryMs,
      maxContentBytes: config.maxContentBytes,
      maxResponseBytes: config.maxResponseBytes,
      responsesDir,
      // What a person approved at a terminal, in the folder beside the rule. Read before each payment.
      approvals: () => readApprovals(approvalsDir(config.policyFile)),
      fetch: doFetch,
      httpTimeoutMs,
      ...(options.submitTimeoutMs ? { submitTimeoutMs: options.submitTimeoutMs } : {}),
      log,
    });
    await service.start();
  } catch (error) {
    closing.abort();
    ledger.close();
    throw error;
  }

  const info = (answer: PayAnswer, file?: string): PaymentInfo => ({
    reference: answer.reference!,
    state: answer.state as Payment['state'],
    price: answer.price!,
    asset: answer.asset!,
    amountUnits: answer.amount_units!,
    payTo: answer.pay_to!,
    ...(answer.provider_reference ? { providerReference: answer.provider_reference } : {}),
    replayed: answer.replayed === true,
    ...(file ? { file } : {}),
    ...(answer.sha256 ? { sha256: answer.sha256 } : {}),
  });

  const refuse = (answer: PayAnswer, message: string, file?: string): PaymentError =>
    new PaymentError(message, {
      state: answer.state,
      paid: MAY_HAVE_PAID.has(answer.state),
      ...(answer.reason ? { reason: answer.reason } : {}),
      ...(answer.reference ? { reference: answer.reference } : {}),
      ...(file ? { file } : {}),
      ...(answer.approve_with ? { approveWith: answer.approve_with } : {}),
    });

  /** Turn what `pay` said into the response, or into the error that says why there is none. */
  async function respond(answer: PayAnswer): Promise<PaidResponse> {
    const paid = answer.state === 'submitted' || answer.state === 'completed';
    if (!paid) {
      const why = answer.reason ? `: ${answer.reason}` : '';
      throw refuse(answer, MAY_HAVE_PAID.has(answer.state) ? `the payment's outcome is not known yet (${answer.state})${why}. Do not pay again for this` : `not paid (${answer.state})${why}`);
    }
    if (!answer.delivered) throw refuse(answer, 'paid, and the content did not arrive. Paying again would pay twice');
    if (answer.incomplete) throw refuse(answer, `paid, and the content is incomplete: ${answer.bytes_received} bytes arrived. Paying again would pay twice`, answer.file);

    let body: Blob | string;
    let file = answer.file;
    let contentType = answer.content_type;
    if (answer.replayed) {
      // Nothing was fetched now. What the payment bought is on disk under its reference, or it is nowhere.
      file = keptFileFor(responsesDir, answer.reference!);
      if (!file) throw refuse(answer, 'this key has already paid, and what it bought is not on disk any more. Paying again would pay twice');
      if (!answer.sha256 || createHash('sha256').update(readFileSync(file)).digest('hex') !== answer.sha256) {
        throw refuse(answer, 'this key has already paid, and the file kept for it is not what the ledger recorded. Paying again would pay twice', file);
      }
      contentType = mediaTypeOfKept(file);
      body = await openAsBlob(file);
    } else if (file) {
      body = await openAsBlob(file);
    } else if (answer.content !== undefined) {
      // It could not be written to disk, and it is small enough to have been kept in hand.
      body = answer.content;
    } else {
      throw refuse(answer, `paid, and the content could not be kept (${answer.save_error ?? 'not saved'}). Paying again would pay twice`);
    }
    const response: PaidResponse = new Response(body, { status: 200, headers: { 'content-type': contentType ?? 'application/octet-stream' } });
    Object.defineProperty(response, 'payment', { value: info(answer, file), enumerable: true });
    return response;
  }

  /**
   * A key belongs to the URL it paid for. Given with another URL it buys
   * nothing and hands nothing back: one URL's content under another's name
   * would be a wrong answer with a receipt.
   */
  function forAnotherUrl(key: string | undefined, url: string): PaymentError | undefined {
    const known = key === undefined ? undefined : ledger.findByKey(key);
    const resource = known?.request.resource;
    if (!known || resource === undefined || resource === url) return undefined;
    const reason = 'this idempotency key already has a payment, for another URL. One key is one payment: use another key for another URL';
    return new PaymentError(`not paid: ${reason}`, { state: 'not_paid', paid: false, reason, reference: known.id });
  }

  let closed = false;

  return {
    async fetch(url, fetchOptions) {
      const given = checked(url, fetchOptions);
      if (closed) throw new Error('anchor.fetch: this Anchor has been closed');
      // The amount must be one the token can express, before anything is asked of anyone.
      if ((given.maxAmount.split('.')[1] ?? '').length > token.decimals) throw new TypeError(`anchor.fetch: maxAmount has more than ${token.decimals} decimal places`);
      if (BigInt(unitsFromDecimal(given.maxAmount, token.decimals)) <= 0n) throw new TypeError('anchor.fetch: maxAmount must be above zero');
      const key = given.idempotencyKey === undefined ? {} : { idempotencyKey: given.idempotencyKey };

      // A key that has a payment gets that payment. The seller is not asked anything.
      if (given.idempotencyKey !== undefined && ledger.findByKey(given.idempotencyKey)) {
        const other = forAnotherUrl(given.idempotencyKey, given.url);
        if (other) throw other;
        return respond(await service.pay(given.url, given.maxAmount, key));
      }

      // Ask, unpaid. Whatever is not a request for payment is the answer.
      const first = await doFetch(given.url, { signal: AbortSignal.timeout(httpTimeoutMs) });
      if (first.status !== 402) return first;
      void first.body?.cancel().catch(() => {});

      const answer = await service.pay(given.url, given.maxAmount, key);
      // Another call got there with this key while this one was asking the price. Was it for this URL?
      const other = answer.replayed ? forAnotherUrl(given.idempotencyKey, given.url) : undefined;
      if (other) throw other;
      return respond(answer);
    },

    async close() {
      if (closed) return;
      closed = true;
      service.stop();
      // One more look at the chain for whatever is still open, and for the pass a payment started.
      await service.recover();
      closing.abort();
      ledger.close();
    },
  };
}

export { ConfigError } from '@withanchor/mcp';
export { PolicyNotUsable } from '@withanchor/core';
