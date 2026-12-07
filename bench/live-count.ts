/**
 * Putting the chain's transfers down to intended payments, for the live
 * benchmark. Nothing here asks a payer how often it paid: the inputs are the
 * token contract's own logs, read after the run.
 *
 * The two payers are counted in two ways, because only one of them can be
 * counted the better way.
 *
 *   Anchor       Each payment has one nonce, derived from its reference, so
 *                the chain says of each payment whether it was paid. An
 *                intended payment may have more than one payment: a new one
 *                is made only after the last one was proven not paid. Any
 *                other transfer out of the wallet while Anchor was paying is
 *                an extra, and is counted as a duplicate.
 *   naive payer  Its nonces are random and it keeps none. A transfer is put
 *                down to the payment in whose block window it landed. The
 *                payments are made one at a time, and a window is closed
 *                only once the seller has nothing in hand and the chain has
 *                moved on.
 */

/** One `Transfer` out of the buyer's wallet. */
export interface ChainTransfer {
  transaction: string;
  block: bigint;
  to: string;
  value: bigint;
}

/** One `AuthorizationUsed` by the buyer's wallet. */
export interface ChainUse {
  nonce: string;
  transaction: string;
}

/**
 * `attempts` holds, for each of Anchor's intended payments in order, the nonce
 * of every payment made for it. Each nonce the chain shows used counts once,
 * whenever that was: one is the intended payment paid, two would be a duplicate.
 * `extra` is the number of transfers inside Anchor's phase, after block
 * `after` and up to block `upTo`, made by a transaction that used none of
 * those nonces.
 */
export function anchorOnChain(
  attempts: string[][],
  phase: { after: bigint; upTo: bigint },
  transfers: ChainTransfer[],
  uses: ChainUse[],
): { perPayment: number[]; extra: number; transactions: Set<string> } {
  const usedIn = new Map<string, string[]>();
  for (const { nonce, transaction } of uses) usedIn.set(nonce.toLowerCase(), [...(usedIn.get(nonce.toLowerCase()) ?? []), transaction.toLowerCase()]);
  const transactions = new Set<string>();
  const perPayment = attempts.map((nonces) =>
    nonces.reduce((sum, nonce) => {
      const found = usedIn.get(nonce.toLowerCase()) ?? [];
      for (const transaction of found) transactions.add(transaction);
      return sum + found.length;
    }, 0),
  );
  const extra = transfers.filter((t) => t.block > phase.after && t.block <= phase.upTo && !transactions.has(t.transaction.toLowerCase())).length;
  return { perPayment, extra, transactions };
}

/**
 * `boundaries` holds the block the naive payer's phase began after, then the
 * block each payment's window closed at, in order. A transfer in a boundary
 * block belongs to the payment that ended there. Transfers made by a
 * transaction in `notMine` are left out. `late` is the number that landed
 * after the last window.
 */
export function naiveOnChain(boundaries: bigint[], transfers: ChainTransfer[], notMine: Set<string>): { perPayment: number[]; late: number } {
  const mine = transfers.filter((t) => !notMine.has(t.transaction.toLowerCase()));
  const perPayment: number[] = [];
  for (let index = 1; index < boundaries.length; index += 1) {
    perPayment.push(mine.filter((t) => t.block > boundaries[index - 1]! && t.block <= boundaries[index]!).length);
  }
  return { perPayment, late: mine.filter((t) => t.block > boundaries.at(-1)!).length };
}
