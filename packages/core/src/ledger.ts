/**
 * Operational ledger.
 *
 * An append-only log of what happened to each payment. It is an operational
 * record, not a financial ledger: it holds no balances and is not a source of
 * truth for money, only for what this SDK did (`reported`) and what a provider
 * confirmed (`verified`).
 *
 * Most lines are state transitions. A line with a `kind` is a fact recorded
 * about a payment that does NOT move it: its `from` and `to` are both the
 * payment's current state, and it never passes through the state machine. That
 * is how something can be learned about a payment after it is final (I2).
 *
 * One more kind of line is not about a payment at all: the binding, which says
 * which network this ledger belongs to. A ledger opened with a network is
 * bound to it, once and for ever:
 *
 *   a new or empty file          is bound to the network it is opened with
 *   a bound file                 opens only with the network it is bound to,
 *                                and never without one
 *   a file with payments and no  comes from before bindings existed, when
 *   binding                      every payment was a test payment. It opens
 *                                on a network without real funds and is bound
 *                                to it then. It never opens on a network with
 *                                real funds.
 *
 * Storage is one JSON object per line. Every append is flushed to disk before
 * it returns (I4), so the log survives a crash at any point.
 *
 * A line and its line ending are written together, and an append returns
 * only after every byte of both is written and flushed: a write the disk
 * took only part of is carried on until it is whole, and if it cannot be,
 * the append throws and this ledger object writes nothing more. So the only
 * thing a crash or a failed write can leave behind is
 * a last line with no line ending, and such a line is one whose append never
 * returned: whatever that event guards never started. The provider is called
 * only after the `submitting` line and its ending are on disk (I4), so no
 * payment that was sent can be in such a line.
 *
 * When a ledger is opened for writing and the file does not end with a line
 * ending, what follows the last one is not an event. It is copied, as it is,
 * to a file beside the ledger (the ledger's path with `.torn` added) for
 * whoever wants to know what it said, and then cut off the ledger, before
 * anything is written. This is the one time bytes leave the file, and they
 * are kept. Were the line left in place, the next one would be written onto
 * the end of it and be lost with it.
 *
 * Someone who only reads the ledger moves nothing. To a reader a last line
 * with no line ending is one its writer has not finished: if it cannot be
 * read yet it is passed over, and if all of it is there it is read.
 *
 * Any other line that cannot be read is damage, and nobody can say what it
 * held. A ledger with such a line does not open, for writing or for reading.
 *
 * A ledger has one writer, and a lock file beside it (the ledger's path with
 * `.lock` added) is what makes that so. A writer makes the file when it
 * opens the ledger, with a call that fails if the file is there, and removes
 * it when it closes. A second writer does not open: it throws `LedgerLocked`,
 * which says who holds the lock. Two writers would each hold their own
 * picture of the file, and each could start an attempt at the same purchase
 * (I6, I7).
 *
 * A writer that is killed leaves its lock behind. On a ledger for a network
 * without real funds, the next writer takes such a lock over when it is
 * certain the process that left it is gone: the lock names this machine and
 * this operating system, and the system says no process has that id. A lock
 * that cannot be judged is never taken over. Where funds are real, no lock
 * is: a person looks at what happened and removes the file.
 *
 * Anything else that needs to know what a ledger holds uses `Ledger.read`,
 * which opens nothing for writing and takes no lock.
 */
import { existsSync, readFileSync } from 'node:fs';
import { AppendFile, bindingsIn, moveAside, releaseLock, takeLock, textOf } from './ledgerfile.ts';
import { assertNetwork, LedgerKindMismatch, LedgerNetworkMismatch, type Network } from './network.ts';
import type { SignedApproval } from './policy.ts';
import { assertTransition, NEEDS_RECOVERY, type Source, type State } from './state.ts';

export { LedgerLocked, LOCK_SUFFIX, TORN_SUFFIX, type LockHolder } from './ledgerfile.ts';

