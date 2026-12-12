/**
 * The fault schedule: which fault each intended payment meets. It is made
 * from the seed and the number of payments and from nothing else, so the
 * same seed always gives the same schedule, on any machine.
 *
 *   none                          nothing goes wrong
 *   kill-before-send              the payer is killed once it has decided to
 *                                 pay and before it has sent anything
 *   kill-after-send               the payer is killed once the payment has
 *                                 settled, before the seller's answer
 *   seller-dies-after-settlement  the seller settles the payment, drops the
 *                                 connection without answering and stays
 *                                 down for as long as the payer keeps trying
 *   settle-200-no-transfer        the facilitator answers the seller's settle
 *                                 call with HTTP 200 and a success, and no
 *                                 transfer is made
 *   response-lost                 the payment settles and the connection
 *                                 drops before the answer; the seller stays up
 *   restart-during-recovery       killed after sending, as above, and killed
 *                                 once more just after it has started again
 */
export const FAULTS = [
  'none',
  'kill-before-send',
  'kill-after-send',
  'seller-dies-after-settlement',
  'settle-200-no-transfer',
  'response-lost',
  'restart-during-recovery',
] as const;

export type Fault = (typeof FAULTS)[number];

/**
 * The faults that can be made against a real facilitator. The other two need
 * a facilitator that can be told to lie and a connection that can be cut
 * with nobody killed, which only the local world has.
 */
export const LIVE_FAULTS = ['none', 'kill-before-send', 'kill-after-send', 'seller-dies-after-settlement', 'restart-during-recovery'] as const satisfies readonly Fault[];

/** A small seeded generator (mulberry32 over an FNV-1a hash of the seed). Not for anything secret. */
function generator(seed: string): () => number {
  let state = 0x811c9dc5;
  for (const char of seed) {
    state ^= char.codePointAt(0)!;
    state = Math.imul(state, 0x01000193);
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `count` of the given kinds, in the order the payments meet them. Every kind
 * comes up as often as every other, give or take one, and the seed decides
 * the order.
 */
export function spread<Kind>(seed: string, count: number, from: readonly Kind[]): Kind[] {
  if (!Number.isInteger(count) || count < 1) throw new Error(`the number of payments must be a whole number above zero, got ${count}`);
  const random = generator(seed);
  // Which kinds get the odd ones out when the count does not divide evenly is the seed's choice too.
  const kinds = [...from];
  const shuffle = <T>(items: T[]) => {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      [items[i], items[j]] = [items[j]!, items[i]!];
    }
  };
  shuffle(kinds);
  const met = Array.from({ length: count }, (_, index) => kinds[index % kinds.length]!);
  shuffle(met);
  return met;
}

/**
 * `count` faults in the order the payments meet them: `spread` over the
 * benchmark's faults. `from` narrows the faults drawn on; the default is all
 * of them.
 */
export function schedule(seed: string, count: number, from: readonly Fault[] = FAULTS): Fault[] {
  return spread(seed, count, from);
}
