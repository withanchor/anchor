/**
 * x402 adapter (protocol version 2, scheme `exact`, EVM, EIP-3009).
 *
 * The engine's "provider" here is a paid HTTP resource. The buyer signs an
 * EIP-3009 transfer authorisation; the seller hands it to its facilitator,
 * which broadcasts it. The buyer never talks to the facilitator.
 *
 * Two properties of EIP-3009 carry the whole recovery design:
 *
 *   1. An authorisation has a 32-byte nonce the token contract accepts once.
 *      The same signed payment can never move money twice.
 *   2. An authorisation has an expiry (`validBefore`). After it, an unused
 *      authorisation can never move money at all.
 *
 * So the chain, not the seller or the facilitator, answers "what happened?":
 *
 *   nonce used                     -> completed
 *   nonce unused, expiry passed    -> failed, with certainty
 *   nonce unused, expiry not yet   -> still unknown; ask again later
 *
 * For that to survive a crash, the nonce and the expiry bound are DERIVED from
 * the payment reference and the ledger's intent time. Nothing has to be saved
 * between signing and sending. The two things that cannot be derived, the
 * validity in force and the wallet that pays, are written to the ledger with
 * the intent, before anything is signed.
 *
 * Delivery is a separate fact, and a paid answer can be lost on the way. So a
 * third thing is written with the intent: a delivery secret, 32 random bytes.
 * From it and the reference comes the identifier the payment carries in
 * x402's `payment-identifier` extension, to a seller that declares that
 * extension. `redeliver` asks such a seller for the answer again, with the
 * identifier and no payment. It is given no signer, so it cannot pay.
 */
import { createHash, randomBytes } from 'node:crypto';
import { getAddress } from 'viem';
import { decimalFromUnits } from '@withanchor/core';
import type { DeliveryRecord, ProviderAdapter, ProviderCapabilities, RecoveryContext, ResourceCall, SignedApproval, StatusResult, SubmitRequest, SubmitResult } from '@withanchor/core';
import { fetchOnNewConnection } from './connection.ts';
import { otherCall, SENT_METHODS } from './method.ts';
import { networkWithId, UnknownNetwork, type X402Network } from './networks.ts';
import { refundPointerIn, type RefundPointer } from './refund.ts';
import { isObject, quoted, same } from './text.ts';

type Hex = `0x${string}`;

/**
 * Satisfied by a viem `LocalAccount`. The key itself never enters this file.
 *
 * `along` is what came with the payment and is not part of what is signed:
 * a person's approval, when the rule asked for one. A signer that checks
 * the rule for itself needs it to check that too; one that only holds a key
 * ignores it.
 */
export interface TypedDataSigner {
  address: Hex;
  signTypedData(
    args: {
      domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
      types: typeof AUTHORIZATION_TYPES;
      primaryType: 'TransferWithAuthorization';
      message: { from: Hex; to: Hex; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
    },
    along?: { approval?: SignedApproval },
  ): Promise<Hex>;
}

/** The facts recovery needs from the chain. See `chain.ts` for the real one. */
export interface ChainReader {
  authorizationUsed(token: Hex, authorizer: Hex, nonce: Hex): Promise<boolean>;
  /** Timestamp of the latest block, in seconds. Chain time, not local time. */
  latestBlockTime(): Promise<number>;
  /**
   * Hash of the transaction in which the token contract logged
   * `AuthorizationUsed(authorizer, nonce)`, searching blocks stamped between
   * `fromTime` and `toTime` (chain time, seconds, inclusive). Undefined if no
   * such event is in that range.
   */
  findAuthorizationUse(token: Hex, authorizer: Hex, nonce: Hex, fromTime: number, toTime: number): Promise<Hex | undefined>;
  /**
   * Whether `transaction` is the one in which the token contract logged
   * `AuthorizationUsed(authorizer, nonce)`: it succeeded, it is in a block
   * this reader reads, and that event, from that contract, is in its receipt.
   * False for any other transaction and for one the chain does not have.
   * It reads one receipt and searches no logs, so it also works on an
   * endpoint that refuses log searches.
   */
  authorizationUseIn(token: Hex, authorizer: Hex, nonce: Hex, transaction: Hex): Promise<boolean>;
  /**
   * Optional. How much of `token` the wallet `owner` holds now, in the
   * token's smallest unit. Asked before a payment is signed, so that a wallet
   * that cannot cover the price is told so at once. It decides no payment's
   * outcome: a reader without it, or one that fails or is slow, only means
   * the question is not asked.
   */
  balanceOf?(token: Hex, owner: Hex): Promise<bigint>;
  /**
   * Optional; the seller asks it. Where in `transaction` the token contract
   * moved exactly `value` from `from` to `to` while using the authorisation
   * `(from, nonce)`: the transaction succeeded, it is in a block this reader
   * reads, its block is the chain's block at that height, and its receipt
   * holds both `AuthorizationUsed(from, nonce)` and `Transfer(from, to,
   * value)` logged by `token`.
   *
   * `'no_receipt'` when the chain has no receipt for the transaction at a
   * block this reader reads: it is not mined yet, or (at the finalised
   * block) not yet that old. It may still be, so this says nothing about
   * the payment either way; asking again later may find it. Undefined when
   * there is a receipt and it does not show the transfer: the transaction
   * failed, its block is not the chain's, or its logs are not the sale's.
   * Throws when the chain could not be read: that is not an answer.
   *
   * `AuthorizationUsed` alone is not enough for a seller. A payer can sign a
   * second authorisation with the same nonce, to another address, and have it
   * executed first: the nonce is then used, and the seller is not paid.
   */
  transferIn?(token: Hex, from: Hex, to: Hex, value: string, nonce: Hex, transaction: Hex): Promise<TransferFound | 'no_receipt' | undefined>;
  /**
   * Optional; a refund is checked with it, by the seller that made it and by
   * the buyer it was made to (docs/refunds.md). Whether `transaction` shows
   * exactly `value` of `token` reaching `to`, and from whom: the transaction
   * succeeded, its block is the chain's block at that height, and its
   * receipt holds a `Transfer(from, to, value)` logged by `token`. It names
   * no authorisation, because a refund can be a plain transfer from any
   * wallet. When several logs fit, the first is the one given.
   *
   * Always read at the finalised block, on every network and whatever block
   * this reader reads everything else at: a ledger says a refund was made
   * only once that can no longer be undone.
   *
   * `'no_receipt'` when the chain has no receipt for the transaction at the
   * finalised block: it is not mined, or not yet that old. Asking again
   * later may find it. Undefined when there is a receipt and it does not
   * show such a transfer. Throws when the chain could not be read, or has
   * no finalised block to read at: that is not an answer.
   *
   * It proves the transfer and nothing about why it was made: the sender is
   * given so that the caller can say who it came from.
   */
  transferTo?(token: Hex, to: Hex, value: string, transaction: Hex): Promise<TransferReceived | 'no_receipt' | undefined>;
}

/** Where a transfer was found: the block of its transaction and the index of its `Transfer` log. */
export interface TransferFound {
  block: number;
  logIndex: number;
}

/** A transfer that reached an address: where it is, who sent it (lower case), and its block's time in seconds. */
export interface TransferReceived extends TransferFound {
  from: Hex;
  time: number;
}

/**
 * The key of a sale: one possible transfer, for ever. An EIP-3009 nonce can
 * be used once per payer on the token contract, so network, token, payer and
 * nonce together name exactly one. Lower case, joined by `|`.
 */
export function saleKey(network: string, token: string, payer: string, nonce: string): string {
  if (typeof network !== 'string' || !/^[a-z0-9-]+:[a-zA-Z0-9-]+$/.test(network)) throw new Error('saleKey: the network must be a CAIP-2 id');
  for (const [name, value] of [['token', token], ['payer', payer]] as const) {
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error(`saleKey: the ${name} must be an address`);
  }
  if (typeof nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) throw new Error('saleKey: the nonce must be 32 bytes in hex');
  return [network, token, payer, nonce].map((part) => part.toLowerCase()).join('|');
}

export const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

interface PaymentRequirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: { name?: string; version?: string; assetTransferMethod?: string; [key: string]: unknown };
}

