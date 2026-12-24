/**
 * Transfer adapter: send the token to an address, with nothing bought.
 *
 * A purchase has a seller, and the seller's facilitator puts the transfer on
 * the chain. A plain transfer has no seller. Here the wallet signs the same
 * EIP-3009 authorisation it signs for a purchase, and this adapter hands it
 * to a facilitator itself: one `POST /settle`, as an x402 version 2 `exact`
 * payment whose requirements this adapter writes (the network, the token,
 * the amount, the recipient, the token's signing domain). No resource is
 * named; the specification makes it optional. The facilitator broadcasts the
 * transfer and pays the network fee, so the wallet holds the token and
 * nothing else.
 *
 * "Never twice" rests on exactly what it rests on for a purchase, and the
 * code is the same code (`Eip3009Adapter` in x402.ts): the token contract
 * takes the payment's nonce once, an unused authorisation is dead after its
 * expiry, and recovery asks the chain which of the two happened.
 *
 * What the facilitator is trusted with: nothing about the outcome. It sees
 * the payer, the recipient and the amount, which the chain shows anyway. It
 * can submit the authorisation, hold it until it expires, or drop it. It
 * cannot change the recipient or the amount, and it cannot use it twice.
 *
 *   - There is no call to `/verify` first. It would send the signature to
 *     the facilitator, and after that "invalid" is not proof that nothing
 *     moves. One call, as I3 asks.
 *   - There is one facilitator, the one that was set. If it is down, slow,
 *     wrong or out of credits the transfer is `unknown` and then, after the
 *     expiry, `failed`. It is never sent again and never sent to another:
 *     the first may still submit it.
 *   - A facilitator may say a pending settlement can be polled by sending
 *     the same body again. This adapter does not. Recovery asks the chain.
 *   - A redirect is not followed: the signed authorisation goes to the
 *     address that was set and to no other.
 */
import { getAddress } from 'viem';
import type { SubmitRequest, SubmitResult } from '@withanchor/core';
import { fetchOnNewConnection } from './connection.ts';
import { isAddress, isObject, isUnits, quoted, same } from './text.ts';
import type { X402Network } from './networks.ts';
import { DEFAULT_HTTP_TIMEOUT_MS, Eip3009Adapter, type Eip3009Options } from './x402.ts';

/**
 * The facilitators Anchor names and tests against, and where they are.
 *
 *   x402org   x402.org's facilitator, run by Coinbase for test networks. No
 *             account and no key; "intended for testnet development only"
 *             (docs.x402.org, quickstart for sellers).
 *   payai     PayAI's. No account for its first free credits.
 *   coinbase  Coinbase Developer Platform's. Needs a CDP API key; the
 *             seller proxy reads it from the environment. Not a default.
 */
export const FACILITATOR_URLS = Object.freeze({
  x402org: 'https://x402.org/facilitator',
  payai: 'https://facilitator.payai.network',
  coinbase: 'https://api.cdp.coinbase.com/platform/v2/x402',
} as const);

/** A facilitator by its name. */
export type FacilitatorName = keyof typeof FACILITATOR_URLS;

/**
 * The facilitator used when none is set, which the network decides: x402.org's
 * on a test network (Base Sepolia), PayAI's where funds are real (Base). A
 * failure never decides it, and there is no second one to fall back on, on
 * purpose: a payment handed to one facilitator is never handed to another.
 */
export function defaultFacilitatorFor(network: Pick<X402Network, 'realFunds'>): 'x402org' | 'payai' {
  return network.realFunds ? 'payai' : 'x402org';
}

/**
 * PayAI's address: the default where funds are real. On a test network the
 * default is x402.org's: `FACILITATOR_URLS[defaultFacilitatorFor(network)]`.
 */
export const DEFAULT_FACILITATOR_URL = FACILITATOR_URLS.payai;

/** What a transfer records as what it is for, when the caller gives no label. */
export const TRANSFER_RESOURCE = 'transfer';

const LABEL = /^[\x21-\x7E]{1,100}$/;

