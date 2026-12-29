/**
 * The seller's configuration file (docs/seller.md, section 3).
 *
 * One JSON file. `parseSellerConfig` checks all of it before a proxy may
 * start, and refuses with a `SellerConfigError` whose message is safe to
 * print: it names fields and environment variables, and never quotes a value
 * that could be a credential.
 *
 * Credentials are never in the file. The API's own credential comes from an
 * environment variable the file names (`upstream.headersFromEnv`), so does
 * the URL of a webhook that is told of sales (`saleWebhookFromEnv`), and
 * Coinbase's from `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET`. The loader checks
 * that they are set and keeps none of their values: the proxy reads them
 * when it starts, into the closures that send them.
 */
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { unitsFromDecimal } from '@withanchor/core';
import { mppNetworkNamed, type MppNetwork } from '@withanchor/mpp';
import { defaultFacilitatorFor, FACILITATOR_URLS, networkNamed, type X402Network } from '@withanchor/x402';
import { getAddress, isAddress } from 'viem';
import { DEFAULT_REDELIVERY } from './answers.ts';
import type { RateRule } from './limits.ts';

/** The file is wrong, or something it needs is missing. The message is safe to print. */
export class SellerConfigError extends Error {}

export type Flow = 'authorization' | 'upfront';
export type Delivery = 'facilitator' | 'included';
export type FacilitatorUse = 'x402org' | 'payai' | 'coinbase' | 'other';

/**
 * The three named facilitators and where they are (`FACILITATOR_URLS` in
 * the x402 package, which `send` uses too). Left out of the file, the
 * facilitator is the network's: x402.org's on Base Sepolia, PayAI's where
 * funds are real (`defaultFacilitatorFor`).
 */
export const FACILITATORS = FACILITATOR_URLS;

/** Where Coinbase's credential is read from, by the names Coinbase's own quickstart uses. */
export const CDP_VARIABLES = ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET'] as const;
/** Variables that hold a wallet key. The proxy holds none and does not start beside one. */
export const WALLET_VARIABLES = ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET'] as const;

/** Seconds the proxy allows the facilitator to settle, and the receipt read to answer, and to spare. */
export const SETTLE_SECONDS = 20;
export const RECEIPT_SECONDS = 10;
export const MARGIN_SECONDS = 5;
/**
 * The validity an authorisation must still have when the proxy is about to
 * ask for settlement on an `authorization` route: time to settle, to read
 * the receipt, and to spare. With less, the sale is cancelled and nothing is
 * charged. So an answer leaves at least `MARGIN_SECONDS` before the
 * authorisation expires, or the buyer is not charged.
 */
export const SETTLE_VALIDITY_SECONDS = SETTLE_SECONDS + RECEIPT_SECONDS + MARGIN_SECONDS;
/** The longest Anchor's buyer signs an authorisation for, and what the 402 answer states. */
export const BUYER_VALIDITY_SECONDS = 60;
/**
 * The longest validity the proxy takes in an authorisation: an hour from now.
 * The 402 answer asks for `BUYER_VALIDITY_SECONDS`, and a buyer has no use
 * for more. A sale that ends unknown is closed by the chain only once its
 * `validBefore` has passed, so without a bound one signed request could
 * leave a sale open for good.
 */
export const LONGEST_VALIDITY_SECONDS = 3600;
/** How long a buyer may take to send a whole request, and its headers alone. Not a setting. */
export const REQUEST_SECONDS = 30;
export const HEADERS_SECONDS = 10;

/** How long the API may take and how large a request and an answer may be, when the file does not say. `sell init` writes them out. */
export const DEFAULT_UPSTREAM_LIMITS = Object.freeze({ timeoutSeconds: 15, maxRequestBytes: 1_000_000, maxResponseBytes: 5_000_000 });

/** What the limits are when the file does not say (docs/seller.md section 6, "Limits"). `sell init` writes them out. */
export const DEFAULT_LIMITS: Readonly<SellerLimits> = Object.freeze({
  perSource: Object.freeze({ requests: 120, seconds: 60 }),
  perBuyer: Object.freeze({ requests: 60, seconds: 60 }),
  blockedBuyers: Object.freeze([]) as unknown as string[],
  forwardedFrom: Object.freeze(['127.0.0.1', '::1']) as unknown as string[],
});

