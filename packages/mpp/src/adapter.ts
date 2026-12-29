/**
 * The MPP adapter: pays a Tempo charge, and finds out afterwards, from the
 * chain alone, whether the money moved.
 *
 * A seller answers 402 with a challenge. The adapter has the signer sign
 * one Tempo transaction, a transfer of the price to the seller, and sends
 * it back as a credential. The seller broadcasts; the buyer never does.
 *
 * Who pays the network fee is the seller's to say, and there is a form of
 * the transaction for each:
 *
 *   - The seller pays it (`feePayer: true`). The seller adds its own
 *     signature as the fee payer. Without that signature the bytes are not
 *     a transaction, so nothing but the price can leave the wallet.
 *   - The wallet pays it. The fee is taken in the same token, up to a
 *     ceiling the network list fixes. The payment is then counted at the
 *     price and that ceiling together: that is what `quote` returns, what
 *     the rule is asked about, and what the ledger records.
 *     The ledger's amount is the most that could leave the wallet, not the
 *     amount transferred. These bytes are a whole transaction: whoever
 *     holds the credential can broadcast it, once, before its deadline,
 *     and it pays the seller named in it and nobody else. A transaction of
 *     this form that is included and reverts costs the wallet its fee and
 *     pays nobody; it is `failed` at the deadline like any other that
 *     moved no price.
 *
 * What makes this safe to recover:
 *
 *   - Every value the wallet signs that recovery will need comes from the
 *     payment's reference and its intent time, both in the ledger before
 *     anything is signed: the nonce, the time the transaction becomes
 *     valid, and the latest time it can stop being valid.
 *   - Tempo includes a transaction with an expiring nonce once, and only
 *     before its deadline. So one signature moves the money at most once,
 *     and after the deadline it can never move it.
 *   - Every movement of the token out of a wallet emits a `Transfer` event
 *     from that wallet. So recovery lists the wallet's transfers in the
 *     payment's window and looks for the one carrying the derived nonce.
 *     Found, and it went through: completed. Not found once the chain's
 *     own time is past the deadline and a margin: failed. Otherwise: not
 *     known yet. A fee the wallet pays is such an event too, so the
 *     transaction that is found is read, and its receipt must say it
 *     succeeded.
 *
 * What the seller says is never the answer. A receipt is a place to look.
 * A refusal after the credential was sent is `unknown`, like a timeout.
 */
import { decimalFromUnits, type DeliveryRecord, type ProviderAdapter, type ProviderCapabilities, type RecoveryContext, type ResourceCall, type StatusResult, type SubmitRequest, type SubmitResult } from '@withanchor/core';
import { getAddress, type Hex } from 'viem';
import type { TempoChainReader, TransferSearch } from './chain.ts';
import { bodyDigest, credentialFor, parseChallenges, readChargeRequest, readReceipt, type PaymentChallenge, type TempoCharge } from './challenge.ts';
import { fetchOnNewConnection } from './connection.ts';
import { CLOCK_SKEW_SECONDS, DEFAULT_VALIDITY_SECONDS, MAX_VALIDITY_SECONDS, tempoNonceFor, windowFor } from './derive.ts';
import { attributionMemo } from './memo.ts';
import { mppNetworkWithId, realFundsRefusal, selfPaidFeeCeiling, UnknownMppNetwork, type MppNetwork } from './networks.ts';
import type { TempoSigner } from './signer.ts';
import { readSignedTransfer, signedTransaction, type TempoForm, type TempoTransfer } from './transaction.ts';

/** How long an MPP adapter waits for an HTTP answer unless told otherwise. */
export const DEFAULT_MPP_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_BALANCE_TIMEOUT_MS = 3000;
/**
 * The least time a transaction must still be valid for when it is signed,
 * in seconds. A seller needs time to check it and broadcast, the reference
 * seller refuses one with under 15 seconds left, and Tempo's nodes refuse
 * one a few seconds before its deadline.
 */
export const MIN_SECONDS_LEFT = 20;
/** The least a paid request is waited for when its transaction has all but expired by this machine's clock. */
const LAST_WAIT_MS = 1000;
/** The methods this adapter sends a request with. */
const SENT_METHODS: readonly string[] = ['GET', 'POST'];
const TRANSACTION_HASH = /^0x[0-9a-fA-F]{64}$/;

