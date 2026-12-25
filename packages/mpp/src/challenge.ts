/**
 * The three headers of an MPP charge, read and written here and by nothing
 * else: the seller's challenge (`WWW-Authenticate: Payment ...`), the
 * buyer's credential (`Authorization: Payment ...`) and the seller's
 * receipt (`Payment-Receipt`).
 *
 * Everything a seller sends is untrusted text. Nothing here throws on it,
 * and nothing here decides a payment: a challenge says what the seller asks
 * for, and a receipt says what the seller claims.
 */
import { createHash } from 'node:crypto';
import type { Hex } from 'viem';

/** One `Payment` challenge: the parameters the specification names, as the seller wrote them. */
export interface PaymentChallenge {
  id: string;
  realm: string;
  method: string;
  intent: string;
  /** Base64url JSON, kept as it came: the seller binds the challenge to these exact characters. */
  request: string;
  expires?: string;
  digest?: string;
  description?: string;
  opaque?: string;
  header?: string;
}

const REQUIRED = ['id', 'realm', 'method', 'intent', 'request'] as const;
const OPTIONAL = ['expires', 'digest', 'description', 'opaque', 'header'] as const;
const KNOWN: ReadonlySet<string> = new Set([...REQUIRED, ...OPTIONAL]);
/** A header longer than this is not read. A challenge is a few hundred characters. */
const MAX_HEADER = 32_768;
const MAX_CHALLENGES = 16;
const TOKEN = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;

/**
 * Every `Payment` challenge in a `WWW-Authenticate` value, in order. The
 * value may hold challenges of other schemes too, and several headers
 * joined by commas; those are passed over. A challenge that is missing a
 * required parameter, gives one with nothing in it (an empty `realm`, say),
 * or gives a parameter twice is not a challenge and is left out. Parameters the specification does not name
 * are ignored, as it requires.
 */
export function parseChallenges(header: string): PaymentChallenge[] {
  if (typeof header !== 'string' || header.length > MAX_HEADER) return [];
  const found: PaymentChallenge[] = [];
  // The challenge being read: its parameters, or `broken`, or none while another scheme's is passed over.
  let current: { params: Map<string, string>; broken: boolean } | undefined;
  const finish = () => {
    if (!current || current.broken) return;
    const { params } = current;
    if (REQUIRED.some((name) => !params.has(name) || params.get(name) === '') || !/^[a-z0-9:_-]{1,64}$/.test(params.get('method')!)) return;
    const challenge = {} as Record<string, string>;
    for (const name of [...REQUIRED, ...OPTIONAL]) if (params.has(name)) challenge[name] = params.get(name)!;
    if (found.length < MAX_CHALLENGES) found.push(challenge as unknown as PaymentChallenge);
  };

  let at = 0;
  const skip = (pattern: RegExp) => {
    while (at < header.length && pattern.test(header[at])) at += 1;
  };
  const token = (): string => {
    const start = at;
    skip(TOKEN);
    return header.slice(start, at);
  };
  while (at < header.length) {
    skip(/[\s,]/);
    if (at >= header.length) break;
    const name = token();
    if (name === '') {
      // Not the start of anything this grammar has: this challenge is broken, up to the next comma.
      if (current) current.broken = true;
      while (at < header.length && header[at] !== ',') at += 1;
      continue;
    }
    const afterName = at;
    skip(/[ \t]/);
    if (header[at] !== '=') {
      // A scheme name: a new challenge begins. One of another scheme is passed over, with whatever follows it.
      at = afterName;
      finish();
      current = name.toLowerCase() === 'payment' ? { params: new Map(), broken: false } : undefined;
      continue;
    }
    at += 1; // the equals sign
    skip(/[ \t]/);
    let value: string;
    if (header[at] === '"') {
      at += 1;
      let text = '';
      let closed = false;
      while (at < header.length) {
        const char = header[at];
        if (char === '\\' && at + 1 < header.length) {
          text += header[at + 1];
          at += 2;
        } else if (char === '"') {
          closed = true;
          at += 1;
          break;
        } else {
          text += char;
          at += 1;
        }
      }
      if (!closed) {
        if (current) current.broken = true;
        break;
      }
      value = text;
    } else {
      value = token();
      if (value === '') {
        if (current) current.broken = true;
        while (at < header.length && header[at] !== ',') at += 1;
        continue;
      }
    }
    if (!current) continue;
    const key = name.toLowerCase();
    if (!KNOWN.has(key)) continue;
    if (current.params.has(key)) current.broken = true;
    else current.params.set(key, value);
  }
  finish();
  return found;
}

/** What a Tempo charge asks for: the decoded `request` of a challenge, with the specification's defaults filled in. */
export interface TempoCharge {
  /** The price, in the token's smallest unit. */
  amount: string;
  /** The token contract, lower case. */
  currency: Hex;
  /** Who is to be paid, lower case. */
  recipient: Hex;
  /** Default 42431, Tempo's test network, as the specification says. */
  chainId: number;
  /** Whether the seller pays the fee. Default false. */
  feePayer: boolean;
  /** A memo the seller sets, lower case. Absent: the attribution memo is used. */
  memo?: Hex;
  /** Whether the seller asks for the amount to be split between recipients. */
  splits: boolean;
  /** The ways of sending the seller says it takes, when it says. */
  modes?: string[];
}

