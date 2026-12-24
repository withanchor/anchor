/**
 * MPP on the wire, for the seller (docs/seller.md section 11): the
 * challenge the proxy hands out, the credential a buyer sends back, and the
 * receipt on a paid answer. Written from the MPP core specification
 * (`draft-httpauth-payment-01`) and the Tempo charge specification
 * (`draft-tempo-charge-00`), at `tempoxyz/mpp-specs` commit `7904052`.
 *
 * Nothing here calls out, reads a file or knows a route. Everything a buyer
 * sent is read as data: lengths are bounded before anything is decoded, and
 * a value that is not in the specification's form is refused with the
 * specification's problem type.
 *
 * The `id` of a challenge is the specification's HMAC-SHA256 over
 *
 *   realm|method|intent|request|expires|digest|opaque
 *
 * with the proxy's own secret (mpp-secret.ts). A credential echoes those
 * terms; `verifyChallenge` works the `id` out again and compares the two,
 * as text, in constant time. `opaque` is where the proxy puts a random
 * value, so that no two challenges share an `id`, even two for the same
 * route in the same second, and the route the challenge was handed out
 * for, which the specification's own terms do not name. The proxy never
 * issues `header`.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** The one method and intent this seller offers. */
export const MPP_METHOD = 'tempo';
export const MPP_INTENT = 'charge';
/** Where the specification's problem types live. */
export const PROBLEM_BASE = 'https://paymentauth.org/problems/';
/** The most a credential may be, in characters of base64url: a signed transfer is under two thousand. */
export const MAX_CREDENTIAL_CHARS = 16_384;

/** The problem types this seller answers with. The last is `mppx`'s, not the specification's (docs/seller.md section 11). */
export type MppProblem = 'payment-required' | 'malformed-credential' | 'invalid-challenge' | 'payment-expired' | 'verification-failed' | 'invalid-payload' | 'payment-outcome-unknown';

const TITLES: Readonly<Record<MppProblem, string>> = {
  'payment-required': 'Payment Required',
  'malformed-credential': 'Malformed Credential',
  'invalid-challenge': 'Invalid Challenge',
  'payment-expired': 'Payment Expired',
  'verification-failed': 'Verification Failed',
  'invalid-payload': 'Invalid Payload',
  'payment-outcome-unknown': 'Payment Outcome Unknown',
};

/** The Problem Details fields (RFC 9457) for a 402 answer. */
export function problemDetails(problem: MppProblem, detail: string): { type: string; title: string; status: 402; detail: string } {
  return { type: `${PROBLEM_BASE}${problem}`, title: TITLES[problem], status: 402, detail };
}

/** A challenge's terms, as they are bound into its `id` and echoed in a credential. */
export interface ChallengeTerms {
  realm: string;
  method: string;
  intent: string;
  /** Base64url of the JCS form of the request object. */
  request: string;
  /** RFC 3339, in UTC. */
  expires: string;
  /** RFC 9530, for a request with a body. */
  digest?: string;
  /** The seller's own value, echoed as it is. Base64url. */
  opaque?: string;
}

export interface Challenge extends ChallengeTerms {
  id: string;
}

const base64url = (data: Buffer | string): string => Buffer.from(data).toString('base64url');
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * JSON in the canonical form of RFC 8785, for the values a charge request
 * holds: objects, arrays, strings, whole numbers and booleans. Keys are
 * sorted by their UTF-16 code units, which is what `sort()` does.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('canonicalJson: only whole numbers are written here');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
  }
  throw new Error('canonicalJson: a value JSON cannot hold');
}

/** What a route asks for over MPP: pull mode only, the buyer paying the network fee, no memo and no splits. */
export interface ChargeRequest {
  amount: string;
  currency: string;
  recipient: string;
  chainId: number;
}

/** The `request` parameter for a charge: the JCS form, in base64url. */
export function encodeChargeRequest(charge: ChargeRequest): string {
  return base64url(canonicalJson({ amount: charge.amount, currency: charge.currency, recipient: charge.recipient, methodDetails: { chainId: charge.chainId, supportedModes: ['pull'] } }));
}

/**
 * A value for a challenge's `opaque`: 16 random bytes under the name
 * `nonce`, with whatever else the proxy binds beside them, as canonical
 * JSON in base64url. A flat object of strings, as the specification asks.
 */
export function challengeNonce(bound: Record<string, string> = {}): string {
  return base64url(canonicalJson({ ...bound, nonce: randomBytes(16).toString('base64url') }));
}