const seconds = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const declined = (reason: string): SubmitResult => ({ outcome: 'declined', reason });
/** A seller's text, made safe to show: printable ASCII only, and cut short. */
const quoted = (value: unknown, max = 120) =>
  String(value)
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, max);

/** The promise's answer, or a rejection once `ms` have passed. The timer never outlives the answer. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms} ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** One way of paying that a seller offers over MPP, as the seller wrote it (cut to short printable text). */
export interface MppOffer {
  method: string;
  intent: string;
  /** For a Tempo charge whose request could be read: the network, as `tempo:<chain ID>`. */
  network?: string;
  asset?: string;
  amount?: string;
}

/**
 * What a URL asks for over MPP. Reading it commits to nothing: no signature
 * is made, nothing is written to a ledger, and the seller is asked the same
 * unpaid question any client would ask.
 *
 *   priced       the seller takes a Tempo charge in our token on our network,
 *                in a form this adapter pays
 *   unavailable  it cannot be paid by this adapter. `cause` says which kind:
 *     not_payable  the URL answered without asking for payment
 *     unsupported  it asks for payment, but not for one this adapter makes
 *     error        no usable answer: unreachable, too slow, or a challenge
 *                  that is missing, malformed or about to expire
 */
export type MppQuote =
  | {
      status: 'priced';
      url: string;
      /**
       * What the payment is counted at, in the token's smallest unit: the
       * seller's price, and with it `feeCeiling` when the seller does not
       * pay the network fee. It is the amount to authorise.
       */
      amount: string;
      /**
       * Only when the seller does not pay the network fee: the most that
       * fee can cost the wallet, in the token's smallest unit. It is inside
       * `amount`. What the fee really costs is less, and is not recorded.
       */
      feeCeiling?: string;
      /** Who the seller asks to be paid, as a checksummed address. */
      destination: string;
      /** The token contract. */
      asset: string;
      /** The network's id, for example `tempo:42431`. */
      network: string;
      protocol: 'mpp';
      method: 'tempo';
      intent: 'charge';
    }
  | {
      status: 'unavailable';
      url: string;
      cause: 'not_payable' | 'unsupported' | 'error';
      reason: string;
      /** For `unsupported`: what the seller does offer. */
      offered?: MppOffer[];
    };

export interface MppQuoteOptions {
  /** The id of a network on the MPP list, for example `tempo:42431`. */
  network: string;
  /** That network's token contract. */
  asset: string;
  /** How the seller is reached. Default: a new connection for every request. */
  fetch?: typeof fetch;
  /** Give up on the seller after this long. Default 30 seconds. */
  httpTimeoutMs?: number;
}

export interface MppOptions {
  /** What signs the one transaction a payment has. It holds the key, or asks the separate signer. */
  signer: TempoSigner;
  chain: TempoChainReader;
  /** The id of a network on the MPP list, for example `tempo:42431`. Any other is refused when the adapter is built. */
  network: string;
  /** That network's token contract, as listed. Any other is refused too. */
  asset: Hex;
  /**
   * Longest a transaction may stay valid, in seconds. Default 60, at most
   * 240. The value in force is written to the ledger with each payment's
   * intent, and recovery uses that recorded value, so changing this setting
   * never changes how an open payment is judged.
   */
  maxValiditySeconds?: number;
  /** Extra chain time to wait past the deadline before declaring failure. Default 30 seconds. */
  expiryMarginSeconds?: number;
  /** How long to wait for the wallet's balance before a payment is signed. Default 3 seconds. */
  balanceTimeoutMs?: number;
  /** How the seller is reached. Default: a new connection for every request. */
  fetch?: typeof fetch;
  /**
   * Abort an HTTP call after this long. When it is not given, reading the
   * price is given 30 seconds, and the paid request is waited for until the
   * transaction it carries has expired: the seller may broadcast at any
   * moment before that. Give this only to wait less than that.
   */
  httpTimeoutMs?: number;
  /**
   * Called with the paid resource's response when the seller delivers it. If
   * it throws, the goods are taken not to have arrived. It may return what
   * arrived, measured. The content itself is the caller's to keep.
   */
  onDelivered?: (reference: string, response: Response) => void | DeliveryRecord | Promise<void | DeliveryRecord>;
}

