/**
 * The one secret the seller's MPP side has (docs/seller.md section 11): the
 * key of the HMAC that binds a challenge's `id` to its terms.
 *
 * It is not a wallet key and moves no money. A credential echoes a
 * challenge's terms, and the proxy checks every one of them again against
 * the route as it stands, so someone who learned the secret could make
 * challenges the proxy would take for its own, and gain nothing by it: the
 * amount, the token and the recipient are still the route's.
 *
 * It lives in a file of its own beside the configuration, never in the
 * configuration, an environment variable or a log:
 *
 *   first start   32 bytes from the system's random source, written as hex
 *                 with the "create, never replace" flag, readable by the
 *                 owner only where the system has such a thing (on Windows
 *                 the folder's own permissions are what there is)
 *   later starts  read, and used as it is
 *   a bad file    a refusal. The file is never rewritten: a person removes
 *                 it, and challenges handed out before then stop working,
 *                 which costs a buyer one more request
 *
 * Nothing here prints, returns as text or puts in an error what the file
 * holds.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';

/** The file's name, beside the seller's configuration. */
export const MPP_SECRET_FILE = 'mpp-challenge.secret';

/** The secret cannot be made or read. The message is safe to print: it never holds the secret. */
export class SecretRefused extends Error {}

const FORM = /^[0-9a-fA-F]{64}\r?\n?$/;

/** The secret at `path`, made now if the file is not there. `created` says which. */
export function challengeSecret(path: string): { secret: Buffer; created: boolean } {
  let handle: number | undefined;
  try {
    // "wx": fails if the file is there. Two proxies starting at once make one file between them.
    handle = openSync(path, 'wx', 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'EEXIST') throw new SecretRefused(`the secret that binds MPP challenges could not be made at ${path} (${code ?? 'unknown error'})`);
  }
  if (handle !== undefined) {
    const secret = randomBytes(32);
    try {
      writeSync(handle, `${secret.toString('hex')}\n`);
    } catch (error) {
      throw new SecretRefused(`the secret that binds MPP challenges could not be written at ${path} (${(error as NodeJS.ErrnoException)?.code ?? 'unknown error'}). Remove the file and start again`);
    } finally {
      closeSync(handle);
    }
    return { secret, created: true };
  }
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new SecretRefused(`the secret that binds MPP challenges could not be read at ${path} (${(error as NodeJS.ErrnoException)?.code ?? 'unknown error'})`);
  }
  if (!FORM.test(text)) {
    throw new SecretRefused(`${path} does not hold the secret that binds MPP challenges: it should be 64 hex characters, as the proxy writes it. The proxy does not replace it. Remove the file and the next start makes a new one`);
  }
  return { secret: Buffer.from(text.trim(), 'hex'), created: false };
}
