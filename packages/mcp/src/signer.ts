/**
 * What the payment server has in place of a wallet key: a link to the
 * separate signer.
 *
 * The link is two things. `signer` is what the x402 adapter is given as its
 * signer; each signature it is asked for is asked of the separate signer,
 * with the rule this server was started with. `ready` is asked before every
 * payment, before a price is asked for and before anything is recorded: it
 * finds out whether a signer is there and whether it is the one this
 * server's rule is for. A payment that is authorised and then finds no
 * signer ends `failed`, which is correct and costs nothing; `ready` is what
 * makes that the rare case and not the usual one.
 *
 * Nothing here is a control. The signer checks every request itself, against
 * a key and a count this process cannot reach. What is checked here is
 * checked so that the caller gets a plain reason early.
 */
import type { KeyObject } from 'node:crypto';
import type { SignedPolicy } from '@withanchor/core';
import type { X402Network } from '@withanchor/x402';
import { fingerprintOf, remoteSigner, SignerUnreachable, type RemoteSigner } from '@withanchor/signer/client';

export interface SignerLinkOptions {
  /** `http://127.0.0.1:<port>`. */
  url: string;
  network: X402Network;
  /** The rule sent to the signer with every request for a signature. */
  signedPolicy: SignedPolicy;
  /** The developer's PUBLIC key, as this server was given it. */
  publicKey: KeyObject;
  /** Give up on the signer after this long. Default 5 seconds. */
  timeoutMs?: number;
  /** Give up on the signer when this aborts, as well. */
  signal?: AbortSignal;
  fetch?: typeof fetch;
  /** Told the wallet the signer signs as, the first time it is known and whenever it changes. */
  onWallet?: (address: `0x${string}`) => void;
}

export interface SignerLink {
  signer: RemoteSigner;
  /** Whether a payment can be signed for now. A reason means no, and nothing was asked for, recorded or sent. Never throws. */
  ready(): Promise<string | undefined>;
}

/** The first characters of a fingerprint: enough to tell two keys apart in a sentence. */
const short = (fingerprint: string) => `${fingerprint.slice(0, 16)}…`;

export function signerLink(options: SignerLinkOptions): SignerLink {
  const { network } = options;
  const signer = remoteSigner({
    url: options.url,
    network: network.id,
    rule: options.signedPolicy,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const expected = fingerprintOf(options.publicKey);
  let wallet: string | undefined;

  async function ready(): Promise<string | undefined> {
    let info;
    try {
      info = await signer.info();
    } catch (error) {
      // Only the client's own words. Anything else is not ours to pass on.
      return error instanceof SignerUnreachable ? error.message : `the signer at ${options.url} could not be asked`;
    }
    if (info.address !== wallet) {
      wallet = info.address;
      options.onWallet?.(info.address);
    }
    if (info.ruleKey !== expected) {
      return (
        `the signer at ${options.url} obeys rules signed by another key (${short(info.ruleKey)}) than the one in POLICY_PUBLIC_KEY_FILE (${short(expected)}). ` +
        'It would refuse this rule. The signer shows its key when a person starts it; `policy create` shows the key it signs with'
      );
    }
    if (info.realFunds !== network.realFunds) {
      return info.realFunds
        ? `the signer at ${options.url} holds a wallet for real funds, and ${network.name} is a test network. It signs nothing here`
        : `the signer at ${options.url} holds a test wallet, and on ${network.name} funds are real. It signs nothing here`;
    }
    if (!info.networks.includes(network.id)) return `the signer at ${options.url} does not sign on ${network.name}`;
    return undefined;
  }

  return { signer, ready };
}
