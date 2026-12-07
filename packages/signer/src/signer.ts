/**
 * The signer: decide, count, then sign. In that order, and nothing else.
 *
 * It trusts nothing it is sent and nobody who sends it. Whoever can reach it
 * gets exactly what a rule signed by the pinned key allows, counted against
 * totals that are its own.
 *
 * The decision and the count are one step with nothing waited for inside
 * it, so two requests cannot both pass a total. The count is on disk before
 * the key is used. If the count cannot be written, nothing is signed.
 */
import type { KeyObject } from 'node:crypto';
import { decimalFromUnits } from '@withanchor/core';
import { AUTHORIZATION_TYPES, NETWORKS, type TypedDataSigner } from '@withanchor/x402';
import { decide, parseRequest } from './decide.ts';
import { JournalError, type Journal } from './journal.ts';
import { fingerprintOf } from './fingerprint.ts';

type Hex = `0x${string}`;

/** What a signer is made of. `main.ts` takes these from an opened keystore; nothing else should have a wallet to give. */
export interface SignerParts {
  address: Hex;
  /** Signs as the wallet. The key stays behind it. */
  signTypedData: TypedDataSigner['signTypedData'];
  /** The public key rules must be signed by. Fixed for the life of this signer. */
  pinned: KeyObject;
  realFunds: boolean;
  /** Sign on a network that is configured but untested. Only the person starting the signer says so, with ALLOW_UNTESTED_NETWORKS=1. */
  allowUntested?: boolean;
  journal: Journal;
  now?: () => Date;
  /** Where a line about each decision goes. Never a key, never a signature. */
  log?: (line: string) => void;
}

export interface SignerInfo {
  address: Hex;
  /** The ids of the networks this signer signs on. */
  networks: string[];
  /** The fingerprint of the pinned rule key. */
  ruleKey: string;
  realFunds: boolean;
}

export type SignAnswer =
  | { outcome: 'signed'; signature: Hex; address: Hex }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'malformed'; reason: string }
  | { outcome: 'error'; reason: string };

export class Signer {
  private readonly parts: SignerParts;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly ruleKey: string;

  constructor(parts: SignerParts) {
    this.parts = parts;
    this.now = parts.now ?? (() => new Date());
    this.log = parts.log ?? (() => {});
    this.ruleKey = fingerprintOf(parts.pinned);
  }

  info(): SignerInfo {
    return {
      address: this.parts.address,
      networks: Object.values(NETWORKS)
        .filter((network) => network.realFunds === this.parts.realFunds && (network.support !== 'untested' || this.parts.allowUntested === true))
        .map((network) => network.id),
      ruleKey: this.ruleKey,
      realFunds: this.parts.realFunds,
    };
  }

  /** Answer one request. Never throws, and never puts into an answer or a log line anything it was not meant to say. */
  async sign(body: unknown): Promise<SignAnswer> {
    const request = parseRequest(body);
    if ('problem' in request) {
      this.log(`refused: not a signing request (${request.problem})`);
      return { outcome: 'malformed', reason: request.problem };
    }

    // ---- One step: decide and count. Nothing is waited for until the line is on disk.
    const decision = decide(request, {
      address: this.parts.address,
      pinned: this.parts.pinned,
      realFunds: this.parts.realFunds,
      allowUntested: this.parts.allowUntested === true,
      now: this.now(),
      entries: this.parts.journal.entries,
    });
    const { authorization: auth, rule } = request;
    const about = `${auth.value} to ${auth.to} under ${rule.policy.id.slice(0, 60)} v${String(rule.policy.version).slice(0, 12)}, nonce ${auth.nonce.slice(0, 10)}`;
    if (!decision.allowed) {
      this.log(`refused: ${about}: ${decision.reason}`);
      return { outcome: 'refused', reason: decision.reason };
    }
    try {
      this.parts.journal.append(decision.entry, this.now());
    } catch (error) {
      const why = error instanceof JournalError ? error.message : 'the count could not be written';
      this.log(`refused: ${about}: ${why}`);
      return { outcome: 'refused', reason: `nothing is signed without the count: ${why}` };
    }

    // ---- The key is used here and nowhere else, over a message built here.
    const { network, message } = decision;
    let signature: Hex;
    try {
      signature = await this.parts.signTypedData({
        domain: { name: network.token.eip712Name, version: network.token.eip712Version, chainId: network.chainId, verifyingContract: network.token.address },
        types: AUTHORIZATION_TYPES,
        primaryType: 'TransferWithAuthorization',
        message,
      });
    } catch {
      // Never the error itself: what a signing library says when it fails is not ours to vouch for.
      this.log(`counted, and then the signature could not be made: ${about}`);
      return { outcome: 'error', reason: 'the signature could not be made' };
    }
    const shown = `${decimalFromUnits(decision.entry.value, network.token.decimals)} ${network.token.label}`;
    this.log(`signed: ${shown} to ${decision.entry.to} on ${network.name} under ${rule.policy.id} v${rule.policy.version}, nonce ${auth.nonce.slice(0, 10)}${decision.entry.approvalId ? `, on a person's approval ${decision.entry.approvalId.slice(0, 60)}` : ''}`);
    return { outcome: 'signed', signature, address: this.parts.address };
  }
}
