/**
 * What the payment server does, apart from how it is spoken to: quote a URL,
 * pay for one under the developer's signed rule, and keep resolving whatever
 * is still open by asking the chain.
 *
 * A paid answer can be lost on the way. For a payment that was sent and whose
 * answer is not here, the service asks the seller for it again, by itself and
 * free (docs/redelivery.md section 4): on the next recovery pass, then after
 * about 1, 5, 15 and 60 minutes, and at once when the caller asks about that
 * payment again. It asks with `redeliver` from the adapter's package, which
 * is given no signer and cannot pay. It asks while the chain has not
 * confirmed the payment, too, and it never moves a payment: the answer is a
 * fact beside it. It stops on an answer, on a 410, and when the time the
 * seller keeps answers has passed.
 *
 * A 410 may say the sale was refunded, and name a transaction
 * (docs/refunds.md section 6). That is the seller's word, and only a
 * pointer: the service reads the chain itself, at its finalised block, and
 * records a refund only when the chain shows exactly what was paid coming
 * back to the wallet that paid, after the payment. A pointer the chain does
 * not show records nothing. While the chain cannot say yet, the seller is
 * asked again on the same schedule. A recorded refund is a fact beside the
 * payment: it moves nothing and gives nothing back to the rule's budget.
 *
 * It holds the signed rule and something to ask for signatures. In the
 * payment server that is a link to the separate signer (signer.ts), so no
 * wallet key is in this process. It holds no key that can write a rule, and
 * nothing here can change one. A rule that a person signs while it runs is
 * read before the next payment, with every check of a start (rule.ts), and a
 * payment under way keeps the rule it was decided under.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { KeyObject } from 'node:crypto';
import {
  askAgain,
  COUNTS_AS_SPENT,
  decimalFromUnits,
  DERIVED_INTENT,
  Engine,
  intentStatus,
  MAX_ATTEMPTS,
  NEEDS_RECOVERY,
  unitsFromDecimal,
  type AskAgain,
  type IntentPayResult,
  type Ledger,
  type Payment,
  type SignedApproval,
  type SignedPolicy,
} from '@withanchor/core';
import { fetchOnNewConnection as fetchOverMpp, MppAdapter, mppNetworkWithId, selfPaidFeeCeiling, type MppOffer, type TempoChainReader, type TempoSigner } from '@withanchor/mpp';
import { checkRefund, fetchOnNewConnection, NETWORKS, redeliver, X402Adapter, type ChainReader, type Offer, type Redelivery, type RefundPointer, type TypedDataSigner } from '@withanchor/x402';
import { withoutQuery, type Alerts } from './alerts.ts';
import { askedNetworks, watchingAnswers, type AskedNetworks } from './asked-networks.ts';
import { spentUnder } from './ledgers.ts';
import { refillLevel, watchingBalance } from './low-balance.ts';
import { ruleInForce, type RuleInForce } from './rule.ts';
import {
  endsWithinADay,
  forThePerson,
  otherNetwork,
  RULE_HAS_ENDED,
  RULE_TOTAL_REFUSAL,
  ruleFileNotUsable,
  ruleEnded,
  ruleEndsSoon,
  ruleTotalUsedUp,
  sellerNotNamed,
  sellerRefusal,
  shortWallet,
  SIGNER_IS_OLD,
  signerIsOld,
  signerTotalUsedUp,
  walletTooLittle,
  withSettings,
  type ForPerson,
  type PersonCommands,
  type RuleNeed,
} from './needs-person.ts';
import { approveCommand, needsBody } from './approvals.ts';
import { otherRequest, requestFor, requestOf, sameRequest, sameUrl, type AskedRequest, type CallOptions } from './request.ts';
import { DEFAULT_CEILING_BYTES, DEFAULT_INLINE_BYTES, isText, keepResponse, keptFileFor, mediaTypeOfKept, previewOf, readKept, type KeptResponse } from './responses.ts';
import type { NotReady } from './signer.ts';

/**
 * How long the engine gives one payment's whole call, unless told otherwise:
 * reading the price, the look at the balance, the signature and the paid
 * request together. The adapter waits for a paid answer until the
 * authorisation has expired, which is at most 60 seconds after the intent is
 * written. This is past that, with room for the answer to be saved, so that
 * the adapter's wait is the one that ends a call and not this limit.
 */
export const SUBMIT_TIMEOUT_MS = 75_000;

/**
 * When a seller is asked again for an answer that did not arrive, counted
 * from when this server first saw that it was missing: at once, which is the
 * next recovery pass, then after 1, 5, 15 and 60 minutes. Five times, and
 * then only when the caller asks about the payment.
 */
export const REDELIVER_AFTER_MS: readonly number[] = [0, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** How long a seller is taken to keep a paid answer when it does not say: 24 hours, in hours. */
export const DEFAULT_KEPT_HOURS = 24;
/** How far back `pay` looks for a payment of the same URL, recipient and price whose answer did not arrive. */
const EARLIER_PAYMENT_MS = 24 * 3600_000;

export interface PaymentServiceOptions {
  /** What signs the payment authorisations. In the payment server: the link to the separate signer. Left out only with `mpp`. */
  signer?: TypedDataSigner;
  /**
   * Pay over MPP on Tempo, in place of x402: what signs the one transfer a
   * payment is, and the chain it is found on afterwards. With it, `signer`
   * and `chain` are not used. `network` and `asset` are then a network of
   * the MPP list and its token; the adapter refuses any other.
   */
  mpp?: { signer: TempoSigner; chain: TempoChainReader };
  /**
   * Asked before every payment, before a price is asked for and before
   * anything is recorded. A reason means the payment cannot be signed for
   * now: `pay` answers `not_paid` with that reason, and nothing else
   * happens. A reason with a note of its own is said with that note: a
   * signer that is paused is not one that is missing. Left out, nothing is
   * asked.
   */
  signerReady?: () => Promise<string | NotReady | undefined>;
  /** The chain x402 payments are found on. Left out only with `mpp`. */
  chain?: ChainReader;
  ledger: Ledger;
  /** The developer's PUBLIC key. */
  developerPublicKey: KeyObject;
  signedPolicy: SignedPolicy | RuleInForce;
  /** CAIP-2 network, e.g. `eip155:84532`. */
  network: string;
  /** Token contract on that network. */
  asset: `0x${string}`;
  /** What the rule calls that token, e.g. `USDC`. */
  assetLabel: string;
  /** Decimal places of the token: 6 for USDC. */
  decimals: number;
  fetch?: typeof fetch;
  /**
   * Give up on the seller after this long. Left out, reading a price is
   * given 30 seconds and a paid request is waited for until its
   * authorisation has expired.
   */
  httpTimeoutMs?: number;
  /** The engine's limit for one payment's whole call. Default `SUBMIT_TIMEOUT_MS`. */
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
   * What other ledgers hold that counts against the same totals, the hard
   * cap's and the rule's, for a wallet that pays on several networks with
   * real funds. Passed to the engine as it is, and read again for what is
   * said to be left of the rule. See `countedOnOtherNetworks`.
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
  /**
   * Where a person is told of what they would want to know without watching:
   * a refusal, a payment that needs them, one that failed or is unknown, and
   * spending that passed a share of the rule's total. Sent after the ledger
   * has the facts, and never waited for. Left out, nobody is told.
   */
  alerts?: Alerts;
  /**
   * The level below which the wallet needs a refill, in the token's smallest
   * units, when a person set one. Left out, five payments at the most the
   * rule allows for one. One alert is sent when the wallet falls below it:
   * see `alertLow`. Without `alerts` it is not used.
   */
  refillBelow?: string;
  /**
   * How the commands a person is told of name this service's settings, and
   * the line that signs a new rule. The service does not know which settings
   * file it was started from; whoever started it does. Left out, the
   * commands are named bare.
   */
  personCommands?: PersonCommands;
  /**
   * Every network the server pays on, this service's among them, for one
   * that holds two: what is said to a person of a seller that is paid
   * somewhere else names them all. Left out, this service's own.
   */
  heldNetworks?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** Where log lines go. Never the protocol stream, and never a key. */
  log?: (line: string) => void;
  /** When a seller is asked again for an answer that did not arrive. Default `REDELIVER_AFTER_MS`. */
  redeliverAfterMs?: readonly number[];
  /** For tests: this machine's clock, in milliseconds. Only the asking again, and the warning that the rule ends within a day, read it. */
  now?: () => number;
}

export type QuoteAnswer =
  | {
      status: 'priced';
      url: string;
      /** The price as people write it, e.g. `0.01`. It is what a payment is counted at, so it holds `fee_ceiling` when there is one. */
      price: string;
      asset: string;
      /** The same price in the token's smallest unit. */
      amount_units: string;
      /**
       * Over MPP, when the seller does not pay the network fee: the most
       * that fee can cost the wallet, which is inside the price, as people
       * write it and in the token's smallest unit.
       */
      fee_ceiling?: string;
      fee_ceiling_units?: string;
      pay_to: string;
      network: string;
      token: string;
      /** Over x402: the protocol version the seller answered in, and whether it declares the payment-identifier extension. */
      x402_version?: number;
      payment_identifier?: boolean;
      /** Over MPP: said so. An x402 price carries `x402_version` and no such word. */
      protocol?: 'mpp';
      /**
       * Only from a server that holds two networks, for a seller that is paid
       * on either: the price on the other one. What stands above it is the
       * price on the network that would be paid on now.
       */
      other?: { price: string; asset: string; amount_units: string; pay_to: string; network: string };
    }
  | {
      status: 'unavailable';
      url: string;
      cause: 'not_payable' | 'unsupported' | 'error';
      reason: string;
      x402_version?: number;
      offered?: Offer[] | MppOffer[];
      /** When the seller declares another HTTP method than the one sent: that method, upper case. */
      method?: string;
    };

/**
 * What a caller may say about one call to `pay`, beyond the URL and the
 * maximum: how the URL is called (`CallOptions`: GET unless said, or POST
 * with a body), and which purchase the call is for.
 */
export interface PayOptions extends CallOptions {
  /**
   * The purchase this call is for. Every call for the same purchase is
   * answered from its last attempt, as `Engine.payIntent` does: while one
   * is open, or once one completed, nothing is asked of anyone and nothing
   * is sent; after a failed one, the call is the retry, up to
   * `MAX_ATTEMPTS`. One intent is one request: one URL, one method, one
   * body. Left out, the intent is derived from the request, the recipient
   * and the price.
   */
  intentId?: string;
}

/**
 * Why a caller's intent id cannot be used, or undefined if it can: 1 to 100
 * printable characters, no spaces, no `#`, not starting with `derived:`.
 * The engine refuses the same ones; this says so before anything is asked.
 */
export function intentIdProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[\x21\x22\x24-\x7E]{1,100}$/.test(value)) return 'an intent id is 1 to 100 printable characters, with no spaces and no #';
  if (value.startsWith(DERIVED_INTENT)) return `an intent id of your own cannot start with ${DERIVED_INTENT}`;
  return undefined;
}