interface PaymentRequired {
  x402Version: number;
  resource?: unknown;
  accepts: PaymentRequirements[];
  extensions?: unknown;
}

/** One way of paying that a seller offers, as the seller wrote it (cut to short printable text). */
export interface Offer {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
}

/**
 * What a paid URL asks for. Reading it commits to nothing: no signature is
 * made, nothing is written to a ledger, and the seller is asked the same
 * unpaid question any client would ask.
 *
 *   priced       the seller takes an `exact` payment in our asset on our network
 *   unavailable  it cannot be paid by this adapter. `cause` says which kind:
 *     not_payable  the URL answered without asking for payment
 *     unsupported  it asks for payment, but only in a version, scheme,
 *                  network or asset this adapter does not use, or it
 *                  declares that it is called in a way this adapter does
 *                  not call it: with another method than GET, or with a
 *                  request body
 *     error        no usable answer: unreachable, too slow, or requirements
 *                  that are missing or malformed
 */
export type Quote =
  | {
      status: 'priced';
      url: string;
      /** The price, in the asset's smallest unit. */
      amount: string;
      /** Who the seller asks to be paid, as a checksummed address. */
      destination: string;
      /** The token contract. */
      asset: string;
      /** CAIP-2 network. */
      network: string;
      scheme: 'exact';
      x402Version: number;
      /** Whether the seller declares the payment-identifier extension. */
      paymentIdentifier: boolean;
    }
  | {
      status: 'unavailable';
      url: string;
      cause: 'not_payable' | 'unsupported' | 'error';
      reason: string;
      x402Version?: number;
      /** For `unsupported`: what the seller does offer. */
      offered?: Offer[];
      /** For a seller that declares another HTTP method than the one sent: that method, upper case. */
      method?: string;
    };

export interface QuoteOptions {
  /** CAIP-2 network to pay on, e.g. `eip155:84532` for Base Sepolia. */
  network: string;
  /** Token contract to pay in on that network. */
  asset: string;
  /** How the seller is reached. Default: `fetchOnNewConnection`, a new connection for every request. */
  fetch?: typeof fetch;
  /** Give up on the seller after this long. Default 30 seconds. */
  httpTimeoutMs?: number;
}

/** What every adapter that pays by a signed EIP-3009 authorisation is built with. */
export interface Eip3009Options {
  signer: TypedDataSigner;
  chain: ChainReader;
  /**
   * CAIP-2 id of a network listed in `networks.ts`, e.g. `eip155:84532` for
   * Base Sepolia. Any other is refused when the adapter is built.
   */
  network: string;
  /** That network's token contract, as listed. Any other is refused too. */
  asset: Hex;
  /**
   * Longest an authorisation may stay valid, in seconds. Default 60. A shorter
   * value means an unpaid payment is confirmed `failed` sooner; it must leave
   * the facilitator time to broadcast. The value in force is written
   * to the ledger with each payment's intent, and recovery uses that recorded
   * value, so changing this setting never changes how an open payment is judged.
   */
  maxValiditySeconds?: number;
  /** Extra chain time to wait past expiry before declaring failure. */
  expiryMarginSeconds?: number;
  /**
   * How long to wait for the wallet's balance before a payment is signed.
   * Default 3 seconds. A balance that has not come by then is not waited
   * for: the payment goes on as if nobody had asked. Keep it well under the
   * engine's `submitTimeoutMs`: this wait is inside the call the engine
   * times, and a call that outlasts that is recorded as unknown.
   */
  balanceTimeoutMs?: number;
}

export interface X402Options extends Eip3009Options {
  /** How the seller is reached. Default: `fetchOnNewConnection`, a new connection for every request. */
  fetch?: typeof fetch;
  /**
   * Abort an HTTP call after this long. When it is not given, reading the
   * price is given 30 seconds, and the paid request is waited for until the
   * authorisation it carries has expired: a seller may settle at any moment
   * before that, and a buyer that has stopped waiting is charged for an
   * answer it is not there to receive. Give this only to wait less than that.
   */
  httpTimeoutMs?: number;
  /**
   * Called with the paid resource's response when the seller delivers it. If
   * it throws, the goods are taken not to have arrived. It may return what
   * arrived, measured: the size, the hash and whether it was all of it. That
   * is recorded with the delivery. The content itself is the caller's to keep.
   */
  onDelivered?: (reference: string, response: Response) => void | DeliveryRecord | Promise<void | DeliveryRecord>;
}

const b64encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const b64decode = <T>(value: string) => JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as T;
const declined = (reason: string): SubmitResult => ({ outcome: 'declined', reason });

/**
 * Why the seller says it did not settle, if it says. A refused verification
 * comes back as `error` in a fresh PAYMENT-REQUIRED header; a failed settlement
 * as `errorReason` in the PAYMENT-RESPONSE header.
 */
function refusalReason(response: Response, settle?: { errorReason?: unknown; errorMessage?: unknown }): string | undefined {
  if (settle?.errorReason) {
    const detail = settle.errorMessage && settle.errorMessage !== settle.errorReason ? ` (${quoted(settle.errorMessage)})` : '';
    return quoted(settle.errorReason) + detail;
  }
  const header = response.headers.get('PAYMENT-REQUIRED');
  if (!header) return undefined;
  try {
    const { error } = b64decode<{ error?: unknown }>(header);
    return error ? quoted(error) : undefined;
  } catch {
    return undefined;
  }
}

