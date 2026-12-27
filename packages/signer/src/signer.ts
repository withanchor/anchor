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
 *
 * Before any of that: a signer that is paused signs nothing at all. See
 * pause.ts for who can pause it and who can lift that.
 *
 * It signs two things, each built here from values it has checked: a
 * transfer authorisation (`sign`), and one Tempo transaction that is one
 * transfer (`signTempo`).
 */
import type { KeyObject } from 'node:crypto';
import { decimalFromUnits, type SignedPolicy } from '@withanchor/core';
import { MPP_NETWORKS, realFundsRefusal, type TempoTransfer } from '@withanchor/mpp';
import { AUTHORIZATION_TYPES, NETWORKS, type TypedDataSigner } from '@withanchor/x402';
import { decide, decideTempo, parseRequest, parseTempoRequest } from './decide.ts';
import { JournalError, type Journal } from './journal.ts';
import { fingerprintOf } from './fingerprint.ts';
import { PauseSwitch, type Pause, type ResumeAnswer } from './pause.ts';

type Hex = `0x${string}`;

/** What a signer is made of. `main.ts` takes these from an opened keystore; nothing else should have a wallet to give. */
export interface SignerParts {
  address: Hex;
  /** Signs as the wallet. The key stays behind it. */
  signTypedData: TypedDataSigner['signTypedData'];
  /**
   * Signs, as the wallet, the one Tempo transaction a transfer makes. It is
   * handed the checked values and builds the bytes itself; it is never
   * handed bytes or a hash. Left out: this signer signs no Tempo transaction.
   */
  signTempoTransfer?: (transfer: TempoTransfer) => Promise<Hex>;
  /** The public key rules must be signed by. Fixed for the life of this signer. */
  pinned: KeyObject;
  realFunds: boolean;
  /** Sign on a network that is configured but untested. Only the person starting the signer says so, with ALLOW_UNTESTED_NETWORKS=1. */
  allowUntested?: boolean;
  journal: Journal;
  /** The pause, and where it is kept between runs. Left out: one that lasts as long as this signer. */
  pause?: PauseSwitch;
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
  /** Present while the signer is paused and signs nothing: which pause, and since when. */
  paused?: Pause;
}

export type SignAnswer =
  | { outcome: 'signed'; signature: Hex; address: Hex }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'malformed'; reason: string }
  | { outcome: 'error'; reason: string };

/**
 * Said on the line of each signature given under a rule that may pay any
 * seller. Whoever reads the signer's terminal sees that the address was not
 * held to a list: the rule's amounts, its dates and its approval amount were
 * the limits.
 */
const anyAddress = (rule: SignedPolicy): string => (rule.policy.anySeller === true ? ', a rule that pays any address' : '');

export class Signer {
  private readonly parts: SignerParts;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly ruleKey: string;
  private readonly switch: PauseSwitch;

  constructor(parts: SignerParts) {
    this.parts = parts;
    this.now = parts.now ?? (() => new Date());
    this.log = parts.log ?? (() => {});
    this.ruleKey = fingerprintOf(parts.pinned);
    this.switch = parts.pause ?? new PauseSwitch();
  }

  /**
   * Stop signing. Anyone who can reach the signer may ask: it only ever
   * stops money. Asking again while paused changes nothing.
   */
  pause(): Pause {
    const { pause, kept, already } = this.switch.pause(this.now());
    if (!already) {
      this.log(`PAUSED: nothing is signed until a person resumes it (${pause.id})${kept ? '' : '. The pause could not be written to disk: it holds while this signer runs, and a restart would not know of it'}`);
    }
    return pause;
  }

  /** Start signing again, on a statement signed by the pinned rule key that names the pause in force. Never throws. */
  resume(body: unknown): ResumeAnswer {
    const answer = this.switch.resume(body, this.parts.pinned);
    this.log(answer.resumed ? `resumed: the pause of ${answer.pause.at} is lifted, by a statement signed with the rule key` : `not resumed: ${answer.reason}`);
    return answer;
  }

  info(): SignerInfo {
    return {
      address: this.parts.address,
      networks: [...Object.values(NETWORKS), ...(this.parts.signTempoTransfer ? Object.values(MPP_NETWORKS).filter((network) => realFundsRefusal(network) === undefined) : [])]
        .filter((network) => network.realFunds === this.parts.realFunds && (network.support !== 'untested' || this.parts.allowUntested === true))
        .map((network) => network.id),
      ruleKey: this.ruleKey,
      realFunds: this.parts.realFunds,
      ...(this.switch.current ? { paused: this.switch.current } : {}),
    };
  }

