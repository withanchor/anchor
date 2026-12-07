/**
 * Keeping what was paid for.
 *
 * A paid response is written to disk as it arrives, all of it, before
 * anything is handed back to the caller. The caller gets the whole body
 * inline only when it is small; otherwise it gets where the file is, how
 * large it is and its hash, with a short preview that says it is one. A cut
 * piece of a body is never handed over as if it were the response.
 *
 * The seller decides what the bytes are and nothing else:
 *
 *   - The file's name is the payment's reference and an extension taken from
 *     a fixed list by content type. No header reaches the name: not
 *     Content-Disposition, not a parameter of Content-Type, not a path.
 *   - A ceiling stops the read. A seller cannot fill the disk.
 *   - A file is never written over.
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';

/** The most of a paid response handed back inline, when nothing else is set. */
export const DEFAULT_INLINE_BYTES = 16 * 1024;
/** The most of a paid response read and kept, when nothing else is set. */
export const DEFAULT_CEILING_BYTES = 10 * 1024 * 1024;
/** The most of a large response shown as a preview. */
export const PREVIEW_BYTES = 512;

const UNKNOWN_TYPE = 'application/octet-stream';

/** Content types with an extension of their own. Everything else is `.bin`. */
const EXTENSIONS: Readonly<Record<string, string>> = {
  'application/json': 'json',
  'application/xml': 'xml',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/html': 'html',
  'text/csv': 'csv',
  'text/xml': 'xml',
  'text/markdown': 'md',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

const TOKEN = '[a-z0-9][a-z0-9!#$&^_.+-]{0,62}';
const MEDIA_TYPE = new RegExp(`^${TOKEN}/${TOKEN}$`);

/**
 * The type and subtype of a Content-Type header, in lower case, without its
 * parameters. Anything that is not exactly `type/subtype` is reported as
 * `application/octet-stream`: the header is the seller's text.
 */
export function mediaTypeOf(header: string | null | undefined): string {
  const bare = (header ?? '').split(';')[0]!.trim().toLowerCase();
  return MEDIA_TYPE.test(bare) ? bare : UNKNOWN_TYPE;
}

function extensionFor(mediaType: string): string {
  const known = EXTENSIONS[mediaType];
  if (known) return known;
  if (MEDIA_TYPE.test(mediaType) && mediaType.endsWith('+json')) return 'json';
  if (MEDIA_TYPE.test(mediaType) && mediaType.endsWith('+xml')) return 'xml';
  return 'bin';
}

/** Whether a preview of the first bytes would be readable text. */
export function isText(mediaType: string): boolean {
  return mediaType.startsWith('text/') || ['json', 'xml', 'svg'].includes(extensionFor(mediaType));
}

/**
 * The name a response is kept under: the payment's reference and an
 * extension from the fixed list. A reference is used as it is only when it
 * is a plain identifier of eight characters or more, which every reference
 * the engine makes is. Anything else is replaced by its hash, so a name can
 * hold no separator, no dot of its own and no device name.
 */
export function fileNameFor(reference: string, mediaType: string): string {
  const stem = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/.test(reference) ? reference : createHash('sha256').update(reference).digest('hex');
  return `${stem}.${extensionFor(mediaType)}`;
}

/**
 * Where the response kept for a payment is, if one was kept in `dir`: the
 * file named by the payment's reference, whatever its extension. Undefined
 * when there is none. The name is worked out from the reference alone, as it
 * was when the file was written, and is never taken from a caller.
 */
export function keptFileFor(dir: string, reference: string): string | undefined {
  const stem = fileNameFor(reference, UNKNOWN_TYPE).slice(0, -'bin'.length);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const name = names.find((entry) => entry.startsWith(stem) && /^[a-z0-9]+$/.test(entry.slice(stem.length)));
  return name === undefined ? undefined : resolve(dir, name);
}

/** The content type a kept file was saved as, from its extension. The fixed list, read backwards; `application/octet-stream` for anything else. */
export function mediaTypeOfKept(path: string): string {
  const extension = path.slice(path.lastIndexOf('.') + 1);
  return Object.entries(EXTENSIONS).find(([, known]) => known === extension)?.[0] ?? UNKNOWN_TYPE;
}

export interface KeepOptions {
  /** The folder responses are kept in. Made if it is not there. */
  dir: string;
  /** The payment's reference. */
  reference: string;
  /** How many of the first bytes to keep in hand as well, for the inline answer or the preview. */
  inlineBytes: number;
  /** Stop reading once this many bytes have arrived. */
  ceilingBytes: number;
}

/** What became of one paid response. */
export interface KeptResponse {
  /** Bytes received and measured. With `complete` false, this is where reading stopped. */
  bytes: number;
  /** SHA-256 of those bytes, in lower-case hex. */
  sha256: string;
  /** False when reading stopped before the end: at the ceiling, or because the body stopped arriving. */
  complete: boolean;
  /** `type/subtype` in lower case, or `application/octet-stream`. */
  contentType: string;
  /** Where all of those bytes are, when they were saved. */
  file?: string;
  /** Why they were not saved, in a few words, when they were not. */
  saveError?: string;
  /** The first bytes, at most `inlineBytes` of them. */
  head: Buffer;
}

/** A short reason that names no path: the error code when there is one. */
function why(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'the write failed';
}

/**
 * Read a paid response to its end, or to the ceiling, writing each piece to
 * disk as it arrives. It returns once the file is flushed and closed.
 *
 * A disk that fails does not fail the read: the bytes are still counted and
 * hashed, the first of them are kept in hand, and the result says the file
 * could not be written. Only a body of which nothing at all arrived throws,
 * and then nothing is left on disk.
 */
export async function keepResponse(response: Response, options: KeepOptions): Promise<KeptResponse> {
  const contentType = mediaTypeOf(response.headers.get('content-type'));
  const path = resolve(options.dir, fileNameFor(options.reference, contentType));

  let fd: number | undefined;
  let saveError: string | undefined;
  try {
    mkdirSync(options.dir, { recursive: true });
    fd = openSync(path, 'wx'); // never over a file that is already there
  } catch (error) {
    saveError = why(error);
  }
  const giveUpOnDisk = (error: unknown) => {
    saveError = why(error);
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already failing; nothing more to do with it
      }
    }
    fd = undefined;
  };
  const write = (piece: Uint8Array) => {
    if (fd === undefined) return;
    try {
      let done = 0;
      while (done < piece.length) {
        const wrote = writeSync(fd, piece, done, piece.length - done);
        if (!(wrote > 0)) throw new Error('the disk took none of it');
        done += wrote;
      }
    } catch (error) {
      giveUpOnDisk(error);
    }
  };

  const hash = createHash('sha256');
  const head: Uint8Array[] = [];
  let inHand = 0;
  let bytes = 0;
  let complete = true;
  const reader = response.body?.getReader();
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = options.ceilingBytes - bytes;
      const piece = value.length > room ? value.subarray(0, room) : value;
      if (piece.length > 0) {
        hash.update(piece);
        write(piece);
        if (inHand < options.inlineBytes) {
          const kept = piece.subarray(0, options.inlineBytes - inHand);
          head.push(kept);
          inHand += kept.length;
        }
        bytes += piece.length;
      }
      if (value.length > room) {
        // More was coming than is kept. Keep what arrived and stop the download.
        complete = false;
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch (error) {
    // The body stopped arriving part-way. What did arrive is kept and reported as incomplete.
    complete = false;
    if (bytes === 0) {
      if (fd !== undefined) {
        giveUpOnDisk(error);
        try {
          unlinkSync(path);
        } catch {
          // an empty file left behind names no content
        }
      }
      throw error;
    }
  }

  if (fd !== undefined) {
    try {
      fsyncSync(fd);
      closeSync(fd);
    } catch (error) {
      giveUpOnDisk(error);
    }
  }
  return {
    bytes,
    sha256: hash.digest('hex'),
    complete,
    contentType,
    ...(saveError === undefined ? { file: path } : { saveError }),
    head: Buffer.concat(head),
  };
}

