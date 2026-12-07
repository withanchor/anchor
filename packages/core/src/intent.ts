/**
 * Intents: one purchase, and the attempts made at it.
 *
 * A payment is one attempt to pay. An intent is the purchase the attempts
 * are for, and every attempt at it carries its id (`PaymentRequest.intentId`).
 * The id is one the caller gave, or, when the caller gave none, one derived
 * from what is bought: the recipient, the resource, the method, the body and
 * the amount. Two calls that would buy the same thing get the same derived
 * id; a price or a recipient that changed makes another purchase.
 *
 *   last attempt                  a call for the intent
 *   ----------------------------  -------------------------------------------
 *   none                          pays: attempt 1
 *   submitting, submitted,        sends nothing and returns that attempt: its
 *   unknown                       money may have moved (I7)
 *   completed                     an id the caller gave: sends nothing and
 *                                 returns that attempt. A derived id: pays
 *                                 again, attempt 1 of a new purchase, because
 *                                 buying the same thing twice on purpose is
 *                                 allowed
 *   failed, fewer than the        pays again: the retry
 *   attempts allowed in a row
 *   failed, as many as allowed    sends nothing
 *   rejected                      pays: a payment the rule refused tried
 *                                 nothing, and is not an attempt
 *
 * A payment left in `created` or `authorized` by a process that died sent
 * nothing (I4): it neither blocks the intent nor counts as an attempt.
 *
 * Everything here reads. The engine decides and writes (`Engine.payIntent`).
 */
import { createHash } from 'node:crypto';
import type { Payment } from './ledger.ts';
import { NEEDS_RECOVERY } from './state.ts';

/** Attempts one purchase may make before it stops. */
export const MAX_ATTEMPTS = 3;

/** Derived ids start with this; an id a caller gives may not. */
export const DERIVED_INTENT = 'derived:';

/**
 * What a derived intent id is made from.
 *
 * The way the id is made is permanent, like the nonce prefix: changing it
 * would make a purchase made before the change look like a new one.
 */
export interface IntentParts {
  destination: string;
  /** Compared as a URL: written as `new URL(resource).href`. */
  resource: string;
  /** The only method paid for today. */
  method: 'GET';
  /** SHA-256 of the request body in lower-case hex; for GET, of the empty body. */
  bodySha256: string;
  /** In the asset's smallest unit. */
  amount: string;
  asset: string;
}

/** `derived:` and the SHA-256 of the parts, written in a fixed order. */
export function intentIdFor(parts: IntentParts): string {
  let resource: string;
  try {
    resource = new URL(parts.resource).href;
  } catch {
    resource = parts.resource;
  }
  const canonical = JSON.stringify([
    'anchor/intent/v1',
    parts.asset,
    parts.amount,
    parts.destination,
    parts.method,
    resource,
    parts.bodySha256.toLowerCase(),
  ]);
  return DERIVED_INTENT + createHash('sha256').update(canonical).digest('hex');
}

/** Whether asking again for this payment is safe. */
export type AskAgain =
  | 'safe' //          failed, rejected, or never sent: no money moved
  | 'check-status' //  submitting, submitted, unknown: money may have moved. Do not pay again; ask how it stands
  | 'done'; //         completed

export function askAgain(payment: Pick<Payment, 'state'>): AskAgain {
  if (payment.state === 'completed') return 'done';
  if (NEEDS_RECOVERY.has(payment.state)) return 'check-status';
  return 'safe';
}

/** Where an intent stands. */
export interface IntentStatus {
  intentId: string;
  derived: boolean;
  /** Every payment for it, oldest first. */
  payments: Payment[];
  /** The one in submitting, submitted or unknown, if any (at most one, I7). */
  open?: Payment;
  /** The last one that completed. */
  completed?: Payment;
  /** Failed payments since the last completed one: the attempts this purchase has used. */
  failedInARow: number;
  /** What a pay call for this intent would do now. */
  next: 'pay' | 'retry' | 'in-progress' | 'already-paid' | 'attempts-used';
}

/**
 * Whether a payment is an attempt at the intent. Besides the payments that
 * name it, a payment made before intents existed belongs to it when its
 * idempotency key is the intent id, or the id with `#` and a number after
 * it, the way earlier attempts were named. Taking such a payment in can only
 * stop a payment, never start one.
 */
function belongsTo(payment: Payment, intentId: string): boolean {
  const named = payment.request.intentId;
  if (named !== undefined) return named === intentId;
  const key = payment.request.idempotencyKey;
  return key === intentId || (key.startsWith(`${intentId}#`) && /^\d+$/.test(key.slice(intentId.length + 1)));
}

export function intentStatus(payments: Iterable<Payment>, intentId: string, maxAttempts: number = MAX_ATTEMPTS): IntentStatus {
  const derived = intentId.startsWith(DERIVED_INTENT);
  const mine: Payment[] = [];
  let open: Payment | undefined;
  let completed: Payment | undefined;
  let failedInARow = 0;
  for (const payment of payments) {
    if (!belongsTo(payment, intentId)) continue;
    mine.push(payment);
    if (NEEDS_RECOVERY.has(payment.state)) open = payment;
    else if (payment.state === 'completed') {
      completed = payment;
      failedInARow = 0;
    } else if (payment.state === 'failed') failedInARow += 1;
    // rejected, created, authorized: nothing was sent, so nothing was tried.
  }
  let next: IntentStatus['next'];
  if (open) next = 'in-progress';
  else if (completed && !derived) next = 'already-paid';
  else if (failedInARow >= maxAttempts) next = 'attempts-used';
  else if (failedInARow > 0) next = 'retry';
  else next = 'pay';
  return { intentId, derived, payments: mine, ...(open ? { open } : {}), ...(completed ? { completed } : {}), failedInARow, next };
}