export interface PaymentRequest {
  idempotencyKey: string;
  agentId: string;
  destination: string;
  /** Amount in the asset's smallest unit, as a decimal string (USDC: 6 places). */
  amount: string;
  asset: string;
  /** What is being paid for, when the adapter needs it (for x402: the paid URL). */
  resource?: string;
  /**
   * The most the caller said it would pay, in the same unit as `amount`.
   * Present when the amount came from the provider's quote and not from the
   * caller. It is a record of what was asked; `amount` is what is paid.
   */
  maxAmount?: string;
  /**
   * A person's approval of this one payment, for a policy that asks for one
   * above a set amount. It is checked like the policy is, and it is recorded
   * here with what was asked, as it was given. A payment that needs none
   * ignores it.
   */
  approval?: SignedApproval;
  /**
   * The purchase this payment is an attempt at (see `intent.ts`). Every
   * attempt at the same purchase carries the same id: one the caller gave,
   * or one derived from what is bought (`derived:` and a hash). Absent on
   * payments made without one, so every ledger written before it reads as
   * it did. While one attempt at an intent is in `submitting`, `submitted`
   * or `unknown`, no other may enter `submitting` (I7).
   */
  intentId?: string;
  /**
   * How the resource is called. Written for a POST only. Absent: GET, as on
   * every line written before a POST could be paid for.
   */
  method?: 'GET' | 'POST';
  /**
   * SHA-256 of the request body that is sent, in lower-case hex. Written
   * for a POST only. Absent: the empty body. The body itself is never
   * recorded.
   */
  bodySha256?: string;
}

/**
 * A request to pay for a resource at whatever the provider quotes, up to a
 * maximum. The amount and the destination are not the caller's to give: they
 * come from the quote, and the signed policy decides whether they are allowed.
 */
export interface QuotedPaymentRequest {
  idempotencyKey: string;
  agentId: string;
  asset: string;
  /** What is being paid for. The provider prices it. */
  resource: string;
  /** The most the caller will pay, in the asset's smallest unit, as a decimal string. */
  maxAmount: string;
  /**
   * Approvals the caller has in hand. The price is not known until it is
   * asked, so the caller cannot pick: the engine uses the one that fits the
   * quoted payment exactly and has not been used, if there is one.
   */
  approvals?: readonly SignedApproval[];
}

/**
 * Facts that can be recorded about a payment without moving it.
 *
 *   reference  the provider's own reference for a settled payment, confirmed
 *              by the provider or chain (for x402: the transaction hash)
 *   delivery   what was paid for arrived. Reported by this SDK, which saw it
 *              arrive. It says nothing about whether the money moved.
 *   refund     the money came back: a transfer to the payer that the chain
 *              showed. Verified, never the seller's word. Once per payment,
 *              and only for one that completed. The payment stays completed,
 *              and what it spent stays spent: a refund gives nothing back to
 *              a rule's budget or to the hard caps (docs/refunds.md).
 */
export type FactKind = 'reference' | 'delivery' | 'refund';

/**
 * What arrived, as the SDK that received it measured it: how many bytes, the
 * SHA-256 of those bytes in lower-case hex, and whether that was all of it
 * (false when reading stopped early). Three facts and no content: what was
 * paid for is never written to the ledger.
 */
export interface DeliveryRecord {
  bytes: number;
  sha256: string;
  complete: boolean;
}

function isDeliveryRecord(value: unknown): value is DeliveryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { bytes, sha256, complete } = value as Record<string, unknown>;
  return Number.isSafeInteger(bytes) && (bytes as number) >= 0 && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) && typeof complete === 'boolean';
}

/**
 * A refund as it was found: the transaction that carried it, how much, in the
 * asset's smallest unit, and who sent it. The sender is kept because the
 * transfer proves only that the money arrived, not that it was meant as this
 * refund: a reader can then see whether it came from the address that was
 * paid or from another.
 */
export interface RefundRecord {
  transaction: string;
  amount: string;
  sender: string;
}

function isRefundRecord(value: unknown): value is RefundRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { transaction, amount, sender } = value as Record<string, unknown>;
  const text = (item: unknown) => typeof item === 'string' && item.length > 0 && item.length <= 200;
  return text(transaction) && text(sender) && typeof amount === 'string' && /^[1-9][0-9]{0,77}$/.test(amount);
}

/**
 * Small, flat values an adapter will need again to recover a payment after a
 * crash, such as how long its authorisation was valid for. The engine stores
 * them in the `submitting` event, on disk before the provider is called, and
 * hands them back on recovery. Never put a secret in here.
 */
export type RecoveryContext = Readonly<Record<string, string | number | boolean>>;