type Unreadable = { ok: false; cause: 'not_payable' | 'unsupported' | 'error'; reason: string; offered?: MppOffer[] };
type Readable = {
  ok: true;
  challenge: PaymentChallenge;
  charge: TempoCharge;
  /** Who pays the network fee: the seller if the challenge says it does, the wallet otherwise. */
  form: TempoForm;
  /** The most that could leave the wallet: the price, and the fee's ceiling when the wallet pays the fee. */
  most: bigint;
  /** When the challenge expires, in seconds, if it says. */
  expires?: number;
};

const unreadable = (cause: Unreadable['cause'], reason: string, offered?: MppOffer[]): Unreadable => ({ ok: false, cause, reason, ...(offered ? { offered } : {}) });

/**
 * A request as `fetch` takes it: the method, the body and its content type,
 * with these headers. The unpaid question and the paid request are both
 * made here, so they are the same request. A POST is not sent on to
 * wherever a redirect points: the body, and the signed payment with it, go
 * to the URL that was asked for and nowhere else.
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
 * Ask a URL, unpaid, what it wants, and pick the challenge this adapter can
 * pay. Nothing is signed or sent beyond that one request, which carries no
 * payment, so every way this can go wrong is a certain "no money moved".
 * Paying and quoting both read the seller through here, so they cannot
 * disagree about what it said.
 *
 * A challenge is refused here, before anything is signed, when paying it
 * would take something this adapter does not do: another chain or token; a
 * fee the buyer pays; an amount split between recipients; a transaction the
 * buyer broadcasts; an amount of zero, which is paid with a signed message
 * and no transfer; a header this code does not send; a body other than the
 * one that would be sent; too little time.
 */
async function readChallenge(url: string, network: MppNetwork, options: { fetch: typeof fetch; httpTimeoutMs: number }, call?: ResourceCall): Promise<Readable | Unreadable> {
  let target: URL | undefined;
  try {
    target = new URL(url);
  } catch {
    target = undefined;
  }
  if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) return unreadable('error', 'could not read the payment challenge: MPP needs an http or https URL');
  const cannot = cannotSend(call);
  if (cannot) return unreadable('error', cannot);

  let probe: Response;
  try {
    probe = await options.fetch(url, { ...sending(call), signal: AbortSignal.timeout(options.httpTimeoutMs) });
  } catch (error) {
    const name = (error as Error).name;
    const why = name === 'TimeoutError' || name === 'AbortError' ? `no answer within ${options.httpTimeoutMs} ms` : quoted((error as Error).message);
    return unreadable('error', `could not read the payment challenge: ${why}`);
  }
  // Only the status and one header are needed. Let go of the body.
  letGo(probe);
  if (probe.status !== 402) {
    const moved = call !== undefined && call.method !== 'GET' && probe.status >= 300 && probe.status < 400;
    return unreadable('not_payable', `resource did not ask for payment (HTTP ${probe.status})${moved ? `: a redirect is not followed for a ${call.method}` : ''}`);
  }
  const challenges = parseChallenges(probe.headers.get('WWW-Authenticate') ?? '');
  if (challenges.length === 0) {
    const x402 = probe.headers.has('PAYMENT-REQUIRED') ? ': it asks for an x402 payment' : '';
    return unreadable('error', `402 response has no Payment challenge${x402}`);
  }

  const offered: MppOffer[] = [];
  let chosen: { challenge: PaymentChallenge; charge: TempoCharge } | undefined;
  let malformed: string | undefined;
  for (const challenge of challenges) {
    const offer: MppOffer = { method: quoted(challenge.method, 40), intent: quoted(challenge.intent, 40) };
    if (offered.length < 8) offered.push(offer);
    if (challenge.method !== 'tempo' || challenge.intent !== 'charge') continue;
    const charge = readChargeRequest(challenge.request);
    if ('problem' in charge) {
      malformed ??= charge.problem;
      continue;
    }
    offer.network = `tempo:${charge.chainId}`;
    offer.asset = charge.currency;
    offer.amount = charge.amount;
    if (!chosen && charge.chainId === network.chainId && same(charge.currency, network.token.address)) chosen = { challenge, charge };
  }
  if (!chosen) {
    if (malformed !== undefined && !offered.some((offer) => offer.network !== undefined)) return unreadable('error', `the challenge's request is not valid: ${malformed}`);
    if (!offered.some((offer) => offer.method === 'tempo' && offer.intent === 'charge')) return unreadable('unsupported', 'seller offers no Tempo charge, the one MPP payment this adapter makes', offered);
    const other = offered.find((offer) => offer.network !== undefined && offer.network !== network.id);
    return unreadable('unsupported', `seller does not take ${network.token.label} on ${network.name}${other ? `: it asks for a payment on chain ${other.network!.slice(6)}` : ': it asks for another currency'}`, offered);
  }

  const { challenge, charge } = chosen;
  if (challenge.header !== undefined && challenge.header !== 'Payment-Authorization') {
    return unreadable('unsupported', `the challenge names a header for the credential, "${quoted(challenge.header, 40)}", that is not one the protocol allows`);
  }
  if (BigInt(charge.amount) === 0n) return unreadable('unsupported', 'the seller asks for zero: that is answered with a signed message and no payment, which this adapter does not make');
  if (charge.splits) return unreadable('unsupported', 'the seller asks for the amount to be split between recipients, which this adapter does not pay');
  if (charge.modes !== undefined && !charge.modes.includes('pull')) return unreadable('unsupported', 'the seller takes only a transaction the buyer broadcasts, and this adapter sends one for the seller to broadcast (pull)');

  let expires: number | undefined;
  if (challenge.expires !== undefined) {
    const at = Date.parse(challenge.expires);
    if (!Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}[Tt]/.test(challenge.expires)) return unreadable('error', `the challenge's expiry is not a time: "${quoted(challenge.expires, 40)}"`);
    expires = Math.floor(at / 1000);
    const left = expires - Math.floor(Date.now() / 1000);
    if (left <= 0) return unreadable('error', 'the challenge has already expired');
    if (left < MIN_SECONDS_LEFT) return unreadable('error', `the challenge expires in ${left} seconds, too little time to pay it`);
  }
  if (challenge.digest !== undefined && challenge.digest !== bodyDigest(call?.body)) {
    return unreadable('error', 'the challenge is bound to another request body than the one that would be sent: its digest does not match');
  }
  // A seller that does not say it pays the fee leaves it to the wallet, which pays it in the same token, up to a ceiling the network list fixes.
  const form: TempoForm = charge.feePayer ? 'sponsored' : 'self-paid';
  const most = BigInt(charge.amount) + (form === 'self-paid' ? selfPaidFeeCeiling(network) : 0n);
  return { ok: true, challenge, charge, form, most, ...(expires === undefined ? {} : { expires }) };
}

