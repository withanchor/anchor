/**
 * What a priced route asks for over MPP, and the proxy's own checks on a
 * credential (docs/seller.md section 11, checks 1 to 7).
 *
 * The checks are a function of four things: the credential, the route's
 * terms as they stand now, the proxy's secret and the time. They keep no
 * state, write nothing and ask nobody, so a credential they refuse costs
 * the seller no call to a chain and no ledger line. Whether the payer is
 * blocked, whether the transaction was offered before and whether the buyer
 * is within its limit are the proxy's to say (check 8), where the ledger is.
 *
 *   1  the credential is base64url JSON with a challenge and a payload
 *   2  the challenge is this proxy's: its method and intent, the random
 *      value every one of its challenges carries, nothing it never hands
 *      out, and an `id` that is, to the letter, the HMAC of its terms
 *   3  it has not expired
 *   4  its terms are, byte for byte, what this route asks now, for this
 *      request body, and it was handed out for this route and this method
 *   5  the payload is a signed transaction
 *   6  the transaction is the one transfer: one call, to the token, of
 *      exactly the price, to the seller's address, with MPP's memo naming
 *      this challenge, paying its own fee, good now and for long enough,
 *      and handing out nothing else
 *   7  the signature is a plain one in its one form: `s` in the lower
 *      half, the last byte 27 or 28; whoever it recovers is the payer, and
 *      a `source` in the credential must name the same
 *
 * The proxy never believes a term because a credential echoes it. The HMAC
 * shows the challenge was handed out here; check 4 then compares it with
 * the route itself. So a secret that leaked buys nothing: the amount, the
 * token and the recipient are still the route's own.
 *
 * Decoding the transaction and recovering its signer is `readSignedTransfer`
 * in `@withanchor/mpp`, which refuses anything that is not one transfer of
 * the network's token.
 */
import { NotATempoTransfer, readSignedTransfer, type MppNetwork } from '@withanchor/mpp';
import { keccak256, stringToHex } from 'viem';
import { challengeId, challengeNonce, encodeChargeRequest, memoFor, MPP_INTENT, MPP_METHOD, opaqueValue, parseCredential, verifyChallenge, type Challenge, type MppProblem } from './mpp-wire.ts';

type Hex = `0x${string}`;

/** How long a challenge can be paid, in seconds. */
export const CHALLENGE_SECONDS = 300;
/** The most the proxy waits for the endpoint to take the transaction, in seconds. */
export const MPP_SEND_SECONDS = 5;
/** The most it waits for the receipt after that. A Tempo block takes about half a second. */
export const MPP_RECEIPT_SECONDS = 5;
/** To spare. */
export const MPP_MARGIN_SECONDS = 2;
/** What a transaction must have left when it is sent: the three above. */
export const MPP_SETTLE_VALIDITY_SECONDS = MPP_SEND_SECONDS + MPP_RECEIPT_SECONDS + MPP_MARGIN_SECONDS;
/** The least an API is given on an API-first route. A transaction that leaves less on arrival is refused. */
export const MPP_API_FLOOR_SECONDS = 3;

/** What a priced route asks over MPP, for one request. */
export interface MppTerms {
  network: MppNetwork;
  /** The address paid at on that network. */
  payTo: string;
  /** The price, in the token's smallest unit. */
  amount: string;
  /** Who is asking: the request's host. */
  realm: string;
  /** The route asked for, as the configuration names it: its method, a space, its path. */
  route: string;
  /** The request body's digest (RFC 9530), when the request has a body. */
  digest?: string;
}

const HOST = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

/**
 * The realm for a request: its `Host`, in lower case, when that is a host
 * and nothing else; otherwise the fallback. A buyer chooses its `Host`
 * header, and the realm goes into a header the proxy writes.
 */
export function realmOf(host: string | undefined, fallback: string): string {
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) return fallback;
  const lower = host.toLowerCase();
  return HOST.test(lower) ? lower : fallback;
}

/** The `request` a route's terms give, as the challenge carries it. */
export const requestOf = (terms: MppTerms): string =>
  encodeChargeRequest({ amount: terms.amount, currency: terms.network.token.address.toLowerCase(), recipient: terms.payTo, chainId: terms.network.chainId });

/**
 * A fresh challenge for these terms, good for `CHALLENGE_SECONDS` from
 * `now` (in seconds). No two are the same: each carries a random value in
 * `opaque`, bound into its `id`, so one challenge is one payment even when
 * two buyers ask for the same route in the same second. The route is in
 * `opaque` beside it, so a challenge is good on the route it was handed
 * out for and on no other, whatever the two cost.
 */