const PAYMENT_IDENTIFIER = 'payment-identifier';
/** How long an adapter of this package waits for an HTTP answer unless told otherwise. */
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_BALANCE_TIMEOUT_MS = 3000;
/**
 * The least a paid request is waited for when its authorisation has all but
 * expired by this machine's clock. It is sent all the same, since the two
 * clocks may differ, and this is time for the seller to refuse it.
 */
const LAST_WAIT_MS = 1000;

/** The promise's answer, or a rejection once `ms` have passed. The timer never outlives the answer. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

type Unreadable = { ok: false; cause: 'not_payable' | 'unsupported' | 'error'; reason: string; x402Version?: number; offered?: Offer[]; method?: string };
type Requirements = { ok: true; required: PaymentRequired; choice: PaymentRequirements } | Unreadable;

const unreadable = (cause: Unreadable['cause'], reason: string, more: { x402Version?: number; offered?: Offer[]; method?: string } = {}): Unreadable => ({
  ok: false,
  cause,
  reason,
  ...more,
});

/**
 * A request as `fetch` takes it: the method, the body and its content type,
 * with these headers. The unpaid question and the paid request are both made
 * here, so they are the same request.
 *
 * A plain GET adds nothing: it is sent exactly as it was before a POST could
 * be. A POST is not sent on to wherever a redirect points: the body, and the
 * signed payment with it, go to the URL that was asked for and nowhere else.
 */
function sending(call: ResourceCall | undefined, headers?: Record<string, string>): RequestInit {
  if (call === undefined || call.method === 'GET') return headers ? { headers } : {};
  const all: Record<string, string> = { ...headers };
  if (call.body !== undefined && call.contentType !== undefined) all['content-type'] = call.contentType;
  return { method: call.method, redirect: 'manual', headers: all, ...(call.body === undefined ? {} : { body: call.body as BodyInit }) };
}

/** Why a call cannot be sent by this adapter, or nothing if it can. Checked before anything is sent. */
function cannotSend(call: ResourceCall | undefined): string | undefined {
  if (call === undefined) return undefined;
  if (!SENT_METHODS.includes(call.method)) return `this adapter sends ${SENT_METHODS.join(' and ')} only`;
  if (call.method === 'GET' && call.body !== undefined) return 'a GET is sent with no body';
  return undefined;
}

/**
 * Ask a URL, unpaid, what it wants, and pick the option this adapter can pay.
 * Nothing is signed or sent beyond that one request, which carries no
 * payment, so every way this can go wrong is a certain "no money moved".
 * Paying and quoting both read the seller through here, by way of
 * `readToPay`, so they cannot disagree about what it said. `call` is how the
 * resource is called when that is not a plain GET.
 */
async function readRequirements(url: string, options: Required<QuoteOptions>, call?: ResourceCall): Promise<Requirements> {
  let target: URL | undefined;
  try {
    target = new URL(url);
  } catch {
    target = undefined;
  }
  if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) {
    return unreadable('error', 'could not read payment requirements: x402 needs an http or https URL');
  }

  let probe: Response;
  try {
    probe = await options.fetch(url, { ...sending(call), signal: AbortSignal.timeout(options.httpTimeoutMs) });
  } catch (error) {
    const name = (error as Error).name;
    const why = name === 'TimeoutError' || name === 'AbortError' ? `no answer within ${options.httpTimeoutMs} ms` : quoted((error as Error).message);
    return unreadable('error', `could not read payment requirements: ${why}`);
  }
  // Only the status and one header are needed. Let go of the body.
  void probe.body?.cancel().catch(() => {});
  if (probe.status !== 402) {
    const moved = call !== undefined && call.method !== 'GET' && probe.status >= 300 && probe.status < 400;
    return unreadable('not_payable', `resource did not ask for payment (HTTP ${probe.status})${moved ? `: a redirect is not followed for a ${call.method}` : ''}`);
  }
  const header = probe.headers.get('PAYMENT-REQUIRED');
  if (!header) return unreadable('error', '402 response has no PAYMENT-REQUIRED header');

  let required: unknown;
  try {
    required = b64decode<unknown>(header);
  } catch {
    required = undefined;
  }
  if (!isObject(required)) return unreadable('error', 'PAYMENT-REQUIRED header is not valid: expected base64-encoded JSON');
  const version = required.x402Version;
  if (version !== 2) {
    return unreadable('unsupported', `unsupported x402 version ${quoted(version)}`, typeof version === 'number' ? { x402Version: version } : {});
  }
  const accepts = Array.isArray(required.accepts) ? required.accepts.filter(isObject) : [];
  if (accepts.length === 0) return unreadable('error', 'PAYMENT-REQUIRED header lists no payment options');

  const found = accepts.find(
    (a) => a.scheme === 'exact' && a.network === options.network && typeof a.asset === 'string' && same(a.asset, options.asset),
  );
  if (!found) {
    // What the seller does offer is its own text: untrusted, so cut down before anyone sees it.
    const offered = accepts
      .slice(0, 8)
      .map((a) => ({ scheme: quoted(a.scheme), network: quoted(a.network), asset: quoted(a.asset), amount: quoted(a.amount) }));
    return unreadable('unsupported', `seller does not accept exact payments in this asset on ${options.network}`, { x402Version: 2, offered });
  }
  if (typeof found.amount !== 'string' || !/^\d+$/.test(found.amount)) {
    return unreadable('error', `PAYMENT-REQUIRED header is not valid: amount "${quoted(found.amount)}" is not a whole number of smallest units`);
  }
  if (typeof found.payTo !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(found.payTo)) {
    return unreadable('error', `PAYMENT-REQUIRED header is not valid: recipient "${quoted(found.payTo)}" is not an address`);
  }
  return { ok: true, required: required as unknown as PaymentRequired, choice: found as unknown as PaymentRequirements };
}

/**
 * What a new payment is read through, by `quote` and by `submit`: the
 * seller's requirements, and then the one question they do not answer. Is
 * the request this adapter sends the one the seller says it serves?
 *
 * A seller may ask for payment on a GET and declare, in the same 402 answer,
 * that the resource is called with POST or with a request body. Paying for
 * that GET could buy nothing, so it is refused here, where nothing is signed
 * yet. The same holds the other way round, for a POST to a seller that
 * declares GET. A seller that declares the method being sent, or declares
 * nothing, is read as before.
 *
 * Asking again for an answer already paid for does not come through here:
 * it sends no payment, so there is no money to protect, and the answer of a
 * payment made before this check must stay within reach.
 */