export interface SellerLimits {
  /** Requests of any kind from one source (an IPv4 address or an IPv6 /64), or false for none. */
  perSource: RateRule | false;
  /** Payments from one buyer address that pass the proxy's own checks and are new to it, or false for none. */
  perBuyer: RateRule | false;
  /** Buyer addresses whose payments are refused, in lower case. */
  blockedBuyers: string[];
  /** Front servers whose X-Forwarded-For says where a request came from. */
  forwardedFrom: string[];
}

export interface SellerRoute {
  method: string;
  /** As written: an exact path, or one ending in `/*` for one whole trailing segment or more. */
  path: string;
  free: boolean;
  /** The price as written, in the token's units. Priced routes only. */
  price?: string;
  /** The price in the token's smallest unit, an integer string. Priced routes only. */
  amount?: string;
  /** The same price in the smallest unit of the MPP network's token. Priced routes of a file with `mpp` only. */
  mppAmount?: string;
  flow: Flow;
  description?: string;
  mimeType?: string;
  inputSchema?: string;
  outputSchema?: string;
}

export interface SellerConfig {
  /** The file it was read from, when it was read from one. */
  file?: string;
  upstream: {
    /** No trailing slash. A request's path is joined to it as it was matched. */
    url: string;
    /** Header name to the environment variable that holds its value. Names only. */
    headersFromEnv: Record<string, string>;
    timeoutSeconds: number;
    maxRequestBytes: number;
    maxResponseBytes: number;
  };
  listen: { host: string; port: number };
  network: X402Network;
  /** True only when the file says so and the network has real funds. */
  realFunds: boolean;
  token: string;
  /** The receiving address, with its checksum. */
  payTo: `0x${string}`;
  /**
   * Sales over MPP, when the file has `mpp` (docs/seller.md section 11):
   * the Tempo network, from the list in `@withanchor/mpp`, and the address
   * paid at on it, with its checksum. Every priced route is then offered
   * over both protocols, at its one price.
   */
  mpp?: { network: MppNetwork; payTo: `0x${string}` };
  facilitator: { use: FacilitatorUse; url: string };
  delivery: Delivery;
  routes: SellerRoute[];
  refunds: { terms: string; contact: string; windowDays: number };
  listing?: { name?: string; description?: string; domain?: string; type?: number; category?: string; tags?: string[] };
  /** The least validity a payment must have left when it arrives: the API's limit and the three below. */
  minimumValiditySeconds: number;
  limits: SellerLimits;
  /**
   * The paid answers the proxy keeps on its own disk, to send again, free, to
   * a buyer that lost one (docs/redelivery.md). `keepHours`: how long, from
   * the sale; 0 keeps none. `maxTotalBytes`: how much disk they may take
   * together. `stated`: whether the file says any of it, or these are the
   * defaults.
   */
  redelivery: { keepHours: number; maxTotalBytes: number; stated: boolean };
  /**
   * The environment variable that holds the URL of a webhook, which is told
   * of each sale the chain confirms (sale-webhook.ts). A name, never the URL:
   * whoever has it can post there. Left out, nobody is told.
   */
  saleWebhookFromEnv?: string;
}

type Env = Readonly<Record<string, string | undefined>>;
type Json = Record<string, unknown>;

const fail = (message: string): never => {
  throw new SellerConfigError(message);
};

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Field names that say "credential". The token label (`token` at the top) is the one allowed. */
const CREDENTIAL_NAME = /key|secret|passw|passphrase|credential|private|mnemonic|seed|bearer|token|^auth|authori[sz]ation|cookie|jwt/i;
const KEY_VALUE = /(?:^|[^0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?:[^0-9a-fA-F]|$)|-----BEGIN [A-Z ]*KEY-----/;

/**
 * Walk the whole file before anything else: a field named like a credential,
 * or a value that looks like a key, is refused wherever it is. The names in
 * `upstream.headersFromEnv` are header names, and their values variable
 * names, and are checked where that field is read.
 */
function refuseCredentials(value: unknown, path: string): void {
  if (typeof value === 'string') {
    if (KEY_VALUE.test(value)) fail(`${path || 'the file'} holds a value that looks like a key. Keys and credentials never go in this file; the proxy holds no key, and credentials come from the environment`);
    return;
  }
  if (Array.isArray(value)) return value.forEach((item, i) => refuseCredentials(item, `${path}[${i}]`));
  if (!isObject(value)) return;
  for (const [name, item] of Object.entries(value)) {
    const at = path ? `${path}.${name}` : name;
    if (at === 'upstream.headersFromEnv') {
      if (isObject(item)) for (const [header, variable] of Object.entries(item)) refuseCredentials(variable, `${at}.${header}`);
      continue;
    }
    if (at !== 'token' && CREDENTIAL_NAME.test(name)) {
      fail(`${at} is named like a credential. This file holds no credential: the API's comes from an environment variable named in upstream.headersFromEnv, and Coinbase's from ${CDP_VARIABLES.join(' and ')}`);
    }
    refuseCredentials(item, at);
  }
}

function onlyFields(value: Json, allowed: readonly string[], path: string): void {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) fail(`unknown field "${path ? `${path}.${name}` : name}". The fields here are: ${allowed.join(', ')}`);
  }
}

