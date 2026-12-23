/**
 * Sales: the seller's side of a payment (docs/seller.md, sections 4 and 7).
 *
 * A sale is one signed authorisation offered for one priced request. Its
 * states are about the money only; what was delivered is a fact recorded
 * beside them (saleledger.ts), as `Payment.delivered` is for the buyer.
 *
 * Core does not look inside a sale's key. The protocol package builds it
 * (for x402: network, token, payer and nonce); here it is only hashed.
 *
 * INVARIANTS (each one is enforced in code and covered by a test; they stand
 * beside I1 to I7 in state.ts)
 *
 *  S1  Nothing is delivered for a sale that has not settled by its route's
 *      delivery rule. A facilitator's `/verify` is never enough. Under the
 *      default, `included`, the proxy's own read of the transaction must show
 *      the exact transfer to the seller before the first byte is sent.
 *  S2  One authorisation is one sale, and one sale buys one delivery. The
 *      sale is named by the network, token, payer and nonce, so the same
 *      authorisation is never a second sale. Any later sending is a recorded
 *      `redelivered` fact of the same content.
 *  S3  A sale is on disk before the facilitator is asked to verify it, its
 *      `verified` line before the API is called, and its `settling` line
 *      before the facilitator is asked to settle. A sale is settled at most
 *      once, by one facilitator, and never handed to another.
 *  S4  A facilitator's "settled" is a claim. A sale is `confirmed`, and
 *      counted in earnings, only from a read at a finalised block showing, in
 *      one successful transaction not counted for another sale, the use of
 *      its authorisation and a transfer of exactly its amount, of the
 *      configured token, from the payer to the configured address. A sale
 *      whose settle outcome is unknown is resolved only by such a read.
 *  S5  The sales ledger is append-only and moves a sale only along a listed
 *      transition. A line that cannot be read stops the proxy from opening
 *      it. It has one writer, and it belongs to one network and one receiving
 *      address for ever.
 *
 * Here: the states, the listed moves (S5) and who may make each (S4). The
 * ledger enforces the rest of S2, S4 and S5; the seller's proxy enforces S1
 * and S3 by the order it writes in.
 */
import { createHash } from 'node:crypto';

export type SaleState =
  | 'received' //    a payment passed the proxy's own checks and is reserved; written before /verify
  | 'refused' //     the facilitator's /verify said invalid; settle was never asked (final)
  | 'verified' //    /verify said valid; written before the API is called
  | 'cancelled' //   settle was never asked: the API failed, or the proxy stopped before settling (final)
  | 'settling' //    the proxy is about to ask /settle; written before the call
  | 'claimed' //     /settle answered success: a claim, not a confirmation
  | 'unknown' //     /settle timed out, threw or answered failure: nobody can say yet whether money moved
  | 'confirmed' //   a finalised read shows the transfer; the only state counted in earnings (final)
  | 'failed' //      a finalised read shows no transfer to the seller can ever happen (final)
  | 'unconfirmed'; // the facilitator claimed a settlement and a finalised read shows none (final)

/**
 * The listed moves (S5). Nothing leaves a final state.
 *
 * `received -> cancelled` is the one move here that docs/seller.md's list of
 * transitions leaves out and its own restart table needs: a sale found
 * `received` when the proxy starts is cancelled, and so is one whose
 * `/verify` was never answered. Settle was never asked in either case, so
 * no money can have moved on the proxy's word.
 */
export const SALE_TRANSITIONS: Readonly<Record<SaleState, readonly SaleState[]>> = {
  received: ['verified', 'refused', 'cancelled'],
  verified: ['settling', 'cancelled'],
  settling: ['claimed', 'unknown', 'confirmed', 'failed'],
  claimed: ['confirmed', 'unconfirmed'],
  unknown: ['confirmed', 'failed'],
  refused: [],
  cancelled: [],
  confirmed: [],
  failed: [],
  unconfirmed: [],
};