export interface PayAnswer {
  /** The payment's state in the ledger, or `not_paid` when no payment was even recorded. */
  state: Payment['state'] | 'not_paid';
  /**
   * True when this call sent nothing because of what its intent already
   * had: an open payment, a completed one, or no attempts left. The payment
   * described is that one. Its content is not handed over again here,
   * unless it had not arrived and the seller has now sent it again.
   */
  replayed?: boolean;
  /**
   * True when what is returned is the answer to an EARLIER payment for the
   * same URL, recipient and price: one that was paid and whose answer did
   * not arrive. The seller sent it again, free, and nothing was paid now.
   * `reference` and `paid_at` are that payment's. The answer is what the
   * seller kept then, so it may be up to a day old.
   */
  earlier_payment?: boolean;
  /** When the earlier payment was made. */
  paid_at?: string;
  /** The purchase this call was for: the caller's own id, or one derived from the URL, the recipient and the price. */
  intent_id?: string;
  /** Which attempt at the purchase the payment described is, from 1. */
  attempt?: number;
  /**
   * Whether asking again is safe. `safe`: no money moved. `check-status`:
   * money may have moved; do not pay again, ask how it stands. `done`: paid.
   */
  ask_again: AskAgain;
  /** The same, in plain words, with what asking again would do. */
  ask_again_note: string;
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
  /** The network the payment described is on, as `quote` names it. Only from a server that holds two networks. */
  network?: string;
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
/** And for a POST with a body, which the person has to be shown and this server does not keep. */
const NEEDS_THE_BODY =
  ' The approval is for this body and no other, and this server does not keep the body. In the command, FILE stands for a file that holds exactly the body you sent, with no line end added: ' +
  'write it to one for the person if you can, and give them the command with that file. They are shown the body before they approve it.';
/** Said when the signer that answers is not one that signs under this rule here. */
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

/**
 * How a payment's failure reads when the signer, and nothing else, refused
 * it for the rule's total. This server counts spending from its ledger,
 * where a payment that failed for certain stops counting. The signer counts
 * every signature it gave, for good. So the ledger can show room that the
 * signer does not have, and the payment then fails here, at the signer.
 *
 * The whole sentence, never a part of it: a reason can hold a seller's own
 * words, and no words of a stranger's may make this server say what follows.
 * The first is how a purchase over x402 and a transfer end, the second a
 * purchase over MPP.
 */
const SIGNER_TOTAL_REFUSALS: ReadonlySet<string> = new Set([
  'could not sign the authorisation: signer refused: amount would exceed the total budget',
  'could not sign the transaction: signer refused: amount would exceed the total budget',
]);

/** Whether a failed payment's reason is the signer's refusal for the rule's total, by the signer's own count. */
export function signerRefusedForTotal(reason: string | undefined): boolean {
  return reason !== undefined && SIGNER_TOTAL_REFUSALS.has(reason);
}

/** That refusal in plain words, of a payment or of a transfer. */
export function signerTotalReason(what: 'payment' | 'transfer'): string {
  return `the signer refused it: by its own count, this ${what} would pass the rule's total`;
}

/** Why the signer's count and a ledger's differ, in the words every place that says it uses. */
export const SIGNER_COUNTS = 'The signer counts everything it has signed for under a rule, for good, payments that failed afterwards included.';

/** Added to what is said of a payment the signer refused for the rule's total. */
const SIGNER_HAS_NO_ROOM =
  ` ${SIGNER_COUNTS} This server's ledger does not count those, so it allowed a payment the signer has no room for. ` +
  'Nothing this caller can do changes that, and asking again will be refused the same way: only a person can sign a rule.';
/** And whether to ask again: no money moved, and asking again is no use. */
const SIGNER_HAS_NO_ROOM_ASK_AGAIN =
  "No money moved. Asking again will be refused the same way: the signer's count does not go down. Tell a person instead: only a person can sign a rule the signer has room under, " +
  'and "npx @withanchor/cli status" shows them the command.';

/** What the engine said after its first sentence, which the service says again in whole tokens. */
function afterFirstSentence(reason: string | undefined): string {
  const at = reason?.indexOf('. ') ?? -1;
  return at < 0 ? '' : ` ${reason!.slice(at + 2)}.`;
}

/** Whether asking again is safe, in plain words, and what it would do. */
function askAgainNote(ask: AskAgain, about: { derived: boolean; attempt?: number; used?: boolean; nothingRecorded?: boolean }): string {
  const again = about.derived ? 'Asking again for the same URL at the same price' : 'Asking again with the same intent id';
  if (ask === 'check-status') return `Do not ask to pay for this again: the money may have moved. ${again} sends nothing while this payment is open, and says how it stands.`;
  if (ask === 'done') return about.derived ? 'Paid. Asking again for the same URL buys it again.' : 'Paid. Asking again with the same intent id returns this payment and pays nothing.';
  if (about.nothingRecorded) return 'Safe to ask again: nothing was paid.';
  if (about.used) return `Safe to ask again, no money moved, but this purchase has used all ${MAX_ATTEMPTS} of its attempts: ${again.toLowerCase()} sends nothing. Give a new intent id to try again.`;
  if (about.attempt !== undefined && about.attempt >= MAX_ATTEMPTS) return `No money moved. That was the last of its ${MAX_ATTEMPTS} attempts: ${again.toLowerCase()} sends nothing. Give a new intent id to try again.`;
  if (about.attempt !== undefined) return `Safe to ask again: no money moved. ${again} is attempt ${about.attempt + 1} of ${MAX_ATTEMPTS}.`;
  return 'Safe to ask again: nothing was paid.';
}
/**
 * Said of a paid answer that its seller, asked for it again, did not send
 * and said to ask for later. Of what the seller sent, only its status (503)
 * and its bounded number of seconds are used, in round words: none of its
 * own words, which are a stranger's.
 */
function stillConfirming(seconds: number): string {
  const when = seconds < 30 ? 'in a few seconds' : seconds < 90 ? 'in about a minute' : `in about ${Math.round(seconds / 60)} minutes`;
  return `The seller says it is still confirming the payment: ask again ${when}.`;
}

/** What `read` answers: one piece of a kept response. */
export interface ReadAnswer {
  reference: string;
  content_type: string;
  offset: number;
  /** How many bytes this piece holds. */
  bytes: number;
  total_bytes: number;
  /** Of the whole file, to check the pieces put together. */
  sha256: string;
  /** `utf8` for text, `base64` for anything else. */
  encoding: 'utf8' | 'base64';
  content: string;
  done: boolean;
  next_offset: number | null;
  note: string;
}

/** What this process knows of asking a seller again for one payment's answer. */
interface LostAnswer {
  /** When this process first saw that the answer was missing, in milliseconds. The schedule counts from here. */
  first: number;
  /** How many of the scheduled askings have been made. */
  asked: number;
  /** How long the seller says it keeps answers, in hours, once it has said. */
  keptHours?: number;
  /** Why asking has stopped: the seller said it is gone (410), or has none to send (402, 409), or the keep time has passed. */
  over?: { why: 'gone' | 'refused'; reason: string } | { why: 'time' };
  /**
   * What became of a refund the seller spoke of, when it spoke of one.
   * `open`: the chain cannot say yet, or the seller named no transaction
   * yet, so it is asked about again on the schedule. `not`: the chain shows
   * that the transaction it named is no refund of this payment.
   */
  refund?: { state: 'open' | 'not'; transaction?: string };
  /** True when the last look found nothing to ask with: the seller does not say it keeps paid answers. It is looked at again each time. */
  notKept?: boolean;
  /**
   * Set while the seller's last word, asked again, was to ask later: with
   * the seconds it gave, when it answered 503 with a whole number from 1 to
   * 3600. Only said to the caller. The schedule does not read it.
   */
  later?: { seconds?: number };
}

/** What became of asking again: the answer, kept; or why there is none now. */
type Fetched = { outcome: 'answer'; kept: KeptResponse } | { outcome: 'gone' | 'refused' | 'later' | 'cannot' };

export class PaymentService {
  private readonly adapter: X402Adapter | MppAdapter;
  private readonly engine: Engine;
  private readonly ledger: Ledger;
  /** The rule in force, or during a payment the rule of that payment. */
  private readonly rule: RuleInForce;
  private readonly assetLabel: string;
  private readonly decimals: number;
  private readonly recoverEveryMs: number;
  private readonly log: (line: string) => void;
  private readonly signerReady?: () => Promise<string | NotReady | undefined>;
  private readonly approvals?: () => readonly SignedApproval[];
  private readonly alerts?: Alerts;
  private readonly countedElsewhere?: () => readonly Payment[];
  /** The level below which the wallet needs a refill, in smallest units, when the settings name one. */
  private readonly refillGiven?: string;
  /**
   * What the wallet was last known to hold, in smallest units: the balance
   * an adapter read before signing a payment, or that balance less a payment
   * whose money moved or may have. In hand only. Undefined until a balance
   * has been read in this process.
   */
  private lastHeld?: bigint;
  /** The balance the adapter read last, with the count of reads so far: a payment knows by the count whether the read was its own. */
  private lastRead?: { held: bigint; wallet: string; count: number };
  /** Payments whose outcome, once the chain gave it, has been told. Two passes that share one answer tell it once. */
  private readonly toldResolved = new Set<string>();
  /** What was kept of each paid response, by payment id, between the seller answering and `pay` returning. */
  private readonly deliveries = new Map<string, KeptResponse>();
  private readonly inlineBytes: number;
  private readonly responsesDir: string;
  private readonly ceilingBytes: number;
  private timer?: NodeJS.Timeout;
  /** How a seller is read and asked again. Nothing in it can sign. */
  private readonly reading: { network: string; asset: string; fetch?: typeof fetch; httpTimeoutMs?: number };
  /** The chain, read only: a refund a seller speaks of is looked for on it. Over MPP there is none: no seller is asked again there, so none speaks of a refund. */
  private readonly chain?: ChainReader;
  private readonly redeliverAfterMs: readonly number[];
  private readonly now: () => number;
  /**
   * What this process knows of asking again, for each payment whose answer
   * is not here. Kept in hand only: after a restart it is made again from
   * the ledger, and a seller is asked once more.
   */
  private readonly lost = new Map<string, LostAnswer>();
  /** The asking again that is under way, by payment. One at a time for one payment. */
  private readonly asking = new Map<string, Promise<Fetched>>();
  /**
   * Whole answers that came by asking again and that no caller has been
   * handed yet, by payment: the next call for that purchase gets one, once.
   * In hand only, and only the latest few; all of them are on disk.
   */
  private readonly unseen = new Map<string, KeptResponse>();
  private pass?: Promise<void>;
  private readonly personCommands: PersonCommands;
  /** The network paid on, by the name on Anchor's own list, and the most its fee can cost where the wallet pays that. */
  private readonly networkName: string;
  private readonly heldNetworks: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  private readonly feeCeiling?: string;
  /** What the seller of the purchase under way asked to be paid on, as its own answer said. One for each call to `pay`. */
  private readonly asked = new AsyncLocalStorage<{ networks?: AskedNetworks }>();
  /** The sentence for a person that an answer's note ends with, kept beside the answer: no field of the answer holds it. */
  private readonly forPerson = new WeakMap<PayAnswer, ForPerson>();