function text(value: unknown, path: string, { max = 500, required = false } = {}): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || value.trim() === '') return fail(`${path} must be text, and not empty`);
  if (value.length > max) return fail(`${path} is longer than ${max} characters`);
  return value;
}

function whole(value: unknown, path: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return fail(`${path} must be a whole number from ${min} to ${max}`);
  return value;
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
/** A path segment: the characters RFC 3986 allows in one, without percent-escapes. */
const SEGMENT = /^[A-Za-z0-9._~!$&'()+,;=:@-]+$/;

/** Why a route path cannot be used, or undefined. */
function pathProblem(path: string): string | undefined {
  if (!path.startsWith('/')) return 'it must start with /';
  if (path === '/' || path === '/*') return undefined;
  const body = path.endsWith('/*') ? path.slice(0, -2) : path;
  const segments = body.slice(1).split('/');
  for (const segment of segments) {
    if (segment === '') return 'it has an empty segment (// or a trailing /)';
    if (segment === '.' || segment === '..') return 'it has a . or .. segment';
    if (segment.includes('*')) return 'a * may only be a whole last segment, as in /v1/reports/*';
    if (segment.startsWith(':')) return 'it has a pattern such as :id; there are no patterns, only exact paths and a trailing /*';
    if (!SEGMENT.test(segment)) return 'it has a character a path segment cannot hold here (a space, ?, #, %, or a pattern such as :id)';
  }
  return undefined;
}

/** The part before the `/*` of a trailing-segment route, or undefined for an exact one. */
const prefixOf = (path: string): string | undefined => (path.endsWith('/*') ? path.slice(0, -2) : undefined);

function couldMeet(a: SellerRoute, b: SellerRoute): boolean {
  if (a.method !== b.method) return false;
  const [pa, pb] = [prefixOf(a.path), prefixOf(b.path)];
  if (pa === undefined && pb === undefined) return a.path === b.path;
  const under = (path: string, prefix: string) => path.startsWith(`${prefix}/`) && path.length > prefix.length + 1;
  if (pa !== undefined && pb !== undefined) return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
  return pa !== undefined ? under(b.path, pa) : under(a.path, pb!);
}

/** The route a request meets, by method and path exactly as received (without the query), or undefined. */
export function routeFor(config: Pick<SellerConfig, 'routes'>, method: string, path: string): SellerRoute | undefined {
  return config.routes.find((route) => {
    if (route.method !== method) return false;
    const prefix = prefixOf(route.path);
    if (prefix === undefined) return route.path === path;
    return path.startsWith(`${prefix}/`) && path.length > prefix.length + 1;
  });
}

function readRoute(value: unknown, i: number, network: X402Network): SellerRoute {
  const at = `routes[${i}]`;
  if (!isObject(value)) return fail(`${at} must be an object`);
  onlyFields(value, ['method', 'path', 'price', 'free', 'flow', 'description', 'mimeType', 'inputSchema', 'outputSchema'], at);
  const method = value.method;
  if (typeof method !== 'string' || !(METHODS as readonly string[]).includes(method)) return fail(`${at}.method must be one of ${METHODS.join(', ')}, in capitals`);
  const path = value.path;
  if (typeof path !== 'string') return fail(`${at}.path must be text`);
  const problem = pathProblem(path);
  if (problem) return fail(`${at}.path cannot be used: ${problem}. Paths are exact, or end in /* for one whole trailing segment or more`);
  if (value.free !== undefined && value.free !== true) return fail(`${at}.free is true or left out`);
  const free = value.free === true;
  const route: SellerRoute = { method, path, free, flow: 'authorization' };
  if (free) {
    if (value.price !== undefined) return fail(`${at} is free and has a price: give one of "free": true or a price`);
    if (value.flow !== undefined) return fail(`${at}.flow is for priced routes; a free route is passed through`);
  } else {
    if (value.price === undefined) return fail(`${at} has no price: give a price, such as "0.01", or "free": true`);
    if (typeof value.price !== 'string') return fail(`${at}.price must be decimal text, such as "0.01", not a number`);
    let amount: string;
    try {
      amount = unitsFromDecimal(value.price, network.token.decimals);
    } catch (error) {
      return fail(`${at}.price cannot be used: ${(error as Error).message}`);
    }
    if (BigInt(amount) === 0n) return fail(`${at}.price is zero. A route that costs nothing says "free": true`);
    route.price = value.price;
    route.amount = amount;
    if (value.flow !== undefined) {
      if (value.flow !== 'authorization' && value.flow !== 'upfront') return fail(`${at}.flow must be "authorization" (the API before settling, the default) or "upfront" (settle first)`);
      route.flow = value.flow;
    }
  }
  for (const name of ['description', 'mimeType', 'inputSchema', 'outputSchema'] as const) {
    const given = text(value[name], `${at}.${name}`);
    if (given !== undefined) route[name] = given;
  }
  return route;
}

/** Headers the proxy sets or removes itself, which a configured credential must never replace. */
const RESERVED_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection',
  'content-length', 'payment-signature', 'x-payment', 'payment-required', 'payment-response', 'anchor-sale',
]);

