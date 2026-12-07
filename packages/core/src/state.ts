/**
 * Transaction state machine.
 *
 * This file is the core of the engine. It knows nothing about x402, wallets,
 * ramps or any provider. Adapters report outcomes; this decides what they mean.
 *
 * INVARIANTS (each one is enforced in code and covered by a test)
 *
 *  I1  A payment only moves along an edge listed in TRANSITIONS.
 *  I2  completed, failed and rejected are terminal: nothing leaves them.
 *  I3  A payment enters `submitting` at most once. The engine never re-sends
 *      a payment; recovery works by asking the provider what happened.
 *  I4  The `submitting` event is durable in the ledger BEFORE the provider is
 *      called, so a crash can never hide a payment that may have gone out.
 *  I5  `unknown` is left only on evidence from the provider (a verified event),
 *      never on a guess, a timer or a retry.
 *  I6  One idempotency key maps to one payment, for ever.
 *  I7  One intent has at most one payment in `submitting`, `submitted` or
 *      `unknown`. A purchase is tried again only once its last attempt is
 *      final, so no two attempts at it can both move money.
 */

export type State =
  | 'created' //     request accepted, nothing checked yet
  | 'authorized' //  policy allowed it
  | 'rejected' //    policy refused it (terminal)
  | 'submitting' //  intent recorded; provider call in flight or interrupted
  | 'submitted' //   provider acknowledged it, final outcome pending
  | 'unknown' //     we cannot tell whether the provider executed it
  | 'completed' //   provider confirms the money moved (terminal)
  | 'failed'; //     provider confirms the money did not move (terminal)

export const TRANSITIONS: Readonly<Record<State, readonly State[]>> = {
  created: ['authorized', 'rejected'],
  authorized: ['submitting'],
  rejected: [],
  submitting: ['submitted', 'completed', 'failed', 'unknown'],
  submitted: ['completed', 'failed', 'unknown'],
  unknown: ['submitted', 'completed', 'failed'],
  completed: [],
  failed: [],
};

export const TERMINAL: ReadonlySet<State> = new Set(['rejected', 'completed', 'failed']);

/** States in which money may have left, or may still leave. Used for budgets. */
export const COUNTS_AS_SPENT: ReadonlySet<State> = new Set([
  'authorized',
  'submitting',
  'submitted',
  'unknown',
  'completed',
]);

/** States that recovery must resolve by asking the provider. */
export const NEEDS_RECOVERY: ReadonlySet<State> = new Set(['submitting', 'submitted', 'unknown']);

/**
 * Who says so. `reported` is what this SDK did or observed locally.
 * `verified` is what the provider (or chain) told us when asked.
 * The two are kept apart on purpose: they are not always the same thing.
 */
export type Source = 'reported' | 'verified';

export class InvalidTransition extends Error {
  readonly paymentId: string;
  readonly from: State;
  readonly to: State;

  constructor(paymentId: string, from: State, to: State, reason?: string) {
    super(`payment ${paymentId}: ${from} -> ${to} is not allowed${reason ? ` (${reason})` : ''}`);
    this.paymentId = paymentId;
    this.from = from;
    this.to = to;
  }
}

/** Throws unless `from -> to` is legal for this source. Enforces I1, I2, I3, I5. */
export function assertTransition(paymentId: string, from: State, to: State, source: Source): void {
  if (!TRANSITIONS[from].includes(to)) {
    throw new InvalidTransition(paymentId, from, to);
  }
  // I5: only provider evidence resolves an unknown payment.
  if (from === 'unknown' && source !== 'verified') {
    throw new InvalidTransition(paymentId, from, to, 'unknown can only be resolved by a verified event');
  }
}
