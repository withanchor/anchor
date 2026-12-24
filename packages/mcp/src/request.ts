/**
 * Which request a payment was for.
 *
 * A URL is not a purchase. The same URL called with POST and one body, with
 * POST and another body, and with GET are three different things to buy, and
 * a payment for one must never be handed back, asked about or sent again as
 * a payment for another. So wherever a payment in the ledger is held against
 * what a caller is asking for now, all three are compared: the URL, the
 * method, and the SHA-256 of the body.
 *
 * The ledger never holds a body, only its hash, which is all this needs.
 */
import type { Payment } from '@withanchor/core';

/** The SHA-256 of no bytes: what a request with no body hashes to. */
export const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** A request as a purchase knows it: where it goes, how, and the hash of what it carries. */
export interface RequestKey {
  url: string;
  method: 'GET' | 'POST';
  /** SHA-256 of the body, in lower-case hex; of the empty body when there is none. */
  bodySha256: string;
}

/** A GET of this URL with no body. */
export const getOf = (url: string): RequestKey => ({ url, method: 'GET', bodySha256: EMPTY_BODY_SHA256 });

/**
 * The request a payment was recorded for, or undefined for one that names no
 * resource. A payment recorded before a POST could be paid for says no method
 * and no hash: it was a GET with no body, and reads as one.
 */
export function requestOf(payment: Payment): RequestKey | undefined {
  const { resource, method, bodySha256 } = payment.request;
  if (resource === undefined) return undefined;
  return { url: resource, method: method ?? 'GET', bodySha256: bodySha256 ?? EMPTY_BODY_SHA256 };
}

/** Whether a payment was for exactly this request: the same URL, the same method and the same body. */
export function sameRequest(payment: Payment, request: RequestKey): boolean {
  const recorded = requestOf(payment);
  return recorded !== undefined && recorded.url === request.url && recorded.method === request.method && recorded.bodySha256 === request.bodySha256;
}

/** Whether a payment names a request, and it is not this one. A payment that names none is not held against any. */
export function otherRequest(payment: Payment, request: RequestKey): boolean {
  return requestOf(payment) !== undefined && !sameRequest(payment, request);
}
