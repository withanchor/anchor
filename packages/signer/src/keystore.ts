/**
 * The two secrets a person keeps, each in a sealed file of its own.
 *
 *   the wallet keystore   the wallet key, and with it, under the same seal,
 *                         the PUBLIC key that rules must be signed by, the
 *                         key that authenticates the signer's count, and
 *                         whether the wallet is for real funds. Opened by
 *                         the signer when it starts.
 *   the sealed rule key   the developer's Ed25519 key that signs rules.
 *                         Opened to sign a rule, and by nothing else.
 *
 * The public key is sealed with the wallet key on purpose. A signer that
 * read it from a file each time it started would be pinned to whatever was
 * in that file at that moment, and an agent can write a file and end a
 * process. Sealed, the pin is what the person put there when the keystore
 * was made, and changing it takes the passphrase.
 *
 * The wallet key never leaves this file's closures. An opened keystore
 * offers two functions that sign, and no way to read the key. Each signs
 * something it builds itself from values it is given: a transfer
 * authorisation as typed data, and one Tempo transaction that is one
 * transfer. Neither signs a hash or bytes it is handed.
 */
import { createPrivateKey, createPublicKey, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signingHash, type TempoSigner } from '@withanchor/mpp';
import type { TypedDataSigner } from '@withanchor/x402';
import { fingerprintOf } from './fingerprint.ts';
import { seal, SealError, unseal, type Sealed } from './seal.ts';

type Hex = `0x${string}`;

function ed25519Public(key: KeyObject): KeyObject {
  const publicKey = key.type === 'private' ? createPublicKey(key) : key;
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new SealError('the rule key must be an Ed25519 key');
  return publicKey;
}

export interface NewKeystore {
  /** The wallet key to seal. Left out, a new one is made here and exists nowhere else. */
  walletKey?: Hex;
  /** The key rules must be signed by. Only its public half is kept. */
  rulePublicKey: KeyObject;
  /** True for a wallet that holds real funds. Such a keystore signs on networks with real funds only, and a test one never does. */
  realFunds?: boolean;
}

export interface MadeKeystore {
  sealed: Sealed;
  id: string;
  address: Hex;
  /** Of the pinned rule key. */
  fingerprint: string;
  /** Authenticates the count that is started with this keystore. Not the wallet key. */
  journalKey: Buffer;
}

/** Make a wallet keystore and seal it. The wallet key is in the sealed file and in nothing this returns. */
export function createKeystore(options: NewKeystore, passphrase: string): MadeKeystore {
  const pinned = ed25519Public(options.rulePublicKey);
  if (options.walletKey !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(options.walletKey)) {
    throw new SealError('the wallet key must be a 32-byte hex key');
  }
  const walletKey = options.walletKey ?? generatePrivateKey();
  const address = privateKeyToAccount(walletKey).address;
  const realFunds = options.realFunds ?? false;
  const id = randomUUID();
  const fingerprint = fingerprintOf(pinned);
  const journalKey = randomBytes(32);
  const inside = {
    id,
    walletKey,
    rulePublicKey: pinned.export({ type: 'spki', format: 'pem' }) as string,
    journalKey: journalKey.toString('base64'),
    realFunds,
  };
  const sealed = seal(Buffer.from(JSON.stringify(inside)), passphrase, { kind: 'wallet', address, realFunds, ruleKey: fingerprint, created: new Date().toISOString() });
  return { sealed, id, address, fingerprint, journalKey };
}

/** A keystore that has been opened. It can sign as the wallet; it cannot say what the wallet key is. */
export interface OpenKeystore {
  id: string;
  address: Hex;
  /** The public key rules must be signed by, as it was sealed. */
  pinned: KeyObject;
  fingerprint: string;
  /** Authenticates the lines of the signer's count. */
  journalKey: Buffer;
  realFunds: boolean;
  signTypedData: TypedDataSigner['signTypedData'];
  /**
   * Sign the one Tempo transaction these values make. The bytes are built
   * here, by `@withanchor/mpp`, which can build one transfer of a listed
   * token and nothing else; what it refuses to build is not signed.
   */
  signTempoTransfer: (transfer: Parameters<TempoSigner['signTempoTransfer']>[0]) => Promise<Hex>;
}

/** Open a wallet keystore. Throws `SealError` on a wrong passphrase, a changed file, or a sealed file of another kind. */
export function openKeystore(sealed: unknown, passphrase: string): OpenKeystore {
  const { secret, about } = unseal(sealed, passphrase);
  if (about.kind !== 'wallet') throw new SealError('this sealed file is not a wallet keystore');
  let inside: { id: string; walletKey: Hex; rulePublicKey: string; journalKey: string; realFunds: boolean };
  let pinned: KeyObject;
  let account: ReturnType<typeof privateKeyToAccount>;
  try {
    inside = JSON.parse(secret.toString('utf8'));
    pinned = ed25519Public(createPublicKey(inside.rulePublicKey));
    account = privateKeyToAccount(inside.walletKey);
  } catch {
    // Never the underlying error: it could quote what it failed to read.
    throw new SealError('the wallet keystore does not hold what a keystore holds');
  }
  const journalKey = Buffer.from(inside.journalKey, 'base64');
  if (typeof inside.id !== 'string' || typeof inside.realFunds !== 'boolean' || journalKey.length !== 32) {
    throw new SealError('the wallet keystore does not hold what a keystore holds');
  }
  return {
    id: inside.id,
    address: account.address,
    pinned,
    fingerprint: fingerprintOf(pinned),
    journalKey,
    realFunds: inside.realFunds,
    signTypedData: (args) => account.signTypedData(args),
    signTempoTransfer: async (transfer) => account.sign({ hash: signingHash(transfer) }),
  };
}

/** Seal the key that signs rules. */
export function sealRuleKey(privateKey: KeyObject, passphrase: string): Sealed {
  if (privateKey.type !== 'private') throw new SealError('the rule key to seal must be a private key');
  const fingerprint = fingerprintOf(ed25519Public(privateKey));
  const plain = privateKey.export({ type: 'pkcs8', format: 'der' });
  try {
    return seal(plain, passphrase, { kind: 'rule-key', fingerprint, created: new Date().toISOString() });
  } finally {
    plain.fill(0);
  }
}

/** Open the sealed rule key. What comes back can sign a rule: hold it for as long as that takes and no longer. */
export function openRuleKey(sealed: unknown, passphrase: string): KeyObject {
  const { secret, about } = unseal(sealed, passphrase);
  if (about.kind !== 'rule-key') throw new SealError('this sealed file is not a rule key');
  try {
    const key = createPrivateKey({ key: secret, format: 'der', type: 'pkcs8' });
    ed25519Public(key);
    return key;
  } catch {
    throw new SealError('the sealed rule key does not hold an Ed25519 key');
  } finally {
    secret.fill(0);
  }
}