  constructor(options: PaymentServiceOptions) {
    this.inlineBytes = options.maxContentBytes ?? DEFAULT_INLINE_BYTES;
    this.ceilingBytes = options.maxResponseBytes ?? DEFAULT_CEILING_BYTES;
    const { responsesDir } = options;
    this.responsesDir = responsesDir;
    this.rule = ruleInForce(options.signedPolicy);
    this.ledger = options.ledger;
    this.assetLabel = options.assetLabel;
    this.decimals = options.decimals;
    this.recoverEveryMs = options.recoverEveryMs ?? 15_000;
    this.log = options.log ?? ((line) => console.error(line));
    this.signerReady = options.signerReady;
    this.approvals = options.approvals;
    this.alerts = options.alerts;
    this.countedElsewhere = options.countedElsewhere;
    this.refillGiven = options.refillBelow;
    this.reading = { network: options.network, asset: options.asset, ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.httpTimeoutMs ? { httpTimeoutMs: options.httpTimeoutMs } : {}) };
    this.chain = options.chain;
    this.redeliverAfterMs = options.redeliverAfterMs ?? REDELIVER_AFTER_MS;
    this.now = options.now ?? Date.now;
    this.personCommands = options.personCommands ?? {};
    const submitTimeoutMs = options.submitTimeoutMs ?? SUBMIT_TIMEOUT_MS;
    const { mpp } = options;
    const tempo = mpp ? mppNetworkWithId(options.network) : undefined;
    this.networkName = tempo?.name ?? Object.values(NETWORKS).find((network) => network.id === options.network)?.name ?? options.network;
    this.heldNetworks = options.heldNetworks ?? [{ id: options.network, name: this.networkName }];
    if (tempo) this.feeCeiling = selfPaidFeeCeiling(tempo).toString();
    if (!mpp && (!options.signer || !options.chain)) throw new TypeError('a payment service is given a signer and a chain, or what it pays over MPP with');
    // When somebody is to be told of a wallet that runs low: the look at the balance that a payment already
    // takes is listened in on. Nothing more is read from the chain, and the adapter is answered as it would be.
    // What was read is used after the payment is over, never during it.
    const watched = <Chain extends { balanceOf?(token: `0x${string}`, owner: `0x${string}`): Promise<bigint> }>(chain: Chain): Chain =>
      this.alerts ? watchingBalance(chain, (held, wallet) => this.balanceRead(held, wallet)) : chain;
    const shared = {
      // The look at the wallet's balance, before anything is signed, is given a small share of the time a
      // payment has: a chain that is slow to answer must never be what leaves a payment's outcome unknown.
      balanceTimeoutMs: Math.max(1, Math.min(3000, Math.floor(submitTimeoutMs / 4))),
      // As the adapter reaches a seller by itself, with the seller's request for payment listened in on:
      // which networks it asks to be paid on is said to a person when this server's is not one of them.
      fetch: watchingAnswers(options.fetch ?? (mpp ? fetchOverMpp : fetchOnNewConnection), (headers) => {
        const about = this.asked.getStore();
        if (about) about.networks = askedNetworks(headers);
      }),
      ...(options.httpTimeoutMs ? { httpTimeoutMs: options.httpTimeoutMs } : {}),
      // The whole body goes to disk as it arrives, before the adapter reports
      // the delivery and before `pay` answers. What is returned here is what
      // the ledger records of it: size, hash, whether it was all of it.
      onDelivered: async (reference: string, response: Response) => {
        const kept = await keepResponse(response, { dir: responsesDir, reference, inlineBytes: this.inlineBytes, ceilingBytes: this.ceilingBytes });
        if (kept.saveError !== undefined) this.log(`pay: the content of ${reference} could not be saved (${kept.saveError})`);
        this.deliveries.set(reference, kept);
        // A response that arrives after its `pay` call gave up is never collected here: it is on disk. Keep only the latest few in hand.
        while (this.deliveries.size > 32) this.deliveries.delete(this.deliveries.keys().next().value!);
        return { bytes: kept.bytes, sha256: kept.sha256, complete: kept.complete };
      },
    };
    this.adapter = mpp
      ? new MppAdapter({ signer: mpp.signer, chain: watched(mpp.chain), network: options.network, asset: options.asset, ...shared })
      : new X402Adapter({ signer: options.signer!, chain: watched(options.chain!), network: options.network, asset: options.asset, ...shared });
    this.engine = new Engine({
      ledger: options.ledger,
      provider: this.adapter,
      developerPublicKey: options.developerPublicKey,
      submitTimeoutMs,
      ...(options.countedElsewhere ? { countedElsewhere: options.countedElsewhere } : {}),
      ...(options.exclusive ? { exclusive: options.exclusive } : {}),
    });
  }