/** The name of an environment variable that is set, and is not one that holds a wallet key or Coinbase's credential. Never its value. */
function variableName(value: unknown, at: string, example: string, env: Env): string {
  if (typeof value !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(value)) return fail(`${at} must be the name of an environment variable, in capitals, such as ${example}, and not a value`);
  if ((WALLET_VARIABLES as readonly string[]).includes(value) || (CDP_VARIABLES as readonly string[]).includes(value)) return fail(`${at} names ${value}, which is never sent to ${at.startsWith('upstream') ? 'the API' : 'a webhook'}`);
  if (env[value] === undefined || env[value] === '') return fail(`${at} names the environment variable ${value}, and it is not set. Set it where the proxy starts`);
  return value;
}

function readUpstream(value: unknown, env: Env): SellerConfig['upstream'] {
  if (!isObject(value)) return fail('upstream is required: the API behind the proxy, as { "url": "http://127.0.0.1:8080" }');
  onlyFields(value, ['url', 'headersFromEnv', 'timeoutSeconds', 'maxRequestBytes', 'maxResponseBytes'], 'upstream');
  if (typeof value.url !== 'string') return fail('upstream.url is required: the address of the API behind the proxy');
  let url: URL;
  try {
    url = new URL(value.url);
  } catch {
    return fail('upstream.url is not an address');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail('upstream.url must be http or https');
  if (url.username || url.password) return fail('upstream.url holds a user name or password. Credentials come from the environment: name the variable in upstream.headersFromEnv');
  if (url.search || url.hash || value.url.includes('?') || value.url.includes('#')) return fail('upstream.url must have no query or fragment');
  const headersFromEnv: Record<string, string> = {};
  if (value.headersFromEnv !== undefined) {
    if (!isObject(value.headersFromEnv)) return fail('upstream.headersFromEnv must map header names to environment variable names');
    for (const [header, variable] of Object.entries(value.headersFromEnv)) {
      const at = `upstream.headersFromEnv.${header}`;
      if (!/^[A-Za-z0-9-]+$/.test(header)) return fail(`upstream.headersFromEnv: a header name is letters, digits and hyphens`);
      if (RESERVED_HEADERS.has(header.toLowerCase())) return fail(`upstream.headersFromEnv cannot set ${header}: the proxy sets or removes that header itself`);
      headersFromEnv[header] = variableName(variable, at, 'UPSTREAM_AUTHORIZATION', env);
    }
  }
  const timeoutSeconds = whole(value.timeoutSeconds, 'upstream.timeoutSeconds', DEFAULT_UPSTREAM_LIMITS.timeoutSeconds, 1, 120);
  if (timeoutSeconds + SETTLE_SECONDS + RECEIPT_SECONDS + MARGIN_SECONDS >= BUYER_VALIDITY_SECONDS) {
    return fail(
      `upstream.timeoutSeconds is ${timeoutSeconds}: with ${SETTLE_SECONDS} s to settle, ${RECEIPT_SECONDS} s to read the receipt and ${MARGIN_SECONDS} s to spare, ` +
        `no buyer that signs for ${BUYER_VALIDITY_SECONDS} seconds could pay. Make it ${BUYER_VALIDITY_SECONDS - SETTLE_SECONDS - RECEIPT_SECONDS - MARGIN_SECONDS - 1} or less`,
    );
  }
  return {
    url: url.href.replace(/\/+$/, ''),
    headersFromEnv,
    timeoutSeconds,
    maxRequestBytes: whole(value.maxRequestBytes, 'upstream.maxRequestBytes', DEFAULT_UPSTREAM_LIMITS.maxRequestBytes, 0, 100_000_000),
    maxResponseBytes: whole(value.maxResponseBytes, 'upstream.maxResponseBytes', DEFAULT_UPSTREAM_LIMITS.maxResponseBytes, 1, 100_000_000),
  };
}

function readRate(value: unknown, at: string, fallback: RateRule | false): RateRule | false {
  if (value === undefined) return fallback === false ? false : { ...fallback };
  if (value === false) return false;
  if (!isObject(value)) return fail(`${at} must be { "requests": 60, "seconds": 60 }, or false to turn it off`);
  onlyFields(value, ['requests', 'seconds'], at);
  if (value.requests === undefined) return fail(`${at}.requests is required: how many requests in a burst, and in each "seconds"`);
  if (value.seconds === undefined) return fail(`${at}.seconds is required: over how many seconds "requests" are allowed`);
  return { requests: whole(value.requests, `${at}.requests`, 0, 1, 1_000_000), seconds: whole(value.seconds, `${at}.seconds`, 0, 1, 86_400) };
}

function readLimits(value: unknown): SellerLimits {
  if (value === undefined) value = {};
  if (!isObject(value)) return fail('limits must be an object: perSource, perBuyer, blockedBuyers, forwardedFrom');
  onlyFields(value, ['perSource', 'perBuyer', 'blockedBuyers', 'forwardedFrom'], 'limits');
  const blockedBuyers: string[] = [];
  if (value.blockedBuyers !== undefined) {
    if (!Array.isArray(value.blockedBuyers)) return fail('limits.blockedBuyers must be a list of buyer addresses');
    value.blockedBuyers.forEach((address, i) => {
      const at = `limits.blockedBuyers[${i}]`;
      if (typeof address !== 'string' || !isAddress(address, { strict: false })) fail(`${at} is not an address`);
      if (address !== address.toLowerCase() && !isAddress(address, { strict: true })) fail(`${at} has a wrong checksum: one of its letters is in the wrong case`);
      blockedBuyers.push(address.toLowerCase());
    });
  }
  let forwardedFrom = [...DEFAULT_LIMITS.forwardedFrom];
  if (value.forwardedFrom !== undefined) {
    if (!Array.isArray(value.forwardedFrom)) return fail('limits.forwardedFrom must be a list of addresses, such as ["127.0.0.1", "::1"]');
    value.forwardedFrom.forEach((address, i) => {
      if (typeof address !== 'string' || isIP(address) === 0) fail(`limits.forwardedFrom[${i}] must be an IP address, such as 127.0.0.1: the address your front server connects from`);
    });
    forwardedFrom = value.forwardedFrom as string[];
  }
  return {
    perSource: readRate(value.perSource, 'limits.perSource', DEFAULT_LIMITS.perSource),
    perBuyer: readRate(value.perBuyer, 'limits.perBuyer', DEFAULT_LIMITS.perBuyer),
    blockedBuyers,
    forwardedFrom,
  };
}

const NAMED = '"x402org" (x402.org\'s, test networks only), "payai" or "coinbase"';

/**
 * The facilitator. Left out, or `{}`, it is the network's default; the
 * network decides it, and nothing else ever changes it.
 */
function readFacilitator(value: unknown, env: Env, network: X402Network): SellerConfig['facilitator'] {
  const byDefault = defaultFacilitatorFor(network);
  if (value === undefined) return { use: byDefault, url: FACILITATORS[byDefault] };
  if (!isObject(value)) return fail('facilitator must be an object, such as { "use": "coinbase" }, or left out for the network\'s default');
  onlyFields(value, ['use', 'url'], 'facilitator');
  if (value.use !== undefined && value.url !== undefined) return fail('facilitator: give "use" for one of the three named facilitators, or "url" for another, not both');
  if (value.url !== undefined) {
    if (typeof value.url !== 'string') return fail('facilitator.url must be an address');
    let url: URL;
    try {
      url = new URL(value.url);
    } catch {
      return fail('facilitator.url is not an address');
    }
    if (url.protocol !== 'https:') return fail('facilitator.url must be https');
    if (url.username || url.password || url.search || url.hash) return fail('facilitator.url must have no user name, password, query or fragment');
    return { use: 'other', url: url.href.replace(/\/+$/, '') };
  }
  const use = value.use ?? byDefault;
  if (use === 'x402org') {
    if (network.realFunds) {
      return fail(`facilitator.use is "x402org", and x402.org's facilitator is for test networks only. On ${network.name} use "payai" (its default, or leave "facilitator" out) or "coinbase"`);
    }
    return { use, url: FACILITATORS.x402org };
  }
  if (use === 'payai') return { use, url: FACILITATORS.payai };
  if (use === 'coinbase') {
    const missing = CDP_VARIABLES.filter((name) => env[name] === undefined || env[name] === '');
    if (missing.length > 0) {
      fail(
        `facilitator.use is "coinbase", and ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set. ` +
          'Coinbase\'s facilitator needs a CDP API key, from the environment only: make a Secret API key at https://portal.cdp.coinbase.com/api-keys/secret, ' +
          'then set CDP_API_KEY_ID and CDP_API_KEY_SECRET in the terminal where the proxy starts (https://withanchor.dev/docs/facilitators/)',
      );
    }
    return { use, url: FACILITATORS.coinbase };
  }
  return fail(`facilitator.use must be ${NAMED}, or left out for the network's default (x402org on Base Sepolia, payai where funds are real). Another facilitator is named with "url"`);
}

/** Categories the registry refuses (PLAN-4 rule 10), as a seller might write them. */
const EXCLUDED = ['alcohol', 'medicine', 'medicines', 'pharmacy', 'drugs', 'financial', 'financial products', 'financial-products', 'finance', 'gambling', 'betting', 'casino', 'adult', 'nsfw'];

function readListing(value: unknown): SellerConfig['listing'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) return fail('listing must be an object');
  onlyFields(value, ['name', 'description', 'domain', 'type', 'category', 'tags'], 'listing');
  const listing: NonNullable<SellerConfig['listing']> = {};
  for (const name of ['name', 'description', 'domain', 'category'] as const) {
    const given = text(value[name], `listing.${name}`);
    if (given !== undefined) listing[name] = given;
  }
  if (value.type !== undefined) listing.type = whole(value.type, 'listing.type', 0, 0, 1000);
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.some((tag) => typeof tag !== 'string' || tag.trim() === '')) return fail('listing.tags must be a list of words');
    listing.tags = value.tags as string[];
  }
  const words = [listing.category, ...(listing.tags ?? [])].filter((word): word is string => word !== undefined).map((word) => word.trim().toLowerCase());
  const excluded = words.find((word) => EXCLUDED.includes(word));
  if (excluded !== undefined) return fail('listing: alcohol, medicines, financial products, gambling and adult content are not listed, and a seller of them is not set up');
  return listing;
}

