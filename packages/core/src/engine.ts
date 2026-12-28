/**
 * The payment engine: policy check, durable intent, one provider call, and
 * recovery by asking the provider. No retries of money movement, ever.
 */
import { createHash, randomUUID, type KeyObject } from 'node:crypto';
import { checkHardCaps, uncountedTotal } from './caps.ts';
import { Ledger, type Payment, type PaymentRequest, type QuotedPaymentRequest } from './ledger.ts';
import type { Network } from './network.ts';
import { evaluate, verifyApproval, verifyPolicy, type Decision, type Policy, type SignedApproval, type SignedPolicy } from './policy.ts';
import type { ProviderAdapter, QuoteResult, ResourceCall } from './provider.ts';
import { askAgain, DERIVED_INTENT, intentIdFor, intentStatus, MAX_ATTEMPTS, type AskAgain } from './intent.ts';
import { checkRealFunds } from './realfunds.ts';
import { NEEDS_RECOVERY } from './state.ts';

export interface EngineOptions {
  ledger: Ledger;
  provider: ProviderAdapter;
  /** The developer's PUBLIC key. The engine never holds the signing key. */
  developerPublicKey: KeyObject;
  submitTimeoutMs?: number;
  now?: () => Date;
  /**
   * Payments in OTHER ledgers that count against the same totals as this
   * one's: the hard caps', and the policy's own for those made under its id.
   * A wallet that pays on several networks with real funds keeps a ledger
   * for each and has one total, not one per network. An approval used in one
   * of them is used.
   *
   * Asked before every payment on a network with real funds, and never on
   * any other. It must answer at once, from what is on disk: nothing waits
   * between the checks and the intent. What it returns is only ever added
   * to the count. If it throws, the payment is rejected: a total that
   * cannot be counted is not taken to be zero.
   */
  countedElsewhere?: () => readonly Payment[];
  /**
   * Runs a section while no other engine that shares this one's totals, the
   * hard caps' and the policy's, runs its own. Without it, two engines on
   * two ledgers can each count the other before either has recorded its
   * payment, and pass the total together.
   *
   * On a network with real funds the engine puts one step inside it: count
   * the other ledgers, check the caps and the policy, and record the payment
   * as authorised. Never used on any other network. It must run the section
   * once, there and then, and return what it returns; or throw without
   * running it, and the payment is then rejected. It must not wait on
   * anything but the other engines.
   */
  exclusive?: <T>(section: () => T) => T;
  /**
   * TEST ONLY. Never set this in production.
   *
   * Called once the `submitting` event is on disk and before the provider is
   * called: intent recorded, nothing sent. A test or the live script uses it
   * to kill the process at exactly that point, which no one can hit by hand.
   * If it returns, the payment carries on as normal.
   */
  testCrashAfterIntent?: (payment: Payment) => void;
}

export interface PayResult {
  payment: Payment;
  /** True when this call found an existing payment for the idempotency key and did nothing. */
  replayed: boolean;
  reason?: string;
  /**
   * True when the payment was rejected for want of a person's approval and
   * for nothing else: the policy asks for one above a set amount, and there
   * was none, or the one given could not be used. Asking again changes
   * nothing until a person has approved it. The payment's id is what they
   * approve.
   */
  approvalNeeded?: true;
}

/**
 * What `payUpTo` returns. `payment` is absent only when no price could be
 * had: then nothing was recorded, nothing was sent, and `reason` says why.
 */
export interface QuotedPayResult {
  payment?: Payment;
  replayed: boolean;
  reason?: string;
  /** As on `PayResult`. */
  approvalNeeded?: true;
}

/**
 * A purchase to pay for, attempt by attempt (`Engine.payIntent`). Either
 * `maxAmount`, and the provider is asked the price, or `amount` and
 * `destination`, a price the caller already has.
 */
