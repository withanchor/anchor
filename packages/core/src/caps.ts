/**
 * Hard spending caps on a network with real funds.
 *
 * These are constants in code, on purpose. They are not settings: nothing in
 * the environment, in an option, in a signed policy or in a request can raise
 * them, lower them or turn them off. The only way to change one is to edit
 * this file. They sit outside the policy and are checked before it, so a
 * policy can only allow less.
 *
 * They apply when the ledger's network says its funds are real, and never
 * otherwise. They are a seat belt for a prototype, not a product feature.
 */
import { decimalFromUnits } from './amount.ts';
import type { Payment, PaymentRequest } from './ledger.ts';
import type { Network } from './network.ts';
import type { Decision } from './policy.ts';
import { COUNTS_AS_SPENT } from './state.ts';

export interface HardCap {
  /** Decimal places of the asset: what turns the smallest unit into the amount people write. */
  readonly decimals: number;
  /** The most one payment may be, in the asset's smallest unit. */
  readonly maxPerPayment: string;
  /** The most all payments in one ledger may add up to, in the asset's smallest unit. */
  readonly maxTotal: string;
}

/**
 * By asset, as a policy names it. An asset that is not listed has no cap,
 * and on a network with real funds that means it cannot be paid at all: a
 * limit in smallest units means nothing until the asset's decimals are known.
 *
 *   USDC   0.10 per payment, 2.00 in total
 */
export const HARD_CAPS: Readonly<Record<string, HardCap>> = Object.freeze({
  USDC: Object.freeze({ decimals: 6, maxPerPayment: '100000', maxTotal: '2000000' }),
});

const deny = (reason: string): Decision => ({ allowed: false, reason });

/**
 * The cap that applies to an asset on a network, for showing to a person.
 * Undefined on a network without real funds, where there is none, and for an
 * asset that is not listed, which cannot be paid on a network with real funds.
 */
export function hardCapFor(network: Network | undefined, asset: string): HardCap | undefined {
  return network?.realFunds && Object.hasOwn(HARD_CAPS, asset) ? HARD_CAPS[asset] : undefined;
}

/**
 * Do the hard caps allow this payment, given every other payment in the
 * ledger? The total is counted the way a policy's budget is: a payment that
 * may have moved money counts until a provider confirms that it did not. It
 * is counted across all policies and agents, because it is a limit on the
 * ledger's network, not on a rule.
 */
export function checkHardCaps(network: Network | undefined, request: PaymentRequest, others: readonly Payment[]): Decision {
  if (!network?.realFunds) return { allowed: true };

  const cap = hardCapFor(network, request.asset);
  if (!cap) return deny(`no hard cap is set for the asset ${request.asset}, so it cannot be paid on ${network.id}, where funds are real`);
  if (!/^\d+$/.test(request.amount)) return deny('amount must be a non-negative integer string of smallest units');

  const amount = BigInt(request.amount);
  const shown = (units: string) => `${decimalFromUnits(units, cap.decimals)} ${request.asset}`;
  if (amount > BigInt(cap.maxPerPayment)) {
    return deny(`amount is above the hard cap of ${shown(cap.maxPerPayment)} per payment on ${network.id}`);
  }

  let spent = 0n;
  for (const payment of others) {
    if (payment.request.asset === request.asset && COUNTS_AS_SPENT.has(payment.state)) spent += BigInt(payment.request.amount);
  }
  if (spent + amount > BigInt(cap.maxTotal)) {
    return deny(`amount would pass the hard cap of ${shown(cap.maxTotal)} in total on ${network.id} (${shown(spent.toString())} already counted)`);
  }
  return { allowed: true };
}