function networkFor(id: string): MppNetwork {
  const network = typeof id === 'string' ? mppNetworkWithId(id) : undefined;
  if (!network) throw new UnknownMppNetwork(`unknown network "${quoted(id, 60)}": it is not one that is paid on over MPP`);
  return network;
}

/**
 * What a URL costs over MPP and who it pays, on this network in this
 * token. It signs nothing and touches no chain and no ledger.
 */
export async function quoteMpp(url: string, options: MppQuoteOptions, call?: ResourceCall): Promise<MppQuote> {
  const network = networkFor(options.network);
  if (typeof options.asset !== 'string' || !same(options.asset, network.token.address)) {
    return { status: 'unavailable', url, cause: 'error', reason: `${quoted(options.asset, 60)} is not the ${network.token.label} contract on ${network.name}` };
  }
  const read = await readChallenge(url, network, { fetch: options.fetch ?? fetchOnNewConnection, httpTimeoutMs: options.httpTimeoutMs ?? DEFAULT_MPP_HTTP_TIMEOUT_MS }, call);
  if (!read.ok) return { status: 'unavailable', url, cause: read.cause, reason: read.reason, ...(read.offered ? { offered: read.offered } : {}) };
  return {
    status: 'priced',
    url,
    amount: read.most.toString(),
    ...(read.form === 'self-paid' ? { feeCeiling: selfPaidFeeCeiling(network).toString() } : {}),
    destination: getAddress(read.charge.recipient),
    asset: network.token.address,
    network: network.id,
    protocol: 'mpp',
    method: 'tempo',
    intent: 'charge',
  };
}

/** The most of a seller's refusal that is read, and the longest it is read for. A problem document is a few hundred bytes. */
const PROBLEM_BYTES = 4096;
const PROBLEM_MS = 1000;

/** Let go of a body nobody will read, so the seller's connection is closed and nothing more of it is taken in. */
const letGo = (response: Response): void => void response.body?.cancel().catch(() => {});

