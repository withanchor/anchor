/**
 * The values of a payment that are worked out, never chosen: the nonce and
 * the two times of the one Tempo transaction a payment has.
 *
 * Recovery has the ledger and nothing else. It finds a payment on the chain
 * by working these out again from the payment's reference and the time its
 * intent was recorded, so nothing here may read the clock, draw a random
 * number or depend on a setting that can change.
 */
import { createHash } from 'node:crypto';

/**
 * The largest nonce a payment is given: 2^53 - 1.
 *
 * Tempo lets the nonce of an expiring transaction be any 64-bit number. A
 * seller written in JavaScript holds it as a number, and a number is exact
 * only up to this. A larger nonce was refused by the reference seller on
 * Tempo's test network on 2026-12-24, with nothing paid. So the nonce is 53
 * bits, and the signer signs nothing larger.
 */
export const MAX_NONCE = 2n ** 53n - 1n;

/**
 * One reference, one nonce, always: the first 53 bits of
 * sha256("anchor/mpp/v1/" + reference).
 */
export function tempoNonceFor(reference: string): bigint {
  if (typeof reference !== 'string' || reference === '') throw new Error('a payment reference must be a string that is not empty');
  // This prefix is part of every payment's identity. Never change it, not even
  // for a rename: recovery of past payments recomputes the nonce from it. The
  // same holds for how many bits are kept.
  const digest = createHash('sha256').update(`anchor/mpp/v1/${reference}`).digest();
  return digest.readBigUInt64BE(0) >> 11n;
}

/**
 * How far this machine's clock may run ahead of chain time. A transaction is
 * valid from this long before the intent time, and the search for it reaches
 * back as far. The same allowance as an x402 authorisation has.
 */
export const CLOCK_SKEW_SECONDS = 600;

/** How long after the intent time a transaction can still be included, unless a setting says less. */
export const DEFAULT_VALIDITY_SECONDS = 60;

/**
 * The longest validity a payment may have. Tempo includes an expiring
 * transaction only while its deadline is at most 300 seconds ahead of the
 * block, so a longer one could not be included when it is first sent. The
 * rest is room for a clock that runs ahead of the chain's.
 */
export const MAX_VALIDITY_SECONDS = 240;

/** The two times of a transaction, in whole seconds since 1970, as the chain counts them. */
export interface ValidityWindow {
  /** The transaction cannot be included before this. */
  readonly validAfter: number;
  /** The transaction cannot be included at or after this. */
  readonly validBefore: number;
}

/**
 * When a payment's transaction can be included.
 *
 * `intentAt` is the time the ledger recorded the intent. `validitySeconds`
 * is the validity the ledger recorded with it. `expires` is when the
 * seller's challenge ends, in seconds since 1970, if it says: the
 * specification wants the deadline no later than that.
 *
 * The start depends on the intent time alone, so recovery, which does not
 * have the challenge, can match on it exactly. The deadline is never later
 * than the intent time plus the validity, so recovery, which gives up at
 * that time, never gives up while the transaction can still be included.
 */
export function windowFor(intentAt: string, validitySeconds: number, expires?: number): ValidityWindow {
  const intent = Math.floor(Date.parse(intentAt) / 1000);
  if (!Number.isSafeInteger(intent) || intent <= CLOCK_SKEW_SECONDS) throw new Error('the intent time must be a date and time');
  if (!Number.isInteger(validitySeconds) || validitySeconds < 1 || validitySeconds > MAX_VALIDITY_SECONDS) {
    throw new Error(`the validity must be a whole number of seconds from 1 to ${MAX_VALIDITY_SECONDS}`);
  }
  let validBefore = intent + validitySeconds;
  if (expires !== undefined) {
    if (!Number.isSafeInteger(expires) || expires <= intent) throw new Error('the challenge must expire after the intent time');
    if (expires < validBefore) validBefore = expires;
  }
  return { validAfter: intent - CLOCK_SKEW_SECONDS, validBefore };
}