async function readToPay(url: string, options: Required<QuoteOptions>, call?: ResourceCall): Promise<Requirements> {
  const cannot = cannotSend(call);
  if (cannot !== undefined) return unreadable('unsupported', cannot);
  const read = await readRequirements(url, options, call);
  if (!read.ok) return read;
  const sent = call?.method ?? 'GET';
  const other = otherCall(read.required.extensions, sent);
  if (other === undefined) return read;
  return unreadable(
    'unsupported',
    `seller declares this URL is called with ${other.calledWith}, and this request is a ${sent}: a paid ${sent} could buy nothing, so it is not paid`,
    { x402Version: read.required.x402Version, ...(other.method === undefined ? {} : { method: other.method }) },
  );
}

/**
 * Read a paid URL's price without paying it. Signs nothing, writes nothing,
 * and never throws: a URL that cannot be paid comes back as `unavailable`
 * with the reason.
 *
 * `call` is how the resource will be called when it is paid for, when that
 * is not a plain GET: the price of a POST is asked with that POST, body and
 * all, and with no payment in it.
 */
export async function quote(url: string, options: QuoteOptions, call?: ResourceCall): Promise<Quote> {
  const read = await readToPay(
    url,
    {
      network: options.network,
      asset: options.asset,
      fetch: options.fetch ?? fetchOnNewConnection,
      httpTimeoutMs: options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    },
    call,
  );
  if (!read.ok) {
    const { ok: _ok, ...why } = read;
    return { status: 'unavailable', url, ...why };
  }
  const { extensions } = read.required;
  return {
    status: 'priced',
    url,
    amount: read.choice.amount,
    destination: getAddress(read.choice.payTo),
    asset: options.asset,
    network: options.network,
    scheme: 'exact',
    x402Version: read.required.x402Version,
    paymentIdentifier: isObject(extensions) && PAYMENT_IDENTIFIER in extensions,
  };
}

/**
 * The identifier a payment carries in x402's `payment-identifier` extension:
 * `ap_` and the SHA-256, in hex, of a fixed prefix, the payment's reference
 * and its delivery secret. 67 characters; the extension allows 16 to 128.
 *
 * Whoever holds it can fetch that one payment's answer from the seller, and
 * can do nothing else with it. The reference is not private (answers,
 * receipts and alerts show it), which is why the secret is in it. Nothing
 * prints, logs or records the identifier: it is worked out again, when it is
 * needed, from what the ledger holds.
 */
export function paymentIdentifierFor(reference: string, secret: string): string {
  // This prefix is permanent, like the one in `nonceFor`, and different from
  // it. A seller keeps a paid answer under this identifier: change the prefix
  // and no answer kept for a payment already made can be fetched again.
  return `ap_${createHash('sha256').update(`anchor/x402/payment-identifier/v1/${reference}/${secret}`).digest('hex')}`;
}

/** The name the delivery secret has in a payment's recovery context. */
const DELIVERY_SECRET = 'deliverySecret';

/** A payment's identifier, from what its ledger line holds. Undefined for a payment recorded with no secret: one from before there was one, or a transfer. */
function identifierOf(reference: string, context?: RecoveryContext): string | undefined {
  const secret = context?.[DELIVERY_SECRET];
  return typeof secret === 'string' && /^[0-9a-f]{64}$/.test(secret) ? paymentIdentifierFor(reference, secret) : undefined;
}

/** The extension's own schema, as x402's package declares it (`declarePaymentIdentifierExtension`). */
const PAYMENT_IDENTIFIER_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: { required: { type: 'boolean' }, id: { type: 'string', minLength: 16, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' } },
  required: ['required'],
} as const;

/**
 * What a buyer sends under the extension's name, or undefined when the
 * seller's 402 does not declare the extension: then nothing is sent. It is
 * built from the extension's fixed form, never from the seller's own text.
 */
function identifierExtension(declared: unknown, identifier: string): Record<string, unknown> | undefined {
  const extension = isObject(declared) ? declared[PAYMENT_IDENTIFIER] : undefined;
  if (!isObject(extension)) return undefined;
  const required = isObject(extension.info) && extension.info.required === true;
  return { [PAYMENT_IDENTIFIER]: { info: { required, id: identifier }, schema: PAYMENT_IDENTIFIER_SCHEMA } };
}

/** The longest a seller's word on how long it keeps answers is taken for: a week, the most Anchor's own seller keeps one. */
const MAX_KEPT_HOURS = 168;

/** How long the seller says it keeps paid answers, in hours, when its 402 says so in the `anchor` extension. Its own word, bounded. */
function keptHoursIn(declared: unknown): number | undefined {
  const anchor = isObject(declared) ? declared.anchor : undefined;
  const info = isObject(anchor) ? anchor.info : undefined;
  const redelivery = isObject(info) ? info.redelivery : undefined;
  const hours = isObject(redelivery) ? redelivery.keptHours : undefined;
  return typeof hours === 'number' && Number.isInteger(hours) && hours >= 1 ? Math.min(hours, MAX_KEPT_HOURS) : undefined;
}

export interface RedeliverOptions extends QuoteOptions {
  /** The payment whose answer is asked for: its id in the ledger. */
  reference: string;
  /** That payment's recovery context, exactly as the ledger recorded it. It holds the delivery secret. */
  context?: RecoveryContext;
  /**
   * Ask only if the seller still asks this recipient and this amount, in the
   * asset's smallest unit. Left out, it is asked whatever it asks now.
   */
  expect?: { destination: string; amount: string };
  /**
   * How the paid request was made, when it was not a plain GET: asking again
   * is that request again, with no payment in it. A POST's body is never
   * kept, so only a caller that has the same body in hand can give it. Left
   * out, a GET is sent.
   */
  call?: ResourceCall;
}

/**
 * What became of asking a seller for a paid answer again.
 *
 *   answer   the seller sent it. `response` is that answer, unread
 *   gone     410: the seller no longer has it, and will not. `reason` is the
 *            seller's own, cut short. `refund` is what it said of a refund,
 *            when it said anything: a pointer to check on the chain, never
 *            a fact (docs/refunds.md section 6)
 *   refused  402 or 409: the seller knows of no paid sale under this
 *            payment's identifier, or will not send its answer for this
 *            request. Asking again will say the same
 *   later    not now: the sale is still being settled (503), or the seller
 *            could not be reached or answered something else
 *   cannot   nothing was asked: the payment has no identifier, or the seller
 *            does not declare the extension, or it cannot be read, or it no
 *            longer asks what `expect` says
 *
 * `keptHours` is how long the seller says it keeps answers, when its 402
 * said so.
 */
export type Redelivery = (
  | { outcome: 'answer'; response: Response }
  | { outcome: 'gone'; reason: string; refund?: RefundPointer }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'later'; reason: string; retryAfterSeconds?: number }
  | { outcome: 'cannot'; reason: string }
) & { keptHours?: number };