/**
 * The start of a seller's body: at most `most` bytes, read for at most
 * `ms`. The rest is let go of, whichever limit ended the reading. A body is
 * the seller's to make as long and as slow as it likes, and the request it
 * answers may wait a minute or more for its answer, so a read with no end
 * of its own would take in whatever the seller sent for all that time.
 */
async function startOf(response: Response, most: number, ms: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const parts: Uint8Array[] = [];
  let size = 0;
  // Cancelling ends a read that is waiting, as one that found the body's end.
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), ms);
  try {
    while (size < most) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.byteLength;
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(parts).subarray(0, most));
}

/** Why the seller says it did not take the payment, if it says: the type and detail of its problem document, cut short. */
async function problemOf(response: Response): Promise<string | undefined> {
  try {
    const text = await startOf(response, PROBLEM_BYTES, PROBLEM_MS);
    const { type, detail } = JSON.parse(text) as { type?: unknown; detail?: unknown };
    if (typeof type !== 'string') return undefined;
    const kind = quoted(type.split('/').pop(), 60);
    return typeof detail === 'string' && detail !== '' ? `${kind} (${quoted(detail)})` : kind;
  } catch {
    return undefined;
  }
}

/** A payment that is signed and ready to be sent: the challenge it answers, the transfer, and the credential that carries it. */
interface Ready {
  /** The URL that is paid for. */
  resource: string;
  challenge: PaymentChallenge;
  transfer: TempoTransfer;
  credential: string;
}

export class MppAdapter implements ProviderAdapter {
  /** Written to the ledger with each payment's intent: which adapter sent it. */
  readonly name = 'mpp';
  readonly capabilities: ProviderCapabilities = {
    // Tempo includes a transaction with an expiring nonce once, so the same payment cannot be paid twice.
    idempotentSubmit: true,
    // getStatus never answers `not_found` to mean "never received"; it uses the deadline instead.
    authoritativeStatus: false,
  };

  /** The network this adapter pays on, from the fixed list in `networks.ts`. The engine checks it against the network its ledger is bound to. */
  readonly network: MppNetwork;
  private readonly signer: TempoSigner;
  private readonly chain: TempoChainReader;
  private readonly asset: Hex;
  private readonly maxValiditySeconds: number;
  private readonly expiryMarginSeconds: number;
  private readonly balanceTimeoutMs: number;
  private readonly fetch: typeof fetch;
  private readonly httpTimeoutMs: number;
  /** The caller's own limit for the paid request, when it gave one. */
  private readonly paidTimeoutMs: number | undefined;
  private readonly onDelivered?: MppOptions['onDelivered'];

  constructor(options: MppOptions) {
    // An adapter exists only for a network on the list, paying in that
    // network's own token, and only where no money is real.
    const network = networkFor(options.network);
    const refused = realFundsRefusal(network);
    if (refused !== undefined) throw new Error(refused);
    if (typeof options.asset !== 'string' || !same(options.asset, network.token.address)) {
      throw new Error(`${quoted(options.asset, 60)} is not the ${network.token.label} contract on ${network.name}, which is ${network.token.address}`);
    }
    this.network = network;
    this.asset = network.token.address;
    this.signer = options.signer;
    this.chain = options.chain;
    this.maxValiditySeconds = options.maxValiditySeconds ?? DEFAULT_VALIDITY_SECONDS;
    if (!Number.isInteger(this.maxValiditySeconds) || this.maxValiditySeconds <= 0 || this.maxValiditySeconds > MAX_VALIDITY_SECONDS) {
      throw new Error(`maxValiditySeconds must be a whole number of seconds from 1 to ${MAX_VALIDITY_SECONDS}, got ${options.maxValiditySeconds}`);
    }
    this.expiryMarginSeconds = options.expiryMarginSeconds ?? 30;
    // The margin decides when a transaction that was never included is called failed.
    if (!Number.isFinite(this.expiryMarginSeconds) || this.expiryMarginSeconds < 0) {
      throw new Error(`expiryMarginSeconds must be a number of seconds, zero or more, got ${options.expiryMarginSeconds}`);
    }
    this.balanceTimeoutMs = options.balanceTimeoutMs ?? DEFAULT_BALANCE_TIMEOUT_MS;
    this.fetch = options.fetch ?? fetchOnNewConnection;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_MPP_HTTP_TIMEOUT_MS;
    this.paidTimeoutMs = options.httpTimeoutMs;
    this.onDelivered = options.onDelivered;
  }