/**
 * What a transfer records as what it is for: `transfer`, or `transfer:` and
 * the caller's label (a refund would give its order). The label is 1 to 100
 * printable characters with no spaces. Throws `TypeError` for any other.
 *
 * This text is part of a derived intent id, so its form is permanent: a
 * transfer made before a change would look like a new one after it.
 */
export function transferResource(label?: string): string {
  if (label === undefined) return TRANSFER_RESOURCE;
  if (typeof label !== 'string' || !LABEL.test(label)) throw new TypeError('a transfer label is 1 to 100 printable characters, with no spaces');
  return `${TRANSFER_RESOURCE}:${label}`;
}

/** Whether a payment's resource is a transfer's: `transfer`, or `transfer:<label>`. */
export function isTransferResource(resource: unknown): resource is string {
  if (resource === TRANSFER_RESOURCE) return true;
  return typeof resource === 'string' && resource.startsWith(`${TRANSFER_RESOURCE}:`) && LABEL.test(resource.slice(TRANSFER_RESOURCE.length + 1));
}

/**
 * The address a transfer is to go to, read as a person typed it: `0x` and 40
 * hexadecimal digits. Written all in small letters or all in capitals it
 * carries no checksum and is taken as it is. Written in both it carries one
 * (EIP-55), and an address whose checksum is wrong is refused: that is what
 * a mistyped address looks like. Gives the address back with its checksum.
 *
 * This says nothing about whether a rule allows the address. The rule does.
 */
export function transferRecipient(value: string): { address: `0x${string}` } | { problem: string } {
  if (!isAddress(value)) return { problem: 'a recipient is an address: 0x and 40 hexadecimal digits' };
  const address = getAddress(value.toLowerCase());
  const digits = value.slice(2);
  const carriesChecksum = digits !== digits.toLowerCase() && digits !== digits.toUpperCase();
  if (carriesChecksum && value !== address) return { problem: 'the address is written in capitals and small letters, and they are not the ones its checksum gives. It may be mistyped' };
  return { address };
}

/** Hosts that are this machine. Plain http is taken for these and for no other. */
const THIS_MACHINE = new Set(['localhost', '127.0.0.1', '[::1]']);

function parsed(value: unknown): URL | string {
  if (typeof value !== 'string' || value === '') return 'it is empty';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'it is not a URL';
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && THIS_MACHINE.has(url.hostname))) {
    return 'it must be an https URL. Plain http is taken only for a facilitator on this machine (localhost or 127.0.0.1)';
  }
  if (url.username !== '' || url.password !== '') return 'it must not carry a user name or a password';
  if (url.search !== '' || url.hash !== '') return 'it must not carry a query or a fragment';
  return url;
}

/**
 * Why a facilitator address cannot be used, or undefined if it can. The
 * reason never quotes the value: an address someone pasted may hold a
 * credential.
 */
export function facilitatorUrlProblem(value: unknown): string | undefined {
  const url = parsed(value);
  return typeof url === 'string' ? url : undefined;
}

export interface TransferOptions extends Eip3009Options {
  /**
   * The facilitator the signed authorisation is handed to: the address its
   * `/settle` is under, such as `https://x402.org/facilitator`. Default: the
   * network's (`defaultFacilitatorFor`). One address; nothing falls back to
   * another.
   */
  facilitatorUrl?: string;
  /** How the facilitator is reached. Default: `fetchOnNewConnection`, a new connection for every request. */
  fetch?: typeof fetch;
  /** Give up on the facilitator after this long. Default 30 seconds. Giving up is `unknown`, not failure. */
  httpTimeoutMs?: number;
}

const declined = (reason: string): SubmitResult => ({ outcome: 'declined', reason });

export class TransferAdapter extends Eip3009Adapter {
  readonly name = 'x402-transfer';
  /** The facilitator this adapter hands every transfer to, with no trailing slash. */
  readonly facilitatorUrl: string;
  private readonly fetch: typeof fetch;
  private readonly httpTimeoutMs: number;