/**
 * What an Anchor seller said when asked for a sale's status only.
 *
 *   refund   it says the sale is being refunded or was: `refund` is its
 *            pointer, to check on the chain, and `reason` its own words
 *   none     it knows the sale and speaks of no refund
 *   refused  it answered something that says nothing of a refund: it knows
 *            no such sale, or will not answer for this request
 *   later    not now: it could not be reached, or answered something else
 *   cannot   nothing was asked: the payment has no identifier, or the
 *            seller does not say it is an Anchor seller that keeps answers,
 *            or it no longer asks what `expect` says
 */
export type SaleStatus =
  | { outcome: 'refund'; refund: RefundPointer; reason: string }
  | { outcome: 'none' }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'later'; reason: string }
  | { outcome: 'cannot'; reason: string };

const REFUSAL_BYTES = 16 * 1024;

/**
 * What a seller said in the body of a refusal, if the body is JSON: its
 * `error`, its own text, cut short, and what it said of a refund, kept only
 * in the form each part has.
 */
async function saidIn(response: Response): Promise<{ error?: string; refund?: RefundPointer } | undefined> {
  try {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const pieces: Uint8Array[] = [];
    let size = 0;
    // A refusal is a sentence or two. Nothing past the first 16 KiB is read.
    while (size < REFUSAL_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      pieces.push(value);
      size += value.length;
    }
    void reader.cancel().catch(() => {});
    const said = JSON.parse(Buffer.concat(pieces).subarray(0, REFUSAL_BYTES).toString('utf8')) as unknown;
    if (!isObject(said)) return undefined;
    const refund = refundPointerIn(said);
    return { ...(typeof said.error === 'string' ? { error: quoted(said.error) } : {}), ...(refund === undefined ? {} : { refund }) };
  } catch {
    return undefined;
  }
}

/**
 * Ask a seller again for the answer a payment already paid for. Free: what
 * is sent is the ordinary paid request with the payment's identifier and an
 * EMPTY payment. There is no authorisation and no signature in it, and this
 * function is given nothing that could make one: no signer, no key and no
 * chain. It writes nothing and moves no payment; what to do with the answer
 * is the caller's.
 *
 * The seller's price is read first, as for any payment. Only a seller whose
 * 402 declares the `payment-identifier` extension is sent the identifier;
 * for any other, nothing more is sent. Never throws.
 */
export async function redeliver(url: string, options: RedeliverOptions): Promise<Redelivery> {
  return reask(url, options, false);
}

/**
 * Ask an Anchor seller what became of a sale, and for nothing else
 * (docs/redelivery.md, "Asking for the sale's status only"). It is the
 * re-ask `redeliver` makes, with one mark more: `ask: "status"` under the
 * `anchor` extension. An Anchor seller answers it with no content, and does
 * not count it as sending the answer again.
 *
 * Only a seller whose 402 says it is an Anchor seller that keeps answers is
 * asked. Any other would take the request for an ordinary re-ask and send
 * the content, so it is sent nothing. Like `redeliver`, this is given
 * nothing that could pay, writes nothing, and never throws. A refund it
 * reports is the seller's word: the caller checks the chain (`checkRefund`).
 */
export async function askSaleStatus(url: string, options: RedeliverOptions): Promise<SaleStatus> {
  const result = await reask(url, options, true);
  switch (result.outcome) {
    case 'answer':
      // No content was asked for. Whatever came is not read.
      void result.response.body?.cancel().catch(() => {});
      return { outcome: 'none' };
    case 'gone':
      return result.refund === undefined ? { outcome: 'refused', reason: result.reason } : { outcome: 'refund', refund: result.refund, reason: result.reason };
    case 'refused':
      return { outcome: 'refused', reason: result.reason };
    case 'later':
      return { outcome: 'later', reason: result.reason };
    default:
      return { outcome: 'cannot', reason: result.reason };
  }
}

/** The re-ask, as `redeliver` and `askSaleStatus` send it. `statusOnly`: marked as a question about the sale, and sent to an Anchor seller only. */
async function reask(url: string, options: RedeliverOptions, statusOnly: boolean): Promise<Redelivery> {
  const identifier = identifierOf(options.reference, options.context);
  if (identifier === undefined) return { outcome: 'cannot', reason: 'this payment has no delivery secret on record, so it has no identifier to ask with' };
  const doFetch = options.fetch ?? fetchOnNewConnection;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;

  const cannot = cannotSend(options.call);
  if (cannot !== undefined) return { outcome: 'cannot', reason: cannot };
  // Not `readToPay`: what is sent below pays nothing, whatever method the seller declares.
  const read = await readRequirements(url, { network: options.network, asset: options.asset, fetch: doFetch, httpTimeoutMs }, options.call);
  if (!read.ok) return read.cause === 'error' ? { outcome: 'later', reason: read.reason } : { outcome: 'cannot', reason: read.reason };
  const { required, choice } = read;
  const kept = keptHoursIn(required.extensions);
  const more = kept === undefined ? {} : { keptHours: kept };
  const extensions = identifierExtension(required.extensions, identifier);
  if (extensions === undefined) return { outcome: 'cannot', reason: 'the seller does not declare the payment-identifier extension, so it is not sent an identifier', ...more };
  // A seller that does not know the question would send the content. Anchor's seller says how long it keeps answers; no other is asked.
  if (statusOnly && kept === undefined) {
    return { outcome: 'cannot', reason: 'the seller does not say it is an Anchor seller that keeps answers, so it is not asked for a status: another seller would send the content' };
  }
  const { expect } = options;
  if (expect !== undefined && (!same(choice.payTo, expect.destination) || BigInt(choice.amount) !== BigInt(expect.amount))) {
    return { outcome: 'cannot', reason: 'the seller no longer asks the recipient and price this payment was made for', ...more };
  }

  // The paid request, with nothing that pays: an empty payment and the identifier.
  const asked = { x402Version: 2, resource: required.resource, accepted: choice, payload: {}, extensions: statusOnly ? { ...extensions, anchor: { info: { ask: 'status' } } } : extensions };
  let response: Response;
  try {
    response = await doFetch(url, { ...sending(options.call, { 'PAYMENT-SIGNATURE': b64encode(asked) }), signal: AbortSignal.timeout(httpTimeoutMs) });
  } catch (error) {
    const name = (error as Error).name;
    return { outcome: 'later', reason: name === 'TimeoutError' || name === 'AbortError' ? `no answer within ${httpTimeoutMs} ms` : 'the seller could not be reached', ...more };
  }
  if (response.ok) return { outcome: 'answer', response, ...more };

  const body = await saidIn(response);
  const said = body?.error ?? refusalReason(response) ?? `HTTP ${response.status}`;
  if (response.status === 410) return { outcome: 'gone', reason: said, ...(body?.refund === undefined ? {} : { refund: body.refund }), ...more };
  if (response.status === 402 || response.status === 409) return { outcome: 'refused', reason: said, ...more };
  const retry = Number(response.headers.get('retry-after'));
  const retryAfterSeconds = response.status === 503 && Number.isInteger(retry) && retry >= 1 && retry <= 3600 ? retry : undefined;
  return { outcome: 'later', reason: said, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }), ...more };
}

