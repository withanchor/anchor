/**
 * What a payment server holds in place of a wallet key: an object the x402
 * adapter takes as its signer, which asks the separate signer for each
 * signature.
 *
 * The adapter asks for a signature after the payment's intent is on disk and
 * before anything is sent to the seller. So everything that can go wrong
 * here is a certain "nothing was sent": a refusal, a signer that is not
 * there, one that is slow, an answer that is not a signature. Each makes
 * `signTypedData` throw, and the adapter declines the payment. This gives
 * up well inside the engine's own timeout so that a slow signer is never
 * mistaken for a seller that may have been paid.
 *
 * The signer is on this machine, at 127.0.0.1, and nowhere else.
 *
 * This file is also the package's entry `@withanchor/signer/client`: all of
 * the signer that a payment server loads. Nothing reachable from here can
 * open a sealed file, hold a wallet key or sign.
 */
import type { SignedPolicy } from '@withanchor/core';
import type { TypedDataSigner } from '@withanchor/x402';
import { DEFAULT_SIGNER_PORT, SIGNER_HOST } from './http.ts';
import type { SignerInfo } from './signer.ts';

export { fingerprintOf, spaced } from './fingerprint.ts';
export { DEFAULT_SIGNER_PORT, SIGNER_HOST } from './http.ts';
export type { SignerInfo } from './signer.ts';

type Hex = `0x${string}`;

export const DEFAULT_SIGNER_URL = `http://${SIGNER_HOST}:${DEFAULT_SIGNER_PORT}`;

/** The signer did not answer, or what it answered is not an answer. Nothing was signed that this process can send. */
export class SignerUnreachable extends Error {}

/** The signer answered, and the answer is no. The message carries its reason. */
export class SignerRefused extends Error {}

export interface RemoteSignerOptions {
  /** Where the signer listens. Default `http://127.0.0.1:4025`. Any host but 127.0.0.1 is refused. */
  url?: string;
  /** The network's id, for example `eip155:84532`. */
  network: string;
  /** The signed rule sent with every request. */
  rule: SignedPolicy;
  /** Give up on the signer after this long. Default 5 seconds. */
  timeoutMs?: number;
  /** Give up on the signer when this aborts, as well: for a caller that is closing down. */
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface RemoteSigner extends TypedDataSigner {
  /**
   * The wallet the signer signs as. Known once `info()` has answered; until
   * then reading it throws `SignerUnreachable`, so that nothing is ever
   * recorded or recovered against a wallet that was only assumed.
   */
  readonly address: Hex;
  /** Ask the signer what it is. Also how to find out whether it is there. */
  info(): Promise<SignerInfo>;
}

/** Check a signer URL and return its origin. Throws unless it is plain HTTP to 127.0.0.1. */
export function signerOrigin(url: string): string {
  let target: URL | undefined;
  try {
    target = new URL(url);
  } catch {
    target = undefined;
  }
  if (!target || target.protocol !== 'http:' || target.hostname !== SIGNER_HOST || target.port === '' || (target.pathname !== '/' && target.pathname !== '') || target.username || target.search) {
    throw new Error(`the signer is asked at http://${SIGNER_HOST}:<port> and nowhere else`);
  }
  return target.origin;
}

export function remoteSigner(options: RemoteSignerOptions): RemoteSigner {
  const origin = signerOrigin(options.url ?? DEFAULT_SIGNER_URL);
  const timeoutMs = options.timeoutMs ?? 5000;
  const doFetch = options.fetch ?? fetch;
  let known: Hex | undefined;

  async function call(path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
    let response: Response;
    let body: unknown;
    try {
      const waiting = AbortSignal.timeout(timeoutMs);
      response = await doFetch(origin + path, { ...init, redirect: 'error', signal: options.signal ? AbortSignal.any([waiting, options.signal]) : waiting });
      body = await response.json();
    } catch (error) {
      const name = (error as Error).name;
      const why = name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : name === 'AbortError' ? 'the wait was called off' : 'it could not be reached';
      throw new SignerUnreachable(`the signer at ${origin} does not answer: ${why}. A person starts it in a terminal`);
    }
    if (typeof body !== 'object' || body === null) throw new SignerUnreachable(`the signer at ${origin} does not answer as a signer does`);
    return { status: response.status, body: body as Record<string, unknown> };
  }

  return {
    get address(): Hex {
      if (!known) throw new SignerUnreachable(`the signer at ${origin} has not been reached yet, so the wallet it signs as is not known`);
      return known;
    },

    async info(): Promise<SignerInfo> {
      const { status, body } = await call('/v1/info', { method: 'GET' });
      const { address, networks, ruleKey, realFunds } = body;
      if (
        status !== 200 ||
        typeof address !== 'string' ||
        !/^0x[0-9a-fA-F]{40}$/.test(address) ||
        !Array.isArray(networks) ||
        !networks.every((id) => typeof id === 'string') ||
        typeof ruleKey !== 'string' ||
        typeof realFunds !== 'boolean'
      ) {
        throw new SignerUnreachable(`the signer at ${origin} does not answer as a signer does`);
      }
      known = address as Hex;
      return { address: known, networks: networks as string[], ruleKey, realFunds };
    },

    async signTypedData(args, along): Promise<Hex> {
      // The domain and the types are not sent. The signer builds them from its own list of networks.
      const { message } = args;
      const { status, body } = await call('/v1/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          network: options.network,
          authorization: {
            from: message.from,
            to: message.to,
            value: message.value.toString(),
            validAfter: message.validAfter.toString(),
            validBefore: message.validBefore.toString(),
            nonce: message.nonce,
          },
          rule: options.rule,
          // A person's approval of this one payment, when the rule asks for one. The signer checks it for itself.
          ...(along?.approval === undefined ? {} : { approval: along.approval }),
        }),
      });
      if (status !== 200) {
        const reason = typeof body.refused === 'string' ? body.refused.slice(0, 300) : `HTTP ${status}`;
        throw new SignerRefused(`signer refused: ${reason}`);
      }
      const { signature, address } = body;
      if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]+$/.test(signature) || typeof address !== 'string') {
        throw new SignerUnreachable(`the signer at ${origin} does not answer as a signer does`);
      }
      // A signer that was started again with another keystore signs as another wallet.
      // That signature is of no use for this payment, and must not be sent.
      if (address.toLowerCase() !== message.from.toLowerCase() || (known && address.toLowerCase() !== known.toLowerCase())) {
        throw new SignerRefused('the signer signed as another wallet than this payment is from');
      }
      return signature as Hex;
    },
  };
}
