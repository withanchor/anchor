/**
 * What the payment server has in place of a wallet key: a link to the
 * separate signer.
 *
 * The link is two things. `signer` is what the x402 adapter is given as its
 * signer; each signature it is asked for is asked of the separate signer,
 * with the rule that payment was decided under. `ready` is asked before every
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
import type { MppNetwork } from '@withanchor/mpp';
import type { X402Network } from '@withanchor/x402';
import { ruleInForce, type RuleInForce } from './rule.ts';
import { PAYMENTS_PAUSED, SIGNER_NOT_RUNNING, type ForPerson } from './needs-person.ts';
import { fingerprintOf, remoteSigner, remoteTempoSigner, SignerUnreachable, type RemoteSigner, type RemoteTempoSigner, type SignerInfo } from '@withanchor/signer/client';

export interface SignerLinkOptions {
  /** `http://127.0.0.1:<port>`. */
  url: string;
  network: X402Network;
  /** The rule sent to the signer with every request for a signature: the one of the payment that asks. */
  signedPolicy: SignedPolicy | RuleInForce;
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

/**
 * Why a payment cannot be signed for now, when a person can put it right
 * with one command: what to say of it, and what asking again would do.
 */
export interface NotReady {
  reason: string;
  /** What to make of it. What `person` says comes after it. */
  note: string;
  /** What a person is told, and the command they run: the signer is not running, or it is paused. */
  person?: ForPerson;
  askAgainNote: string;
}

export interface SignerLink {
  signer: RemoteSigner;
  /**
   * Whether a payment can be signed for now. A reason means no, and nothing
   * was asked for, recorded or sent. A reason with a note of its own is a
   * signer that does not answer, or one that is paused. Never throws.
   */
  ready(): Promise<string | NotReady | undefined>;
}

/** The reason alone, whichever way `ready` gave it. */
export const reasonOf = (why: string | NotReady): string => (typeof why === 'string' ? why : why.reason);

/** The first characters of a fingerprint: enough to tell two keys apart in a sentence. */
const short = (fingerprint: string) => `${fingerprint.slice(0, 16)}…`;

export function signerLink(options: SignerLinkOptions): SignerLink {
  const rule = ruleInForce(options.signedPolicy);
  const signer = remoteSigner({
    url: options.url,
    network: options.network.id,
    rule: () => rule.signed,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return { signer, ready: readiness(signer, options) };
}

/** The link to the separate signer of a server that pays on Tempo: what the MPP adapter takes as its signer, and the same question before every payment. */
export interface TempoSignerLink {
  signer: RemoteTempoSigner;
  /** As `SignerLink.ready`. A signer that cannot sign a Tempo transfer is one that "does not sign on" the network. */
  ready(): Promise<string | NotReady | undefined>;
}

export function tempoSignerLink(options: Omit<SignerLinkOptions, 'network'> & { network: MppNetwork }): TempoSignerLink {
  const rule = ruleInForce(options.signedPolicy);
  const signer = remoteTempoSigner({
    url: options.url,
    rule: () => rule.signed,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return { signer, ready: readiness(signer, options) };
}

/** Whether the signer asked through `signer` can sign a payment on the network now. The same for both protocols. */
function readiness(
  signer: { info(): Promise<SignerInfo> },
  options: Pick<SignerLinkOptions, 'url' | 'publicKey' | 'onWallet'> & { network: { id: string; name: string; realFunds: boolean } },
): () => Promise<string | NotReady | undefined> {
  const { network } = options;
  const expected = fingerprintOf(options.publicKey);
  let wallet: string | undefined;

  return async function ready(): Promise<string | NotReady | undefined> {
    let info;
    try {
      info = await signer.info();
    } catch (error) {
      // Only the client's own words. Anything else is not ours to pass on.
      return {
        reason: error instanceof SignerUnreachable ? error.message : `the signer at ${options.url} could not be asked`,
        note: 'No payment was made: there is no signer to sign it. Nothing was signed, sent or recorded.',
        person: SIGNER_NOT_RUNNING,
        askAgainNote: 'Safe to ask again: nothing was paid. It will say the same until a person starts the signer.',
      };
    }
    if (info.address !== wallet) {
      wallet = info.address;
      options.onWallet?.(info.address);
    }
    // Paused: a person stopped all spending. Said before anything else about the signer, and in words of its own.
    if (info.paused) {
      const since = info.paused.at ? `, since ${info.paused.at.slice(0, 40).replace(/[^\x20-\x7e]/g, '?')}` : '';
      return {
        reason: `payments are paused${since}: the signer at ${options.url} signs nothing until a person resumes it`,
        note: 'No payment was made: payments are paused. Nothing was signed, sent or recorded.',
        person: PAYMENTS_PAUSED,
        askAgainNote: 'Safe to ask again: nothing was paid. It will say the same until a person lifts the pause.',
      };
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
  };
}