/** One reference, one nonce, always. This is what makes recovery possible. */
export function nonceFor(reference: string): Hex {
  // This prefix is part of every payment's identity. Never change it, not even
  // for a rename: recovery of past payments recomputes the nonce from it.
  return `0x${createHash('sha256').update(`anchor/x402/v1/${reference}`).digest('hex')}`;
}

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/**
 * How far this machine's clock may run ahead of chain time. An authorisation
 * is valid from this long before the intent time, and the search for its
 * settlement reaches back as far.
 */
const CLOCK_SKEW_SECONDS = 600;
/** The settlement is first looked for from this long before the intent time. */
const LIKELY_SKEW_SECONDS = 5;
/** What a transaction hash looks like. Anything else a seller reports is not looked up as one. */
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/;

export const DEFAULT_MAX_VALIDITY_SECONDS = 60;
/**
 * The validity assumed for a payment whose ledger entry records none. Every
 * payment written before the validity was recorded was signed under the old
 * default of 300 seconds. Permanent, like the nonce prefix: lowering it could
 * declare an old payment failed while it can still settle.
 */
export const LEGACY_MAX_VALIDITY_SECONDS = 300;

/** A signed authorisation as it is written into an x402 payment payload: every number as text. */
export interface SignedAuthorization {
  signature: Hex;
  authorization: { from: Hex; to: Hex; value: string; validAfter: string; validBefore: string; nonce: Hex };
}

/**
 * What the adapters of this package share: everything a payment's outcome
 * is judged by. The x402 adapter and the transfer adapter differ in who is
 * handed the signed authorisation, and in nothing that comes after.
 *
 * An engine asks its one adapter about every open payment in its ledger,
 * whichever adapter made it. A ledger can hold purchases and transfers, so
 * either adapter may be asked about the other's payments. That is safe only
 * because both answer from this one piece of code: the nonce, the wallet,
 * the expiry, the status and the settlement lookup are here and nowhere
 * else. An adapter that extends this class does not override them. A test
 * holds the two to one answer.
 */
export abstract class Eip3009Adapter implements ProviderAdapter {
  /** Written to the ledger with each payment's intent: which adapter sent it. */
  abstract readonly name: string;
  readonly capabilities: ProviderCapabilities = {
    // The token contract accepts each nonce once, so the same payment cannot settle twice.
    idempotentSubmit: true,
    // getStatus never answers `not_found` to mean "never received"; it uses expiry instead.
    authoritativeStatus: false,
  };

  /**
   * The network this adapter pays on, from the fixed list in `networks.ts`.
   * The engine checks it against the network its ledger is bound to.
   */
  readonly network: X402Network;
  protected readonly signer: TypedDataSigner;
  protected readonly chain: ChainReader;
  protected readonly chainId: number;
  protected readonly asset: Hex;
  protected readonly maxValiditySeconds: number;
  protected readonly expiryMarginSeconds: number;
  protected readonly balanceTimeoutMs: number;

  constructor(options: Eip3009Options) {
    if (!/^eip155:\d+$/.test(options.network)) throw new Error(`x402 adapter supports eip155 networks only, got ${quoted(options.network)}`);
    // An adapter exists only for a network on the list, paying in that
    // network's own token. Whether its money is real is the list's to say,
    // never the caller's.
    const network = networkWithId(options.network);
    if (!network) throw new UnknownNetwork(`unknown network "${quoted(options.network).slice(0, 60)}": it is not one this adapter pays on`);
    if (typeof options.asset !== 'string' || !same(options.asset, network.token.address)) {
      throw new Error(`${quoted(options.asset)} is not the ${network.token.label} contract on ${network.name}, which is ${network.token.address}`);
    }
    this.signer = options.signer;
    this.chain = options.chain;
    this.network = network;
    this.chainId = network.chainId;
    this.asset = network.token.address;
    this.maxValiditySeconds = options.maxValiditySeconds ?? DEFAULT_MAX_VALIDITY_SECONDS;
    if (!Number.isInteger(this.maxValiditySeconds) || this.maxValiditySeconds <= 0) {
      throw new Error(`maxValiditySeconds must be a whole number of seconds above zero, got ${options.maxValiditySeconds}`);
    }
    this.expiryMarginSeconds = options.expiryMarginSeconds ?? 30;
    // The margin decides when an unused authorisation is called failed. One that is not a
    // number would make every such payment failed at once.
    if (!Number.isFinite(this.expiryMarginSeconds) || this.expiryMarginSeconds < 0) {
      throw new Error(`expiryMarginSeconds must be a number of seconds, zero or more, got ${options.expiryMarginSeconds}`);
    }
    this.balanceTimeoutMs = options.balanceTimeoutMs ?? DEFAULT_BALANCE_TIMEOUT_MS;
  }

  abstract submit(request: SubmitRequest): Promise<SubmitResult>;

  /**
   * Stored in the ledger with the intent, before anything is signed or sent.
   * These two decide every payment's outcome, and are the same for every
   * adapter of this package.
   */
  recoveryContext(): RecoveryContext {
    return { maxValiditySeconds: this.maxValiditySeconds, payer: this.signer.address };
  }