export type IntentPaymentRequest = {
  agentId: string;
  asset: string;
  /** What is being paid for. */
  resource: string;
  /**
   * The purchase, as the caller names it: 1 to 100 printable characters,
   * no spaces, no `#`, not starting with `derived:`. Absent: derived from
   * what is bought, once the recipient and the amount are known.
   */
  intentId?: string;
  /** How the resource is called. Default GET. */
  method?: 'GET' | 'POST';
  /**
   * For a POST: the exact bytes to send, at most 65,536. The engine hashes
   * them, hands them to the adapter and never writes them: the ledger holds
   * the hash. They are part of what is bought, so the same URL with another
   * body is another purchase.
   */
  body?: Uint8Array;
  /** The body's media type: one line, at most 100 characters. Default `application/json`. Given only with a body. */
  contentType?: string;
  /**
   * SHA-256 of the body in lower-case hex, for a caller that wants it
   * checked. It must be the hash of `body` (with no body, of the empty
   * body), or nothing is paid. The engine works it out either way.
   */
  bodySha256?: string;
  /** As on `QuotedPaymentRequest`. */
  approvals?: readonly SignedApproval[];
  /** Attempts the purchase may make. Default `MAX_ATTEMPTS`; 1 turns the retry off. */
  maxAttempts?: number;
} & ({ maxAmount: string; amount?: undefined; destination?: undefined } | { amount: string; destination: string; maxAmount?: undefined });