export function challengeFor(secret: Buffer, terms: MppTerms, now: number): Challenge {
  const bound = {
    realm: terms.realm,
    method: MPP_METHOD,
    intent: MPP_INTENT,
    request: requestOf(terms),
    expires: new Date((now + CHALLENGE_SECONDS) * 1000).toISOString(),
    ...(terms.digest === undefined ? {} : { digest: terms.digest }),
    opaque: challengeNonce({ route: terms.route }),
  };
  return { id: challengeId(secret, bound), ...bound };
}

/** The sales ledger's key for an MPP sale: one signed transaction, on one network. In lower case. */
export function mppSaleKey(network: string, token: string, payer: string, signedHash: string, transaction: string): string {
  return [network, token.toLowerCase(), payer.toLowerCase(), signedHash.toLowerCase(), transaction.toLowerCase()].join('|');
}

/** The parts of an MPP sale's key, or undefined for a key that is not one. */
export function mppSaleKeyParts(key: string): { network: string; token: Hex; payer: Hex; signedHash: Hex; transaction: Hex } | undefined {
  const parts = key.split('|');
  if (parts.length !== 5) return undefined;
  const [network, token, payer, signedHash, transaction] = parts as [string, string, string, string, string];
  if (!/^0x[0-9a-f]{40}$/.test(token) || !/^0x[0-9a-f]{40}$/.test(payer) || !/^0x[0-9a-f]{64}$/.test(signedHash) || !/^0x[0-9a-f]{64}$/.test(transaction)) return undefined;
  return { network, token: token as Hex, payer: payer as Hex, signedHash: signedHash as Hex, transaction: transaction as Hex };
}

export type CredentialCheck =
  | {
      ok: true;
      /** The challenge the credential answers: this proxy's own, unexpired, for this route's terms. */
      challenge: Challenge;
      /** Who signed the transaction. In lower case. */
      payer: Hex;
      /** The signed transaction, exactly as the buyer sent it: what is sent to the chain. */
      raw: Hex;
      /** What the payer signed: the hash Tempo's own replay protection goes by. */
      signedHash: Hex;
      /** The transaction's hash on the chain. */
      transaction: Hex;
      /** The transaction cannot be included at or after this, in seconds. */
      validBefore: number;
      /** The call the transaction makes, for asking the endpoint whether it would succeed. */
      call: { to: Hex; data: Hex };
      /** The sales ledger's key for it. */
      key: string;
    }
  | { ok: false; problem: MppProblem; detail: string };

const no = (problem: MppProblem, detail: string): CredentialCheck => ({ ok: false, problem, detail });
const EXPIRES = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** Half the order of secp256k1: a signature's `s` is canonical when it is no more than this. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const keccak = (text: string) => Buffer.from(keccak256(stringToHex(text)).slice(2), 'hex');
const word = (value: bigint) => value.toString(16).padStart(64, '0');

/**
 * Checks 1 to 7 on the value of an `Authorization: Payment` header.
 * `needSeconds` is how long the transaction must still be good for when it
 * arrives: the time to send it and read its receipt, and on an API-first
 * route the least the API is given.
 */