  /** Answer one request. Never throws, and never puts into an answer or a log line anything it was not meant to say. */
  async sign(body: unknown): Promise<SignAnswer> {
    const request = parseRequest(body);
    if ('problem' in request) {
      this.log(`refused: not a signing request (${request.problem})`);
      return { outcome: 'malformed', reason: request.problem };
    }

    // ---- Paused: nothing is decided, counted or signed, whatever the rule allows.
    const paused = this.switch.current;
    if (paused) {
      this.log(`refused: paused since ${paused.at}`);
      return { outcome: 'refused', reason: `the signer is paused, since ${paused.at}: nothing is signed until a person resumes it with: npx @withanchor/cli resume` };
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
    this.log(`signed: ${shown} to ${decision.entry.to} on ${network.name} under ${rule.policy.id} v${rule.policy.version}${anyAddress(rule)}, nonce ${auth.nonce.slice(0, 10)}${decision.entry.approvalId ? `, on a person's approval ${decision.entry.approvalId.slice(0, 60)}` : ''}`);
    return { outcome: 'signed', signature, address: this.parts.address };
  }

  /**
   * Answer one request for a Tempo transaction: the same steps as `sign`, in
   * the same order. Never throws, and never puts into an answer or a log
   * line anything it was not meant to say.
   */
  async signTempo(body: unknown): Promise<SignAnswer> {
    const request = parseTempoRequest(body);
    if ('problem' in request) {
      this.log(`refused: not a request for a Tempo transaction (${request.problem})`);
      return { outcome: 'malformed', reason: request.problem };
    }

    const paused = this.switch.current;
    if (paused) {
      this.log(`refused: paused since ${paused.at}`);
      return { outcome: 'refused', reason: `the signer is paused, since ${paused.at}: nothing is signed until a person resumes it with: npx @withanchor/cli resume` };
    }

    const { transfer: asked, rule } = request;
    const about = `${asked.value}${asked.form === 'self-paid' ? ' and the network fee' : ''} to ${asked.to} under ${rule.policy.id.slice(0, 60)} v${String(rule.policy.version).slice(0, 12)}, Tempo nonce ${asked.nonce}`;
    // Before anything is counted: a signature this signer has no way to make is not counted as given.
    const signTempoTransfer = this.parts.signTempoTransfer;
    if (!signTempoTransfer) {
      this.log(`refused: ${about}: this signer cannot sign a Tempo transaction`);
      return { outcome: 'refused', reason: 'this signer cannot sign a Tempo transaction' };
    }

    // ---- One step: decide and count. Nothing is waited for until the line is on disk.
    const decision = decideTempo(request, {
      address: this.parts.address,
      pinned: this.parts.pinned,
      realFunds: this.parts.realFunds,
      allowUntested: this.parts.allowUntested === true,
      now: this.now(),
      entries: this.parts.journal.entries,
    });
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

    // ---- The key is used here, over a transaction built from the values just decided on and from nothing else.
    const { network } = decision;
    let signature: Hex;
    try {
      signature = await signTempoTransfer(decision.transfer);
      if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error('not a signature');
    } catch {
      this.log(`counted, and then the signature could not be made: ${about}`);
      return { outcome: 'error', reason: 'the signature could not be made' };
    }
    const units = (amount: bigint | string) => `${decimalFromUnits(amount.toString(), network.token.decimals)} ${network.token.label}`;
    // What is counted is what is shown. Where the wallet pays the fee, that is more than the transfer, and the line says of what it is made.
    const fee = decision.transfer.form === 'self-paid' ? `, the wallet pays the fee: ${units(decision.transfer.value)} and a fee of at most ${units(BigInt(decision.entry.value) - decision.transfer.value)}` : '';
    this.log(`signed: ${units(decision.entry.value)} to ${decision.entry.to} on ${network.name} under ${rule.policy.id} v${rule.policy.version}${anyAddress(rule)}, Tempo nonce ${asked.nonce}${decision.entry.approvalId ? `, on a person's approval ${decision.entry.approvalId.slice(0, 60)}` : ''}${fee}`);
    return { outcome: 'signed', signature: signature.toLowerCase() as Hex, address: this.parts.address };
  }
}