  /**
   * The wallet whose nonce decides a payment's outcome: the one the ledger
   * recorded with the intent. Recovery only reads the chain, which needs no
   * key, so it asks about that wallet even if this adapter now holds another.
   * An entry with no record, from before the payer was stored, can only be
   * given the wallet held now.
   */
  protected payerOf(context?: RecoveryContext): Hex {
    const value = context?.payer;
    return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) ? (value as Hex) : this.signer.address;
  }

  /** The validity recorded for a payment, or undefined if its ledger entry has none. */
  protected static recordedValidity(context?: RecoveryContext): number | undefined {
    const value = context?.maxValiditySeconds;
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
  }

  /**
   * The longest a payment's authorisation can have been valid for: what the
   * ledger recorded, or for an entry with no record, the larger of the old
   * default and today's setting.
   */
  protected validityBound(context?: RecoveryContext): number {
    return Eip3009Adapter.recordedValidity(context) ?? Math.max(LEGACY_MAX_VALIDITY_SECONDS, this.maxValiditySeconds);
  }

  /**
   * Why the wallet cannot cover this payment, or undefined when it can.
   *
   * Asked while nothing is signed yet, so a wallet that is short is a certain
   * "no money moved". Without this the payment would be signed, refused by
   * the seller's facilitator, and left `unknown` until its authorisation
   * expired, which is the slow way to learn that a wallet is empty.
   *
   * It only ever stops a payment on a balance that was read and is too low.
   * A reader that cannot say, an endpoint that fails and one that is slow
   * all come back as undefined: someone else's outage does not stop a
   * payment, and the payment goes on exactly as it did before this was asked.
   *
   * `needed` says what the amount is, for the sentence: a price, or an
   * amount to send.
   */
  protected async shortOfFunds(payer: Hex, amount: bigint, needed: (shown: string) => string = (shown) => `the price of ${shown}`): Promise<string | undefined> {
    if (!this.chain.balanceOf) return undefined;
    let held: bigint;
    try {
      held = await within(this.chain.balanceOf(this.asset, payer), this.balanceTimeoutMs);
    } catch {
      return undefined;
    }
    if (typeof held !== 'bigint' || held >= amount) return undefined;
    const { label, decimals } = this.network.token;
    const shown = (units: bigint) => `${decimalFromUnits(units.toString(), decimals)} ${label}`;
    return `the wallet ${payer} holds ${shown(held)} on ${this.network.name}, less than ${needed(shown(amount))}. Nothing was signed`;
  }

  /**
   * Sign the one authorisation a payment has. Every signed value is derived
   * from the payment's reference and its intent time, so recovery can
   * compute them again: the nonce is `nonceFor(reference)`, and the
   * authorisation is valid from `CLOCK_SKEW_SECONDS` before the intent time
   * until `validity` seconds after it. `validity` must never be longer than
   * the validity the ledger recorded, or recovery could give up too early.
   *
   * Nothing has left this machine when this returns, whatever it returns. A
   * signer that refuses, is not there or fails comes back as `refused`,
   * with the sentence to decline the payment with.
   */
  protected async authorise(request: SubmitRequest, to: Hex, value: bigint, validity: number): Promise<SignedAuthorization | { refused: string }> {
    const intent = seconds(request.intentAt);
    const { eip712Name, eip712Version } = this.network.token;
    const authorization = {
      from: this.signer.address,
      to,
      value,
      validAfter: BigInt(intent - CLOCK_SKEW_SECONDS),
      validBefore: BigInt(intent + validity),
      nonce: nonceFor(request.reference),
    };
    let signature: Hex;
    try {
      signature = await this.signer.signTypedData(
        {
          domain: { name: eip712Name, version: eip712Version, chainId: this.chainId, verifyingContract: this.asset },
          types: AUTHORIZATION_TYPES,
          primaryType: 'TransferWithAuthorization',
          message: authorization,
        },
        // The approval the engine let this payment through on, for a signer that checks it again.
        request.approval === undefined ? undefined : { approval: request.approval },
      );
    } catch (error) {
      return { refused: `could not sign the authorisation: ${(error as Error).message}` };
    }
    return {
      signature,
      authorization: {
        from: authorization.from,
        to: authorization.to,
        value: authorization.value.toString(),
        validAfter: authorization.validAfter.toString(),
        validBefore: authorization.validBefore.toString(),
        nonce: authorization.nonce,
      },
    };
  }

  async getStatus(reference: string, intentAt: string, context?: RecoveryContext): Promise<StatusResult> {
    const nonce = nonceFor(reference);
    const payer = this.payerOf(context);
    const used = () => this.chain.authorizationUsed(this.asset, payer, nonce);
    const completed: StatusResult = { status: 'completed', providerRef: `eip3009:${nonce}` };

    if (await used()) return completed;

    // Could it still execute? Only chain time counts, and only past the widest
    // expiry this payment could have been signed with, plus a margin.
    const deadline = seconds(intentAt) + this.validityBound(context) + this.expiryMarginSeconds;
    // Without a deadline nothing can be called expired. No answer leaves the payment unknown.
    // (A margin may be a part of a second, so the deadline need not be whole.)
    if (!Number.isFinite(deadline)) throw new Error('the intent time of this payment cannot be read, so whether its authorisation has expired cannot be judged');
    if ((await this.chain.latestBlockTime()) <= deadline) return { status: 'not_found' };

    // Expired. Look once more AFTER reading the time, so a settlement that
    // landed just before expiry cannot be missed between the two reads.
    if (await used()) return completed;
    return { status: 'failed', reason: 'authorisation expired without being used' };
  }

  /**
   * The transaction that used this payment's nonce, read from the token
   * contract's own `AuthorizationUsed` event. What the seller or the
   * facilitator said is never the answer. It is used in one way: the hash
   * that was reported says which receipt to read first, and that hash is
   * returned only if the receipt holds this payment's event. That costs one
   * receipt and no log search, which matters because some public endpoints
   * refuse log searches.
   *
   * If nothing was reported, or the reported transaction is not this
   * payment's, or its receipt could not be read, the logs are searched as
   * before. The transaction can only sit between the signing and the expiry,
   * so the likely range is searched first and the clock-skew allowance second.
   */
  async findSettlement(reference: string, intentAt: string, context?: RecoveryContext, reported?: string): Promise<string | undefined> {
    const nonce = nonceFor(reference);
    const intent = seconds(intentAt);
    const payer = this.payerOf(context);
    if (reported !== undefined && TRANSACTION_HASH.test(reported)) {
      const transaction = reported.toLowerCase() as Hex;
      try {
        if (await this.chain.authorizationUseIn(this.asset, payer, nonce, transaction)) return transaction;
      } catch {
        // The receipt could not be read. The search below does not depend on it.
      }
    }
    const find = (from: number, to: number) => this.chain.findAuthorizationUse(this.asset, payer, nonce, from, to);
    return (
      (await find(intent - LIKELY_SKEW_SECONDS, intent + this.validityBound(context))) ??
      (await find(intent - CLOCK_SKEW_SECONDS, intent - LIKELY_SKEW_SECONDS - 1))
    );
  }
}

export class X402Adapter extends Eip3009Adapter {
  readonly name = 'x402';
  private readonly fetch: typeof fetch;
  private readonly httpTimeoutMs: number;
  /** The caller's own limit for the paid request, when it gave one. */
  private readonly paidTimeoutMs: number | undefined;
  private readonly onDelivered?: X402Options['onDelivered'];

  constructor(options: X402Options) {
    super(options);
    this.fetch = options.fetch ?? fetchOnNewConnection;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.paidTimeoutMs = options.httpTimeoutMs;
    this.onDelivered = options.onDelivered;
  }

  /**
   * What the URL costs and who it pays, in this adapter's asset and network.
   * It does not use the signer and does not touch the chain or any ledger.
   */
  quote(url: string, call?: ResourceCall): Promise<Quote> {
    return quote(url, this.reading(), call);
  }

  private reading(): Required<QuoteOptions> {
    return { network: this.network.id, asset: this.asset, fetch: this.fetch, httpTimeoutMs: this.httpTimeoutMs };
  }

