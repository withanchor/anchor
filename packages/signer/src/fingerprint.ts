/**
 * The fingerprint of a public key: what a person compares, and what a
 * payment server compares with what the signer says it obeys.
 *
 * In a file of its own because the signer's client needs it, and the client
 * is all of this package that a payment server loads. Nothing here can open,
 * make or use a private key.
 */
import { createHash, type KeyObject } from 'node:crypto';

/** SHA-256 of the public key in its standard encoding, in hex. */
export function fingerprintOf(publicKey: KeyObject): string {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

/** A fingerprint in groups of four, for reading aloud or comparing by eye. */
export const spaced = (fingerprint: string): string => fingerprint.match(/.{1,4}/g)!.join(' ');
