/**
 * The level below which a wallet needs a refill, and how the payment
 * service comes to know what the wallet holds without asking the chain
 * anything of its own.
 *
 * The level is an amount of the network's token. A person sets it in the
 * settings (`ANCHOR_REFILL_BELOW`, in whole tokens); when they set none, it
 * is five payments at the most the rule allows for one. `withanchor wallet`
 * answers "does the wallet need a refill" against it, and the payment
 * service sends one alert when the wallet falls below it.
 *
 * The service learns the balance from the one look each adapter already
 * takes before it signs a payment (`shortOfFunds`). `watchingBalance` hands
 * the adapter the same chain reader with that one call listened in on:
 * nothing more is read, nothing waits, and whatever the listener does, the
 * adapter gets the answer it would have got.
 */

/** The setting that names the level, in whole tokens: `ANCHOR_REFILL_BELOW=0.05`. */
export const REFILL_SETTING = 'ANCHOR_REFILL_BELOW';
/** The same for the second network, where the settings name one: an amount of that network's token. */
export const SECOND_REFILL_SETTING = 'ANCHOR_SECOND_REFILL_BELOW';

/** How many payments, at the most the rule allows for one, the level is when nobody set one. */
export const REFILL_PAYMENTS = 5n;

/**
 * The level in the token's smallest units: the one that was set, or five
 * payments at the rule's most for one payment. Undefined when neither is
 * there to go by: no level was set and there is no rule.
 */
export function refillLevel(policy: { maxPerPayment: string } | undefined, set?: string): bigint | undefined {
  if (set !== undefined) return BigInt(set);
  if (policy === undefined) return undefined;
  return BigInt(policy.maxPerPayment) * REFILL_PAYMENTS;
}

/** A chain reader of either kind, as far as this file looks at one. */
interface ReadsBalance {
  balanceOf?(token: `0x${string}`, owner: `0x${string}`): Promise<bigint>;
}

/**
 * The same chain reader, with every balance it reads also told to `seen`.
 * Every other call, and every property, is the reader's own, on the reader
 * itself. `seen` is told after the answer is in hand and cannot change it,
 * delay it or fail it; a read that fails is not told at all.
 */
export function watchingBalance<Chain extends ReadsBalance>(chain: Chain, seen: (held: bigint, owner: `0x${string}`) => void): Chain {
  if (typeof chain.balanceOf !== 'function') return chain;
  const balanceOf = async (token: `0x${string}`, owner: `0x${string}`): Promise<bigint> => {
    const held = await chain.balanceOf!(token, owner);
    try {
      if (typeof held === 'bigint') seen(held, owner);
    } catch {
      // The listener's trouble is never the reader's.
    }
    return held;
  };
  return new Proxy(chain, {
    get(target, property) {
      if (property === 'balanceOf') return balanceOf;
      const value = Reflect.get(target, property, target) as unknown;
      // A method is called on the reader itself, so that what it keeps of its own is kept there.
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
