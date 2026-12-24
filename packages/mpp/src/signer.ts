/**
 * What signs a payment's transaction. The key itself never enters this
 * package: an adapter holds one of these, and in a payment server it is a
 * client of the separate signer.
 */
import type { SignedApproval } from '@withanchor/core';
import type { TempoTransfer } from './transaction.ts';

type Hex = `0x${string}`;

export interface TempoSigner {
  /** The wallet it signs as. */
  readonly address: Hex;
  /**
   * Sign the one transaction these values make, as `signingHash` hashes it.
   * The answer is 65 bytes: r, s, then 27 or 28.
   *
   * `along` is what came with the payment and is not part of what is signed:
   * a person's approval, when the rule asked for one.
   *
   * Throws when it does not sign. Whatever it throws, nothing was sent.
   */
  signTempoTransfer(transfer: TempoTransfer, along?: { approval?: SignedApproval }): Promise<Hex>;
}