function readRefunds(value: unknown): SellerConfig['refunds'] {
  if (!isObject(value)) return fail('refunds is required: your refund terms, a contact and how many days a buyer has to ask. Anchor shows them in every 402 answer and receipt');
  onlyFields(value, ['terms', 'contact', 'windowDays'], 'refunds');
  const terms = text(value.terms, 'refunds.terms', { required: true })!;
  const contact = text(value.contact, 'refunds.contact', { required: true })!;
  if (!/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(contact)) return fail('refunds.contact must be a mailto: or https: address');
  const windowDays = value.windowDays;
  if (typeof windowDays !== 'number' || !Number.isInteger(windowDays) || windowDays < 0 || windowDays > 365) return fail('refunds.windowDays must be a whole number of days from 0 to 365');
  return { terms, contact, windowDays };
}

function readRedelivery(value: unknown, upstream: SellerConfig['upstream']): SellerConfig['redelivery'] {
  if (value === undefined) return { ...DEFAULT_REDELIVERY, stated: false };
  if (!isObject(value)) {
    return fail(
      `redelivery must be an object, such as { "keepHours": ${DEFAULT_REDELIVERY.keepHours}, "maxTotalBytes": ${DEFAULT_REDELIVERY.maxTotalBytes} }: how long paid answers are kept to send again to a buyer that lost one, ` +
        'and how much disk they may take together. { "keepHours": 0 } keeps none',
    );
  }
  onlyFields(value, ['keepHours', 'maxTotalBytes'], 'redelivery');
  const keepHours = whole(value.keepHours, 'redelivery.keepHours', DEFAULT_REDELIVERY.keepHours, 0, 168);
  const maxTotalBytes = whole(value.maxTotalBytes, 'redelivery.maxTotalBytes', DEFAULT_REDELIVERY.maxTotalBytes, 1, 1_000_000_000_000);
  if (keepHours > 0 && maxTotalBytes < upstream.maxResponseBytes) {
    return fail(
      `redelivery.maxTotalBytes is ${maxTotalBytes}, less than one answer may be (upstream.maxResponseBytes, ${upstream.maxResponseBytes}): no answer could be promised to be kept. ` +
        `Make it ${upstream.maxResponseBytes} or more, or set redelivery.keepHours to 0 to keep none`,
    );
  }
  return { keepHours, maxTotalBytes, stated: true };
}

