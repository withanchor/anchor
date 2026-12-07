/**
 * What the payment server does, apart from how it is spoken to: quote a URL,
 * pay for one under the developer's signed rule, and keep resolving whatever
 * is still open by asking the chain.
 *
 * It holds the signed rule and something to ask for signatures. In the
 * payment server that is a link to the separate signer (signer.ts), so no
 * wallet key is in this process. It holds no key that can write a rule, and
 * nothing here can change the rule it was given.
 */
import { randomUUID, type KeyObject } from 'node:crypto';
import { decimalFromUnits, Engine, unitsFromDecimal, type Ledger, type Payment, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { X402Adapter, type ChainReader, type Offer, type TypedDataSigner } from '@withanchor/x402';
import { DEFAULT_CEILING_BYTES, DEFAULT_INLINE_BYTES, isText, keepResponse, previewOf, type KeptResponse } from './responses.ts';

export interface PaymentServiceOptions {
  /** What signs the payment authorisations. In the payment server: the link to the separate signer. */
  signer: TypedDataSigner;
  /**
   * Asked before every payment, before a price is asked for and before
   * anything is recorded. A reason means the payment cannot be signed for
   * now: `pay` answers `not_paid` with that reason, and nothing else
   * happens. Left out, nothing is asked.
   */
  signerReady?: () => Promise<string | undefined>;
  chain: ChainReader;
  ledger: Ledger;
  /** The developer's PUBLIC key. */
  developerPublicKey: KeyObject;
  signedPolicy: SignedPolicy;
  /** CAIP-2 network, e.g. `eip155:84532`. */
  network: string;
  /** Token contract on that network. */
  asset: `0x${string}`;
  /** What the rule calls that token, e.g. `USDC`. */
  assetLabel: string;
  /** Decimal places of the token: 6 for USDC. */
  decimals: number;
  fetch?: typeof fetch;
  httpTimeoutMs?: number;
  submitTimeoutMs?: number;
  /** How often to ask the chain about open payments. 0 turns the timer off. Default 15 seconds. */
  recoverEveryMs?: number;
  /**
   * The largest paid response that is handed back to the caller inline.
   * Default 16 KiB. A larger one is handed back as a file, never as a cut piece.
   */
  maxContentBytes?: number;
  /** The most of a paid response that is read and kept at all. Default 10 MiB. */
  maxResponseBytes?: number;
  /** The folder every paid response is written to, whole, before `pay` answers. */
  responsesDir: string;
  /**
   * What other ledgers hold that counts against the same hard cap total, for
   * a wallet that pays on several networks with real funds. Passed to the
   * engine as it is. See `countedOnOtherNetworks`.
   */
  countedElsewhere?: () => readonly Payment[];
  /**
   * Runs the engine's count-check-and-authorise step while no other server
   * that shares the total runs its own. Passed to the engine as it is. See
   * `sharedTotal`.
   */
  exclusive?: <T>(section: () => T) => T;
  /**
   * The approvals a person has given, read when a payment is about to be
   * made: see `readApprovals`. Only a rule with `approveAbove` has a use
   * for them. Left out, there are none, and a payment above that amount is
   * refused. What this returns allows nothing by itself: the engine checks
   * each one, and the signer checks again.
   */
  approvals?: () => readonly SignedApproval[];
  /** Where log lines go. Never the protocol stream, and never a key. */
  log?: (line: string) => void;
}

export type QuoteAnswer =
  | {
      status: 'priced';
      url: string;
      /** The price as people write it, e.g. `0.01`. */
      price: string;
      asset: string;
      /** The same price in the token's smallest unit. */
      amount_units: string;
      pay_to: string;
      network: string;
      token: string;
      x402_version: number;
      payment_identifier: boolean;
    }
  | { status: 'unavailable'; url: string; cause: 'not_payable' | 'unsupported' | 'error'; reason: string; x402_version?: number; offered?: Offer[] };

/** What a caller may say about one call to `pay`, beyond the URL and the maximum. */
export interface PayOptions {
  /**
   * One key, one payment (I6). A call with a key that already has a payment
   * answers with that payment and does nothing else: no price is asked, no
   * signer is asked and nothing is sent. Left out, every call is a new
   * payment with a key of its own. The `pay` tool never gives one.
   */
  idempotencyKey?: string;
}

export interface PayAnswer {
  /** The payment's state in the ledger, or `not_paid` when no payment was even recorded. */
  state: Payment['state'] | 'not_paid';
  /** True when the idempotency key already had a payment and this call did nothing. The content is not handed over again here. */
  replayed?: boolean;
  /** Why it was refused, declined or left open. Absent when it went through. */
  reason?: string;
  /**
   * True when the payment was refused for want of a person's approval and
   * for nothing else: the rule asks for one above a set amount. Nothing
   * this caller can do changes that. `approve_with` is what a person runs.
   */
  approval_needed?: boolean;
  /** The command a person runs at a terminal to approve this one payment. It asks them for the rule passphrase. */
  approve_with?: string;
  /** What to make of the state, in a sentence. */
  note: string;
  /** The payment's id in the ledger. */
  reference?: string;
  /** The provider's own reference: for x402, the transaction hash once one is known. */
  provider_reference?: string;
  price?: string;
  asset?: string;
  amount_units?: string;
  pay_to?: string;
  /** Whether what was paid for arrived. What arrived is described by the fields below. */
  delivered: boolean;
  /** The whole body, and only ever the whole body: present when all of it arrived and it fits the inline limit. */
  content?: string;
  /** False when `content` is the whole body. True when the body is not inline: see `file` and `preview`. */
  truncated?: boolean;
  /** The size of the whole body, when all of it arrived. */
  bytes?: number;
  /** True when reading stopped before the end of the body. `bytes_received` says where. */
  incomplete?: boolean;
  bytes_received?: number;
  /** `type/subtype`, from a fixed pattern; `application/octet-stream` when the seller sent nothing usable. */
  content_type?: string;
  /** SHA-256 of every byte received, in hex. */
  sha256?: string;
  /** Where every byte received was written, on the machine the server runs on. */
  file?: string;
  /** False when the bytes could not be written to disk; `save_error` says why in a few words. */
  content_saved?: boolean;
  save_error?: string;
  /** The first bytes of a body that is not inline. Not the response, and it will not parse as it. */
  preview?: string;
  preview_note?: string;
}

/** What `pay` says about the content, from what was kept of it. */
function describe(kept: KeptResponse, inlineBytes: number, ceilingBytes: number): { fields: Partial<PayAnswer>; note: string } {
  const saved = kept.file !== undefined;
  const common: Partial<PayAnswer> = {
    content_type: kept.contentType,
    sha256: kept.sha256,
    ...(saved ? { file: kept.file } : { content_saved: false, save_error: kept.saveError }),
  };
  const unsaved = saved ? '' : ' The content could not be saved to disk.';

  if (kept.complete && kept.bytes <= inlineBytes) {
    return { fields: { content: new TextDecoder().decode(kept.head), truncated: false, bytes: kept.bytes, ...common }, note: unsaved };
  }

  const where = saved ? 'in the file named here' : 'not on disk';
  const preview = isText(kept.contentType) ? previewOf(kept) : '';
  const shown: Partial<PayAnswer> = preview
    ? {
        preview,
        preview_note: `A preview: the first ${Buffer.byteLength(preview)} bytes only. It is not the response and will not parse as it. ${saved ? 'The response is in the file.' : 'The rest was not kept.'}`,
      }
    : { preview_note: 'No preview: the content is not text.' };
  const again = ' Paying again would pay twice.';
  if (!kept.complete) {
    const reason = kept.bytes >= ceilingBytes ? `it is larger than the ${ceilingBytes} bytes this server keeps` : 'the body stopped arriving';
    return {
      fields: { truncated: true, incomplete: true, bytes_received: kept.bytes, ...common, ...shown },
      note: ` The content is incomplete: reading stopped after ${kept.bytes} bytes because ${reason}. What arrived is ${where}.${unsaved}${again}`,
    };
  }
  return {
    fields: { truncated: true, bytes: kept.bytes, ...common, ...shown },
    note: ` The content is too large to return here (${kept.bytes} bytes). All of it is ${where}; what is shown is a preview.${unsaved}${again}`,
  };
}

/** Added to what is said of a refusal that only a person's approval stands behind. */
const NEEDS_A_PERSON =
  ' The rule asks for a person\'s approval above a set amount, and this payment is above it. A person can approve this one payment at a terminal, with the command in "approve_with"; ' +
  'it asks for a passphrase that only they have. Asking again before that will say the same. Asking again after it is a new payment, and that one is paid.';
/** Said when the signer could not be asked, or is not the one this rule is for. */
const NO_SIGNER = 'No payment was made: there is no signer to sign it. Nothing was signed, sent or recorded. A person has to start the signer; paying again before that will say the same.';

const NOTES: Record<PayAnswer['state'], string> = {
  not_paid: 'No price could be had, so no payment was made. Nothing was signed.',
  created: 'The payment was recorded and nothing more happened. Nothing was signed.',
  authorized: 'The payment was allowed and has not been sent. Do not pay again for this.',
  rejected: 'Refused before anything was signed. Nothing was paid.',
  failed: 'Not paid. No money moved.',
  submitting: 'The payment is on its way and its outcome is not known yet. Do not pay again for this.',
  unknown:
    'The outcome is not known yet: the money may or may not have moved. Do not pay again for this. The server will ask the chain and record what happened.',
  submitted: 'Paid: the seller reported the transaction. The server confirms it on the chain by itself. Do not pay again for this.',
  completed: 'Paid, and confirmed on the chain.',
};

/** What the engine said after its first sentence, which the service says again in whole tokens. */
function afterFirstSentence(reason: string | undefined): string {
  const at = reason?.indexOf('. ') ?? -1;
  return at < 0 ? '' : ` ${reason!.slice(at + 2)}.`;
}
export class PaymentService {
  private readonly adapter: X402Adapter;
  private readonly engine: Engine;
  private readonly ledger: Ledger;
  private readonly signedPolicy: SignedPolicy;
  private readonly assetLabel: string;
  private readonly decimals: number;
  private readonly recoverEveryMs: number;
  private readonly log: (line: string) => void;
  private readonly signerReady?: () => Promise<string | undefined>;
  private readonly approvals?: () => readonly SignedApproval[];
  /** What was kept of each paid response, by payment id, between the seller answering and `pay` returning. */
  private readonly deliveries = new Map<string, KeptResponse>();
  private readonly inlineBytes: number;
  private readonly ceilingBytes: number;
  private timer?: NodeJS.Timeout;

  constructor(options: PaymentServiceOptions) {
    this.inlineBytes = options.maxContentBytes ?? DEFAULT_INLINE_BYTES;
    this.ceilingBytes = options.maxResponseBytes ?? DEFAULT_CEILING_BYTES;
    const { responsesDir } = options;
    this.signedPolicy = options.signedPolicy;
    this.ledger = options.ledger;
    this.assetLabel = options.assetLabel;
    this.decimals = options.decimals;
    this.recoverEveryMs = options.recoverEveryMs ?? 15_000;
    this.log = options.log ?? ((line) => console.error(line));
    this.signerReady = options.signerReady;
    this.approvals = options.approvals;
    this.adapter = new X402Adapter({
      signer: options.signer,
      chain: options.chain,
      network: options.network,
      asset: options.asset,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.httpTimeoutMs ? { httpTimeoutMs: options.httpTimeoutMs } : {}),
      // The whole body goes to disk as it arrives, before the adapter reports
      // the delivery and before `pay` answers. What is returned here is what
      // the ledger records of it: size, hash, whether it was all of it.
      onDelivered: async (reference, response) => {
        const kept = await keepResponse(response, { dir: responsesDir, reference, inlineBytes: this.inlineBytes, ceilingBytes: this.ceilingBytes });
        if (kept.saveError !== undefined) this.log(`pay: the content of ${reference} could not be saved (${kept.saveError})`);
        this.deliveries.set(reference, kept);
        // A response that arrives after its `pay` call gave up is never collected here: it is on disk. Keep only the latest few in hand.
        while (this.deliveries.size > 32) this.deliveries.delete(this.deliveries.keys().next().value!);
        return { bytes: kept.bytes, sha256: kept.sha256, complete: kept.complete };
      },
    });
    this.engine = new Engine({
      ledger: options.ledger,
      provider: this.adapter,
      developerPublicKey: options.developerPublicKey,
      submitTimeoutMs: options.submitTimeoutMs ?? 60_000,
      ...(options.countedElsewhere ? { countedElsewhere: options.countedElsewhere } : {}),
      ...(options.exclusive ? { exclusive: options.exclusive } : {}),
    });
  }

  /**
   * Resolve what an earlier run left open, then keep doing so on a timer.
   * Call this, and wait for it, before serving anything.
   */
  async start(): Promise<void> {
    await this.recover();
    if (this.recoverEveryMs > 0 && !this.timer) {
      this.timer = setInterval(() => void this.recover(), this.recoverEveryMs);
      this.timer.unref(); // the timer alone does not keep the process alive
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Ask the chain about every open payment. Sends nothing. Never throws. */
  async recover(): Promise<void> {
    try {
      for (const payment of await this.engine.recover()) {
        this.log(`recovery: payment ${payment.id} is ${payment.state}`);
      }
    } catch (error) {
      this.log(`recovery: could not finish this pass: ${(error as Error).message}`);
    }
  }

  private human(units: string): string {
    return decimalFromUnits(units, this.decimals);
  }

  /** What a URL costs. Signs nothing and records nothing. */
  async quote(url: string): Promise<QuoteAnswer> {
    const quote = await this.adapter.quote(url);
    if (quote.status !== 'priced') return quote;
    return {
      status: 'priced',
      url: quote.url,
      price: this.human(quote.amount),
      asset: this.assetLabel,
      amount_units: quote.amount,
      pay_to: quote.destination,
      network: quote.network,
      token: quote.asset,
      x402_version: quote.x402Version,
      payment_identifier: quote.paymentIdentifier,
    };
  }

  /** What the ledger already holds for a key, as an answer. Nothing is asked of anyone. */
  private replay(payment: Payment): PayAnswer {
    const reason = [...payment.history].reverse().find((event) => event.note !== undefined)?.note;
    const notPaid = payment.state === 'rejected' || payment.state === 'failed' || payment.state === 'unknown';
    return {
      state: payment.state,
      replayed: true,
      ...(notPaid && reason ? { reason } : {}),
      note: `${NOTES[payment.state]} This is the payment already recorded for this idempotency key; nothing was done now.`,
      reference: payment.id,
      ...(payment.verifiedRef ?? payment.providerRef ? { provider_reference: payment.verifiedRef ?? payment.providerRef } : {}),
      price: this.human(payment.request.amount),
      asset: this.assetLabel,
      amount_units: payment.request.amount,
      pay_to: payment.request.destination,
      delivered: payment.delivered,
      // What arrived then, as the ledger recorded it. The content is on disk, under the reference.
      ...(payment.delivery ? { sha256: payment.delivery.sha256, ...(payment.delivery.complete ? { bytes: payment.delivery.bytes } : { incomplete: true, bytes_received: payment.delivery.bytes }) } : {}),
    };
  }

  /**
   * Pay for a URL, at most `maxAmount` (a decimal string in whole tokens,
   * already validated). Every call is a new payment with its own idempotency
   * key, unless the caller gives one. The rule is the one this server was
   * started with; the caller has no say in it.
   */
  async pay(url: string, maxAmount: string, options: PayOptions = {}): Promise<PayAnswer> {
    const maxUnits = unitsFromDecimal(maxAmount, this.decimals);
    const idempotencyKey = options.idempotencyKey ?? randomUUID();
    // I6, before anything else: a key that has a payment gets that payment, with or without a signer.
    const known = options.idempotencyKey === undefined ? undefined : this.ledger.findByKey(idempotencyKey);
    if (known) return this.replay(known);
    // Is there a signer, and is it the one this rule is for? Asked first, so
    // that a payment is not recorded and authorised with nothing to sign it.
    // The signer can still go away after this; the payment then ends `failed`.
    if (this.signerReady) {
      let reason: string | undefined;
      try {
        reason = await this.signerReady();
      } catch {
        reason = 'the signer could not be asked';
      }
      if (reason !== undefined) {
        this.log(`pay: not paid, ${reason}`);
        return { state: 'not_paid', reason, note: NO_SIGNER, delivered: false };
      }
    }
    const approvals = this.approvalsFor(url);
    const result = await this.engine.payUpTo(
      { idempotencyKey, agentId: this.signedPolicy.policy.agentId, asset: this.assetLabel, resource: url, maxAmount: maxUnits, ...(approvals.length > 0 ? { approvals } : {}) },
      this.signedPolicy,
    );
    // Do not make the caller wait for the chain, and do not leave it to the timer either.
    void this.recover();

    const payment = result.payment;
    if (!payment) return { state: 'not_paid', reason: result.reason, note: NOTES.not_paid, delivered: false };
    // Another call with the same key got there while this one was asking the price.
    if (result.replayed) return this.replay(payment);

    const delivery = this.deliveries.get(payment.id);
    this.deliveries.delete(payment.id);
    const delivered = payment.delivered && delivery !== undefined;
    const overMaximum = payment.state === 'rejected' && BigInt(payment.request.amount) > BigInt(maxUnits);
    // Refused for want of a person's approval, and for nothing else. Said in the amounts people write.
    const { approveAbove } = this.signedPolicy.policy;
    const needsPerson = payment.state === 'rejected' && result.approvalNeeded === true && approveAbove !== undefined;
    const reason = overMaximum
      ? `price ${this.human(payment.request.amount)} ${this.assetLabel} is above your maximum of ${this.human(maxUnits)} ${this.assetLabel}`
      : needsPerson
        ? `price ${this.human(payment.request.amount)} ${this.assetLabel} is above ${this.human(approveAbove)} ${this.assetLabel}, the most this rule pays without a person's approval.${afterFirstSentence(result.reason)}`
        : result.reason;
    const paid = payment.state === 'submitted' || payment.state === 'completed';
    const about = delivered ? describe(delivery, this.inlineBytes, this.ceilingBytes) : undefined;
    return {
      state: payment.state,
      ...(reason ? { reason } : {}),
      ...(needsPerson ? { approval_needed: true, approve_with: `npx anchor approve ${payment.id}` } : {}),
      note: NOTES[payment.state] + (needsPerson ? NEEDS_A_PERSON : '') + (paid && !delivered ? ' The content did not arrive; paying again would pay twice.' : '') + (about?.note ?? ''),
      reference: payment.id,
      ...(payment.verifiedRef ?? payment.providerRef ? { provider_reference: payment.verifiedRef ?? payment.providerRef } : {}),
      price: this.human(payment.request.amount),
      asset: this.assetLabel,
      amount_units: payment.request.amount,
      pay_to: payment.request.destination,
      delivered,
      ...(about?.fields ?? {}),
    };
  }

  /** The approvals in hand that name this URL. Whatever goes wrong in reading them, there are none. */
  private approvalsFor(url: string): SignedApproval[] {
    if (!this.approvals || this.signedPolicy.policy.approveAbove === undefined) return [];
    try {
      return this.approvals().filter((signed) => (signed as { approval?: { resource?: unknown } } | null)?.approval?.resource === url);
    } catch (error) {
      this.log(`pay: the approvals could not be read (${(error as Error).message})`);
      return [];
    }
  }
  /** The token's label and decimal places, for whoever describes the tools. */
  get unit(): { label: string; decimals: number } {
    return { label: this.assetLabel, decimals: this.decimals };
  }
}
