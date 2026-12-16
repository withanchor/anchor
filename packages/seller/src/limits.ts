/**
 * The proxy's rate limits and what it counts them by (docs/seller.md
 * section 6, "Limits").
 *
 *   RateLimit  a token bucket per key: `requests` in a burst, refilled
 *              evenly over `seconds`. Held in memory, per process, with a
 *              bound on how many keys it keeps.
 *   sourceOf   who a request comes from, for the limit per source: the
 *              connection's address, or, on a connection from a listed front
 *              server, the address that front put last in X-Forwarded-For.
 *              An IPv6 source is its /64, the block one machine is usually
 *              given, so one machine cannot be a million sources.
 *
 * Nothing here is written anywhere: a source is never logged or put in the
 * ledger.
 */
import { isIP } from 'node:net';

export interface RateRule {
  /** How many requests in a burst, and in each `seconds`. */
  requests: number;
  seconds: number;
}

export type Taken = { ok: true } | { ok: false; retryAfterSeconds: number; firstRefusal: boolean };

interface Bucket {
  tokens: number;
  at: number;
  /** Refused since it was last let through: only the first refusal is logged. */
  refusing: boolean;
}

/** How many keys a limit keeps by default before it forgets the idle ones, then the oldest. */
export const MAX_KEYS = 100_000;

export class RateLimit {
  readonly rule: RateRule;
  readonly #clock: () => number;
  readonly #maxKeys: number;
  readonly #perMs: number;
  readonly #buckets = new Map<string, Bucket>();

  /** `clock` is in milliseconds. */
  constructor(rule: RateRule, clock: () => number = Date.now, maxKeys = MAX_KEYS) {
    this.rule = rule;
    this.#clock = clock;
    this.#maxKeys = maxKeys;
    this.#perMs = rule.requests / (rule.seconds * 1000);
  }

  get size(): number {
    return this.#buckets.size;
  }

  #refilled(bucket: Bucket, now: number): number {
    return Math.min(this.rule.requests, bucket.tokens + (now - bucket.at) * this.#perMs);
  }

  /** Take one request's allowance for `key`, or say how long until there is one. */
  take(key: string): Taken {
    const now = this.#clock();
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      if (this.#buckets.size >= this.#maxKeys) this.#forget(now);
      bucket = { tokens: this.rule.requests, at: now, refusing: false };
      this.#buckets.set(key, bucket);
    } else {
      bucket.tokens = this.#refilled(bucket, now);
      bucket.at = now;
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      bucket.refusing = false;
      return { ok: true };
    }
    const firstRefusal = !bucket.refusing;
    bucket.refusing = true;
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - bucket.tokens) / this.#perMs / 1000)), firstRefusal };
  }

  /** Forget every key whose allowance has refilled (it is as if never seen), then the oldest, down to nine tenths of the bound. */
  #forget(now: number): void {
    for (const [key, bucket] of this.#buckets) {
      if (this.#refilled(bucket, now) >= this.rule.requests) this.#buckets.delete(key);
    }
    const keep = Math.floor(this.#maxKeys * 0.9);
    for (const key of this.#buckets.keys()) {
      if (this.#buckets.size <= keep) break;
      this.#buckets.delete(key);
    }
  }
}

/** An IPv6 address as its eight groups, or undefined. */
function groups(address: string): number[] | undefined {
  if (isIP(address) !== 6) return undefined;
  let text = address.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  // A trailing IPv4 part counts as two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array(missing).fill('0'), ...right].map((group) => parseInt(group, 16));
}

/** One spelling for an address: IPv4 as it is, an IPv4-mapped IPv6 address as its IPv4, IPv6 in full lower case. Undefined when it is not an address. */
export function canonicalAddress(address: string): string | undefined {
  let text = address.trim();
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 0) return undefined;
    text = text.slice(1, close);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(text)) {
    text = text.slice(0, text.lastIndexOf(':'));
  }
  if (isIP(text) === 4) return text;
  const six = groups(text);
  if (!six) return undefined;
  if (six.slice(0, 5).every((g) => g === 0) && six[5] === 0xffff) return `${six[6]! >> 8}.${six[6]! & 255}.${six[7]! >> 8}.${six[7]! & 255}`;
  return six.map((g) => g.toString(16)).join(':');
}

/** What the limit per source counts: an IPv4 address, or an IPv6 /64. */
function sourceKey(canonical: string): string {
  if (isIP(canonical) === 4) return canonical;
  return `${canonical.split(':').slice(0, 4).join(':')}::/64`;
}

/**
 * The scheme a buyer used, for the resource URL a 402 gives. Behind a front
 * that ends HTTPS (Caddy, nginx, Traefik), every connection to the proxy is
 * plain HTTP, and the buyer's scheme is in X-Forwarded-Proto. That header is
 * believed only when the peer is one of `fronts`, as X-Forwarded-For is, and
 * only as `http` or `https`; of a list, the first value counts, the scheme
 * the front nearest the buyer saw. Anything else is `http`, what the proxy
 * itself serves.
 */
export function schemeOf(peer: string, forwardedProto: string | undefined, fronts: readonly string[]): 'http' | 'https' {
  if (forwardedProto === undefined) return 'http';
  const from = canonicalAddress(peer);
  if (from === undefined || !fronts.some((front) => canonicalAddress(front) === from)) return 'http';
  return forwardedProto.split(',')[0]!.trim().toLowerCase() === 'https' ? 'https' : 'http';
}

/**
 * Who a request comes from. `peer` is the connection's address; `forwarded`
 * its X-Forwarded-For, believed only when the peer is one of `fronts`. Then
 * the source is the last address in it that is not itself a front: the one
 * the nearest front saw, not anything the buyer wrote before it.
 */
export function sourceOf(peer: string, forwarded: string | undefined, fronts: readonly string[]): string {
  const from = canonicalAddress(peer) ?? peer;
  const trusted = new Set(fronts.map((front) => canonicalAddress(front)).filter((front): front is string => front !== undefined));
  if (forwarded !== undefined && trusted.has(from)) {
    const hops = forwarded.split(',').map((hop) => hop.trim()).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = canonicalAddress(hops[i]!);
      if (hop === undefined) break;
      if (!trusted.has(hop)) return sourceKey(hop);
    }
  }
  return canonicalAddress(from) === undefined ? from : sourceKey(from);
}
