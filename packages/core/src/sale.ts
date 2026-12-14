/**
 * Sales: the seller's side of a payment (docs/seller.md).
 *
 * Only the sale's id is here so far. The states, the transitions and the
 * sales ledger, also approved for this file in docs/seller.md section 8,
 * come with the ledger itself.
 *
 * Core does not look inside a sale's key. The protocol package builds it
 * (for x402: network, token, payer and nonce); here it is only hashed.
 */
import { createHash } from 'node:crypto';

/** A sale's id: `sale_` and the first 32 hex digits of the SHA-256 of its key. The same key always gives the same id. */
export function saleIdFor(key: string): string {
  if (typeof key !== 'string' || key === '') throw new Error('a sale key is a non-empty string');
  return `sale_${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 32)}`;
}