  /**
   * What the shared adapter records, and a delivery secret: 32 random bytes,
   * made here for each payment and written with its intent, so it is on disk
   * before anything is sent. It has no part in judging a payment: it only
   * names the payment's answer to the seller, through `paymentIdentifierFor`.
   * Nothing prints it. A transfer delivers nothing and has none.
   */
  override recoveryContext(): RecoveryContext {
    return { ...super.recoveryContext(), [DELIVERY_SECRET]: randomBytes(32).toString('hex') };
  }

  async submit(request: SubmitRequest): Promise<SubmitResult> {
    if (!request.resource) return declined('x402 needs the URL of the paid resource');
    // Never sign as a wallet other than the one the ledger recorded: recovery
    // would then watch a wallet that did not pay. Nothing has been sent yet.
    const payer = this.payerOf(request.context);
    if (!same(payer, this.signer.address)) {
      return declined(`the ledger records ${payer} as the payer, but this adapter signs as ${this.signer.address}`);
    }

    // ---- Phase 1: ask what the seller wants. Nothing is signed yet, so every
    // ---- failure in this phase is a certain "no money moved" and is declined.
    // The seller is asked with the request that will be paid for: the same method and the same body.
    const read = await readToPay(request.resource, this.reading(), request.call);
    if (!read.ok) return declined(read.reason);
    const { choice, required } = read;

    // The policy authorised one destination and one amount. The seller does not get to change either.
    if (!same(choice.payTo, request.destination)) {
      return declined(`seller asks to pay ${choice.payTo}, but ${request.destination} was authorised`);
    }
    if (BigInt(choice.amount) !== BigInt(request.amount)) {
      return declined(`seller asks for ${choice.amount}, but ${request.amount} was authorised`);
    }
    const method = choice.extra?.assetTransferMethod;
    if (method !== undefined && method !== 'eip3009') return declined(`unsupported transfer method ${method}`);
    const { name, version } = choice.extra ?? {};
    if (!name || !version) return declined('seller did not supply the token EIP-712 name and version');
    // The authorisation is signed over the token's own domain, which is known
    // for this network. A seller that states another would have its
    // facilitator check the signature against the wrong one.
    const { eip712Name, eip712Version } = this.network.token;
    if (name !== eip712Name || version !== eip712Version) {
      return declined(
        `seller states the token's signing domain as "${quoted(name).slice(0, 40)}" version "${quoted(version).slice(0, 20)}", ` +
          `but on ${this.network.name} it is "${eip712Name}" version "${eip712Version}"`,
      );
    }
    // Last of this phase, once the price is known to be the authorised one: can the wallet cover it?
    const short = await this.shortOfFunds(payer, BigInt(choice.amount));
    if (short !== undefined) return declined(short);

    // ---- Phase 2: sign. Every value is derived from the reference and the intent time.
    // Never sign for longer than the ledger says, or recovery could give up too early.
    // The seller's own limit caps it further, when the seller states a usable one.
    const sellerLimit = typeof choice.maxTimeoutSeconds === 'number' && choice.maxTimeoutSeconds >= 1 ? Math.floor(choice.maxTimeoutSeconds) : Infinity;
    const validity = Math.min(sellerLimit, Eip3009Adapter.recordedValidity(request.context) ?? this.maxValiditySeconds);
    const signed = await this.authorise(request, choice.payTo as Hex, BigInt(choice.amount), validity);
    if ('refused' in signed) return declined(signed.refused); // nothing left this machine
    // The payment's identifier goes with it to a seller whose 402 declares the extension, and to no other.
    // A seller that keeps paid answers can then send this one again, free, if it is lost on the way.
    const identifier = identifierOf(request.reference, request.context);
    const extensions = identifier === undefined ? undefined : identifierExtension(required.extensions, identifier);
    const paymentPayload = { x402Version: 2, resource: required.resource, accepted: choice, payload: signed, ...(extensions ? { extensions } : {}) };

    // ---- Phase 3: send. From here on, anything short of a transaction hash is
    // ---- "we do not know", and is thrown so the engine records `unknown`.
    //
    // How long to wait for the answer: as long as what was just signed can be
    // used. Until `validBefore` the seller may still settle, so leaving sooner
    // risks paying for an answer nobody is there to receive; after it nothing
    // can settle, so there is nothing left to wait for. The limit covers the
    // whole answer, body included. A caller's own limit, if it gave one, stands.
    const untilExpiryMs = Number(signed.authorization.validBefore) * 1000 - Date.now();
    const response = await this.fetch(request.resource, {
      ...sending(request.call, { 'PAYMENT-SIGNATURE': b64encode(paymentPayload) }),
      signal: AbortSignal.timeout(this.paidTimeoutMs ?? Math.max(LAST_WAIT_MS, untilExpiryMs)),
    });
    // The header is the seller's to fill, so nothing about its shape is taken on trust. One that
    // cannot be read is no header: the answer that came with it is still an answer.
    const settleHeader = response.headers.get('PAYMENT-RESPONSE');
    let settle: { success?: unknown; transaction?: unknown; errorReason?: unknown; errorMessage?: unknown } | undefined;
    let unreadable = false;
    if (settleHeader) {
      try {
        const decoded = b64decode<unknown>(settleHeader);
        if (typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)) settle = decoded as NonNullable<typeof settle>;
        else unreadable = true;
      } catch {
        unreadable = true;
      }
    }
    // Delivery and payment are separate facts. A 2xx answer that the caller's
    // handler accepted means the goods arrived. If the handler fails they did
    // not arrive, but that must not cost us the settlement reference below.
    if (response.ok) {
      let handled = true;
      let arrived: DeliveryRecord | undefined;
      try {
        if (this.onDelivered) {
          const measured = await this.onDelivered(request.reference, response);
          if (typeof measured === 'object' && measured !== null) arrived = measured;
        }
      } catch {
        handled = false;
      }
      if (handled) request.markDelivered(arrived);
    }
    const transaction = settle?.transaction;
    if (typeof transaction === 'string' && TRANSACTION_HASH.test(transaction)) {
      // Covers success and `settlement_pending` alike: a transaction was broadcast.
      // The chain confirms it during recovery; the seller's word is only `reported`.
      return { outcome: 'accepted', providerRef: transaction };
    }
    // Anything else named as the transaction is not written down as one. The request was
    // sent, so the payment is unknown, and the chain says what became of it.
    if (transaction !== undefined && transaction !== null && transaction !== '') {
      throw new Error(`seller answered HTTP ${response.status} and named a transaction that is not a transaction hash`);
    }
    if (unreadable) throw new Error(`seller answered HTTP ${response.status} with a PAYMENT-RESPONSE header that cannot be read`);
    // The seller's reason is written down as what we were told, and nothing
    // more. It never decides the outcome: a seller can be wrong, lying or out
    // of date, and only the chain says whether the money moved.
    const reason = refusalReason(response, settle);
    throw new Error(
      `seller answered HTTP ${response.status} without a settlement transaction` + (reason ? `; seller's reason: ${reason}` : ''),
    );
  }
}
