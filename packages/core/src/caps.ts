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
 *
 * The total is one total. A wallet that pays on several networks with real
 * funds has a ledger for each, and what the other ledgers hold counts here
 * too: otherwise choosing another network would start the total from zero.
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
  /** The most all payments may add up to, in this ledger and any counted with it, in the asset's smallest unit. */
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
 *
 * `elsewhere` is what other ledgers hold that counts against the same total.
 * It is only ever added: nothing in it can make room. An amount there that
 * is not a whole number of smallest units cannot be counted, and then the
 * payment is refused, because a total that is not known is not zero.
 */
export function checkHardCaps(network: Network | undefined, request: PaymentRequest, others: readonly Payment[], elsewhere: readonly Payment[] = []): Decision {
  if (!network?.realFunds) return { allowed: true };

  const cap = hardCapFor(network, request.asset);
  if (!cap) return deny(`no hard cap is set for the asset ${request.asset}, so it cannot be paid on ${network.id}, where funds are real`);
  if (!/^\d+$/.test(request.amount)) return deny('amount must be a non-negative integer string of smallest units');

  const amount = BigInt(request.amount);
  const shown = (units: string) => `${decimalFromUnits(units, cap.decimals)} ${request.asset}`;
  if (amount > BigInt(cap.maxPerPayment)) {
    return deny(`amount is above the hard cap of ${shown(cap.maxPerPayment)} per payment on ${network.id}`);
  }

  const counts = (payment: Payment) => payment.request.asset === request.asset && COUNTS_AS_SPENT.has(payment.state);
  let here = 0n;
  for (const payment of others) {
    if (counts(payment)) here += BigInt(payment.request.amount);
  }
  let there = 0n;
  for (const payment of elsewhere) {
    if (!counts(payment)) continue;
    if (typeof payment.request.amount !== 'string' || !/^\d+$/.test(payment.request.amount)) {
      return deny(`${UNCOUNTED} ${network.id}: a payment in another ledger has an amount that is not a whole number of smallest units`);
    }
    there += BigInt(payment.request.amount);
  }
  const spent = here + there;
  if (spent + amount > BigInt(cap.maxTotal)) {
    const elsewhereToo = there > 0n ? `, ${shown(there.toString())} of it in other ledgers` : '';
    return deny(`amount would pass the hard cap of ${shown(cap.maxTotal)} in total on ${network.id} (${shown(spent.toString())} already counted${elsewhereToo})`);
  }
  return { allowed: true };
}

/** How every refusal for a total that could not be counted begins. The network's id follows. */
const UNCOUNTED = 'the hard cap total could not be counted, so nothing is paid on';

/** The refusal for other ledgers that could not be read at all. */
export function uncountedTotal(network: Network, why: string): Extract<Decision, { allowed: false }> {
  return { allowed: false, reason: `${UNCOUNTED} ${network.id}: ${why}` };
}