const MAX_REQUEST = 8192;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const AMOUNT = /^(0|[1-9]\d{0,38})$/;

/** Decode the `request` of a Tempo charge challenge, or say what is wrong with it in a few words. */
export function readChargeRequest(request: string): TempoCharge | { problem: string } {
  const problem = (what: string) => ({ problem: what });
  if (typeof request !== 'string' || request.length > MAX_REQUEST) return problem('the request is too long');
  if (!/^[A-Za-z0-9_-]+$/.test(request)) return problem('the request is not base64url without padding');
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(request, 'base64url').toString('utf8'));
  } catch {
    return problem('the request is not JSON');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return problem('the request is not a JSON object');
  const { amount, currency, recipient, methodDetails } = decoded as Record<string, unknown>;
  if (typeof amount !== 'string' || !AMOUNT.test(amount)) return problem('amount is not a whole number of smallest units, written as text');
  if (typeof currency !== 'string' || !ADDRESS.test(currency)) return problem('currency is not a token address');
  if (typeof recipient !== 'string' || !ADDRESS.test(recipient)) return problem('recipient is not an address');
  if (methodDetails !== undefined && (typeof methodDetails !== 'object' || methodDetails === null || Array.isArray(methodDetails))) return problem('methodDetails is not an object');
  const { chainId, feePayer, memo, splits, supportedModes } = (methodDetails ?? {}) as Record<string, unknown>;
  if (chainId !== undefined && (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0)) return problem('methodDetails.chainId is not a chain ID');
  if (feePayer !== undefined && typeof feePayer !== 'boolean') return problem('methodDetails.feePayer is not true or false');
  if (memo !== undefined && (typeof memo !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(memo))) return problem('methodDetails.memo is not 32 bytes');
  if (supportedModes !== undefined && (!Array.isArray(supportedModes) || supportedModes.length === 0 || supportedModes.length > 8 || supportedModes.some((mode) => typeof mode !== 'string'))) {
    return problem('methodDetails.supportedModes is not a list of modes');
  }
  return {
    amount,
    currency: currency.toLowerCase() as Hex,
    recipient: recipient.toLowerCase() as Hex,
    chainId: chainId === undefined ? 42431 : (chainId as number),
    feePayer: feePayer === true,
    ...(memo === undefined ? {} : { memo: (memo as string).toLowerCase() as Hex }),
    // Anything at all under `splits` means the seller asks for more than one transfer.
    splits: splits !== undefined && splits !== null && !(Array.isArray(splits) && splits.length === 0),
    ...(supportedModes === undefined ? {} : { modes: (supportedModes as string[]).map((mode) => mode.slice(0, 20)) }),
  };
}

/**
 * The credential for a challenge: base64url JSON with no padding, holding
 * the challenge as it came, the signed transaction, and the wallet that
 * signed it as a `did:pkh`. `header` is echoed only when the challenge had
 * one, as the specification requires.
 */
export function credentialFor(challenge: PaymentChallenge, transaction: Hex, wallet: string, chainId: number): string {
  const echoed: Record<string, string> = {};
  for (const name of [...REQUIRED, ...OPTIONAL]) {
    const value = challenge[name];
    if (value !== undefined) echoed[name] = value;
  }
  return Buffer.from(JSON.stringify({ challenge: echoed, payload: { type: 'transaction', signature: transaction }, source: `did:pkh:eip155:${chainId}:${wallet}` })).toString('base64url');
}

/**
 * What a `Payment-Receipt` header names as the settlement: a transaction
 * hash, lower case, when it holds one. Anything else in it is ignored, and
 * a header that cannot be read gives nothing. This is the seller's claim,
 * and only ever a place to look.
 */
export function readReceipt(header: string | null | undefined): { reference?: Hex } {
  if (typeof header !== 'string' || header.length === 0 || header.length > 4096 || !/^[A-Za-z0-9_-]+={0,2}$/.test(header)) return {};
  try {
    const decoded = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as unknown;
    if (typeof decoded !== 'object' || decoded === null) return {};
    const { reference } = decoded as { reference?: unknown };
    return typeof reference === 'string' && /^0x[0-9a-fA-F]{64}$/.test(reference) ? { reference: reference.toLowerCase() as Hex } : {};
  } catch {
    return {};
  }
}

/** The digest of a request body as a challenge's `digest` parameter writes it (RFC 9530, SHA-256). No body is the empty body. */
export function bodyDigest(body: Uint8Array | undefined): string {
  return `sha-256=:${createHash('sha256')
    .update(body ?? new Uint8Array())
    .digest('base64')}:`;
}