  constructor(options: TransferOptions) {
    super(options);
    const url = parsed(options.facilitatorUrl ?? FACILITATOR_URLS[defaultFacilitatorFor(this.network)]);
    if (typeof url === 'string') throw new Error(`the facilitator's address cannot be used: ${url}`);
    this.facilitatorUrl = (url.origin + url.pathname).replace(/\/+$/, '');
    this.fetch = options.fetch ?? fetchOnNewConnection;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  }

  async submit(request: SubmitRequest): Promise<SubmitResult> {
    // ---- Phase 1: nothing is signed yet, so every way out of this phase is a
    // ---- certain "no money moved" and is declined.
    //
    // A purchase handed to this adapter would be paid and never fetched.
    if (!isTransferResource(request.resource)) {
      return declined('this adapter sends transfers only, recorded as "transfer" or "transfer:<label>". Nothing else is paid through it');
    }
    // A transfer is not a request to anyone: there is no method to use and nowhere to send a body.
    if (request.call !== undefined) return declined('a transfer has no method and no body: nothing is called');
    if (!isAddress(request.destination)) return declined('the recipient is not an address');
    if (!isUnits(request.amount) || BigInt(request.amount) <= 0n) return declined("the amount is not a whole number of the token's smallest units, above zero");
    // Never sign as a wallet other than the one the ledger recorded: recovery
    // would then watch a wallet that did not pay.
    const payer = this.payerOf(request.context);
    if (!same(payer, this.signer.address)) {
      return declined(`the ledger records ${payer} as the payer, but this adapter signs as ${this.signer.address}`);
    }
    const to = getAddress(request.destination);
    const value = BigInt(request.amount);
    const short = await this.shortOfFunds(payer, value, (shown) => `the ${shown} to send`);
    if (short !== undefined) return declined(short);

    // ---- Phase 2: sign. Never for longer than the ledger says, or recovery could give up too early.
    const validity = Eip3009Adapter.recordedValidity(request.context) ?? this.maxValiditySeconds;
    const signed = await this.authorise(request, to, value, validity);
    if ('refused' in signed) return declined(signed.refused); // nothing left this machine

    // The requirements a seller would have stated, written here: there is no seller to state them.
    const { eip712Name, eip712Version } = this.network.token;
    const requirements = {
      scheme: 'exact',
      network: this.network.id,
      asset: this.asset,
      amount: value.toString(),
      payTo: to,
      maxTimeoutSeconds: validity,
      extra: { name: eip712Name, version: eip712Version },
    };
    const body = JSON.stringify({
      x402Version: 2,
      paymentPayload: { x402Version: 2, accepted: requirements, payload: signed },
      paymentRequirements: requirements,
    });

    // ---- Phase 3: send, once. From here on, anything short of a transaction
    // ---- hash is "we do not know", and is thrown so the engine records `unknown`.
    const response = await this.fetch(`${this.facilitatorUrl}/settle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(this.httpTimeoutMs),
    });
    let answer: unknown;
    try {
      answer = JSON.parse(await response.text());
    } catch {
      answer = undefined;
    }
    const said = isObject(answer) ? answer : {};
    if (typeof said.transaction === 'string' && said.transaction !== '') {
      // Covers success and `settlement_pending` alike: a transaction was broadcast.
      // The chain confirms it during recovery; the facilitator's word is only `reported`.
      return { outcome: 'accepted', providerRef: quoted(said.transaction) };
    }
    // The facilitator's reason is written down as what we were told, and
    // nothing more. It never decides the outcome: a facilitator can be wrong,
    // lying or out of date, and only the chain says whether the money moved.
    const detail = said.errorMessage && said.errorMessage !== said.errorReason ? ` (${quoted(said.errorMessage)})` : '';
    const reason = said.errorReason ? `; facilitator's reason: ${quoted(said.errorReason)}${detail}` : '';
    const redirect = response.status >= 300 && response.status < 400 ? ', a redirect, which is not followed with a signed payment' : '';
    throw new Error(`facilitator answered HTTP ${response.status}${redirect} without a settlement transaction${reason}`);
  }
}