export async function checkCredential(authorization: string, terms: MppTerms, secret: Buffer, now: number, needSeconds: number): Promise<CredentialCheck> {
  // 1. The shape.
  const parsed = parseCredential(authorization);
  if (!parsed.ok) return no(parsed.problem, parsed.detail);
  const { challenge, payload, source } = parsed.credential;

  // 2. This proxy's own challenge.
  if (challenge.method !== MPP_METHOD || challenge.intent !== MPP_INTENT) return no('invalid-challenge', 'this seller takes a tempo charge and nothing else over MPP');
  if (challenge.header !== undefined) return no('invalid-challenge', 'the challenge echoes a value this seller never hands out');
  if (challenge.opaque === undefined) return no('invalid-challenge', 'the challenge does not echo the opaque value this seller hands out with every one');
  if (!verifyChallenge(secret, challenge)) return no('invalid-challenge', 'the challenge is not one this seller handed out, or was changed since');
  if (challenge.realm !== terms.realm) return no('invalid-challenge', 'the challenge was handed out under another host than this request\'s');

  // 3. Not expired. The proxy never hands one out without a time.
  if (challenge.expires === undefined || !EXPIRES.test(challenge.expires) || Number.isNaN(Date.parse(challenge.expires))) return no('invalid-challenge', 'the challenge has no time at which it expires');
  const expires = Math.floor(Date.parse(challenge.expires) / 1000);
  if (now >= expires) return no('payment-expired', 'the challenge has expired. Nothing was charged; ask again for a fresh one');

  // 4. The route's terms, as they stand now.
  if (challenge.request !== requestOf(terms)) return no('invalid-challenge', 'the challenge was not handed out for the terms this route asks now');
  // The id was verified above, so what `opaque` names is what this proxy wrote there.
  if (opaqueValue(challenge.opaque, 'route') !== terms.route) return no('invalid-challenge', 'the challenge was handed out for another route, or for another method, than this request\'s');
  if (challenge.digest !== terms.digest) return no('invalid-challenge', 'the challenge was handed out for another request body');

  // 5. The payload.
  if (payload.type !== 'transaction') return no('invalid-payload', 'this seller takes a payload of type "transaction" only: one signed Tempo transaction that it sends itself');
  if (typeof payload.signature !== 'string') return no('invalid-payload', 'the payload holds no signed transaction');

  // 6. The one transfer.
  let transfer: Awaited<ReturnType<typeof readSignedTransfer>>;
  try {
    transfer = await readSignedTransfer(terms.network, payload.signature);
  } catch (error) {
    if (error instanceof NotATempoTransfer) return no('verification-failed', error.message);
    throw error;
  }
  if (transfer.form !== 'self-paid') return no('verification-failed', 'the transaction waits for a fee payer, and this seller pays no fee: the buyer pays its own');
  if (transfer.feeToken === undefined) return no('verification-failed', 'the transaction names no fee token, so it does not say how its fee is paid');
  if (transfer.to !== terms.payTo.toLowerCase()) return no('verification-failed', 'the transfer is not to this seller\'s address: the wrong recipient');
  if (transfer.value !== BigInt(terms.amount)) return no('verification-failed', `the transfer's amount is not the price, ${terms.amount}: it must be exactly that`);
  // The transaction must name the challenge it answers. One that names none could be offered under any
  // challenge of any proxy paid at this address, and each would take it for a sale of its own.
  const names = transfer.memo === undefined ? 'none' : memoFor(Buffer.from(transfer.memo.slice(2), 'hex'), challenge, keccak);
  if (names === 'other') return no('verification-failed', 'the transfer\'s memo is MPP\'s attribution memo for another challenge or another seller');
  if (names !== 'this') return no('verification-failed', 'the transfer does not name this challenge: it must be a transferWithMemo that carries MPP\'s attribution memo for it. Nothing was charged');
  if (transfer.validAfter !== undefined && transfer.validAfter > now) return no('verification-failed', 'the transaction is not valid yet');
  if (transfer.validBefore > expires) return no('verification-failed', 'the transaction is good until later than the challenge it answers');
  const left = transfer.validBefore - now;
  if (left < needSeconds) return no('verification-failed', `the transaction is good for ${Math.max(0, left)} more seconds, and this seller needs ${needSeconds} seconds to deliver and be paid. Nothing was charged; sign one that lasts longer`);

  // 7. The signature. `readSignedTransfer` took only a plain 65-byte one and recovered its signer.
  // It is the transaction's last field, so the transaction's last 65 bytes.
  const raw = payload.signature as Hex;
  if (BigInt(`0x${raw.slice(-66, -2)}`) > HALF_N) return no('verification-failed', 'the signature is not in canonical form');
  // The recovery value is written 27 or 28. Written 0 or 1 it recovers the same signer from other bytes, and
  // the chain may know the transaction under the hash of the usual form: a sale kept under the hash of
  // these bytes would then never find its receipt.
  const last = raw.slice(-2).toLowerCase();
  if (last !== '1b' && last !== '1c') return no('verification-failed', 'the signature\'s last byte is not 27 or 28: this seller takes a transaction in that one form only');
  const payer = transfer.from;
  if (source !== undefined) {
    const named = /^did:pkh:eip155:(\d{1,20}):(0x[0-9a-fA-F]{40})$/.exec(source);
    if (!named || named[1] !== String(terms.network.chainId) || named[2]!.toLowerCase() !== payer) return no('verification-failed', 'the credential\'s source is not the address that signed the transaction, on this chain');
  }

  const token = terms.network.token.address.toLowerCase() as Hex;
  const args = `${'0'.repeat(24)}${transfer.to.slice(2)}${word(transfer.value)}`;
  const data = (transfer.memo === undefined ? `0xa9059cbb${args}` : `0x95777d59${args}${transfer.memo.slice(2)}`) as Hex;
  return {
    ok: true,
    challenge: { id: challenge.id, realm: challenge.realm, method: challenge.method, intent: challenge.intent, request: challenge.request, expires: challenge.expires, ...(challenge.digest === undefined ? {} : { digest: challenge.digest }), opaque: challenge.opaque },
    payer,
    raw,
    signedHash: transfer.signingHash,
    transaction: transfer.hash,
    validBefore: transfer.validBefore,
    call: { to: token, data },
    key: mppSaleKey(terms.network.id, token, payer, transfer.signingHash, transfer.hash),
  };
}