  /**
   * Resolve what an earlier run left open, then keep doing so on a timer.
   * Call this, and wait for it, before serving anything.
   */
  async start(): Promise<void> {
    await this.recoverPayments();
    // Answers that did not arrive are asked for without holding the start up: a seller may be slow.
    void this.redeliverLost();
    if (this.recoverEveryMs > 0 && !this.timer) {
      this.timer = setInterval(() => void this.recover(), this.recoverEveryMs);
      this.timer.unref(); // the timer alone does not keep the process alive
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * One recovery pass: ask the chain about every open payment, then ask
   * sellers again for the answers that are due to be asked for. It pays
   * nothing and signs nothing. Never throws.
   */
  async recover(): Promise<void> {
    await this.recoverPayments();
    await this.redeliverLost();
  }

  /** Ask the chain about every open payment. Sends nothing. Never throws. */
  private async recoverPayments(): Promise<void> {
    try {
      for (const payment of await this.engine.recover()) {
        this.log(`recovery: payment ${payment.id} is ${payment.state}`);
        this.alertResolved(payment);
      }
    } catch (error) {
      this.log(`recovery: could not finish this pass: ${(error as Error).message}`);
    }
  }

  private get signedPolicy(): SignedPolicy {
    return this.rule.signed;
  }

  /** The level below which the wallet needs a refill, in smallest units: the one in the settings, or else one worked out from the rule. */
  private get refillBelow(): bigint {
    return refillLevel(this.signedPolicy.policy, this.refillGiven) ?? 0n;
  }

  private human(units: string): string {
    return decimalFromUnits(units, this.decimals);
  }

  // ---- Answers that did not arrive (docs/redelivery.md section 4) ----

  /** When a payment was sent: the time of its intent, in milliseconds. */
  static sentAt(payment: Payment): number {
    return Date.parse(payment.history.find((event) => event.kind === undefined && event.to === 'submitting')?.at ?? '');
  }

  /**
   * Whether a payment was sent and its answer is not here, or not all of it,
   * and there is something to ask again with. A payment the chain says never
   * went through is not one: no money moved, so nothing is owed. One that is
   * being sent at this moment is not one either.
   *
   * Asking again is making the paid request again, without a payment. For a
   * GET the ledger holds all of it. A POST's body is never kept, only its
   * hash, so a POST's answer can be asked for again only by a caller that
   * gives the same request, body and all (`asked`): the hash shows it is the
   * same. Without one, a payment for a POST is not one to ask again about,
   * and no GET is ever sent in its place.
   */
  private lostAnswer(payment: Payment, asked?: AskedRequest): boolean {
    if (!this.answerMissing(payment)) return false;
    return requestOf(payment)?.method === 'GET' || (asked !== undefined && sameRequest(payment, asked.key));
  }

  /** Whether a payment was sent, its answer is not here or not all of it, and the seller was given an identifier to ask again by. */
  private answerMissing(payment: Payment): boolean {
    return (
      payment.provider === this.adapter.name &&
      requestOf(payment) !== undefined &&
      (payment.state === 'unknown' || payment.state === 'submitted' || payment.state === 'completed') &&
      (!payment.delivered || payment.delivery?.complete === false) &&
      typeof payment.providerContext?.deliverySecret === 'string'
    );
  }

  /** Why asking again for a payment's answer has stopped, or is past its time; undefined while it can still be asked for. */
  private overFor(payment: Payment): LostAnswer['over'] {
    const known = this.lost.get(payment.id);
    if (known?.over) return known.over;
    const keptMs = (known?.keptHours ?? DEFAULT_KEPT_HOURS) * 3600_000;
    return this.now() > PaymentService.sentAt(payment) + keptMs ? { why: 'time' } : undefined;
  }

  /**
   * Said to the caller of a payment whose answer can no longer be fetched.
   * When the ledger records a refund of it, or the seller spoke of one, that
   * is said too: what the chain showed, and never the seller's word alone.
   */
  private overNote(over: NonNullable<LostAnswer['over']>, payment: Payment): string {
    return PaymentService.overSaid(over) + this.refundNote(payment);
  }

  private refundNote(payment: Payment): string {
    const { refund } = payment;
    if (refund !== undefined) {
      const sender = refund.sender.toLowerCase() === payment.request.destination.toLowerCase() ? `${refund.sender}, the address that was paid` : `${refund.sender}, which is not the address that was paid`;
      return ` This payment was refunded: ${this.human(refund.amount)} ${this.assetLabel} came back to the wallet that paid, by ${refund.transaction}, from ${sender}. The chain shows that transfer; it cannot show that it was meant as this refund. A refund gives nothing back to the rule's budget.`;
    }
    const spoken = this.lost.get(payment.id)?.refund;
    if (spoken === undefined) return '';
    const by = spoken.transaction === undefined ? '' : `, by ${spoken.transaction}`;
    if (spoken.state === 'not') return ` The seller says it refunded this payment${by}; the chain does not show that, and no refund is recorded.`;
    return spoken.transaction === undefined
      ? ' The seller says it is refunding this payment and names no transaction yet; no refund is recorded, and this server asks again by itself.'
      : ` The seller says it refunded this payment${by}; the chain has not shown that yet, and this server looks again by itself.`;
  }

  private static overSaid(over: NonNullable<LostAnswer['over']>): string {
    if (over.why === 'gone') return ` The seller was asked for the answer again and no longer has it (it says: ${over.reason}). Nothing more can be fetched for this payment: see the seller's refund terms.`;
    if (over.why === 'refused') return ` The seller was asked for the answer again and has none to send for this payment (it says: ${over.reason}). Nothing more can be fetched: see the seller's refund terms.`;
    return ' The time a seller keeps a paid answer has passed. Nothing more can be fetched for this payment: see the seller\'s refund terms.';
  }

  /**
   * Ask the seller again for one payment's answer, and keep it if it comes.
   * Free: nothing is signed, and the payment is not moved. One asking at a
   * time for one payment; a second caller gets the first one's result.
   */
  private fetchAgain(payment: Payment, expect?: { destination: string; amount: string }, asked?: AskedRequest): Promise<Fetched> {
    const running = this.asking.get(payment.id);
    if (running) return running;
    const work = this.fetchAgainOnce(payment, expect, asked).finally(() => this.asking.delete(payment.id));
    this.asking.set(payment.id, work);
    return work;
  }

  private async fetchAgainOnce(payment: Payment, expect?: { destination: string; amount: string }, asked?: AskedRequest): Promise<Fetched> {
    // A POST is made again only with the body its payment was for, which only a caller can give.
    const call = asked !== undefined && sameRequest(payment, asked.key) ? asked.call : undefined;
    if (requestOf(payment)?.method !== 'GET' && call === undefined) return { outcome: 'cannot' };
    const entry = this.lost.get(payment.id) ?? { first: this.now(), asked: 0 };
    this.lost.set(payment.id, entry);
    // What is in hand of it now. A partial file is never written over: a whole answer is kept beside it.
    const partial = payment.delivered;
    let result: Redelivery;
    try {
      result = await redeliver(payment.request.resource!, { ...this.reading, reference: payment.id, context: payment.providerContext, ...(expect ? { expect } : {}), ...(call ? { call } : {}) });
    } catch {
      result = { outcome: 'later', reason: 'the seller could not be asked' };
    }
    if (result.keptHours !== undefined) entry.keptHours = result.keptHours;
    entry.notKept = result.outcome === 'cannot';
    if (result.outcome === 'later') entry.later = result.retryAfterSeconds === undefined ? {} : { seconds: result.retryAfterSeconds };
    else delete entry.later;
    if (result.outcome === 'gone' || result.outcome === 'refused') {
      entry.over = { why: result.outcome, reason: result.reason };
      this.log(`redelivery: payment ${payment.id}: the seller has no answer to send again (${result.outcome}: ${result.reason})`);
      if (result.outcome === 'gone' && result.refund !== undefined) await this.refundSpokenOf(payment, entry, result.refund);
      return { outcome: result.outcome };
    }
    if (result.outcome !== 'answer') {
      this.log(`redelivery: payment ${payment.id}: not now (${result.reason})`);
      return { outcome: result.outcome };
    }
    let kept: KeptResponse;
    try {
      kept = await keepResponse(result.response, { dir: this.responsesDir, reference: payment.id, inlineBytes: this.inlineBytes, ceilingBytes: this.ceilingBytes, again: true });
    } catch {
      this.log(`redelivery: payment ${payment.id}: the seller answered and nothing of the answer arrived`);
      return { outcome: 'later' };
    }
    // Cut short again, with a partial answer already in hand: nothing new to record.
    if (!kept.complete && partial) {
      this.log(`redelivery: payment ${payment.id}: the answer was cut short again, after ${kept.bytes} bytes`);
      return { outcome: 'later' };
    }
    if (kept.saveError !== undefined) this.log(`redelivery: the content of ${payment.id} could not be saved (${kept.saveError})`);
    try {
      // A fact beside the payment. It moves nothing (I1, I5).
      this.ledger.recordDelivery(payment.id, { bytes: kept.bytes, sha256: kept.sha256, complete: kept.complete });
    } catch (error) {
      this.log(`redelivery: payment ${payment.id}: the answer arrived and could not be recorded (${(error as Error).message})`);
      return { outcome: 'later' };
    }
    if (kept.complete) {
      this.lost.delete(payment.id);
      this.unseen.set(payment.id, kept);
      while (this.unseen.size > 32) this.unseen.delete(this.unseen.keys().next().value!);
    }
    this.log(`redelivery: payment ${payment.id}: the seller sent the answer again, ${kept.bytes} bytes${kept.complete ? '' : ', not all of it'}`);
    return { outcome: 'answer', kept };
  }

  /**
   * A seller said a payment was refunded. Its word is a pointer: the chain
   * is read, at its finalised block, and the refund is recorded only when
   * the chain shows it (docs/refunds.md section 6). Nothing is signed, the
   * payment does not move, and nothing it counted against is given back.
   * Never throws.
   */
  private async refundSpokenOf(payment: Payment, entry: LostAnswer, pointer: RefundPointer): Promise<void> {
    const { transaction } = pointer;
    if (transaction === undefined) {
      entry.refund = { state: 'open' };
      this.log(`refund: payment ${payment.id}: the seller says it is being refunded and names no transaction yet. Nothing is recorded`);
      return;
    }
    // As the ledger has it now: the chain may have confirmed the payment since this asking began.
    const now = this.ledger.get(payment.id) ?? payment;
    if (!this.chain) return;
    const checked = await checkRefund(this.chain, this.reading.asset, now, this.ledger.all(), transaction);
    if (checked.outcome === 'recorded') {
      delete entry.refund;
      return;
    }
    if (checked.outcome === 'later') {
      entry.refund = { state: 'open', transaction };
      this.log(`refund: payment ${payment.id}: the seller says it refunded it by ${transaction}; not recorded yet (${checked.reason})`);
      return;
    }
    if (checked.outcome === 'not') {
      entry.refund = { state: 'not', transaction };
      this.log(`refund: payment ${payment.id}: the seller says it refunded it by ${transaction}, and nothing was recorded: ${checked.reason}`);
      return;
    }
    try {
      // A fact beside the payment, written only from what the chain showed. It moves nothing (I1, I2, I5).
      this.ledger.recordRefund(payment.id, checked.refund);
    } catch (error) {
      entry.refund = { state: 'open', transaction };
      this.log(`refund: payment ${payment.id}: the chain shows the refund ${transaction}, and it could not be recorded (${(error as Error).message})`);
      return;
    }
    delete entry.refund;
    this.log(
      `refund: payment ${payment.id}: the chain shows ${checked.refund.amount} came back by ${transaction}, from ${checked.refund.sender}${checked.fromPaidAddress ? ', the address that was paid' : ', which is not the address that was paid'}. Recorded`,
    );
  }

  /**
   * Ask again for every answer that is due to be asked for. One pass at a
   * time; a second call joins the one under way. Never throws.
   */
  redeliverLost(): Promise<void> {
    this.pass ??= this.redeliverLostOnce().finally(() => {
      this.pass = undefined;
    });
    return this.pass;
  }

  private async redeliverLostOnce(): Promise<void> {
    try {
      for (const payment of this.ledger.all()) {
        if (!this.answerMissing(payment)) {
          this.lost.delete(payment.id);
          continue;
        }
        // A POST's body is not here: its answer is asked for when a caller gives the request again, not on a pass.
        if (!this.lostAnswer(payment)) continue;
        const over = this.overFor(payment);
        // A 410 ends the asking for the answer. While the seller spoke of a refund that the chain could not
        // show yet, it is asked again on the same schedule, for the refund's sake, until the keep time is over.
        const refundOpen = over?.why === 'gone' && this.lost.get(payment.id)?.refund?.state === 'open' && payment.refund === undefined;
        if (over && !refundOpen) continue;
        const entry = this.lost.get(payment.id) ?? { first: this.now(), asked: 0 };
        this.lost.set(payment.id, entry);
        const due = this.redeliverAfterMs[entry.asked];
        if (due === undefined || this.now() < entry.first + due) continue;
        entry.asked += 1;
        await this.fetchAgain(payment);
      }
    } catch (error) {
      this.log(`redelivery: could not finish this pass: ${(error as Error).message}`);
    }
  }

  /**
   * A call that was answered from a payment already in the ledger, whose
   * answer is not here: the caller is asking about that payment again, so
   * the seller is asked for the answer at once. If it comes, it is handed
   * over with what the ledger says of the payment. Nothing is paid.
   */
  private async withLostAnswer(answer: PayAnswer, asked: AskedRequest): Promise<PayAnswer> {
    const payment = answer.replayed === true && answer.reference !== undefined ? this.ledger.get(answer.reference) : undefined;
    if (!payment) return answer;
    const handOver = (kept: KeptResponse): PayAnswer => {
      this.unseen.delete(payment.id);
      const about = describe(kept, this.inlineBytes, this.ceilingBytes);
      const { sha256: _sha256, bytes: _bytes, incomplete: _incomplete, bytes_received: _received, ...rest } = answer;
      return { ...rest, delivered: true, note: `${answer.note} Its answer had not arrived; the seller was asked for it again, free, and sent it.${about.note}`, ...about.fields };
    };
    // It came since, on a pass of this server's own, and nobody has been handed it.
    const came = this.unseen.get(payment.id);
    if (came) return handOver(came);
    if (!this.lostAnswer(payment, asked)) return answer;
    const over = this.overFor(payment);
    if (over) return { ...answer, note: answer.note + this.overNote(over, payment) };
    const got = await this.fetchAgain(payment, undefined, asked);
    if (got.outcome === 'answer') return handOver(got.kept);
    const now = this.lost.get(payment.id)?.over;
    if (now) return { ...answer, note: answer.note + this.overNote(now, payment) };
    if (got.outcome === 'cannot') return { ...answer, note: `${answer.note} Its answer has not arrived, and this seller does not say that it keeps paid answers, so it was not asked for again.` };
    const seconds = this.lost.get(payment.id)?.later?.seconds;
    if (seconds !== undefined) return { ...answer, note: `${answer.note} Its answer has not arrived. ${stillConfirming(seconds)} This server keeps asking by itself.` };
    return { ...answer, note: `${answer.note} Its answer has not arrived. The seller was asked for it again, free, and has not sent it yet; this server keeps asking by itself.` };
  }

  /**
   * For a payment whose answer is not here, when its seller, last asked for
   * it again, said to ask later: that, in this server's own sentence, with
   * the time the seller gave when it gave one that can be used. Undefined
   * when this process has not asked the seller, or the seller said anything
   * else. Reads what is in hand and asks nobody.
   */
  askLater(reference: string): string | undefined {
    const later = this.lost.get(reference)?.later;
    if (later === undefined) return undefined;
    return later.seconds === undefined ? 'The seller was asked for it again, free, and has not sent it yet: ask again later.' : stillConfirming(later.seconds);
  }

  /**
   * Whether the seller of a completed payment from the last 24 hours still
   * owes its answer, or this server has it and has handed it to nobody.
   * `asked` is what the caller wants now; whether it is the same request as
   * the payment's is for whoever asks to compare. Reads what is in hand.
   */
  owesAnswer(payment: Payment, asked: AskedRequest): boolean {
    return (
      payment.state === 'completed' &&
      PaymentService.sentAt(payment) >= this.now() - EARLIER_PAYMENT_MS &&
      (this.unseen.has(payment.id) || (this.lostAnswer(payment, asked) && !this.overFor(payment)))
    );
  }

  /**
   * `pay` with no intent id, for a URL that has a payment from the last 24
   * hours that was paid and whose answer did not arrive: ask for that answer
   * first. Only if the seller still asks the same recipient and price, which
   * is what makes it the same purchase. If the answer comes, it is returned,
   * marked as the earlier payment's, and nothing is paid. Otherwise
   * undefined, and `pay` goes on as it always did.
   *
   * The same for an answer that did not arrive with its payment and that
   * this server has fetched since, by itself, with no caller to hand it to:
   * the caller that paid for it has still not been given it.
   */
  private async earlierAnswer(url: string, asked: AskedRequest): Promise<PayAnswer | undefined> {
    const earlier = this.ledger
      .all()
      .filter((payment) => sameRequest(payment, asked.key) && this.owesAnswer(payment, asked))
      .at(-1);
    if (!earlier) return undefined;
    let kept = this.unseen.get(earlier.id);
    // Whether the seller was seen to ask the same recipient and price still: that is what makes it the same purchase.
    let same = false;
    if (!kept) {
      // An asking that is already under way was not told what to expect, so its answer is checked below.
      same = !this.asking.has(earlier.id);
      const got = await this.fetchAgain(earlier, { destination: earlier.request.destination, amount: earlier.request.amount }, asked);
      if (got.outcome !== 'answer' || !got.kept.complete) return undefined;
      kept = got.kept;
    }
    if (!same) {
      try {
        const quote = await this.adapter.quote(url, asked.call);
        if (quote.status !== 'priced' || quote.destination.toLowerCase() !== earlier.request.destination.toLowerCase() || BigInt(quote.amount) !== BigInt(earlier.request.amount)) return undefined;
      } catch {
        return undefined;
      }
    }
    this.unseen.delete(earlier.id);
    const about = describe(kept, this.inlineBytes, this.ceilingBytes);
    const paidAt = new Date(PaymentService.sentAt(earlier)).toISOString();
    const intentId = earlier.request.intentId;
    this.log(`pay: not paid again: the answer to the earlier payment ${earlier.id} was fetched instead`);
    return {
      state: earlier.state,
      replayed: true,
      earlier_payment: true,
      paid_at: paidAt,
      ...(intentId ? { intent_id: intentId } : {}),
      ask_again: 'done',
      ask_again_note: `Nothing was paid now. Asking again for the same ${asked.call ? 'request' : 'URL'} at the same price buys it again.`,
      note:
        `Nothing was paid now. This is the answer to an earlier payment for the same ${asked.call ? 'request (URL, method and body)' : 'URL'}, recipient and price: ${earlier.id}, made at ${paidAt}. ` +
        'It was paid for then and its answer did not arrive; the seller has sent it again, free. It is what the seller kept at that time, so it may be up to 24 hours old.' +
        about.note,
      reference: earlier.id,
      ...(earlier.verifiedRef ?? earlier.providerRef ? { provider_reference: earlier.verifiedRef ?? earlier.providerRef } : {}),
      price: this.human(earlier.request.amount),
      asset: this.assetLabel,
      amount_units: earlier.request.amount,
      pay_to: earlier.request.destination,
      delivered: true,
      ...about.fields,
    };
  }

  /**
   * One piece of the response kept for a payment of this ledger, for a
   * caller that cannot open the file. Pays nothing, signs nothing, and asks
   * no seller anything. The file is found from the payment's reference, as
   * it was named when it was written; no path is taken from the caller. A
   * piece is at most the inline limit.
   */
  readResponse(reference: string, offset: number, length?: number): ReadAnswer | { refused: string } {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/.test(reference) || this.ledger.get(reference) === undefined) {
      return { refused: `There is no payment ${JSON.stringify(reference.slice(0, 80))} in this ledger. Use the "reference" a pay answer gave.` };
    }
    const file = keptFileFor(this.responsesDir, reference);
    // Asking to read a payment's answer that is not here, or not all of it, is asking about that payment again:
    // the seller is asked for it at once, free. This call does not wait for that.
    const payment = this.ledger.get(reference)!;
    const over = this.lostAnswer(payment) ? this.overFor(payment) : undefined;
    // From the start of it only: a caller part-way through a partial file is not asking anew with each piece.
    const asked = this.lostAnswer(payment) && !over && offset === 0;
    if (asked) void this.fetchAgain(payment).catch(() => {});
    if (file === undefined) {
      // A seller that was looked at and does not say it keeps paid answers is not said to be asked.
      if (asked && this.lost.get(payment.id)?.notKept !== true) return { refused: `No response is kept for payment ${reference} yet: its answer did not arrive. The seller is being asked for it again, which costs nothing. Call read again in a few seconds. Paying again would pay again.` };
      return {
        refused:
          `No response was kept for payment ${reference}: its pay answer says whether one was delivered and saved. Paying again would pay again; it would not bring this one back.` +
          (over ? this.overNote(over, payment) : ''),
      };
    }
    const contentType = mediaTypeOfKept(file);
    const text = isText(contentType);
    const piece = readKept(file, offset, Math.min(length ?? this.inlineBytes, this.inlineBytes), text);
    const next = offset + piece.bytes.length;
    const done = next >= piece.total;
    // The caller has it now.
    this.unseen.delete(reference);
    return {
      reference,
      content_type: contentType,
      offset,
      bytes: piece.bytes.length,
      total_bytes: piece.total,
      sha256: piece.sha256,
      encoding: text ? 'utf8' : 'base64',
      content: text ? piece.bytes.toString('utf8') : piece.bytes.toString('base64'),
      done,
      next_offset: done ? null : next,
      note: done ? 'This is the end of the response. Reading pays nothing.' : `Call read again with offset ${next} for the next piece. Reading pays nothing.`,
    };
  }

  /**
   * What a URL costs, called as `call` says: with GET unless it says POST,
   * with the body it gives. Signs nothing and records nothing. A price is
   * the price of that request: a seller may ask another for another body.
   */
  async quote(url: string, call: CallOptions = {}): Promise<QuoteAnswer> {
    const quote = await this.adapter.quote(url, requestFor(url, call).call);
    if (quote.status !== 'priced') return quote;
    return {
      status: 'priced',
      url: quote.url,
      price: this.human(quote.amount),
      asset: this.assetLabel,
      amount_units: quote.amount,
      ...('feeCeiling' in quote && quote.feeCeiling !== undefined ? { fee_ceiling: this.human(quote.feeCeiling), fee_ceiling_units: quote.feeCeiling } : {}),
      pay_to: quote.destination,
      network: quote.network,
      token: quote.asset,
      ...('x402Version' in quote ? { x402_version: quote.x402Version, payment_identifier: quote.paymentIdentifier } : { protocol: 'mpp' as const }),
    };
  }

  /** What the ledger already holds for an intent, as an answer. Nothing was asked of anyone and nothing was sent. */
  private replay(payment: Payment, result: Pick<IntentPayResult, 'intentId' | 'derived' | 'outcome' | 'reason'>): PayAnswer {
    const recorded = [...payment.history].reverse().find((event) => event.note !== undefined)?.note;
    const notPaid = payment.state === 'rejected' || payment.state === 'failed' || payment.state === 'unknown';
    const ask = askAgain(payment);
    // The signer refused it for the rule's total: said in plain words, as it was when it happened.
    const noRoom = payment.state === 'failed' && signerRefusedForTotal(recorded);
    const reason = noRoom ? signerTotalReason('payment') : recorded;
    const why =
      result.outcome === 'in-progress'
        ? 'A payment for this is still in progress.'
        : result.outcome === 'already-paid'
          ? 'This was already paid.'
          : result.outcome === 'attempts-used'
            ? `Its last ${MAX_ATTEMPTS} attempts failed.`
            : '';
    const oldSigner = payment.state === 'failed' && signerIsOld(recorded) ? SIGNER_IS_OLD : undefined;
    const person = noRoom ? signerTotalUsedUp(this.newRuleLine('new-total'), this.whoseRule) : oldSigner;
    return this.withPerson(person, {
      state: payment.state,
      replayed: true,
      ...(result.intentId ? { intent_id: result.intentId } : {}),
      attempt: this.attemptOf(payment),
      ask_again: ask,
      ask_again_note: noRoom ? SIGNER_HAS_NO_ROOM_ASK_AGAIN : askAgainNote(ask, { derived: result.derived, attempt: this.attemptOf(payment), used: result.outcome === 'attempts-used' }),
      ...(notPaid && reason ? { reason } : {}),
      note: `${why ? `${why} ` : ''}${NOTES[payment.state]}${noRoom ? SIGNER_HAS_NO_ROOM : ''} This is the payment already recorded for this purchase; nothing was sent now.`,
      reference: payment.id,
      ...(payment.verifiedRef ?? payment.providerRef ? { provider_reference: payment.verifiedRef ?? payment.providerRef } : {}),
      price: this.human(payment.request.amount),
      asset: this.assetLabel,
      amount_units: payment.request.amount,
      pay_to: payment.request.destination,
      delivered: payment.delivered,
      // What arrived then, as the ledger recorded it. The content is on disk, under the reference.
      ...(payment.delivery ? { sha256: payment.delivery.sha256, ...(payment.delivery.complete ? { bytes: payment.delivery.bytes } : { incomplete: true, bytes_received: payment.delivery.bytes }) } : {}),
    });
  }

  /** The line that signs the next rule, when whoever started this server can write one. */
  private newRuleLine(need: RuleNeed): string | undefined {
    try {
      return this.personCommands.newRule?.(this.signedPolicy.policy, need);
    } catch {
      return undefined;
    }
  }

  /** An answer whose note ends with what a person is told, when there is something only a person can do. Nothing else of it changes. */
  private withPerson(needed: ForPerson | undefined, answer: PayAnswer): PayAnswer {
    if (needed === undefined) return answer;
    const person = withSettings(needed, this.personCommands.settings);
    const told = { ...answer, note: answer.note + forThePerson(person) };
    this.forPerson.set(told, person);
    return told;
  }

  /**
   * The sentence for a person that this answer's note ends with, and its
   * command, for a caller that shows them in a place of their own. Undefined
   * for an answer with nothing for a person to do. Reads what is in hand.
   */
  needsPerson(answer: PayAnswer): ForPerson | undefined {
    return this.forPerson.get(answer);
  }

  /** Named in a sentence about the rule where this is one of two networks, and with it one of two rules. */
  private get whoseRule(): string | undefined {
    return this.heldNetworks.length > 1 ? this.networkName : undefined;
  }

  /**
   * What only a person can put right about a payment this server was just
   * asked for, or undefined. Told by the engine's or the adapter's own
   * reason, whole. Never for a payment whose money may have moved and is not
   * known to have: nothing is to be done about that one but wait.
   */
  private personFor(payment: Payment, reason: string | undefined): ForPerson | undefined {
    const { policy } = this.signedPolicy;
    const { amount, destination } = payment.request;
    const shown = (units: string) => `${this.human(units)} ${this.assetLabel}`;
    if (payment.state === 'rejected') {
      if (reason === RULE_HAS_ENDED) return ruleEnded(policy, this.newRuleLine('again'), this.whoseRule);
      if (reason === sellerRefusal(destination)) return sellerNotNamed(destination, this.newRuleLine({ addSeller: destination }), this.whoseRule);
      if (reason === RULE_TOTAL_REFUSAL) {
        const spent = this.spentUnderRule();
        const left = spent === undefined ? undefined : BigInt(policy.maxTotal) - spent;
        const about = left === undefined ? { price: shown(amount) } : left > 0n ? { left: shown(left.toString()), price: shown(amount) } : undefined;
        return ruleTotalUsedUp(about, this.newRuleLine('new-total'), this.whoseRule);
      }
    }
    if (payment.state === 'failed') {
      if (signerRefusedForTotal(reason)) return signerTotalUsedUp(this.newRuleLine('new-total'), this.whoseRule);
      if (signerIsOld(reason)) return SIGNER_IS_OLD;
      const short = shortWallet(reason);
      if (short) {
        const fee = short.feeInPrice && this.feeCeiling !== undefined ? { feeCeiling: shown(this.feeCeiling) } : {};
        return walletTooLittle({ holds: short.holds, network: this.networkName, price: shown(amount), ...fee });
      }
    }
    // A warning beside a payment that went through. It is worked out after the payment and never holds one up.
    if ((payment.state === 'submitted' || payment.state === 'completed') && endsWithinADay(policy, this.now())) return ruleEndsSoon(policy, this.newRuleLine('again'), this.whoseRule);
    return undefined;
  }

  /** The networks a seller asks to be paid on, when this server's is not among them and Anchor can name one. */
  private paidElsewhere(networks: AskedNetworks | undefined): ForPerson | undefined {
    const held = this.heldNetworks;
    if (!networks || held.some(({ id }) => networks.ids.includes(id)) || networks.names.length === 0) return undefined;
    return otherNetwork(networks.names, held.map(({ name }) => name).join(' and '));
  }

  /**
   * What the ledger holds for one payment, by its reference, in the words
   * `pay` uses for a payment already recorded. Nothing is asked of anyone and
   * nothing is sent, so it also answers after `stop`. Undefined for a
   * reference the ledger does not hold.
   */
  about(reference: string): PayAnswer | undefined {
    const payment = this.ledger.get(reference);
    if (!payment) return undefined;
    const intentId = payment.request.intentId;
    return this.replay(payment, { intentId, derived: intentId?.startsWith(DERIVED_INTENT) ?? true, outcome: 'paid' });
  }

  /** An intent given with a request other than the one its payments are for: nothing is paid and nothing is handed over. */
  private forAnotherUrl(intentId: string, payment: Payment, url: string): PayAnswer {
    const reason =
      payment.request.resource !== undefined && sameUrl(payment.request.resource, url)
        ? 'this intent id already has a payment, for another request to this URL: another method or another body. One intent is one purchase: use another intent id for another request, or give the same method and body to ask about this one'
        : 'this intent id already has a payment, for another URL. One intent is one purchase: use another intent id for another URL';
    return { state: 'not_paid', reason, note: 'Nothing was paid now.', reference: payment.id, intent_id: intentId, delivered: false, ask_again: 'safe', ask_again_note: askAgainNote('safe', { derived: false, nothingRecorded: true }) };
  }

  /** Which attempt at its purchase a payment is: failed ones before it since the last that completed, plus one. */
  private attemptOf(payment: Payment): number | undefined {
    const intentId = payment.request.intentId;
    if (intentId === undefined) return undefined;
    let attempt = 0;
    for (const other of intentStatus(this.ledger.all(), intentId).payments) {
      if (other.state === 'completed' && other.id !== payment.id) attempt = 0;
      else if (other.state === 'failed' || other.id === payment.id) attempt += 1;
      if (other.id === payment.id) return attempt;
    }
    return undefined;
  }

  /**
   * Pay for a URL, at most `maxAmount` (a decimal string in whole tokens,
   * already validated), as one attempt at a purchase (see `PayOptions`).
   * The rule is the one in the rule file at that moment, if it passes the
   * checks of a start (rule.ts); the caller has no say in it.
   */
  async pay(url: string, maxAmount: string, options: PayOptions = {}): Promise<PayAnswer> {
    const problem = options.intentId === undefined ? undefined : intentIdProblem(options.intentId);
    if (problem !== undefined) throw new TypeError(`pay: ${problem}`);
    unitsFromDecimal(maxAmount, this.decimals); // a maximum that is not an amount is refused before anything is asked of anyone
    // And so is a method, a body or a content type that cannot be sent.
    let asked: AskedRequest;
    try {
      asked = requestFor(url, options);
    } catch (error) {
      throw new TypeError(`pay: ${(error as Error).message}`);
    }
    // A lost answer is fetched before the same thing is bought again.
    if (options.intentId === undefined) {
      const earlier = await this.earlierAnswer(url, asked);
      if (earlier) return earlier;
    }
    // And a call that is answered from a payment already made asks for that payment's answer, if it is not here.
    return this.withLostAnswer(await this.payOnce(url, maxAmount, options, asked), asked);
  }

  private async payOnce(url: string, maxAmount: string, options: PayOptions, asked: AskedRequest): Promise<PayAnswer> {
    const maxUnits = unitsFromDecimal(maxAmount, this.decimals);
    const { intentId } = options;
    if (intentId !== undefined) {
      const status = intentStatus(this.ledger.all(), intentId);
      // One intent is one request: another request's content under this one's name would be a wrong answer with a receipt.
      const elsewhere = status.payments.find((payment) => otherRequest(payment, asked.key));
      if (elsewhere) return this.forAnotherUrl(intentId, elsewhere, url);
      // An intent that must not be paid now is answered from the ledger, with or without a signer.
      if (status.next !== 'pay' && status.next !== 'retry') {
        return this.answer(asked, maxUnits, await this.engine.payIntent({ agentId: this.signedPolicy.policy.agentId, asset: this.assetLabel, resource: url, maxAmount: maxUnits, intentId, ...asked.fields }, this.signedPolicy));
      }
    }
    // Is the rule's file one that can be paid under? Then: is there a signer,
    // and is it the one this rule is for? Asked first, so that a payment is
    // not recorded and authorised with nothing to sign it. The signer can
    // still go away after this; the payment then ends `failed`.
    const stops = await this.notReady();
    if (stops) return this.notReadyAnswer(stops.why, asked, intentId);
    return this.rule.during(() => this.payUnderRule(url, maxUnits, intentId, asked));
  }

  /**
   * Why nothing can be paid now, and whether it is the rule's file or the
   * signer that stops it; undefined when neither does. Records nothing and
   * asks no seller. Never throws.
   */
  async notReady(): Promise<{ of: 'rule' | 'signer'; why: NotReady } | undefined> {
    const rule = await this.ruleReady();
    if (rule !== undefined) return { of: 'rule', why: rule };
    if (!this.signerReady) return undefined;
    let why: string | NotReady | undefined;
    try {
      why = await this.signerReady();
    } catch {
      why = 'the signer could not be asked';
    }
    if (why === undefined) return undefined;
    return { of: 'signer', why: typeof why === 'string' ? { reason: why, note: NO_SIGNER, askAgainNote: 'Safe to ask again: nothing was paid. It will say the same until a person starts the signer.' } : why };
  }

  /** What `pay` answers when `notReady` gave a reason. Nothing is asked of anyone and nothing is recorded. */
  notReadyAnswer({ reason, note, askAgainNote, person }: NotReady, asked: AskedRequest, intentId?: string): PayAnswer {
    this.log(`pay: not paid, ${reason}`);
    // A payment for this URL that is still open is the answer, signer or not: saying "no payment was made" would be untrue.
    const open = intentId === undefined ? this.ledger.all().filter((payment) => sameRequest(payment, asked.key) && NEEDS_RECOVERY.has(payment.state)).at(-1) : undefined;
    if (open) return this.replay(open, { intentId: open.request.intentId, derived: open.request.intentId?.startsWith(DERIVED_INTENT) ?? true, outcome: 'in-progress' });
    return this.withPerson(person, { state: 'not_paid', reason, note, ...(intentId ? { intent_id: intentId } : {}), delivered: false, ask_again: 'safe', ask_again_note: askAgainNote });
  }

  /** Why nothing may be paid under the rule's file as it is now, or undefined. A changed file that can be used is the rule from here on. */
  private async ruleReady(): Promise<NotReady | undefined> {
    const why = await this.rule.reread(this.ledger);
    if (why === undefined) return undefined;
    return {
      reason: `the rule was changed and the new one cannot be used${this.whoseRule === undefined ? '' : `, on ${this.whoseRule}`}: ${why.slice(0, 300)}`,
      note: 'No payment was made: nothing is paid until the rule is right, under the old rule either. Nothing was signed, sent or recorded.',
      person: ruleFileNotUsable(this.whoseRule),
      askAgainNote: 'Safe to ask again: nothing was paid. It will say the same until a person has put the rule right, and then needs no restart.',
    };
  }

  /** Make the payment, and answer for it. Every look at the rule in here is at the one this payment is decided under. */
  private async payUnderRule(url: string, maxUnits: string, intentId: string | undefined, asked: AskedRequest): Promise<PayAnswer> {
    const approvals = this.approvalsFor(url);
    const readsBefore = this.lastRead?.count ?? 0;
    const seller: { networks?: AskedNetworks } = {};
    const result = await this.asked.run(seller, () =>
      this.engine.payIntent(
        { agentId: this.signedPolicy.policy.agentId, asset: this.assetLabel, resource: url, maxAmount: maxUnits, ...asked.fields, ...(intentId === undefined ? {} : { intentId }), ...(approvals.length > 0 ? { approvals } : {}) },
        this.signedPolicy,
      ),
    );
    const answer = this.answer(asked, maxUnits, result, seller.networks);
    // After the ledger has it, and without waiting: an alert is never in the path of a payment.
    if (result.outcome === 'paid' && result.payment) this.alertPaid(result.payment, answer, maxUnits);
    if (result.outcome === 'paid' && result.payment) this.balanceAfter(result.payment, readsBefore);
    // Do not make the caller wait for the chain, and do not leave it to the timer either.
    void this.recover();
    return answer;
  }

  /** What an alert says of a payment, for a program. */
  private aboutPayment(payment: Payment, reason?: string): Record<string, unknown> {
    return {
      payment: {
        reference: payment.id,
        state: payment.state,
        price: this.human(payment.request.amount),
        asset: this.assetLabel,
        amount_units: payment.request.amount,
        pay_to: payment.request.destination,
        ...(withoutQuery(payment.request.resource) ? { resource: withoutQuery(payment.request.resource) } : {}),
        ...(reason ? { reason: reason.slice(0, 500) } : {}),
      },
    };
  }

  /**
   * Everything counted against the rule's total so far, in smallest units:
   * by the rule's id, and where funds are real over the other ledgers too,
   * as the engine counts it. Undefined when that cannot be counted.
   * Then nothing may be said to be left: any figure could be too high.
   */
  private spentUnderRule(): bigint | undefined {
    const { id } = this.signedPolicy.policy;
    try {
      const elsewhere = this.ledger.network?.realFunds && this.countedElsewhere ? this.countedElsewhere() : [];
      return spentUnder([...this.ledger.all(), ...elsewhere], id);
    } catch (error) {
      this.log(`rule: what is left of its total is not known, because what is spent could not be counted (${(error as Error).message.slice(0, 300)})`);
      return undefined;
    }
  }

  /** Tell whoever asked to be told about a payment just made, refused or left open. Never throws. */
  private alertPaid(payment: Payment, answer: PayAnswer, maxUnits: string): void {
    if (!this.alerts) return;
    try {
      // A price above what the caller itself said it would pay is the caller's own no, not news for a person.
      if (payment.state === 'rejected' && BigInt(payment.request.amount) > BigInt(maxUnits)) return;
      const what = `${this.human(payment.request.amount)} ${this.assetLabel} to ${payment.request.destination}${withoutQuery(payment.request.resource) ? ` for ${payment.request.method === 'POST' ? 'POST ' : ''}${withoutQuery(payment.request.resource)}` : ''}`;
      const why = answer.reason ? `: ${answer.reason.slice(0, 300)}` : '';
      const details = this.aboutPayment(payment, answer.reason);
      if (payment.state === 'rejected' && answer.approval_needed) {
        this.alerts.send({ event: 'payment.approval_needed', text: `a payment is waiting for you. ${what}. Nothing is paid until you approve it at a terminal with: ${answer.approve_with}`, details: { ...details, approve_with: answer.approve_with } });
      } else if (payment.state === 'rejected') {
        this.alerts.send({ event: 'payment.refused', text: `payment refused, nothing was paid. ${what}${why}`, details });
      } else if (payment.state === 'failed') {
        this.alerts.send({ event: 'payment.failed', text: `payment failed, no money moved. ${what}${why}`, details });
      } else if (payment.state === 'unknown' || payment.state === 'submitting') {
        this.alerts.send({ event: 'payment.unknown', text: `a payment's outcome is not known yet: the money may or may not have moved. ${what}${why}. The chain is being asked; do not pay for this again`, details });
      }

      // A share of the rule's total that this payment took spending past. The largest one only.
      if (!COUNTS_AS_SPENT.has(payment.state)) return;
      const total = BigInt(this.signedPolicy.policy.maxTotal);
      if (total <= 0n) return;
      const after = this.spentUnderRule();
      if (after === undefined) return;
      const before = after - BigInt(payment.request.amount);
      const passed = [100n, 80n, 50n].find((percent) => before * 100n < total * percent && after * 100n >= total * percent);
      if (passed === undefined) return;
      const left = total > after ? total - after : 0n;
      this.alerts.send({
        event: 'budget.threshold',
        text:
          `spending under rule ${this.signedPolicy.policy.id.slice(0, 60)} has reached ${passed}% of its total: ${this.human(after.toString())} of ${this.human(total.toString())} ${this.assetLabel}, ` +
          `${this.human(left.toString())} left${passed === 100n ? '. Nothing more is paid under this rule' : ''}`,
        details: { budget: { rule: this.signedPolicy.policy.id, percent: Number(passed), spent: this.human(after.toString()), total: this.human(total.toString()), left: this.human(left.toString()), asset: this.assetLabel } },
      });
    } catch (error) {
      this.log(`alerts: an alert could not be made (${(error as Error).message})`);
    }
  }

  /**
   * An adapter read the wallet's balance before signing a payment. Called
   * from inside that read, in the middle of a payment, so it keeps the
   * number and does nothing else: nobody is told anything until the payment
   * is over and the ledger has it.
   */
  private balanceRead(held: bigint, wallet: string): void {
    this.lastRead = { held, wallet, count: (this.lastRead?.count ?? 0) + 1 };
  }

  /**
   * A payment is over and the ledger has it. Take in the balance that was
   * read for it, and then, if its money moved or may have, that balance less
   * the payment: worked out, not read, and said as that. A payment whose
   * balance could not be read in time changes nothing that is known, and one
   * that moved nothing takes nothing off. Never throws.
   */
  private balanceAfter(payment: Payment, readsBefore: number): void {
    const read = this.lastRead;
    if (!this.alerts || !read || read.count === readsBefore) return;
    this.alertLow(read.held, read.wallet);
    if (!COUNTS_AS_SPENT.has(payment.state)) return;
    const paid = BigInt(payment.request.amount);
    this.alertLow(read.held > paid ? read.held - paid : 0n, read.wallet, paid);
  }

  /**
   * Take in what the wallet now holds, and tell whoever asked to be told
   * when that is below the refill level and what was known before was not:
   * once when the level is crossed, not for each payment after it, and again
   * only after the wallet has been back at or above the level. A process
   * that has known no balance yet tells nobody: a program that runs once for
   * each payment then says it at the payment that crosses the level, and at
   * no other. `paid` is given when the amount was worked out from a payment.
   * Never throws.
   */
  private alertLow(held: bigint, wallet: string, paid?: bigint): void {
    const before = this.lastHeld;
    this.lastHeld = held;
    if (!this.alerts || before === undefined || before < this.refillBelow || held >= this.refillBelow) return;
    try {
      const shown = (units: bigint) => `${this.human(units.toString())} ${this.assetLabel}`;
      this.alerts.send({
        event: 'wallet.low',
        text:
          `the wallet ${wallet} holds ${paid === undefined ? shown(held) : `about ${shown(held)} after a payment of ${shown(paid)}`}, less than the ${shown(this.refillBelow)} it is to be refilled at. ` +
          'Payments go on until it holds less than a price. Where to send more, and what it holds now: npx @withanchor/cli wallet',
        details: {
          wallet: {
            address: wallet,
            holds: this.human(held.toString()),
            holds_units: held.toString(),
            estimated: paid !== undefined,
            refill_below: this.human(this.refillBelow.toString()),
            refill_below_units: this.refillBelow.toString(),
            asset: this.assetLabel,
          },
        },
      });
    } catch (error) {
      this.log(`alerts: an alert could not be made (${(error as Error).message})`);
    }
  }

  /** Tell whoever asked to be told what the chain said of a payment that was open. Never throws. */
  private alertResolved(payment: Payment): void {
    if (!this.alerts) return;
    try {
      const last = payment.history.at(-1);
      // Only what recovery itself decided, and only once: the event the chain's answer wrote.
      if (last?.source !== 'verified' || last.to !== payment.state) return;
      if (payment.state !== 'failed' && payment.state !== 'completed') return;
      if (this.toldResolved.has(payment.id)) return;
      this.toldResolved.add(payment.id);
      const what = `${this.human(payment.request.amount)} ${this.assetLabel} to ${payment.request.destination}`;
      const wasUnknown = payment.history.some((event) => event.to === 'unknown');
      if (payment.state === 'failed') {
        this.alerts.send({ event: 'payment.failed', text: `the chain confirms a payment did not go through: no money moved. ${what}`, details: this.aboutPayment(payment, last.note) });
      } else if (payment.state === 'completed' && wasUnknown) {
        this.alerts.send({ event: 'payment.resolved', text: `a payment whose outcome was unknown is confirmed on the chain: it was paid. ${what}`, details: this.aboutPayment(payment) });
      }
    } catch (error) {
      this.log(`alerts: an alert could not be made (${(error as Error).message})`);
    }
  }

  /** What `pay` says about what the engine did. */
  private answer(asked: AskedRequest, maxUnits: string, result: IntentPayResult, sellerAsks?: AskedNetworks): PayAnswer {
    const payment = result.payment;
    const intent = result.intentId === undefined ? {} : { intent_id: result.intentId };
    if (!payment) {
      const note = result.outcome === 'in-progress' ? 'Another call was paying for this at the same moment; this one sent nothing, and that one recorded no payment.' : NOTES.not_paid;
      return this.withPerson(result.outcome === 'no-price' ? this.paidElsewhere(sellerAsks) : undefined, {
        state: 'not_paid',
        ...(result.reason ? { reason: result.reason } : {}),
        note,
        ...intent,
        delivered: false,
        ask_again: 'safe',
        ask_again_note: askAgainNote('safe', { derived: result.derived, nothingRecorded: true }),
      });
    }
    if (result.outcome !== 'paid') {
      // Another call for this intent, with another request, got there first.
      if (otherRequest(payment, asked.key)) return this.forAnotherUrl(result.intentId!, payment, asked.key.url);
      return this.replay(payment, result);
    }

    const delivery = this.deliveries.get(payment.id);
    this.deliveries.delete(payment.id);
    const delivered = payment.delivered && delivery !== undefined;
    const overMaximum = payment.state === 'rejected' && BigInt(payment.request.amount) > BigInt(maxUnits);
    // Refused for want of a person's approval, and for nothing else. Said in the amounts people write.
    const { approveAbove } = this.signedPolicy.policy;
    const needsPerson = payment.state === 'rejected' && result.approvalNeeded === true && approveAbove !== undefined;
    // The ledger had room under the rule's total and the signer, by its own count, had none.
    const noRoom = payment.state === 'failed' && signerRefusedForTotal(result.reason);
    const reason = overMaximum
      ? `price ${this.human(payment.request.amount)} ${this.assetLabel} is above your maximum of ${this.human(maxUnits)} ${this.assetLabel}`
      : needsPerson
        ? `price ${this.human(payment.request.amount)} ${this.assetLabel} is above ${this.human(approveAbove)} ${this.assetLabel}, the most this rule pays without a person's approval.${afterFirstSentence(result.reason)}`
        : noRoom
          ? signerTotalReason('payment')
          : result.reason;
    const paid = payment.state === 'submitted' || payment.state === 'completed';
    const about = delivered ? describe(delivery, this.inlineBytes, this.ceilingBytes) : undefined;
    const ask = result.askAgain ?? askAgain(payment);
    const refused = payment.state === 'rejected';
    // What only a person can put right. The caller's own maximum is the caller's, and an approval is said with its command below.
    const needed = overMaximum || needsPerson ? undefined : this.personFor(payment, result.reason);
    return this.withPerson(needed, {
      state: payment.state,
      ...intent,
      ...(refused ? {} : { attempt: result.attempt }),
      ask_again: ask,
      ask_again_note: noRoom ? SIGNER_HAS_NO_ROOM_ASK_AGAIN : askAgainNote(ask, { derived: result.derived, ...(refused ? { nothingRecorded: true } : { attempt: result.attempt }) }),
      ...(reason ? { reason } : {}),
      ...(needsPerson ? { approval_needed: true, approve_with: approveCommand(payment) } : {}),
      note:
        NOTES[payment.state] +
        (needsPerson ? NEEDS_A_PERSON + (needsBody(payment) ? NEEDS_THE_BODY : '') : '') +
        (noRoom ? SIGNER_HAS_NO_ROOM : '') +
        (paid && !delivered ? ' The content did not arrive; paying again would pay twice.' : '') +
        // Said only when there is something to ask again with. Whether the seller keeps answers is the seller's to say.
        (!delivered && this.lostAnswer(payment)
          ? ' If the seller keeps paid answers, this server asks it for this one again by itself, free: call again for the same purchase, or use read with this reference, to get it once it has come.'
          : !delivered && this.lostAnswer(payment, asked)
            ? ' If the seller keeps paid answers, calling pay again with the same method and the same body asks it for this one again, free, before anything is paid. This server does not ask by itself for the answer to a POST: it does not keep the body.'
            : '') +
        (about?.note ?? ''),
      reference: payment.id,
      ...(payment.verifiedRef ?? payment.providerRef ? { provider_reference: payment.verifiedRef ?? payment.providerRef } : {}),
      price: this.human(payment.request.amount),
      asset: this.assetLabel,
      amount_units: payment.request.amount,
      pay_to: payment.request.destination,
      delivered,
      ...(about?.fields ?? {}),
    });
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
  /** The token's label and decimal places, and how sellers are paid, for whoever describes the tools. */
  get unit(): { label: string; decimals: number; protocol: 'x402' | 'mpp' } {
    return { label: this.assetLabel, decimals: this.decimals, protocol: this.adapter instanceof MppAdapter ? 'mpp' : 'x402' };
  }
}