/**
 * The `mpp` field: sales in OUSD on Tempo, beside x402 (docs/seller.md
 * section 11). The network is one from the list in `@withanchor/mpp`. The
 * address is always written out: an address on one chain is not known to be
 * the seller's on another, so it is never taken from `payTo`. A test
 * network and one with real funds are never in one file.
 */
function readMpp(value: unknown, network: X402Network): SellerConfig['mpp'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) return fail('mpp must be an object, such as { "network": "tempo-moderato", "payTo": "0x..." }: the Tempo network to be paid on over MPP, and the address to be paid at there');
  onlyFields(value, ['network', 'payTo'], 'mpp');
  if (typeof value.network !== 'string') return fail('mpp.network is required: the name of a Tempo network, such as "tempo-moderato"');
  let tempo: MppNetwork;
  try {
    tempo = mppNetworkNamed(value.network);
  } catch (error) {
    return fail(`mpp.network: ${(error as Error).message}`);
  }
  if (tempo.realFunds !== network.realFunds) {
    const said = (name: string, real: boolean) => `${name} ${real ? 'has real funds' : 'is a test network'}`;
    return fail(`${said(network.name, network.realFunds)} and ${said(tempo.name, tempo.realFunds)}. One file takes test payments or real ones, never both: a buyer must not be able to pay for the same route with test money`);
  }
  if (tempo.realFunds && tempo.support !== 'proven') return fail(`${tempo.name} is untested: no real payment through Anchor's signer is recorded on it. A seller takes real funds only on a proven network`);
  if (typeof value.payTo !== 'string') return fail(`mpp.payTo is required: the address payments are sent to on ${tempo.name}. It is never taken from payTo, and it is an address only, never a key`);
  if (!isAddress(value.payTo, { strict: false })) return fail('mpp.payTo is not an address');
  if (value.payTo !== value.payTo.toLowerCase() && !isAddress(value.payTo, { strict: true })) return fail('mpp.payTo has a wrong checksum: one of its letters is in the wrong case. Copy it again from your wallet');
  const payTo = getAddress(value.payTo);
  if (BigInt(payTo) === 0n) return fail('mpp.payTo is the zero address: nothing sent there can be spent');
  return { network: tempo, payTo };
}