  /** What the URL costs and who it pays. It does not use the signer and does not touch the chain or any ledger. */
  quote(url: string, call?: ResourceCall): Promise<MppQuote> {
    return quoteMpp(url, { network: this.network.id, asset: this.asset, fetch: this.fetch, httpTimeoutMs: this.httpTimeoutMs }, call);
  }

  /**
   * Stored in the ledger with the intent, before anything is signed or
   * sent. These two decide every payment's outcome: how long its
   * transaction could stay valid, and which wallet it would leave.
   */
  recoveryContext(): RecoveryContext {
    return { maxValiditySeconds: this.maxValiditySeconds, payer: this.signer.address };
  }

  /**
   * The wallet whose transfers decide a payment's outcome: the one the
   * ledger recorded with the intent. Recovery only reads the chain, which
   * needs no key, so it asks about that wallet even if this adapter now
   * holds another.
   */
  private payerOf(context?: RecoveryContext): Hex {
    const value = context?.payer;
    return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) ? (value as Hex) : this.signer.address;
  }

  /** The validity recorded for a payment, or undefined if its ledger entry has none. */
  private static recordedValidity(context?: RecoveryContext): number | undefined {
    const value = context?.maxValiditySeconds;
    return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_VALIDITY_SECONDS ? value : undefined;
  }

  /** The longest a payment's transaction can have been valid for: what the ledger recorded, or the longest this adapter ever signs. */
  private validityBound(context?: RecoveryContext): number {
    return MppAdapter.recordedValidity(context) ?? MAX_VALIDITY_SECONDS;
  }

  /**
   * Why the wallet cannot cover this payment, or undefined when it can.
   * Asked while nothing is signed yet. It only ever stops a payment on a
   * balance that was read and is too low: a reader that cannot say, an
   * endpoint that fails and one that is slow all come back as undefined.
   */
  private async shortOfFunds(payer: Hex, amount: bigint, form: TempoForm): Promise<string | undefined> {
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
    const needed = form === 'self-paid' ? `the price and the most its network fee can cost, ${shown(amount)}` : `the price of ${shown(amount)}`;
    return `the wallet ${payer} holds ${shown(held)} on ${this.network.name}, less than ${needed}. Nothing was signed`;
  }

  async submit(request: SubmitRequest): Promise<SubmitResult> {
    // Until the credential is sent, nothing has left this machine, so nothing
    // that goes wrong can have moved money: it is a certain "no", whatever it
    // is, and must never reach the engine as a throw, which it records as
    // "unknown". After it is sent, the opposite holds, and `send` throws.
    let ready: Ready | SubmitResult;
    try {
      ready = await this.prepare(request);
    } catch (error) {
      return declined(`the payment could not be prepared, so nothing was signed or sent: ${quoted((error as Error)?.message ?? String(error))}`);
    }
    return 'outcome' in ready ? ready : this.send(request, ready);
  }

  /** Phases 1 and 2: read the challenge, check it against what was authorised, sign, and write the credential. Sends nothing but the unpaid request. */
  private async prepare(request: SubmitRequest): Promise<Ready | SubmitResult> {
    if (!request.resource) return declined('MPP needs the URL of the paid resource');
    // Never sign as a wallet other than the one the ledger recorded: recovery
    // would then watch a wallet that did not pay. Nothing has been sent yet.
    let wallet: Hex;
    try {
      wallet = this.signer.address;
    } catch (error) {
      return declined(`could not sign the transaction: ${(error as Error).message}`);
    }
    const payer = this.payerOf(request.context);
    if (!same(payer, wallet)) return declined(`the ledger records ${payer} as the payer, but this adapter signs as ${wallet}`);

    // ---- Phase 1: ask what the seller wants. Nothing is signed yet, so every
    // ---- failure in this phase is a certain "no money moved" and is declined.
    // The seller is asked with the request that will be paid for: the same method and the same body.
    const read = await readChallenge(request.resource, this.network, { fetch: this.fetch, httpTimeoutMs: this.httpTimeoutMs }, request.call);
    if (!read.ok) return declined(read.reason);
    const { challenge, charge, form, most } = read;

    // The policy authorised one destination and one amount. The seller does not get to change either.
    // The amount is what could leave the wallet: the price, and with it the
    // fee's ceiling when the seller does not pay the fee. A payment authorised
    // for the price alone is not one whose fee the wallet may pay.
    if (!same(charge.recipient, request.destination)) return declined(`seller asks to pay ${getAddress(charge.recipient)}, but ${request.destination} was authorised`);
    if (most !== BigInt(request.amount)) {
      const asks = form === 'self-paid' ? `seller asks for ${charge.amount} and does not pay the network fee, which is counted at its ceiling: ${most} in all` : `seller asks for ${charge.amount}`;
      return declined(`${asks}, but ${request.amount} was authorised`);
    }

    // Never sign for longer than the ledger says, or recovery could give up too
    // early. And never for longer than the challenge stands.
    const validity = Math.min(this.maxValiditySeconds, MppAdapter.recordedValidity(request.context) ?? this.maxValiditySeconds);
    let window: { validAfter: number; validBefore: number };
    try {
      window = windowFor(request.intentAt, validity, read.expires);
    } catch (error) {
      return declined(`the payment cannot be given a time to be valid in: ${(error as Error).message}`);
    }
    const left = window.validBefore - Math.floor(Date.now() / 1000);
    if (left < MIN_SECONDS_LEFT) return declined(`the transaction would have ${left} seconds left to be included in, too little time to pay with`);

    // Last of this phase, once the price is known to be the authorised one: can the wallet cover it, and the fee if it pays one?
    const short = await this.shortOfFunds(payer, most, form);
    if (short !== undefined) return declined(short);

    // ---- Phase 2: sign. Every value is derived from the reference and the
    // ---- intent time, or taken from the challenge and the network list.
    const transfer: TempoTransfer = {
      network: this.network,
      // Sponsored: no transaction until a fee payer signs it too. Self-paid: the fee is taken from the wallet, in the same token.
      form,
      to: getAddress(charge.recipient),
      value: BigInt(charge.amount),
      // The seller's memo when it sets one. Otherwise the memo that ties the transfer to this challenge.
      memo: charge.memo ?? attributionMemo(challenge.realm, challenge.id),
      nonce: tempoNonceFor(request.reference),
      validBefore: window.validBefore,
      validAfter: window.validAfter,
    };
    let serialized: Hex;
    try {
      // The approval the engine let this payment through on goes along, for a signer that checks it again.
      const signature = await this.signer.signTempoTransfer(transfer, request.approval === undefined ? undefined : { approval: request.approval });
      serialized = signedTransaction(transfer, signature);
    } catch (error) {
      return declined(`could not sign the transaction: ${(error as Error).message}`); // nothing left this machine
    }
    // What is about to be sent is read back as a seller would read it. It must
    // be this transfer, signed by the wallet the ledger recorded: a signer that
    // answered for another wallet, or for other values, is found here.
    try {
      const built = await readSignedTransfer(this.network, serialized);
      if (!same(built.from, payer)) return declined(`the transaction was not signed by the wallet ${payer}, so it was not sent`);
      if (!same(built.to, transfer.to) || built.value !== transfer.value || built.memo !== transfer.memo || built.nonce !== transfer.nonce || built.validBefore !== transfer.validBefore || built.validAfter !== transfer.validAfter || built.form !== form) {
        return declined('the signed transaction is not the payment that was asked for, so it was not sent');
      }
    } catch (error) {
      return declined(`the signed transaction could not be read back, so it was not sent: ${(error as Error).message}`);
    }
    return { resource: request.resource, challenge, transfer, credential: credentialFor(challenge, serialized, wallet, this.network.chainId) };
  }

  /** Phase 3: send the credential, once, and say what came back. */
  private async send(request: SubmitRequest, { resource, challenge, transfer, credential }: Ready): Promise<SubmitResult> {
    // ---- Phase 3: send. From here on, anything short of a receipt naming a
    // ---- transaction is "we do not know", and is thrown so the engine records
    // ---- `unknown`. A new challenge is not paid, and the credential is not sent
    // ---- again, whatever the seller's answer invites.
    //
    // How long to wait for the answer: as long as what was just signed can be
    // included. A caller's own limit, if it gave one, stands.
    const untilExpiryMs = transfer.validBefore * 1000 - Date.now();
    const response = await this.fetch(resource, {
      ...sending(request.call, { [challenge.header ?? 'Authorization']: `Payment ${credential}` }),
      signal: AbortSignal.timeout(this.paidTimeoutMs ?? Math.max(LAST_WAIT_MS, untilExpiryMs)),
    });
    const { reference } = readReceipt(response.headers.get('Payment-Receipt'));
    // Delivery and payment are separate facts. A 2xx answer that the caller's
    // handler accepted means the goods arrived. If the handler fails they did
    // not arrive, but that must not cost us the settlement reference below.
    let reason: string | undefined;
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
      // A body no handler took, or one a handler gave up on, is not left to be read.
      if (!this.onDelivered || !handled) letGo(response);
    } else if (reference === undefined) {
      reason = await problemOf(response);
    } else {
      letGo(response);
    }
    // The receipt is the seller's claim that a transaction was broadcast. The
    // chain confirms it during recovery; the seller's word is only `reported`.
    if (reference !== undefined) return { outcome: 'accepted', providerRef: reference };
    // The seller's reason is written down as what we were told, and nothing
    // more. It never decides the outcome: only the chain says whether the money moved.
    throw new Error(`seller answered HTTP ${response.status} without a receipt` + (reason ? `; seller's reason: ${reason}` : ''));
  }

  /** The window a payment's transaction could be included in, and the values that mark it, from the ledger alone. */
  private lookup(reference: string, intentAt: string, context?: RecoveryContext) {
    const intent = seconds(intentAt);
    return { payer: this.payerOf(context), nonce: tempoNonceFor(reference), validAfter: intent - CLOCK_SKEW_SECONDS, deadline: intent + this.validityBound(context) };
  }

  async getStatus(reference: string, intentAt: string, context?: RecoveryContext): Promise<StatusResult> {
    const { payer, nonce, validAfter, deadline } = this.lookup(reference, intentAt, context);
    const window = [this.asset, payer, nonce, validAfter, validAfter, deadline] as const;
    // One search of the whole window. It reads the chain's time first and the
    // logs after, so a transfer that landed just before the deadline cannot
    // be missed between the two.
    const found = await this.chain.findTransfer(...window);
    if (found.transaction !== undefined) return { status: 'completed', providerRef: found.transaction };
    // Could it still be included? Only chain time counts, and only past the
    // latest deadline this payment could have been signed with, plus a margin.
    const past = (search: TransferSearch) => search.chainTime > deadline + this.expiryMarginSeconds;
    if (!past(found)) return { status: 'not_found' };
    // Past its deadline, and the logs name no transaction. That is not yet
    // "failed", which is final and frees the money for a second payment: a
    // node that is behind, or keeps no logs, answers a log search with an
    // empty list. Only the window's blocks, read whole, show that the
    // payment is in none of them. If they cannot be read the read throws,
    // and the payment stays open. So it does with a reader that cannot read them.
    if (this.chain.searchBlocks === undefined) return { status: 'not_found' };
    const read = await this.chain.searchBlocks(...window);
    if (read.transaction !== undefined) return { status: 'completed', providerRef: read.transaction };
    if (!past(read)) return { status: 'not_found' };
    return { status: 'failed', reason: 'the transaction expired without being included' };
  }

  /**
   * The transaction that paid, read from the chain. What the seller said is
   * never the answer. It is used in one way: the hash that was reported
   * says which transaction to read first, and that hash is returned only if
   * the chain shows it is this payment's. That costs two reads and no log
   * search. Otherwise the window is searched as `getStatus` searches it:
   * the logs first, and the blocks themselves if the logs name nothing,
   * since this is asked about a payment the chain already showed.
   */
  async findSettlement(reference: string, intentAt: string, context?: RecoveryContext, reported?: string): Promise<string | undefined> {
    const { payer, nonce, validAfter, deadline } = this.lookup(reference, intentAt, context);
    if (reported !== undefined && TRANSACTION_HASH.test(reported)) {
      const transaction = reported.toLowerCase() as Hex;
      try {
        if (await this.chain.transferIn(this.asset, payer, nonce, validAfter, transaction)) return transaction;
      } catch {
        // It could not be read. The search below does not depend on it.
      }
    }
    const window = [this.asset, payer, nonce, validAfter, validAfter, deadline] as const;
    const listed = (await this.chain.findTransfer(...window)).transaction;
    if (listed !== undefined || this.chain.searchBlocks === undefined) return listed;
    return (await this.chain.searchBlocks(...window)).transaction;
  }
}
