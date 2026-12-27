/**
 * A sealed file: a secret encrypted under a passphrase.
 *
 * The key comes from the passphrase through scrypt, and the secret is
 * encrypted with AES-256-GCM. The file's public part (`about`) and every
 * parameter are authenticated with it, so nothing in the file can be changed
 * by someone who does not have the passphrase.
 *
 * Whoever can read the file can guess at the passphrase for as long as they
 * like. What that costs is the work scrypt asks for each guess and the length
 * of the passphrase, and nothing else. So the work is a constant, a file
 * that asks for less is refused, and a passphrase has a floor.
 *
 * Node's own encrypted PEM is not used: it derives its key with 2048 rounds
 * of PBKDF2, which is too cheap for a file an agent can read.
 *
 * Nothing in here writes, logs or throws a secret or a passphrase.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** What a file says about itself in the clear. Authenticated, not secret. */
export type About = Readonly<Record<string, string | boolean>>;

export interface Sealed {
  anchor: 'sealed/v1';
  kdf: 'scrypt';
  n: number;
  r: number;
  p: number;
  /** Base64, 16 bytes. */
  salt: string;
  /** Base64, 12 bytes. */
  nonce: string;
  about: About;
  /** Base64. */
  ciphertext: string;
  /** Base64, 16 bytes. */
  tag: string;
}

/** The file cannot be opened. The message never holds a secret, a passphrase or anything from inside the file. */
export class SealError extends Error {}

/** scrypt's cost: about 130 MB and a third of a second a guess. */
export const SCRYPT_N = 2 ** 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
/** A file may ask for more work than the constant, up to this many times more. */
const MOST_WORK = 8;

export const MIN_PASSPHRASE_LENGTH = 14;

const NOT_OPENED = 'the passphrase is wrong, or the file has been changed';

function keyFrom(passphrase: string, salt: Buffer, n: number, r: number, p: number): Buffer {
  // The same text typed on another keyboard must give the same key.
  const bytes = Buffer.from(passphrase.normalize('NFKC'), 'utf8');
  try {
    return scryptSync(bytes, salt, 32, { N: n, r, p, maxmem: 256 * n * r });
  } finally {
    // A short buffer is a piece of a block that Node keeps and hands out again, so what was in it would stay within reach.
    bytes.fill(0);
  }
}

/** Everything in the file but the ciphertext and its tag, in one fixed order. */
function authenticated(file: Pick<Sealed, 'anchor' | 'kdf' | 'n' | 'r' | 'p' | 'salt' | 'nonce' | 'about'>): Buffer {
  const about = Object.entries(file.about).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Buffer.from(JSON.stringify([file.anchor, file.kdf, file.n, file.r, file.p, file.salt, file.nonce, about]));
}

/** Seal `secret` under `passphrase`. Throws if the passphrase is shorter than the floor. */
export function seal(secret: Buffer, passphrase: string, about: About): Sealed {
  if ([...passphrase.normalize('NFKC')].length < MIN_PASSPHRASE_LENGTH) {
    throw new SealError(`a passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
  }
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const head = { anchor: 'sealed/v1', kdf: 'scrypt', n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString('base64'), nonce: nonce.toString('base64'), about } as const;
  const cipher = createCipheriv('aes-256-gcm', keyFrom(passphrase, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P), nonce);
  cipher.setAAD(authenticated(head));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return { ...head, ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

const isAbout = (value: unknown): value is About =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((v) => typeof v === 'string' || typeof v === 'boolean');

/** Whether `value` has the shape of a sealed file. Says nothing about whether it opens. */
function isSealed(value: unknown): value is Sealed {
  if (typeof value !== 'object' || value === null) return false;
  const file = value as Record<string, unknown>;
  return (
    file.anchor === 'sealed/v1' &&
    file.kdf === 'scrypt' &&
    [file.n, file.r, file.p].every((x) => Number.isSafeInteger(x) && (x as number) > 0) &&
    [file.salt, file.nonce, file.ciphertext, file.tag].every((x) => typeof x === 'string' && x.length > 0 && x.length < 100_000) &&
    isAbout(file.about)
  );
}

/**
 * Open a sealed file. Throws `SealError` for anything that is not one, for a
 * file that asks for the wrong amount of work, and, with one message for
 * both, for a wrong passphrase and a file that was changed.
 */
export function unseal(sealed: unknown, passphrase: string): { secret: Buffer; about: About } {
  if (!isSealed(sealed)) throw new SealError('this is not a sealed file');
  const { n, r, p } = sealed;
  // Checked before any work is done: too little is a file made to be guessed, too much is one made to stall.
  if (n < SCRYPT_N || n > SCRYPT_N * MOST_WORK || (n & (n - 1)) !== 0 || r !== SCRYPT_R || p !== SCRYPT_P) {
    throw new SealError('the sealed file asks for the wrong amount of work to open it');
  }
  const salt = Buffer.from(sealed.salt, 'base64');
  const nonce = Buffer.from(sealed.nonce, 'base64');
  const tag = Buffer.from(sealed.tag, 'base64');
  if (salt.length !== 16 || nonce.length !== 12 || tag.length !== 16) throw new SealError(NOT_OPENED);
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(passphrase, salt, n, r, p), nonce);
    decipher.setAAD(authenticated(sealed));
    decipher.setAuthTag(tag);
    const secret = Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]);
    return { secret, about: sealed.about };
  } catch {
    // Never the underlying error: it is the same for a wrong passphrase and for an edit, and so is this.
    throw new SealError(NOT_OPENED);
  }
}

/** Write a sealed file, making its folder. It never replaces a file that is there. */
export function writeSealed(path: string, sealed: Sealed): void {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, JSON.stringify(sealed, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SealError(`${path} is already there and is not replaced`);
    throw new SealError(`cannot write ${path}: ${(error as NodeJS.ErrnoException).code ?? 'unwritable'}`);
  }
}

/** Read a sealed file. Throws `SealError`, naming the file and nothing in it, if it is missing or is not one. */
export function readSealed(path: string): Sealed {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new SealError(code ? `cannot read ${path}: ${code}` : `${path} is not a sealed file`);
  }
  if (!isSealed(parsed)) throw new SealError(`${path} is not a sealed file`);
  return parsed;
}