export const SALE_TERMINAL: ReadonlySet<SaleState> = new Set(['refused', 'cancelled', 'confirmed', 'failed', 'unconfirmed']);

/**
 * Who says so. `proxy`: what the proxy did or saw itself. `facilitator`:
 * what the facilitator answered. `chain`: what a read of the chain showed,
 * with the block and whether it was the finalised one.
 */
export type SaleSource = 'proxy' | 'facilitator' | 'chain';

/**
 * Facts about a sale that do not move it (docs/seller.md, section 4).
 *
 *   seen             the proxy read the transaction's receipt at the latest
 *                    block and it shows the exact transfer. Not a confirmation
 *   delivered        the answer is about to be sent: size and SHA-256
 *   delivery_failed  money moved, or was claimed to, and nothing was sent
 *   redelivered      the same content sent again for the same sale
 *   refund_sent      a person sent a refund through the signer
 *   refunded         a finalised read confirmed that refund. Both are about
 *                    money that reached the seller: a confirmed sale, or a
 *                    refused or cancelled one that has a late_payment
 *   late_payment     a refused or cancelled sale's authorisation was used to
 *                    pay the seller anyway
 *   expired_unused   a refused or cancelled sale's authorisation expired unused
 */
export type SaleFactKind = 'seen' | 'delivered' | 'delivery_failed' | 'redelivered' | 'refund_sent' | 'refunded' | 'late_payment' | 'expired_unused';

/** Who writes each state, from the design's table. `received` is written once, by the proxy, when the sale is made. */
const WRITTEN_BY: Readonly<Record<SaleState, SaleSource>> = {
  received: 'proxy',
  refused: 'facilitator',
  verified: 'facilitator',
  cancelled: 'proxy',
  settling: 'proxy',
  claimed: 'facilitator',
  unknown: 'proxy',
  confirmed: 'chain',
  failed: 'chain',
  unconfirmed: 'chain',
};

export class InvalidSaleTransition extends Error {
  readonly saleId: string;
  readonly from: SaleState;
  readonly to: SaleState;

  constructor(saleId: string, from: SaleState, to: SaleState, reason?: string) {
    super(`sale ${saleId}: ${from} -> ${to} is not allowed${reason ? ` (${reason})` : ''}`);
    this.name = 'InvalidSaleTransition';
    this.saleId = saleId;
    this.from = from;
    this.to = to;
  }
}

/**
 * Throws `InvalidSaleTransition` unless `from -> to` is listed (S5), is
 * written by the source the design names for `to`, and, for a state only
 * the chain decides, comes from a read at the finalised block (S4).
 */
export function assertSaleTransition(saleId: string, from: SaleState, to: SaleState, source: SaleSource, finalised: boolean): void {
  if (!Object.hasOwn(SALE_TRANSITIONS, from) || !Object.hasOwn(SALE_TRANSITIONS, to)) throw new InvalidSaleTransition(saleId, from, to, 'not a sale state');
  if (!SALE_TRANSITIONS[from].includes(to)) throw new InvalidSaleTransition(saleId, from, to, SALE_TERMINAL.has(from) ? `${from} is final` : undefined);
  const writer = WRITTEN_BY[to];
  if (source !== writer) {
    const why =
      to === 'claimed'
        ? 'a claim of settlement is the facilitator\'s, and only its'
        : writer === 'chain'
          ? `${to} is decided by a read of the chain at the finalised block, and by nothing else`
          : `${to} is written by the ${writer}, not the ${String(source)}`;
    throw new InvalidSaleTransition(saleId, from, to, why);
  }
  if (writer === 'chain' && finalised !== true) throw new InvalidSaleTransition(saleId, from, to, `${to} is decided only at a finalised block, and this read was not finalised`);
}

/** A sale's id: `sale_` and the first 32 hex digits of the SHA-256 of its key. The same key always gives the same id. */
export function saleIdFor(key: string): string {
  if (typeof key !== 'string' || key === '') throw new Error('a sale key is a non-empty string');
  return `sale_${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32)}`;
}