/** What `payIntent` returns. `askAgain` says whether asking again is safe; see `intent.ts`. */
export interface IntentPayResult {
  /** Absent only when no price could be had for a purchase that names no intent: nothing then says what it would have been. */
  intentId?: string;
  derived: boolean;
  outcome:
    | 'paid' //          a payment was made now (or recorded and refused by the rule); see its state
    | 'in-progress' //   another attempt is open, or another call was paying for it at the same moment; nothing was sent
    | 'already-paid' //  a caller's intent that completed; nothing was sent
    | 'attempts-used' // its last attempts all failed, as many as allowed; nothing was sent
    | 'no-price'; //     no price could be had; nothing was recorded
  /** The payment made now; or the open, completed or last failed one. Absent for no-price. */
  payment?: Payment;
  /** For `paid`: which attempt of this purchase, from 1. */
  attempt?: number;
  askAgain?: AskAgain;
  reason?: string;
  approvalNeeded?: true;
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
/** The largest body a payment is made for. */
const MAX_BODY_BYTES = 65_536;
const DEFAULT_CONTENT_TYPE = 'application/json';
/** One media type as a header value: type/subtype and parameters, printable ASCII, nothing that could start another header. */
const MEDIA_TYPE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+(?:[ \t]*;[ \t]*[\w!#$%&'*+.^`|~-]+=(?:[\w!#$%&'*+.^`|~-]+|"[\x20\x21\x23-\x5B\x5D-\x7E]*"))*$/;

/**
 * How a purchase's resource is called, from what the caller gave: checked,
 * the body copied so that what is hashed is what is sent, and its hash.
 * Throws for anything that is not a GET with no body or a POST.
 */
function callOf(request: IntentPaymentRequest): { call?: ResourceCall; method: 'GET' | 'POST'; bodySha256: string } {
  const method: unknown = request.method ?? 'GET';
  if (method !== 'GET' && method !== 'POST') throw new TypeError('payIntent: the method is GET or POST');
  const given: unknown = request.body;
  if (given !== undefined && !(given instanceof Uint8Array)) throw new TypeError('payIntent: a body is given as bytes (a Uint8Array)');
  if (method === 'GET' && given !== undefined) throw new TypeError('payIntent: a GET is paid for with no body');
  if (method === 'GET' && request.contentType !== undefined) throw new TypeError('payIntent: a GET has no body, and so no content type');
  if (given !== undefined && given.byteLength > MAX_BODY_BYTES) throw new TypeError(`payIntent: a body is at most 65,536 bytes, and this one is ${given.byteLength}`);
  // A copy: the caller's buffer may change while the price is asked, and what is hashed here is what is sent.
  const body = given === undefined || given.byteLength === 0 ? undefined : new Uint8Array(given);
  const contentType: unknown = request.contentType;
  if (contentType !== undefined) {
    if (body === undefined) throw new TypeError('payIntent: a content type is given only with a body');
    if (typeof contentType !== 'string' || contentType.length > 100 || !MEDIA_TYPE.test(contentType)) {
      throw new TypeError('payIntent: the content type is one media type on one line, of at most 100 characters');
    }
  }
  const bodySha256 = body === undefined ? EMPTY_SHA256 : createHash('sha256').update(body).digest('hex');
  if (request.bodySha256 !== undefined && request.bodySha256 !== bodySha256) {
    throw new TypeError('payIntent: bodySha256 is not the SHA-256 of the body given, in lower-case hex');
  }
  if (method === 'GET') return { method, bodySha256 };
  return { method, bodySha256, call: body === undefined ? { method } : { method, body, contentType: contentType ?? DEFAULT_CONTENT_TYPE } };
}
/** Printable, no space, no # (which names later attempts). */
const CALLER_INTENT = /^[\x21\x22\x24-\x7E]{1,100}$/;

/** What a call that found another one paying for the same intent waits to hear from it. */
type Decided = { intentId?: string; paymentId?: string };

/** Why a payment was not authorised. */
type Refusal = { reason: string; approvalNeeded?: true };

const WHOLE_UNITS =/^\d+$/;

class Timeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Timeout(`no answer after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The last reference the provider reported for this payment, as the SDK wrote it down. Undefined if it reported none. */
function reportedReference(payment: Payment): string | undefined {
  for (let i = payment.history.length - 1; i >= 0; i -= 1) {
    const event = payment.history[i]!;
    if (event.source === 'reported' && event.providerRef !== undefined) return event.providerRef;
  }
  return undefined;
}

export class Engine {
  private readonly ledger: Ledger;
  private readonly provider: ProviderAdapter;
  private readonly developerPublicKey: KeyObject;
  private readonly submitTimeoutMs: number;
  private readonly now: () => Date;
  private readonly countedElsewhere?: () => readonly Payment[];
  private readonly exclusive?: <T>(section: () => T) => T;
  private readonly testCrashAfterIntent?: (payment: Payment) => void;
  /** Payments whose reference lookup this process has already tried once. */
  private readonly settlementTried = new Set<string>();
  /**
   * Payments whose provider call this process is waiting on right now. On
   * disk they look exactly like a payment a dead process left behind, and
   * recovery must not treat them as one while the call is still open.
   */
  private readonly inFlight = new Set<string>();
  /**
   * Intents a call in this process is deciding about right now, from before
   * it asks the price until its payment is on disk. Another call for the same
   * intent waits for that and sends nothing.
   */
  private readonly deciding = new Map<string, Promise<Decided>>();
  /** The recovery run in progress, if there is one. Runs never overlap. */
  private recovering?: Promise<Payment[]>;
  /** The network the ledger is bound to, which is also the provider's if it states one. */
  readonly network?: Network;

  /**
   * The one network this engine works on. The ledger's binding is the record;
   * a provider that states a network must agree with it. A provider on a
   * network with real funds is refused outright without a bound ledger.
   */
  private static networkOf(ledger: Ledger, provider: ProviderAdapter): Network | undefined {
    const recorded = ledger.network;
    const stated = provider.network;
    if (!stated) return recorded;
    if (!recorded) {
      if (stated.realFunds) {
        throw new Error(`provider ${provider.name} pays on ${stated.id}, where funds are real: its ledger must be opened with that network`);
      }
      return stated;
    }
    if (recorded.id !== stated.id || recorded.realFunds !== stated.realFunds) {
      throw new Error(`provider ${provider.name} pays on ${stated.id}, but the ledger belongs to ${recorded.id}`);
    }
    return recorded;
  }

  constructor(options: EngineOptions) {
    this.ledger = options.ledger;
    this.provider = options.provider;
    this.network = Engine.networkOf(options.ledger, options.provider);
    this.developerPublicKey = options.developerPublicKey;
    this.submitTimeoutMs = options.submitTimeoutMs ?? 10_000;
    this.now = options.now ?? (() => new Date());
    this.countedElsewhere = options.countedElsewhere;
    this.exclusive = options.exclusive;
    this.testCrashAfterIntent = options.testCrashAfterIntent;
  }

  async pay(request: PaymentRequest, signedPolicy: SignedPolicy): Promise<PayResult> {
    // `pay` takes no body, so it cannot send one, and it does not record a request it did not send.
    if ((request.method !== undefined && request.method !== 'GET') || request.bodySha256 !== undefined) {
      throw new TypeError('pay: a request with a method other than GET, or with a body, is paid for with payIntent, which is given the body');
    }
    // I6: the same key always returns the same payment and never acts twice.
    const existing = this.ledger.findByKey(request.idempotencyKey);
    if (existing) return { payment: existing, replayed: true };
    return this.execute(request, signedPolicy);
  }

  /**
   * Pay for a resource at the provider's price, up to the caller's maximum.
   *
   * The engine asks the price first. Asking commits to nothing, so if no
   * price can be had there is no payment and the ledger is not touched. Once
   * there is a price, the payment is recorded with the QUOTED amount and
   * destination, and it goes ahead only if that amount is within the caller's
   * maximum and the signed policy allows it. The maximum can only narrow what
   * the policy allows, never widen it.
   *
   * The provider is asked again when it is paid. An adapter must decline if
   * the amount or destination it is then asked for differs from the recorded
   * ones, so a price that moved after the quote is never paid.
   */
  async payUpTo(request: QuotedPaymentRequest, signedPolicy: SignedPolicy): Promise<QuotedPayResult> {
    const replay = (): QuotedPayResult | undefined => {
      const existing = this.ledger.findByKey(request.idempotencyKey);
      return existing ? { payment: existing, replayed: true } : undefined;
    };
    const nothing = (reason: string): QuotedPayResult => ({ replayed: false, reason });

    const before = replay(); // I6
    if (before) return before;
    if (!this.provider.quote) throw new Error(`provider ${this.provider.name} cannot quote a price`);
    if (!WHOLE_UNITS.test(request.maxAmount)) return nothing('maxAmount must be a non-negative integer string of smallest units');

    let quote: QuoteResult;
    try {
      quote = await withTimeout(this.provider.quote(request.resource), this.submitTimeoutMs);
    } catch (error) {
      return nothing(`no price: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (quote.status !== 'priced') return nothing(quote.reason);
    if (!WHOLE_UNITS.test(quote.amount)) return nothing('no price: the provider quoted an amount that is not a whole number of smallest units');

    // Asking the price took time, and another call with the same key may have
    // got there first (I6). From here until the intent is on disk nothing
    // waits, so two calls cannot both pass the budget check below.
    const meanwhile = replay();
    if (meanwhile) return meanwhile;
    const refusal =
      BigInt(quote.amount) > BigInt(request.maxAmount)
        ? `price ${quote.amount} is above the caller's maximum of ${request.maxAmount}`
        : undefined;
    const priced: PaymentRequest = {
      idempotencyKey: request.idempotencyKey,
      agentId: request.agentId,
      destination: quote.destination,
      amount: quote.amount,
      asset: request.asset,
      resource: request.resource,
      maxAmount: request.maxAmount,
    };
    // Only now is it known what an approval would have to be for.
    const approval = refusal === undefined ? this.approvalFor(request.approvals, priced, signedPolicy.policy) : undefined;
    return this.execute(approval === undefined ? priced : { ...priced, approval }, signedPolicy, refusal);
  }

  /**
   * Pay for a purchase, one attempt at a time. What a call does depends on
   * the purchase's last attempt; the table is in `intent.ts`:
   *
   *   none, or the last was refused        pay: attempt 1
   *   one is open (its money may move)     send nothing; return it
   *   completed                            a caller's id: send nothing and
   *                                        return it. A derived id: pay
   *                                        again, a new purchase
   *   failed, fewer than maxAttempts       pay: the retry
   *   failed maxAttempts times in a row    send nothing
   *
   * A retry is a new payment with its own reference, made only after the
   * last one was proven not to have moved money: the engine still never
   * sends one payment twice (I3), and the rule's total counts every attempt.
   *
   * Between reading how the purchase stands and writing the new payment
   * nothing is waited for, and a second call for the same purchase that
   * comes while the first is asking the price waits for the first and sends
   * nothing. So two calls at the same moment make one payment.
   */
  async payIntent(request: IntentPaymentRequest, signedPolicy: SignedPolicy): Promise<IntentPayResult> {
    const given = request.intentId;
    if (given !== undefined && (typeof given !== 'string' || !CALLER_INTENT.test(given) || given.startsWith(DERIVED_INTENT))) {
      throw new TypeError('payIntent: an intent id is 1 to 100 printable characters, with no spaces and no #, and does not start with derived:');
    }
    const maxAttempts = request.maxAttempts ?? MAX_ATTEMPTS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) throw new TypeError('payIntent: maxAttempts is a whole number from 1 to 100');
    // Before anything waits: the body is copied here, and nothing the caller does to its own afterwards is seen.
    const { call, method, bodySha256 } = callOf(request);
    if (typeof request.resource !== 'string' || request.resource === '') throw new TypeError('payIntent: a resource is needed');
    const fixed = request.amount !== undefined || request.destination !== undefined;
    if (fixed ? request.maxAmount !== undefined || typeof request.amount !== 'string' || typeof request.destination !== 'string' : typeof request.maxAmount !== 'string') {
      throw new TypeError('payIntent: give either maxAmount, or amount and destination');
    }

    const derivedFrom = (destination: string, amount: string) =>
      intentIdFor({ destination, resource: request.resource, method, bodySha256, amount, asset: request.asset });
    // Known before the price is asked, except for a derived id with no price yet: then the purchase is what is asked for.
    const known = given ?? (fixed ? derivedFrom(request.destination!, request.amount!) : undefined);
    const guard = known !== undefined ? `intent ${known}` : `ask ${request.asset} ${method} ${bodySha256} ${request.resource}`;

    const other = this.deciding.get(guard);
    if (other) {
      const seen = await other;
      const payment = seen.paymentId === undefined ? undefined : this.ledger.get(seen.paymentId);
      const intentId = seen.intentId ?? known;
      return {
        ...(intentId === undefined ? {} : { intentId }),
        derived: given === undefined,
        outcome: 'in-progress',
        ...(payment ? { payment, askAgain: askAgain(payment) } : {}),
        reason: 'another call was paying for this at the same moment. This call sent nothing',
      };
    }

    // A purchase that must not be paid now is answered from the ledger, before anyone is asked anything.
    const stands = (intentId: string): IntentPayResult | undefined => {
      const status = intentStatus(this.ledger.all(), intentId, maxAttempts);
      const answer = (outcome: IntentPayResult['outcome'], payment: Payment | undefined, reason: string): IntentPayResult => ({
        intentId,
        derived: status.derived,
        outcome,
        ...(payment ? { payment, askAgain: askAgain(payment) } : {}),
        reason,
      });
      if (status.next === 'in-progress') return answer('in-progress', status.open, 'a payment for this is still in progress. Nothing was sent');
      if (status.next === 'already-paid') return answer('already-paid', status.completed, 'this was already paid. Nothing was sent');
      if (status.next === 'attempts-used') return answer('attempts-used', status.payments.at(-1), `its last ${status.failedInARow} attempts failed. Nothing was sent`);
      return undefined;
    };
    if (known !== undefined) {
      const settled = stands(known);
      if (settled) return settled;
    }

    let decide!: (seen: Decided) => void;
    this.deciding.set(guard, new Promise<Decided>((resolve) => (decide = resolve)));
    let seen: Decided = known === undefined ? {} : { intentId: known };
    try {
      let amount: string;
      let destination: string;
      if (fixed) {
        amount = request.amount!;
        destination = request.destination!;
      } else {
        if (!this.provider.quote) throw new Error(`provider ${this.provider.name} cannot quote a price`);
        const nothing = (reason: string): IntentPayResult => ({ ...(known === undefined ? {} : { intentId: known }), derived: given === undefined, outcome: 'no-price', reason });
        if (!WHOLE_UNITS.test(request.maxAmount!)) return nothing('maxAmount must be a non-negative integer string of smallest units');
        let quote: QuoteResult;
        try {
          // The price is asked with the request that will be paid for. A plain GET is asked as it always was.
          quote = await withTimeout(call === undefined ? this.provider.quote(request.resource) : this.provider.quote(request.resource, call), this.submitTimeoutMs);
        } catch (error) {
          return nothing(`no price: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (quote.status !== 'priced') return nothing(quote.reason);
        if (!WHOLE_UNITS.test(quote.amount)) return nothing('no price: the provider quoted an amount that is not a whole number of smallest units');
        amount = quote.amount;
        destination = quote.destination;
      }

      // From here until the payment is on disk, nothing waits.
      const intentId = known ?? derivedFrom(destination, amount);
      seen = { intentId };
      const settled = stands(intentId);
      if (settled) {
        if (settled.payment) seen.paymentId = settled.payment.id;
        return settled;
      }
      const status = intentStatus(this.ledger.all(), intentId, maxAttempts);
      const attempt = status.next === 'retry' ? status.failedInARow + 1 : 1;
      // Each attempt is a payment of its own, with its own key (I6): the id, then the id and #2, #3...
      let n = status.payments.length + 1;
      const keyFor = (count: number) => (count === 1 ? intentId : `${intentId}#${count}`);
      while (this.ledger.findByKey(keyFor(n))) n += 1;
      const priced: PaymentRequest = {
        idempotencyKey: keyFor(n),
        agentId: request.agentId,
        destination,
        amount,
        asset: request.asset,
        resource: request.resource,
        ...(fixed ? {} : { maxAmount: request.maxAmount }),
        intentId,
        // Written for a POST only: a GET is recorded as it always was.
        ...(call === undefined ? {} : { method, bodySha256 }),
      };
      const refusal =
        !fixed && BigInt(amount) > BigInt(request.maxAmount!) ? `price ${amount} is above the caller's maximum of ${request.maxAmount}` : undefined;
      // Only now is it known what an approval would have to be for: the price, the recipient, and for a POST the body.
      const approval = refusal === undefined ? this.approvalFor(request.approvals, priced, signedPolicy.policy) : undefined;
      // `execute` writes the payment and runs up to the provider call before it returns its promise.
      const running = this.execute(approval === undefined ? priced : { ...priced, approval }, signedPolicy, refusal, call);
      seen.paymentId = this.ledger.findByKey(priced.idempotencyKey)?.id;
      decide(seen);
      const result = await running;
      return {
        intentId,
        derived: status.derived,
        outcome: 'paid',
        payment: result.payment,
        attempt,
        askAgain: askAgain(result.payment),
        ...(result.reason === undefined ? {} : { reason: result.reason }),
        ...(result.approvalNeeded ? { approvalNeeded: true as const } : {}),
      };
    } finally {
      decide(seen);
      this.deciding.delete(guard);
    }
  }

  /**
   * Of the approvals a caller has in hand, the one to send along with this
   * payment: the first that fits it exactly and has not been used. Failing
   * that, the first that was made for this very payment, so that the refusal
   * says why it cannot be used and not merely that one is needed. A caller
   * that hands them over newest first is told about the newest. Choosing
   * allows nothing: whatever is chosen is checked again with the payment.
   */
  private approvalFor(candidates: readonly SignedApproval[] | undefined, request: PaymentRequest, policy: Policy): SignedApproval | undefined {
    if (!Array.isArray(candidates)) return undefined;
    const used = new Set(this.ledger.all().map((payment) => payment.approvalId));
    const payment = { policy, network: this.network?.id, resource: request.resource, method: request.method, bodySha256: request.bodySha256, destination: request.destination, amount: request.amount, asset: request.asset };
    const now = this.now();
    let forThis: SignedApproval | undefined;
    for (const candidate of candidates.slice(0, 1000) as readonly unknown[]) {
      const stated = (candidate as { approval?: unknown } | null)?.approval as Record<string, unknown> | null | undefined;
      if (typeof stated !== 'object' || stated === null) continue;
      if (verifyApproval(candidate as SignedApproval, this.developerPublicKey, now, payment).allowed && !used.has(stated.id as string)) {
        return candidate as SignedApproval;
      }
      const sameCall = (stated.method ?? 'GET') === (request.method ?? 'GET') && stated.bodySha256 === request.bodySha256;
      if (stated.resource === request.resource && sameCall && stated.destination === request.destination && stated.amount === request.amount) {
        forThis ??= candidate as SignedApproval;
      }
    }
    return forThis;
  }

  /**
   * Record the payment, check it, write the intent and call the provider
   * once. Nothing in here waits before the intent is on disk. `refusal` is a
   * reason the caller already has for not paying; the payment is recorded and
   * rejected with it. `call` is how the resource is called when that is not
   * a plain GET: it goes to the provider and nowhere else.
   */
  private async execute(request: PaymentRequest, signedPolicy: SignedPolicy, refusal?: string, call?: ResourceCall): Promise<PayResult> {
    const id = randomUUID();
    this.ledger.create(id, request);
    if (refusal !== undefined) {
      return { payment: this.ledger.transition(id, 'rejected', 'reported', { note: refusal }), replayed: false, reason: refusal };
    }

    const others = this.ledger.all().filter((p) => p.id !== id);
    const policy = signedPolicy.policy;

    // One step, with nothing waited for inside it: count, check, and record
    // the payment as authorised, which is the moment it starts to count
    // against the total. It answers with the refusal, or with nothing once
    // the payment is authorised.
    const authorise = (): Refusal | undefined => {
      // The hard caps of a network with real funds come first and stand apart
      // from the policy: whatever the policy allows, it allows within them.
      // Their total takes in what other ledgers have counted, read now.
      let elsewhere: readonly Payment[] = [];
      let capped: Decision;
      try {
        if (this.network?.realFunds && this.countedElsewhere) elsewhere = this.countedElsewhere();
        capped = checkHardCaps(this.network, request, others, elsewhere);
      } catch (error) {
        // Only the count of other ledgers can fail here, and it is only made where funds are real.
        if (!this.network) throw error;
        capped = uncountedTotal(this.network, error instanceof Error ? error.message : String(error));
      }
      if (!capped.allowed) return { reason: capped.reason };
      const payable = checkRealFunds(this.network, request.asset);
      if (!payable.allowed) return { reason: payable.reason };

      let decision: Decision;
      try {
        const valid = verifyPolicy(
          signedPolicy,
          this.developerPublicKey,
          this.now(),
          this.ledger.highestPolicyVersion(policy.id),
        );
        // The policy's total takes in the other ledgers too: one id is one total, whatever the network.
        // The same key and the same clock check an approval, when the policy asks for one.
        decision = valid.allowed
          ? evaluate(policy, request, [...others, ...elsewhere], { developerPublicKey: this.developerPublicKey, now: this.now(), network: this.network?.id })
          : valid;
      } catch (error) {
        // Nothing is authorised yet. Where funds are real, a policy that cannot be checked is refused, and on record.
        if (!this.network?.realFunds) throw error;
        return { reason: `the rule could not be checked, so nothing is paid on ${this.network.id}: ${error instanceof Error ? error.message : String(error)}` };
      }
      if (!decision.allowed) return { reason: decision.reason, ...(decision.approvalNeeded ? { approvalNeeded: true as const } : {}) };
      // An approval that let the payment through is on record from this line on, and pays nothing else.
      this.ledger.transition(id, 'authorized', 'reported', {
        policyId: policy.id,
        policyVersion: policy.version,
        ...(decision.approvalId === undefined ? {} : { approvalId: decision.approvalId }),
      });
      return undefined;
    };

    // Where funds are real and other ledgers share the total, that step is
    // taken alone: no other engine counts between this one's count and its
    // authorisation. If it cannot be taken alone, the total cannot be
    // counted, and the payment is rejected like any other that cannot be.
    let refused: Refusal | undefined;
    if (this.network?.realFunds && this.exclusive) {
      let ran = false;
      try {
        this.exclusive(() => {
          if (ran) throw new Error('engine: the exclusive section was run twice');
          ran = true;
          refused = authorise();
        });
      } catch (error) {
        // Once the section has started, an error is its own and goes to the caller as it always did.
        if (ran) throw error;
        refused = { reason: uncountedTotal(this.network, error instanceof Error ? error.message : String(error)).reason };
      }
      if (!ran) refused ??= { reason: uncountedTotal(this.network, 'the count was not made').reason };
    } else {
      refused = authorise();
    }
    if (refused !== undefined) {
      return { payment: this.ledger.transition(id, 'rejected', 'reported', { note: refused.reason }), replayed: false, ...refused };
    }

    // I4: this line is on disk before the provider hears anything. It carries
    // whatever the adapter will need to see again if this process dies.
    const context = this.provider.recoveryContext?.();
    const intent = this.ledger.transition(id, 'submitting', 'reported', {
      provider: this.provider.name,
      ...(context ? { providerContext: context } : {}),
    });
    const intentAt = intent.history.at(-1)!.at;
    this.testCrashAfterIntent?.(intent); // test only; see EngineOptions

    this.inFlight.add(id);
    try {
      const result = await withTimeout(
        this.provider.submit({
          ...request,
          reference: id,
          intentAt,
          context,
          ...(call === undefined ? {} : { call }),
          // Delivery is its own fact. It is recorded when it happens, whatever
          // state the payment is in, and never moves the payment.
          markDelivered: (delivery) => void this.ledger.recordDelivery(id, delivery),
        }),
        this.submitTimeoutMs,
      );
      if (result.outcome === 'declined') {
        return {
          payment: this.ledger.transition(id, 'failed', 'reported', { note: result.reason }),
          replayed: false,
          reason: result.reason,
        };
      }
      const to = result.outcome === 'completed' ? 'completed' : 'submitted';
      return {
        payment: this.ledger.transition(id, to, 'reported', { providerRef: result.providerRef }),
        replayed: false,
      };
    } catch (error) {
      // Timeout, dropped connection, 5xx: the provider may or may not have executed.
      const note = error instanceof Error ? error.message : String(error);
      return {
        payment: this.ledger.transition(id, 'unknown', 'reported', { note }),
        replayed: false,
        reason: `outcome unknown: ${note}`,
      };
    } finally {
      this.inFlight.delete(id);
    }
  }

  /**
   * Once a payment is completed, ask the provider for its own reference (for
   * x402: the transaction hash) and record it as a verified fact. This reads;
   * it sends nothing and cannot move the payment. It is tried once per process
   * for each payment, so a lookup that failed is tried again after a restart.
   *
   * The adapter is also handed the reference the provider reported when the
   * payment was sent, if there was one, as a place to look. Only a `reported`
   * event counts: a reference that came with a verified status is the
   * provider's own and is not a hint about anything. What is recorded is
   * what the adapter returns, never the hint itself.
   */
  private async recordSettlement(payment: Payment): Promise<void> {
    if (!this.provider.findSettlement || payment.state !== 'completed' || payment.verifiedRef) return;
    if (payment.provider !== this.provider.name || this.settlementTried.has(payment.id)) return;
    this.settlementTried.add(payment.id);
    const intentAt = payment.history.find((e) => e.to === 'submitting')!.at;
    try {
      const reference = await withTimeout(
        this.provider.findSettlement(payment.id, intentAt, payment.providerContext, reportedReference(payment)),
        this.submitTimeoutMs,
      );
      if (reference) this.ledger.recordReference(payment.id, reference);
    } catch {
      // The payment is complete with or without its reference.
    }
  }

  /**
   * Resolve every payment whose outcome is open, by asking the provider.
   * Run this on start-up and on a schedule. It never sends money.
   *
   * It is safe to call while payments are being made and while another run is
   * still going: a payment this process is in the middle of sending is left
   * alone, and a call made during a run joins that run instead of starting a
   * second one over the same payments.
   */
  recover(): Promise<Payment[]> {
    this.recovering ??= this.recoverOnce().finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }

  private async recoverOnce(): Promise<Payment[]> {
    const touched: Payment[] = [];
    for (const payment of this.ledger.all()) {
      // A payment completed earlier whose reference could not be looked up then.
      if (payment.state === 'completed') await this.recordSettlement(payment);
      if (!NEEDS_RECOVERY.has(payment.state)) continue;
      // The call that will decide this one has not returned yet. It is not a
      // crash, and whatever it returns must find the payment as it left it.
      if (this.inFlight.has(payment.id)) continue;

      // A payment still in `submitting` after a restart was interrupted mid-call.
      // We cannot know what the provider saw, so say so before asking.
      if (payment.state === 'submitting') {
        this.ledger.transition(payment.id, 'unknown', 'reported', { note: 'interrupted before the provider answered' });
      }

      const intentAt = payment.history.find((e) => e.to === 'submitting')!.at;
      let status;
      try {
        status = await withTimeout(this.provider.getStatus(payment.id, intentAt, payment.providerContext), this.submitTimeoutMs);
      } catch {
        continue; // still unknown; try again on the next run
      }

      if (status.status === 'completed') {
        this.ledger.transition(payment.id, 'completed', 'verified', { providerRef: status.providerRef });
        await this.recordSettlement(payment);
      } else if (status.status === 'failed') {
        this.ledger.transition(payment.id, 'failed', 'verified', { note: status.reason });
      } else if (status.status === 'pending') {
        if (payment.state !== 'submitted') {
          this.ledger.transition(payment.id, 'submitted', 'verified', { providerRef: status.providerRef });
        }
      } else if (this.provider.capabilities.authoritativeStatus && payment.state === 'unknown') {
        // The provider guarantees that "not found" means it never received the payment.
        this.ledger.transition(payment.id, 'failed', 'verified', { note: 'provider has no record of this reference' });
      }
      // Otherwise: not_found from a provider that cannot vouch for it. Stay unknown.
      touched.push(payment);
    }
    return touched;
  }
}
