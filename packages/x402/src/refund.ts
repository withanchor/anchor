/**
 * A refund, as the buyer checks one (docs/refunds.md section 6).
 *
 * A buyer hears of a refund from somebody: the seller, when it is asked for
 * an answer again or for a sale's status, or the person, who names a
 * transaction. Whoever says it, it is only a pointer. `checkRefund` reads
 * the chain at its finalised block and says whether that transaction is a
 * refund of that payment:
 *
 *   the exact amount the payment paid, in the token it paid in,
 *   to the address that paid,
 *   after the payment,
 *   in a transaction that is not the payment's own and is not already
 *   recorded as the refund of another payment.
 *
 * It proves the transfer. It cannot prove the transfer was meant as this
 * refund: a seller could name another transfer of the same amount. So it
 * gives the sender, and whether that is the address that was paid.
 *
 * It only reads, and writes nothing: recording what it found
 * (`Ledger.recordRefund`) is the caller's, which holds the ledger.
 */
import type { Payment, RefundRecord } from '@withanchor/core';
import { readFailure } from './chain.ts';
import { same } from './text.ts';
import type { ChainReader } from './x402.ts';

type Hex = `0x${string}`;
const TRANSACTION = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * What a seller said of a refund, in its own words: the transaction it
 * names and the amount, when it gave them in the form each has, and
 * whether it says the chain confirmed it. A pointer to check, never a fact.
 */
export interface RefundPointer {
  /** Lower case. Absent when the seller named none: a refund that was started and not yet sent, or not yet noted. */
  transaction?: string;
  /** In the token's smallest unit. Nothing is decided by it: the amount a refund must have is the payment's own. */
  amount?: string;
  /** The seller's own claim that the chain confirmed the refund. Nothing is decided by it. */
  confirmed?: boolean;
}

/** A seller's refund pointer, from the `refund` member of what it answered, or undefined when it has none. Only what is in form is kept. */
export function refundPointerIn(said: unknown): RefundPointer | undefined {
  if (typeof said !== 'object' || said === null) return undefined;
  const refund = (said as Record<string, unknown>).refund;
  if (typeof refund !== 'object' || refund === null) return undefined;
  const { transaction, amount, confirmed } = refund as Record<string, unknown>;
  return {
    ...(typeof transaction === 'string' && TRANSACTION.test(transaction) ? { transaction: transaction.toLowerCase() } : {}),
    ...(typeof amount === 'string' && /^[1-9][0-9]{0,77}$/.test(amount) ? { amount } : {}),
    ...(typeof confirmed === 'boolean' ? { confirmed } : {}),
  };
}

/**
 * What the chain showed of a transaction named as a payment's refund.
 *
 *   shown     it is one: `refund` is what to record. `fromPaidAddress` says
 *             whether the sender is the address the payment paid
 *   recorded  the ledger already records this transaction as this payment's
 *             refund. Nothing was read
 *   later     it cannot be said yet: the chain has no receipt at its
 *             finalised block, or could not be read. Asking again may tell
 *   not       it is not one, and asking again will say the same
 */
export type RefundChecked =
  | { outcome: 'shown'; refund: RefundRecord; block: number; fromPaidAddress: boolean }
  | { outcome: 'recorded'; refund: RefundRecord; fromPaidAddress: boolean }
  | { outcome: 'later'; reason: string }
  | { outcome: 'not'; reason: string };

/** The wallet a payment was paid from, as its ledger lines recorded it. */
export function payerOfPayment(payment: Payment): string | undefined {
  const recorded = payment.history.map((event) => event.providerContext?.payer).find((value): value is string => typeof value === 'string');
  return recorded !== undefined && ADDRESS.test(recorded) ? recorded : undefined;
}

/**
 * Whether `named` is a refund of `payment`, as the chain shows at its
 * finalised block. `all` is every payment in the same ledger: a transaction
 * recorded as one payment's refund is never taken for another's. Never
 * throws, writes nothing, and moves nothing.
 */
export async function checkRefund(chain: Pick<ChainReader, 'transferTo'>, token: string, payment: Payment, all: readonly Payment[], named: string): Promise<RefundChecked> {
  const not = (reason: string): RefundChecked => ({ outcome: 'not', reason });
  const later = (reason: string): RefundChecked => ({ outcome: 'later', reason });
  if (!TRANSACTION.test(named)) return not('it is not a transaction: 0x and 64 hexadecimal digits');
  const transaction = named.toLowerCase();
  const { destination, amount } = payment.request;

  if (payment.refund !== undefined) {
    if (same(payment.refund.transaction, transaction)) return { outcome: 'recorded', refund: payment.refund, fromPaidAddress: same(payment.refund.sender, destination) };
    return not(`the ledger already records a refund of this payment, ${payment.refund.transaction}. A payment is refunded once`);
  }
  // No money was paid, and that is final: there is nothing a refund could be of.
  if (payment.state === 'rejected' || payment.state === 'failed') return not(`the payment is ${payment.state}: no money was paid for it, so nothing can be a refund of it`);
  if (payment.state !== 'completed') return later(`the payment is ${payment.state}, not confirmed by the chain yet, and a refund is recorded only for a payment the chain confirmed`);
  const paidBy = payment.verifiedRef;
  if (paidBy === undefined || !TRANSACTION.test(paidBy)) return not('the ledger has no confirmed transaction for the payment, so nothing shows when it was paid');
  const payer = payerOfPayment(payment);
  if (payer === undefined) return not('the ledger has no payer for the payment, so nothing shows where a refund of it would arrive');
  if (same(paidBy, transaction)) return not('it is the transaction that paid, not a refund of it');
  const other = all.find((each) => each.id !== payment.id && each.refund !== undefined && same(each.refund.transaction, transaction));
  if (other !== undefined) return not(`it is already recorded as the refund of another payment, ${other.id}`);

  const read = chain.transferTo?.bind(chain);
  if (read === undefined) return later('this chain reader cannot read a transfer');
  let back: Awaited<ReturnType<typeof read>>;
  let paid: Awaited<ReturnType<typeof read>>;
  try {
    back = await read(token as Hex, payer as Hex, amount, transaction as Hex);
    if (back === 'no_receipt') return later(`the chain has no receipt for ${transaction} at its finalised block yet`);
    if (back === undefined) return not(`at the finalised block it does not show ${amount} of ${token} reaching ${payer}. A refund is the whole amount, in the token that was paid, to the address that paid`);
    // Where the payment itself is on the chain: a refund comes after it.
    paid = await read(token as Hex, destination as Hex, amount, paidBy.toLowerCase() as Hex);
  } catch (error) {
    // Not the error's own message: an RPC library's quotes the endpoint, and this reason is logged and printed.
    return later(`the chain could not be read at its finalised block (${readFailure(error)})`);
  }
  if (paid === 'no_receipt') return later(`the chain has no receipt for the payment's own transaction, ${paidBy}, at its finalised block yet`);
  if (paid === undefined) return not(`at the finalised block the payment's own transaction, ${paidBy}, does not show the payment, so nothing shows when it was paid`);
  const after = back.block > paid.block || (back.block === paid.block && back.logIndex > paid.logIndex);
  if (!after) return not(`it is in block ${back.block}, not after the payment in block ${paid.block}. A refund comes after what it refunds`);
  return { outcome: 'shown', refund: { transaction, amount, sender: back.from }, block: back.block, fromPaidAddress: same(back.from, destination) };
}
