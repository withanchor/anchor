/**
 * One request paid with the official x402 client, not Anchor's.
 *
 * PLAN-4 task 4.6.8 asks that a seller run by Anchor be paid by a client
 * Anchor did not write. This is that client: `x402Client` and
 * `x402HTTPClient` from `@x402/core`, with the `exact` scheme from
 * `@x402/evm`, used as their own documentation shows. Anchor adds only the
 * guards below and the record of what happened.
 *
 * Guards, because this holds a wallet key and no rule protects it:
 *   - It pays only `exact`, on Base Sepolia, in Base Sepolia's USDC, and no
 *     more than `maxUnits`. Any other offer is refused before anything is
 *     signed: nothing here can pay on a network with real funds.
 *   - One attempt. A payment that was sent and not answered with the content
 *     is reported as sent, never tried again: whether money moved is for the
 *     chain, and the seller's ledger, to say.
 *   - The signed authorisation is never printed or returned: a logged one
 *     lets anyone who reads the log race its nonce (x402 issue #3110). The
 *     payer, nonce and validity are, so the chain can be read for it.
 */
import { createHash } from 'node:crypto';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import type { LocalAccount } from 'viem';

/** The one network this pays on: Base Sepolia, a test network. Not a setting. */
export const NETWORK = 'eip155:84532';
/** Base Sepolia's USDC, the one token this pays in. */
export const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

export interface OfficialPayment {
  /**
   * delivered       the content came back with a 2xx after paying
   * not_paid        nothing was signed: no 402, or no offer within the guards
   * sent            a signed payment was sent and the content did not come
   *                 back; money may have moved. Do not pay again: read the chain.
   */
  result: 'delivered' | 'not_paid' | 'sent';
  url: string;
  /** The method the request was made with, when it is not GET. */
  method?: 'POST';
  /** For a POST: the size of the body that was sent, and its SHA-256. The body itself is not kept here. */
  bodyBytes?: number;
  bodySha256?: string;
  /** Why, when it is not `delivered`. */
  reason?: string;
  /** The status of the last answer, when there was one. */
  status?: number;
  /** The last answer's body, as text, cut at 4 KB. */
  body?: string;
  /** What the client agreed to pay, from the seller's 402. */
  accepted?: { scheme: string; network: string; asset: string; amount: string; payTo: string; maxTimeoutSeconds: number };
  /** The authorisation, without its signature. */
  authorization?: { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };
  /** The seller's PAYMENT-RESPONSE header, decoded by the official client: a claim, until the chain shows it. */
  settlement?: { success: boolean; transaction?: string; network?: string; payer?: string; errorReason?: string };
  /** When the paid request was sent and answered, ISO times from this machine's clock. */
  sentAt?: string;
  answeredAt?: string;
}

export interface PayOptions {
  /** The most to pay, in USDC's smallest unit (10000 is 0.01 USDC). */
  maxUnits: bigint;
  /** Default GET. A POST sends `body`, the same bytes to ask the price and to pay. */
  method?: 'GET' | 'POST';
  /** The body of a POST, as text. */
  body?: string;
  /** The body's content type. Default `application/json`. */
  contentType?: string;
  /** For tests. Default: the global fetch. */
  fetch?: typeof fetch;
  /** How long the paid request may take, in milliseconds. Default 90 s: settle, the seller's own read of the chain, and a margin. */
  timeoutMs?: number;
}

const cut = (text: string) => (text.length > 4096 ? `${text.slice(0, 4096)}...` : text);

async function bodyOf(response: Response): Promise<{ text: string; json?: unknown }> {
  const text = await response.text();
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text };
  }
}