/** The start of a body as text, for a preview: at most `PREVIEW_BYTES`, never ending in half a character. */
export function previewOf(kept: KeptResponse): string {
  const text = new TextDecoder().decode(kept.head.subarray(0, PREVIEW_BYTES));
  return text.replace(/�+$/, '');
}

/** One piece of a kept file, read back. */
export interface KeptPiece {
  /** The bytes, from `offset`. For text, cut so that no character is split: possibly a few bytes short of what was asked. */
  bytes: Buffer;
  /** The size of the whole file. */
  total: number;
  /** The sha256 of the whole file. */
  sha256: string;
}

/**
 * Read up to `length` bytes of a kept file from `offset`. For text, the
 * piece ends on a character boundary, unless that would leave it empty. The
 * path is one `keptFileFor` gave, never one a caller named.
 */
export function readKept(path: string, offset: number, length: number, text: boolean): KeptPiece {
  const fd = openSync(path, 'r');
  try {
    const total = fstatSync(fd).size;
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    for (let at = 0; at < total; ) {
      const read = readSync(fd, chunk, 0, chunk.length, at);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
      at += read;
    }
    const want = Math.max(0, Math.min(length, total - offset));
    const bytes = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const read = readSync(fd, bytes, got, want - got, offset + got);
      if (read === 0) break;
      got += read;
    }
    let end = got;
    // The cut is between characters when the byte after it, in the file, is not a UTF-8 continuation byte.
    if (text && offset + got < total) {
      const next = Buffer.alloc(1);
      readSync(fd, next, 0, 1, offset + got);
      const byteAt = (i: number) => (i < got ? bytes[i]! : next[0]!);
      let back = end;
      while (back > 0 && (byteAt(back) & 0xc0) === 0x80) back -= 1;
      if (back > 0) end = back;
    }
    return { bytes: bytes.subarray(0, end), total, sha256: hash.digest('hex') };
  } finally {
    closeSync(fd);
  }
}