/**
 * The text under `name` in an `opaque` value, or undefined when there is
 * none. Call it only on a challenge whose `id` was verified: until then
 * the value is the buyer's.
 */
export function opaqueValue(opaque: string | undefined, name: string): string | undefined {
  if (opaque === undefined) return undefined;
  try {
    const held: unknown = JSON.parse(Buffer.from(opaque, 'base64url').toString('utf8'));
    if (typeof held !== 'object' || held === null || Array.isArray(held)) return undefined;
    // Only text is an answer, so a name the object does not hold itself gives none either.
    const value = (held as Record<string, unknown>)[name];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The digest of a request body as RFC 9530 writes it: `sha-256=:<base64>:`. */
export function bodyDigest(body: Buffer): string {
  return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}

/** The specification's HMAC-SHA256 binding, as bytes. `header` is never issued here, so it has no slot, as the specification says of an absent one. */
function binding(secret: Buffer, terms: ChallengeTerms): Buffer {
  const input = [terms.realm, terms.method, terms.intent, terms.request, terms.expires ?? '', terms.digest ?? '', terms.opaque ?? ''].join('|');
  return createHmac('sha256', secret).update(input, 'utf8').digest();
}

/** The `id` that binds a challenge to its terms. */
export function challengeId(secret: Buffer, terms: ChallengeTerms): string {
  return base64url(binding(secret, terms));
}

/**
 * Whether `id` is the one this secret gives these terms. The two are
 * compared as text, in constant time, and never as decoded bytes: a reader
 * of base64url that is not strict takes more than one spelling for the same
 * bytes (a changed last character, padding, white space), and each spelling
 * would be another challenge to whatever keeps count of used ones.
 */
export function verifyChallenge(secret: Buffer, challenge: Challenge): boolean {
  if (typeof challenge.id !== 'string') return false;
  const expected = Buffer.from(challengeId(secret, challenge), 'utf8');
  const given = Buffer.from(challenge.id, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A parameter's value as a quoted-string (RFC 9110): only `"` and `\` need an escape, and nothing outside printable ASCII is ever written. */
function quoted(value: string): string {
  if (!/^[\x20-\x7e]*$/.test(value)) throw new Error('a challenge parameter holds a character a header cannot');
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

/** The `WWW-Authenticate` value for one challenge. */
export function challengeHeader(challenge: Challenge): string {
  const params: Array<[string, string]> = [
    ['id', challenge.id],
    ['realm', challenge.realm],
    ['method', challenge.method],
    ['intent', challenge.intent],
    ['request', challenge.request],
    ['expires', challenge.expires],
  ];
  if (challenge.digest !== undefined) params.push(['digest', challenge.digest]);
  if (challenge.opaque !== undefined) params.push(['opaque', challenge.opaque]);
  return `Payment ${params.map(([name, value]) => `${name}=${quoted(value)}`).join(', ')}`;
}

/**
 * The Payment challenges in a `WWW-Authenticate` value, for `sell check` and
 * the tests: every `Payment` challenge with its parameters, in order. Other
 * schemes are skipped. Tolerant of what RFC 9110 allows: tokens or
 * quoted-strings, any spacing, several challenges in one value.
 */
export function parseChallenges(value: string): Array<Record<string, string>> {
  const found: Array<Record<string, string>> = [];
  let current: Record<string, string> | undefined;
  let rest = value;
  const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+/;
  for (let guard = 0; guard < 500 && rest.length > 0; guard++) {
    rest = rest.replace(/^[\s,]+/, '');
    if (rest.length === 0) break;
    const name = TOKEN.exec(rest)?.[0];
    if (name === undefined) break;
    const after = rest.slice(name.length);
    const assigned = /^\s*=\s*/.exec(after);
    if (!assigned || /^\s*=\s*=/.test(after)) {
      // A scheme name: a new challenge starts here.
      current = name.toLowerCase() === 'payment' ? {} : undefined;
      if (current) found.push(current);
      rest = after;
      continue;
    }
    rest = after.slice(assigned[0].length);
    let text: string;
    if (rest.startsWith('"')) {
      let end = 1;
      let out = '';
      while (end < rest.length && rest[end] !== '"') {
        if (rest[end] === '\\' && end + 1 < rest.length) end++;
        out += rest[end];
        end++;
      }
      text = out;
      rest = rest.slice(end + 1);
    } else {
      text = /^[^\s,]*/.exec(rest)![0];
      rest = rest.slice(text.length);
    }
    if (current && !(name.toLowerCase() in current)) current[name.toLowerCase()] = text;
  }
  return found;
}

/** What a credential holds, once it has the specification's shape. Nothing in it is believed yet. */
export interface Credential {
  challenge: Challenge & { header?: string; description?: string };
  payload: Record<string, unknown>;
  source?: string;
}

export type ParsedCredential = { ok: true; credential: Credential } | { ok: false; problem: MppProblem; detail: string };

const refuse = (problem: MppProblem, detail: string): ParsedCredential => ({ ok: false, problem, detail });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const shortText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;

/** Whether an `Authorization` value is the Payment scheme's: what the proxy takes for itself and never passes to the API. */
export function isPaymentAuthorization(value: string | undefined): boolean {
  return typeof value === 'string' && /^payment(\s|$)/i.test(value.trimStart());
}

/** Read the credential from an `Authorization: Payment <base64url>` value. */
export function parseCredential(value: string): ParsedCredential {
  const match = /^\s*payment\s+(\S+)\s*$/i.exec(value);
  if (!match) return refuse('malformed-credential', 'the Authorization header does not hold a Payment credential');
  const encoded = match[1]!;
  if (encoded.length > MAX_CREDENTIAL_CHARS) return refuse('malformed-credential', `the credential is longer than ${MAX_CREDENTIAL_CHARS} characters`);
  if (!BASE64URL.test(encoded)) return refuse('malformed-credential', 'the credential is not base64url without padding');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return refuse('malformed-credential', 'the credential is not JSON');
  }
  if (!isObject(parsed)) return refuse('malformed-credential', 'the credential is not a JSON object');
  const { challenge, payload, source } = parsed;
  if (!isObject(challenge)) return refuse('malformed-credential', 'the credential echoes no challenge');
  if (!isObject(payload)) return refuse('malformed-credential', 'the credential holds no payload');
  for (const name of ['id', 'realm', 'method', 'intent', 'request'] as const) {
    if (!shortText(challenge[name], 4096)) return refuse('malformed-credential', `the echoed challenge has no ${name}`);
  }
  for (const name of ['expires', 'digest', 'header', 'opaque', 'description'] as const) {
    if (challenge[name] !== undefined && !shortText(challenge[name], 4096)) return refuse('malformed-credential', `the echoed challenge's ${name} is not text`);
  }
  if (source !== undefined && !shortText(source, 200)) return refuse('malformed-credential', 'the credential\'s source is not text');
  return { ok: true, credential: { challenge: challenge as unknown as Credential['challenge'], payload, ...(source === undefined ? {} : { source: source as string }) } };
}

/** The `Authorization` value for a credential, for tests and for anyone who builds one by hand. */
export function credentialHeader(credential: { challenge: Record<string, unknown>; payload: Record<string, unknown>; source?: string }): string {
  return `Payment ${base64url(JSON.stringify(credential))}`;
}

/** The `Payment-Receipt` header for a settled Tempo charge: base64url JSON, no padding. */
export function receiptHeader(receipt: { reference: string; timestamp: string }): string {
  return base64url(JSON.stringify({ method: MPP_METHOD, reference: receipt.reference, status: 'success', timestamp: receipt.timestamp }));
}

/** Read a `Payment-Receipt` header, for tests. Undefined when it is not one. */
export function parseReceipt(value: string): { method: string; reference: string; status: string; timestamp: string } | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return isObject(parsed) && typeof parsed.reference === 'string' ? (parsed as never) : undefined;
  } catch {
    return undefined;
  }
}

const hash10 = (keccak: (text: string) => Buffer, text: string, bytes: number) => keccak(text).subarray(0, bytes);

/**
 * What a transfer's memo is to a challenge (the charge specification,
 * "Attribution Memo"): `none` when it is not in MPP's attribution format,
 * `this` when it is the one for this challenge's realm and id, `other` when
 * it is in the format and names another realm or challenge. `keccak` is
 * Keccak-256 over a string's UTF-8 bytes.
 */
export function memoFor(memo: Buffer, challenge: { realm: string; id: string }, keccak: (text: string) => Buffer): 'none' | 'this' | 'other' {
  if (memo.length !== 32) return 'none';
  // keccak256("mpp")[0..4], then version 1.
  if (!memo.subarray(0, 4).equals(hash10(keccak, 'mpp', 4)) || memo[4] !== 0x01) return 'none';
  const realm = memo.subarray(5, 15).equals(hash10(keccak, challenge.realm, 10));
  const id = memo.subarray(25, 32).equals(hash10(keccak, challenge.id, 7));
  return realm && id ? 'this' : 'other';
}