/** Check a configuration file's text against `env`. Throws `SellerConfigError`. */
export function parseSellerConfig(source: string, env: Env): SellerConfig {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return fail('the file is not valid JSON');
  }
  if (!isObject(value)) return fail('the file must hold one JSON object');
  refuseCredentials(value, '');
  onlyFields(value, ['version', 'upstream', 'listen', 'network', 'realFunds', 'token', 'payTo', 'mpp', 'facilitator', 'delivery', 'routes', 'refunds', 'listing', 'limits', 'redelivery', 'saleWebhookFromEnv'], '');
  if (value.version !== 1) return fail('version must be 1');

  if (value.network !== undefined && typeof value.network !== 'string') return fail('network must be a name, such as "base-sepolia"');
  let network: X402Network;
  try {
    network = networkNamed((value.network as string | undefined) ?? 'base-sepolia');
  } catch (error) {
    return fail(`network: ${(error as Error).message}`);
  }
  if (value.realFunds !== undefined && value.realFunds !== true) return fail('realFunds is true or left out');
  const realFunds = value.realFunds === true;
  if (network.realFunds) {
    if (!realFunds) return fail(`${network.name} has real funds. A seller on it says so in the file, with "realFunds": true`);
    if (network.support !== 'proven') return fail(`${network.name} is untested: no real payment through Anchor's signer is recorded on it. A seller takes real funds only on a proven network`);
  } else if (realFunds) {
    return fail(`realFunds is true, and ${network.name} has no real funds. Leave it out on a test network`);
  }
  if (value.token !== undefined && value.token !== network.token.label) return fail(`token: ${network.name} takes ${network.token.label}, and only that`);

  if (typeof value.payTo !== 'string') return fail('payTo is required: the address payments are sent to. It is an address only, never a key');
  if (!isAddress(value.payTo, { strict: false })) return fail('payTo is not an address');
  if (value.payTo !== value.payTo.toLowerCase() && !isAddress(value.payTo, { strict: true })) return fail('payTo has a wrong checksum: one of its letters is in the wrong case. Copy it again from your wallet');
  const payTo = getAddress(value.payTo);
  if (BigInt(payTo) === 0n) return fail('payTo is the zero address: nothing sent there can be spent');

  const mpp = readMpp(value.mpp, network);

  const upstream = readUpstream(value.upstream, env);
  const facilitator = readFacilitator(value.facilitator, env, network);

  let listen = { host: '127.0.0.1', port: 4021 };
  if (value.listen !== undefined) {
    if (!isObject(value.listen)) return fail('listen must be { "host": "127.0.0.1", "port": 4021 }');
    onlyFields(value.listen, ['host', 'port'], 'listen');
    listen = { host: text(value.listen.host, 'listen.host', { max: 255 }) ?? '127.0.0.1', port: whole(value.listen.port, 'listen.port', 4021, 0, 65535) };
  }

  let delivery: Delivery = 'included';
  if (value.delivery !== undefined) {
    if (value.delivery === 'finalised') return fail('delivery "finalised" (answer now, collect later) is not built yet: it is left for a later step. Use "included" (the default) or "facilitator"');
    if (value.delivery !== 'included' && value.delivery !== 'facilitator') return fail('delivery must be "included" (the default) or "facilitator"');
    delivery = value.delivery;
  }

  if (!Array.isArray(value.routes) || value.routes.length === 0) return fail('routes is required: at least one route, priced or free. Any path not listed is answered 404');
  const routes = value.routes.map((route, i) => readRoute(route, i, network));
  if (mpp) {
    // One price, in each network's own token: the same decimal text, read with that token's decimals.
    for (const [i, route] of routes.entries()) {
      if (route.free) continue;
      try {
        route.mppAmount = unitsFromDecimal(route.price!, mpp.network.token.decimals);
      } catch (error) {
        return fail(`routes[${i}].price cannot be used for ${mpp.network.token.label} on ${mpp.network.name}: ${(error as Error).message}`);
      }
      if (BigInt(route.mppAmount) === 0n) return fail(`routes[${i}].price is zero in ${mpp.network.token.label} on ${mpp.network.name}`);
    }
  }
  for (let i = 0; i < routes.length; i++) {
    for (let j = i + 1; j < routes.length; j++) {
      if (couldMeet(routes[i]!, routes[j]!)) fail(`routes[${i}] and routes[${j}] could both match the same request (${routes[j]!.method} ${routes[j]!.path}). Give each request one route`);
    }
  }

  const refunds = readRefunds(value.refunds);
  const listing = readListing(value.listing);
  const limits = readLimits(value.limits);
  const redelivery = readRedelivery(value.redelivery, upstream);
  // Whether its value can be used is looked at where the proxy starts: a command that only reads this file has no value for it.
  const saleWebhookFromEnv = value.saleWebhookFromEnv === undefined ? undefined : variableName(value.saleWebhookFromEnv, 'saleWebhookFromEnv', 'SALE_WEBHOOK_URL', env);
  return {
    upstream,
    listen,
    network,
    realFunds,
    token: network.token.label,
    payTo,
    ...(mpp ? { mpp } : {}),
    facilitator,
    delivery,
    routes,
    refunds,
    ...(listing ? { listing } : {}),
    minimumValiditySeconds: upstream.timeoutSeconds + SETTLE_SECONDS + RECEIPT_SECONDS + MARGIN_SECONDS,
    limits,
    redelivery,
    ...(saleWebhookFromEnv === undefined ? {} : { saleWebhookFromEnv }),
  };
}

/** Read and check a configuration file. Throws `SellerConfigError`, naming the file when it cannot be read. */
export function loadSellerConfig(path: string, env: Env): SellerConfig {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch {
    return fail(`${path} could not be read`);
  }
  try {
    return { ...parseSellerConfig(source, env), file: path };
  } catch (error) {
    if (error instanceof SellerConfigError) throw new SellerConfigError(`${path}: ${error.message}`);
    throw error;
  }
}