/** Ask for `url`; if it asks to be paid within the guards, pay it once with the official client. */
export async function payOnce(url: string, signer: LocalAccount, options: PayOptions): Promise<OfficialPayment> {
  const request = options.fetch ?? fetch;
  if (options.method !== 'POST' && (options.body !== undefined || options.contentType !== undefined)) throw new TypeError('a body and a content type are for a POST');
  // One request, made twice: unpaid to ask the price, then with the payment. A POST carries the same body both times.
  const post = options.method === 'POST';
  const call: RequestInit = post ? { method: 'POST', redirect: 'manual', ...(options.body === undefined ? {} : { body: options.body, headers: { 'content-type': options.contentType ?? 'application/json' } }) } : {};
  const said = post ? { method: 'POST' as const, ...(options.body === undefined ? {} : { bodyBytes: Buffer.byteLength(options.body), bodySha256: createHash('sha256').update(options.body).digest('hex') }) } : {};
  const first = await request(url, call);
  const firstBody = await bodyOf(first);
  if (first.status !== 402) return { result: 'not_paid', url, ...said, reason: 'the seller did not ask to be paid', status: first.status, body: cut(firstBody.text) };

  const client = new x402HTTPClient(registerExactEvmScheme(new x402Client(), { signer, networks: [NETWORK] }));
  let required: ReturnType<x402HTTPClient['getPaymentRequiredResponse']>;
  try {
    required = client.getPaymentRequiredResponse((name) => first.headers.get(name), firstBody.json);
  } catch (error) {
    return { result: 'not_paid', url, ...said, reason: `the 402 could not be read by the official client: ${(error as Error).message.slice(0, 200)}`, status: 402, body: cut(firstBody.text) };
  }
  const offers = required.accepts ?? [];
  const chosen = offers.find((offer) => offer.scheme === 'exact' && offer.network === NETWORK && offer.asset.toLowerCase() === USDC.toLowerCase() && /^\d+$/.test(offer.amount) && BigInt(offer.amount) <= options.maxUnits);
  if (!chosen) {
    const offered = offers.map((offer) => `${offer.scheme} ${offer.amount} of ${offer.asset} on ${offer.network}`).join('; ') || 'nothing';
    return { result: 'not_paid', url, ...said, reason: `no offer is exact, on Base Sepolia, in its USDC, at most ${options.maxUnits} units. Offered: ${offered}`, status: 402 };
  }
  const accepted = { scheme: chosen.scheme, network: chosen.network, asset: chosen.asset, amount: chosen.amount, payTo: chosen.payTo, maxTimeoutSeconds: chosen.maxTimeoutSeconds };

  // The official client signs, for the one offer chosen: nothing else is put before it.
  const payload = await client.createPaymentPayload({ ...required, accepts: [chosen] });
  const signed = (payload.payload as { authorization?: Record<string, unknown> }).authorization ?? {};
  const authorization = {
    from: String(signed.from),
    to: String(signed.to),
    value: String(signed.value),
    validAfter: String(signed.validAfter),
    validBefore: String(signed.validBefore),
    nonce: String(signed.nonce),
  };
  const headers = client.encodePaymentSignatureHeader(payload);

  const sentAt = new Date().toISOString();
  let paid: Response;
  let paidBody: { text: string; json?: unknown };
  try {
    paid = await request(url, { ...call, headers: { ...(call.headers as Record<string, string> | undefined), ...headers }, signal: AbortSignal.timeout(options.timeoutMs ?? 90_000) });
    paidBody = await bodyOf(paid);
  } catch (error) {
    return { result: 'sent', url, ...said, reason: `the paid request got no answer (${(error as Error).name}): money may have moved. Do not pay again; read the chain for the nonce`, accepted, authorization, sentAt, answeredAt: new Date().toISOString() };
  }
  const answeredAt = new Date().toISOString();
  let settlement: OfficialPayment['settlement'];
  try {
    if (paid.headers.get('payment-response')) {
      const answer = client.getPaymentSettleResponse((name) => paid.headers.get(name));
      settlement = { success: answer.success, transaction: answer.transaction, network: answer.network, payer: answer.payer, ...(answer.errorReason ? { errorReason: answer.errorReason } : {}) };
    }
  } catch {
    // An unreadable PAYMENT-RESPONSE is left out; the chain decides anyway.
  }
  const done = { url, ...said, status: paid.status, body: cut(paidBody.text), accepted, authorization, ...(settlement ? { settlement } : {}), sentAt, answeredAt };
  if (paid.status >= 200 && paid.status < 300) return { result: 'delivered', ...done };
  return { result: 'sent', reason: `a signed payment was sent and the seller answered ${paid.status}: money may have moved. Do not pay again; read the chain for the nonce`, ...done };
}
