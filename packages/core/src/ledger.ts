/**
 * Operational ledger.
 *
 * An append-only log of what happened to each payment. It is an operational
 * record, not a financial ledger: it holds no balances and is not a source of
 * truth for money, only for what this SDK did (`reported`) and what a provider
 * confirmed (`verified`).
 *
 * Storage is one JSON object per line. Every append is flushed to disk before
 * it returns (I4), so the log survives a crash at any point.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { assertTransition, type Source, type State } from './state.ts';

export interface PaymentRequest {
  idempotencyKey: string;
  agentId: string;
  destination: string;
  /** Amount in the asset's smallest unit, as a decimal string (USDC: 6 places). */
  amount: string;
  asset: string;
  /** What is being paid for, when the adapter needs it (for x402: the paid URL). */
  resource?: string;
}

export interface LedgerEvent {
  seq: number;
  at: string;
  paymentId: string;
  from: State | null;
  to: State;
  source: Source;
  /** Present on the first event of a payment only. */
  request?: PaymentRequest;
  policyId?: string;
  policyVersion?: number;
  provider?: string;
  providerRef?: string;
  note?: string;
}

export interface Payment {
  id: string;
  request: PaymentRequest;
  state: State;
  policyId?: string;
  policyVersion?: number;
  provider?: string;
  providerRef?: string;
  /** How many times this payment entered `submitting`. Must never exceed 1 (I3). */
  submissions: number;
  history: LedgerEvent[];
}

export class Ledger {
  private readonly fd: number;
  private seq = 0;
  private readonly payments = new Map<string, Payment>();
  private readonly byKey = new Map<string, string>();
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (existsSync(path)) this.replay(readFileSync(path, 'utf8'));
    this.fd = openSync(path, 'a');
  }

  /** Rebuild state from disk, re-checking every transition as it goes. */
  private replay(text: string): void {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let event: LedgerEvent;
      try {
        event = JSON.parse(line) as LedgerEvent;
      } catch {
        // A torn final line means the process died mid-write. That event never
        // returned to the caller, so the action it guards never started.
        continue;
      }
      this.apply(event);
      this.seq = Math.max(this.seq, event.seq);
    }
  }

  private apply(event: LedgerEvent): void {
    let payment = this.payments.get(event.paymentId);
    if (!payment) {
      if (event.from !== null || !event.request) {
        throw new Error(`ledger: first event for ${event.paymentId} must create it`);
      }
      payment = { id: event.paymentId, request: event.request, state: event.to, submissions: 0, history: [] };
      this.payments.set(payment.id, payment);
      this.byKey.set(event.request.idempotencyKey, payment.id);
    } else {
      assertTransition(payment.id, payment.state, event.to, event.source);
      if (event.from !== payment.state) {
        throw new Error(`ledger: event ${event.seq} expects ${event.from} but payment is ${payment.state}`);
      }
      payment.state = event.to;
    }
    if (event.to === 'submitting') {
      payment.submissions += 1;
      if (payment.submissions > 1) {
        throw new Error(`ledger: payment ${payment.id} submitted twice (I3)`);
      }
    }
    payment.policyId = event.policyId ?? payment.policyId;
    payment.policyVersion = event.policyVersion ?? payment.policyVersion;
    payment.provider = event.provider ?? payment.provider;
    payment.providerRef = event.providerRef ?? payment.providerRef;
    payment.history.push(event);
  }

  /** Validate, write, flush, then update memory. Returns only once durable. */
  private append(partial: Omit<LedgerEvent, 'seq' | 'at'>): LedgerEvent {
    const event: LedgerEvent = { seq: this.seq + 1, at: new Date().toISOString(), ...partial };
    // Validate against current state BEFORE writing, so a bad event never reaches disk.
    const current = this.payments.get(event.paymentId);
    if (current) {
      assertTransition(current.id, current.state, event.to, event.source);
      if (event.to === 'submitting' && current.submissions >= 1) {
        throw new Error(`ledger: payment ${current.id} submitted twice (I3)`);
      }
    }
    writeSync(this.fd, JSON.stringify(event) + '\n');
    fsyncSync(this.fd);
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
    extra: Partial<Pick<LedgerEvent, 'policyId' | 'policyVersion' | 'provider' | 'providerRef' | 'note'>> = {},
  ): Payment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`ledger: no payment ${paymentId}`);
    this.append({ paymentId, from: payment.state, to, source, ...extra });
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

  close(): void {
    closeSync(this.fd);
  }
}