export interface LedgerEvent {
  seq: number;
  at: string;
  paymentId: string;
  from: State | null;
  to: State;
  source: Source;
  /** Absent on a state transition. Present on a fact, which leaves the state alone. */
  kind?: FactKind;
  /** Present on the first event of a payment only. */
  request?: PaymentRequest;
  policyId?: string;
  policyVersion?: number;
  /** Present on the `authorized` event of a payment that was let through by a person's approval: that approval's id. On no other event. */
  approvalId?: string;
  provider?: string;
  /** Present on the `submitting` event when the adapter supplied one. */
  providerContext?: RecoveryContext;
  providerRef?: string;
  note?: string;
  /** Present on a delivery fact when the adapter measured what arrived. Absent on lines written before it existed. */
  delivery?: DeliveryRecord;
  /** Present on a refund fact, and on no other line. */
  refund?: RefundRecord;
}

/**
 * The line that binds a ledger file to a network. It names no payment and
 * moves none. A seller's sales ledger (saleledger.ts) is bound by the same
 * line, with `kind: 'sales'` and the receiving address it belongs to; a
 * buyer's binding has neither, and is written exactly as before.
 */
export interface LedgerBinding {
  seq: number;
  at: string;
  ledger: { network: string; kind?: 'sales'; payTo?: string };
}

export interface Payment {
  id: string;
  request: PaymentRequest;
  state: State;
  policyId?: string;
  policyVersion?: number;
  /** The approval that let this payment through, when it needed one. An approval pays once: no other payment has this id. */
  approvalId?: string;
  provider?: string;
  /** What the adapter asked to have back on recovery, as recorded with the intent. */
  providerContext?: RecoveryContext;
  /** The most recent reference, reported or verified. */
  providerRef?: string;
  /** The provider's reference for the settled payment, confirmed by the provider or chain. */
  verifiedRef?: string;
  /**
   * Whether what was paid for arrived. Tracked apart from `state`, which is
   * only about the money: a payment can be `completed` and not delivered.
   * Only meaningful for adapters that deliver something as part of paying.
   */
  delivered: boolean;
  /** What arrived, if the adapter measured it: size, hash and whether it was all of it. */
  delivery?: DeliveryRecord;
  /** The refund the chain showed for this payment, if one was recorded. The payment is still `completed`. */
  refund?: RefundRecord;
  /** How many times this payment entered `submitting`. Must never exceed 1 (I3). */
  submissions: number;
  history: LedgerEvent[];
}

/** The money moved and the goods did not arrive. Nothing fetches them again yet. */
export function paidNotDelivered(payment: Payment): boolean {
  return payment.state === 'completed' && !payment.delivered;
}

export class Ledger {
  /** Undefined for a ledger that was only read. */
  private readonly file: AppendFile | undefined;
  private seq = 0;
  private readonly payments = new Map<string, Payment>();
  private readonly byKey = new Map<string, string>();
  /** Approval id -> the payment it authorised. An approval pays once. */
  private readonly approvals = new Map<string, string>();
  /** Intent id -> its one attempt whose outcome is open (I7). */
  private readonly openByIntent = new Map<string, string>();
  readonly path: string;
  /** The network this ledger is bound to. Undefined for a ledger opened without one. */
  readonly network?: Network;
  /** The network id found in the file, if the file has a binding. */
  private boundTo?: string;
  /** What this writer wrote into the lock file. Undefined for a ledger that was only read, and once it is closed. */
  private lock?: string;

