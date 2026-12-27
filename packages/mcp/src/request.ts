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
import { createHash } from 'node:crypto';
import type { Payment, ResourceCall } from '@withanchor/core';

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

/**
 * A URL as it is compared: as the engine's derived intent id writes it
 * (`intentIdFor`). `https://a.example` and `https://a.example/` give one derived id, so the
 * ledger knows them for the same purchase; compared as text they would be
 * two, and the caller would be told to pay for it under another name. What
 * is no URL is compared as it was written.
 */
export function comparedUrl(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/** Whether two addresses are one URL, however each is written. */
export const sameUrl = (one: string, other: string): boolean => one === other || comparedUrl(one) === comparedUrl(other);

/** Whether a payment was for exactly this request: the same URL, the same method and the same body. */
export function sameRequest(payment: Payment, request: RequestKey): boolean {
  const recorded = requestOf(payment);
  return recorded !== undefined && recorded.method === request.method && recorded.bodySha256 === request.bodySha256 && sameUrl(recorded.url, request.url);
}

/** Whether a payment names a request, and it is not this one. A payment that names none is not held against any. */
export function otherRequest(payment: Payment, request: RequestKey): boolean {
  return requestOf(payment) !== undefined && !sameRequest(payment, request);
}

/** What a caller may say about how a URL is called. Left out, it is a GET with no body. */
export interface CallOptions {
  /** GET, the default, or POST. */
  method?: 'GET' | 'POST';
  /**
   * The body of a POST, as the bytes to send. It is part of the purchase: the
   * same URL with another body is another purchase. It is sent as given, not
   * parsed, and never logged or saved; the ledger records its SHA-256.
   */
  body?: Uint8Array;
  /** The body's media type. `application/json` unless given. */
  contentType?: string;
}

/** The most a request body may be, in bytes. The engine refuses more, whoever asks. */
export const MAX_BODY_BYTES = 65_536;
const DEFAULT_CONTENT_TYPE = 'application/json';
/** One media type as a header value: type/subtype and parameters, printable ASCII, nothing that could start another header. */
const MEDIA_TYPE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+(?:[ \t]*;[ \t]*[\w!#$%&'*+.^`|~-]+=(?:[\w!#$%&'*+.^`|~-]+|"[\x20\x21\x23-\x5B\x5D-\x7E]*"))*$/;

/**
 * Why what a caller said of a call cannot be used, or undefined if it can.
 * The same rules as `Engine.payIntent`, said before anything is asked of
 * anyone: `quote` goes to the seller without passing the engine.
 */
export function callProblem(given: CallOptions): string | undefined {
  const { method, body, contentType } = given as { method?: unknown; body?: unknown; contentType?: unknown };
  if (method !== undefined && method !== 'GET' && method !== 'POST') return 'the method is GET or POST';
  if (body !== undefined && !(body instanceof Uint8Array)) return 'the body is bytes';
  const posted = method === 'POST';
  if (body !== undefined && !posted) return 'a body is sent with a POST only: give the method POST with it';
  if (contentType !== undefined && !posted) return 'a content type is for the body of a POST';
  if (body !== undefined && body.byteLength > MAX_BODY_BYTES) return `a body is at most 65,536 bytes, and this one is ${body.byteLength}`;
  if (contentType !== undefined) {
    if (body === undefined || body.byteLength === 0) return 'a content type is given with a body, and there is none';
    if (typeof contentType !== 'string' || contentType.length > 100 || !MEDIA_TYPE.test(contentType)) return 'the content type is one media type on one line, of at most 100 characters';
  }
  return undefined;
}

/** A request a caller asked for: what it is compared by, and how it is made. */
export interface AskedRequest {
  key: RequestKey;
  /** How it is called, for the adapter. Undefined for a GET. */
  call?: ResourceCall;
  /** The same, as `Engine.payIntent` takes it. Empty for a GET. */
  fields: { method?: 'POST'; body?: Uint8Array; contentType?: string };
}

/**
 * The request a caller asked for, from the URL and what it said of the call.
 * Throws a TypeError for what `callProblem` refuses. The body is copied: what
 * is hashed here is what is sent, whatever the caller does to its buffer.
 */
export function requestFor(url: string, given: CallOptions = {}): AskedRequest {
  const problem = callProblem(given);
  if (problem !== undefined) throw new TypeError(problem);
  if (given.method !== 'POST') return { key: getOf(url), fields: {} };
  const body = given.body === undefined || given.body.byteLength === 0 ? undefined : new Uint8Array(given.body);
  if (body === undefined) return { key: { url, method: 'POST', bodySha256: EMPTY_BODY_SHA256 }, call: { method: 'POST' }, fields: { method: 'POST' } };
  const contentType = given.contentType ?? DEFAULT_CONTENT_TYPE;
  return {
    key: { url, method: 'POST', bodySha256: createHash('sha256').update(body).digest('hex') },
    call: { method: 'POST', body, contentType },
    fields: { method: 'POST', body, contentType },
  };
}