  /**
   * Open the ledger at `path`, creating it if need be. Give the `network` the
   * payments are made on and the file is bound to it; the rules are at the top
   * of this file. Throws `LedgerNetworkMismatch`, before anything is written,
   * if the file belongs to another network, and `LedgerLocked` if the ledger
   * has another writer.
   */
  constructor(path: string, network?: Network, mode: 'write' | 'read' = 'write') {
    this.path = path;
    if (network) assertNetwork(network);
    this.network = network;
    if (mode === 'read') {
      this.file = this.open(path, network, mode);
      return;
    }
    // A file that belongs to another network is refused as that, and its lock is not touched.
    const bound = Ledger.boundIn(path);
    if (bound !== undefined) {
      if (network === undefined) throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${bound}; it must be opened with that network`);
      if (network.id !== bound) throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${bound} and cannot be opened on ${network.id}`);
    }
    // One writer. A lock left behind is taken over only where no real funds are involved.
    const lock = takeLock(path, !network?.realFunds);
    try {
      this.file = this.open(path, network, mode);
    } catch (error) {
      releaseLock(path, lock);
      throw error;
    }
    this.lock = lock;
  }

  /**
   * The network the file at `path` says it belongs to, if it says. Only
   * reads. A file bound as a seller's sales ledger is refused: neither kind
   * of ledger opens the other.
   */
  private static boundIn(path: string): string | undefined {
    const text = textOf(path);
    if (text === undefined) return undefined;
    let bound: string | undefined;
    for (const { ledger } of bindingsIn(text)) {
      if (ledger.kind !== undefined) throw new LedgerKindMismatch(Ledger.notMine(path, ledger.kind));
      const id = ledger.network;
      if (typeof id !== 'string' || id.length === 0) continue;
      if (bound !== undefined && bound !== id) throw new LedgerNetworkMismatch(`ledger: the file is bound to two networks, ${bound} and ${id}`);
      bound = id;
    }
    return bound;
  }

  /** The refusal for a file that is some other kind of ledger. */
  private static notMine(path: string, kind: unknown): string {
    return kind === 'sales'
      ? `ledger ${path} is a seller's sales ledger, not a buyer's: it is never opened as one. Open it with SaleLedger, and check it with checkSaleLedger`
      : `ledger ${path} says it is a ledger of another kind (${String(kind).slice(0, 40)}), not a buyer's: it is not opened as one`;
  }

  /** Read the file, check it against the network, and for a writer open it for appending. Returns the open file, or undefined for a reader. */
  private open(path: string, network: Network | undefined, mode: 'write' | 'read'): AppendFile | undefined {
    // For a writer: what follows the last line ending, if anything, and where it starts.
    let unfinished: Buffer | undefined;
    let wholeLines = 0;
    if (mode === 'read') {
      const text = textOf(path);
      if (text !== undefined) this.replay(text, true);
    } else if (existsSync(path)) {
      const data = readFileSync(path);
      wholeLines = data.lastIndexOf(0x0a) + 1;
      if (wholeLines < data.length) unfinished = data.subarray(wholeLines);
      this.replay(data.toString('utf8'), false);
    }

    if (network) {
      if (this.boundTo === undefined && this.payments.size > 0 && network.realFunds) {
        throw new LedgerNetworkMismatch(
          `ledger ${path} holds payments and does not say which network they were made on. ` +
            `It cannot be opened on ${network.id}, where funds are real. Use a new ledger file.`,
        );
      }
      if (this.boundTo !== undefined && this.boundTo !== network.id) {
        throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${this.boundTo} and cannot be opened on ${network.id}`);
      }
    } else if (this.boundTo !== undefined) {
      throw new LedgerNetworkMismatch(`ledger ${path} belongs to the network ${this.boundTo}; it must be opened with that network`);
    }

    // A reader: nothing is opened and nothing is written, not the file, not a binding.
    if (mode === 'read') return undefined;
    if (unfinished) moveAside(path, wholeLines, unfinished);
    const file = new AppendFile(path);
    try {
      if (network && this.boundTo === undefined) {
        const binding: LedgerBinding = { seq: this.seq + 1, at: new Date().toISOString(), ledger: { network: network.id } };
        file.write(JSON.stringify(binding));
        this.seq = binding.seq;
        this.boundTo = network.id;
      }
    } catch (error) {
      file.close();
      throw error;
    }
    return file;
  }

  /**
   * What the ledger at `path` holds, for someone who is not its writer. The
   * file is read and nothing else: it is not created, not bound and not
   * written to. A file that is not there holds no payments.
   *
   * The same rules apply as when opening it: a file that belongs to another
   * network, or that holds payments and names no network where funds are
   * real, throws `LedgerNetworkMismatch`.
   *
   * Whoever reads a ledger this way is going to count what it holds, so
   * nothing here is guessed. Only a file that is not there holds nothing: a
   * path that cannot be examined throws. A line that cannot be read throws
   * too, unless it is a last line with no line ending, which is a line its
   * writer has not finished: the payment it belongs to has gone no further
   * than the lines before it say. A reader leaves that line where it is.
   */
  static read(path: string, network: Network): Payment[] {
    return new Ledger(path, network, 'read').all();
  }

  /**
   * Rebuild state from disk, re-checking every transition as it goes. What
   * follows the last line ending is not a whole line: a writer never takes
   * it for an event, and a reader does only if all of it is there (`asReader`).
   * The rules are at the top of this file.
   */
  private replay(text: string, asReader: boolean): void {
    const lines = text.split('\n');
    // Everything before the last line ending is a whole line. What follows it, if anything, is not.
    const tail = lines.length - 1;
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      if (index === tail && !asReader) continue;
      let event: LedgerEvent | LedgerBinding;
      try {
        event = JSON.parse(line) as LedgerEvent | LedgerBinding;
      } catch {
        if (index !== tail) {
          throw new Error(`ledger ${this.path}: line ${index + 1} cannot be read, and it is not a line left unfinished at the end. What the file holds is not known`);
        }
        // A torn final line means the process died mid-write. That event never
        // returned to the caller, so the action it guards never started.
        continue;
      }
      if (typeof event === 'object' && event !== null && 'ledger' in event) {
        if (event.ledger?.kind !== undefined) throw new LedgerKindMismatch(Ledger.notMine(this.path, event.ledger.kind));
        const id = event.ledger?.network;
        if (typeof id !== 'string' || id.length === 0) throw new Error(`ledger: line ${event.seq} is a binding that names no network`);
        if (this.boundTo !== undefined && this.boundTo !== id) {
          throw new LedgerNetworkMismatch(`ledger: the file is bound to two networks, ${this.boundTo} and ${id}`);
        }
        this.boundTo = id;
      } else {
        this.apply(event);
      }
      this.seq = Math.max(this.seq, event.seq);
    }
  }

  /** A fact must name the payment's current state on both sides, or it is refused. */
  private static assertFact(payment: Payment | undefined, event: Pick<LedgerEvent, 'paymentId' | 'from' | 'to' | 'kind' | 'source' | 'providerRef' | 'delivery' | 'refund'>): void {
    if (!payment) throw new Error(`ledger: ${event.kind} event for unknown payment ${event.paymentId}`);
    if (event.from !== payment.state || event.to !== payment.state) {
      throw new Error(`ledger: a ${event.kind} event cannot move payment ${payment.id} (${event.from} -> ${event.to}, state is ${payment.state})`);
    }
    if (event.kind === 'refund') {
      if (event.source !== 'verified') throw new Error('ledger: a refund must be verified on the chain; nobody\'s word records one');
      if (event.delivery !== undefined) throw new Error('ledger: a delivery record belongs on a delivery event');
      if (!isRefundRecord(event.refund)) throw new Error('ledger: a refund record is a transaction, an amount that is a whole number above zero, and a sender');
      if (payment.state !== 'completed') throw new Error(`ledger: payment ${payment.id} is ${payment.state}, and only a completed payment can have been refunded`);
      if (payment.refund !== undefined) throw new Error(`ledger: payment ${payment.id} already has a refund on record (${payment.refund.transaction}); a payment is refunded once`);
      if (!/^\d+$/.test(payment.request.amount) || BigInt(event.refund.amount) > BigInt(payment.request.amount)) {
        throw new Error(`ledger: a refund of ${event.refund.amount} is more than the ${payment.request.amount} payment ${payment.id} paid`);
      }
      return;
    }
    if (event.refund !== undefined) throw new Error('ledger: a refund record belongs on a refund event');
    if (event.kind === 'reference') {
      if (event.source !== 'verified') throw new Error('ledger: a reference must be verified by the provider or chain');
      if (!event.providerRef) throw new Error('ledger: a reference event needs a providerRef');
      if (event.delivery !== undefined) throw new Error('ledger: a delivery record belongs on a delivery event');
    } else if (event.kind === 'delivery') {
      if (event.source !== 'reported') throw new Error('ledger: delivery is reported by the SDK that saw it, not verified by a provider');
      if (event.delivery !== undefined && !isDeliveryRecord(event.delivery)) {
        throw new Error('ledger: a delivery record is a whole number of bytes, a sha256 in lower-case hex and whether it was complete');
      }
    } else {
      throw new Error(`ledger: unknown event kind ${String(event.kind)}`);
    }
  }

  /**
   * An approval's id goes on the event that authorises a payment and on no
   * other, and one approval authorises one payment. A log that says
   * otherwise is refused, as one with a second `submitting` is.
   */
  private assertApproval(event: Pick<LedgerEvent, 'paymentId' | 'to' | 'kind' | 'approvalId'>): void {
    if (event.approvalId === undefined) return;
    if (event.kind !== undefined || event.to !== 'authorized' || typeof event.approvalId !== 'string' || event.approvalId === '') {
      throw new Error(`ledger: an approval is recorded with the event that authorises a payment, and with no other (payment ${event.paymentId})`);
    }
    const holder = this.approvals.get(event.approvalId);
    if (holder !== undefined) throw new Error(`ledger: approval ${event.approvalId} was already used, by payment ${holder}`);
  }

  /**
   * I7: an attempt at an intent enters `submitting` only while no other
   * attempt at it is open. A log that says otherwise is refused, as one
   * with a second `submitting` is.
   */
  private assertOneOpenAttempt(payment: Payment | undefined, to: State): void {
    const intentId = payment?.request.intentId;
    if (to !== 'submitting' || typeof intentId !== 'string') return;
    const holder = this.openByIntent.get(intentId);
    if (holder !== undefined && holder !== payment!.id) {
      throw new Error(`ledger: payment ${payment!.id} cannot be sent while payment ${holder}, for the same intent ${intentId}, is still open (I7)`);
    }
  }

  private apply(event: LedgerEvent): void {
    this.assertApproval(event);
    let payment = this.payments.get(event.paymentId);
    if (event.kind !== undefined) {
      Ledger.assertFact(payment, event);
      payment = payment!;
      if (event.kind === 'reference') {
        payment.verifiedRef = event.providerRef;
        payment.providerRef = event.providerRef;
      } else if (event.kind === 'refund') {
        payment.refund = event.refund;
      } else {
        payment.delivered = true;
        if (event.delivery) payment.delivery = event.delivery;
      }
      payment.history.push(event);
      return;
    }
    if (!payment) {
      if (event.from !== null || !event.request) {
        throw new Error(`ledger: first event for ${event.paymentId} must create it`);
      }
      payment = { id: event.paymentId, request: event.request, state: event.to, delivered: false, submissions: 0, history: [] };
      this.payments.set(payment.id, payment);
      this.byKey.set(event.request.idempotencyKey, payment.id);
    } else {
      assertTransition(payment.id, payment.state, event.to, event.source);
      if (event.from !== payment.state) {
        throw new Error(`ledger: event ${event.seq} expects ${event.from} but payment is ${payment.state}`);
      }
      this.assertOneOpenAttempt(payment, event.to);
      payment.state = event.to;
    }
    const intentId = payment.request.intentId;
    if (typeof intentId === 'string') {
      if (NEEDS_RECOVERY.has(payment.state)) this.openByIntent.set(intentId, payment.id);
      else if (this.openByIntent.get(intentId) === payment.id) this.openByIntent.delete(intentId);
    }
    if (event.to === 'submitting') {
      payment.submissions += 1;
      if (payment.submissions > 1) {
        throw new Error(`ledger: payment ${payment.id} submitted twice (I3)`);
      }
    }
    if (event.approvalId !== undefined) {
      this.approvals.set(event.approvalId, payment.id);
      payment.approvalId = event.approvalId;
    }
    payment.policyId = event.policyId ?? payment.policyId;
    payment.policyVersion = event.policyVersion ?? payment.policyVersion;
    payment.provider = event.provider ?? payment.provider;
    payment.providerContext = event.providerContext ?? payment.providerContext;
    payment.providerRef = event.providerRef ?? payment.providerRef;
    payment.history.push(event);
  }

  /** Validate, write, flush, then update memory. Returns only once durable. */
  private append(partial: Omit<LedgerEvent, 'seq' | 'at'>): LedgerEvent {
    const event: LedgerEvent = { seq: this.seq + 1, at: new Date().toISOString(), ...partial };
    // Validate against current state BEFORE writing, so a bad event never reaches disk.
    const current = this.payments.get(event.paymentId);
    this.assertApproval(event);
    if (event.kind !== undefined) {
      Ledger.assertFact(current, event);
    } else if (current) {
      assertTransition(current.id, current.state, event.to, event.source);
      if (event.to === 'submitting' && current.submissions >= 1) {
        throw new Error(`ledger: payment ${current.id} submitted twice (I3)`);
      }
      this.assertOneOpenAttempt(current, event.to);
    }
    if (this.file === undefined) throw new Error(`ledger: ${this.path} was opened for reading only`);
    this.file.write(JSON.stringify(event));
    this.apply(event);
    this.seq = event.seq;
    return event;
  }

  create(paymentId: string, request: PaymentRequest): Payment {
    if (this.byKey.has(request.idempotencyKey)) {
      throw new Error(`ledger: idempotency key ${request.idempotencyKey} already used (I6)`);
    }
    this.append({ paymentId, from: null, to: 'created', source: 'reported', request });
    return this.get(paymentId)!;
  }

  transition(
    paymentId: string,
    to: State,
    source: Source,
    extra: Partial<Pick<LedgerEvent, 'policyId' | 'policyVersion' | 'approvalId' | 'provider' | 'providerContext' | 'providerRef' | 'note'>> = {},
  ): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    this.append({ paymentId, from: payment.state, to, source, ...extra });
    return payment;
  }

  /**
   * Record the provider's own reference for a payment, as confirmed by the
   * provider or chain. The payment does not move: this works on a final one.
   */
  recordReference(paymentId: string, providerRef: string): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    this.append({ paymentId, from: payment.state, to: payment.state, source: 'verified', kind: 'reference', providerRef });
    return payment;
  }

  /**
   * Record that what was paid for arrived. The payment does not move, and the
   * money is not implied either way. Recording it twice changes nothing, with
   * one exception: when the delivery on record was cut short (`complete` is
   * false) and this one is all of it, a second line is written, and the
   * payment then holds the complete record. That is an answer that stopped
   * arriving part-way and was fetched again, whole. An older version of this
   * code reads such a file the same way: the later line is the one it keeps.
   *
   * `delivery` says what arrived: its size, its hash and whether it was all
   * of it. Only those three are written, whatever else the object holds, so
   * no content can reach the ledger this way.
   */
  recordDelivery(paymentId: string, delivery?: DeliveryRecord): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    const nowWhole = payment.delivered && payment.delivery !== undefined && !payment.delivery.complete && delivery?.complete === true;
    if (!payment.delivered || nowWhole) {
      const record = delivery === undefined ? undefined : { bytes: delivery.bytes, sha256: delivery.sha256, complete: delivery.complete };
      this.append({ paymentId, from: payment.state, to: payment.state, source: 'reported', kind: 'delivery', ...(record ? { delivery: record } : {}) });
    }
    return payment;
  }

  /**
   * Record that a payment's money came back, as a read of the chain showed
   * it. The caller has made that read; nothing here can. The payment does
   * not move, and nothing it counted against is given back.
   *
   * Once per payment: a second refund, the same or another, is refused, and
   * so is one for a payment that is not `completed`, or of more than it paid.
   * Only the transaction, the amount and the sender are written, whatever
   * else the object holds.
   */
  recordRefund(paymentId: string, refund: RefundRecord): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    const record = isRefundRecord(refund) ? { transaction: refund.transaction, amount: refund.amount, sender: refund.sender } : refund;
    this.append({ paymentId, from: payment.state, to: payment.state, source: 'verified', kind: 'refund', refund: record });
    return payment;
  }

  get(paymentId: string): Payment | undefined {
    return this.payments.get(paymentId);
  }

  findByKey(idempotencyKey: string): Payment | undefined {
    const id = this.byKey.get(idempotencyKey);
    return id ? this.payments.get(id) : undefined;
  }

  all(): Payment[] {
    return [...this.payments.values()];
  }

  /** Highest policy version this ledger has ever acted on. Blocks rollback to an older policy. */
  highestPolicyVersion(policyId: string): number {
    let highest = 0;
    for (const p of this.payments.values()) {
      if (p.policyId === policyId && p.policyVersion !== undefined) highest = Math.max(highest, p.policyVersion);
    }
    return highest;
  }

  /**
   * Close the file and let go of the lock. A second call does nothing. The
   * lock is removed only if it is still the one this writer made.
   */
  close(): void {
    if (this.file === undefined || this.lock === undefined) return;
    const lock = this.lock;
    this.lock = undefined;
    try {
      this.file.close();
    } finally {
      releaseLock(this.path, lock);
    }
  }
}
