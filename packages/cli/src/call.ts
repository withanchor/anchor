/**
 * How `quote` and `fetch` are told to call a URL: with GET, which is what
 * they send unless told otherwise, or with POST and a body.
 *
 *   --method <GET|POST>
 *   --data <text>          the body, sent as UTF-8. Makes the request a POST
 *   --data-file <path>     the body, read from a file and sent as its bytes
 *   --content-type <type>  the body's media type. Default application/json
 *
 * The body is part of what is bought: the same URL with another body is
 * another purchase. It is never printed back.
 */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { callProblem, MAX_BODY_BYTES, type CallOptions } from '@withanchor/mcp';

/** The options this reads, for a command's own list of what it takes. */
export const CALL_OPTIONS = ['--method', '--data', '--data-file', '--content-type'];

export const CALL_USAGE = `  --method        GET, the default, or POST
  --data          the body of a POST, as text, such as '{"query":"weather"}'.
                  With it the request is a POST. Or --data-file <path>: the
                  body read from a file. At most 65,536 bytes. The body is
                  part of the purchase: another body is another purchase
  --content-type  the body's media type. Default application/json`;

/** What was given cannot be sent. The message says why, for a person. */
export class CallRefused extends Error {}

/** The bytes of the file `--data-file` names, as they are. Throws `CallRefused`. */
export function bodyFromFile(file: string, cwd: string): Uint8Array {
  const path = resolve(cwd, file);
  try {
    const size = statSync(path).size;
    if (size > MAX_BODY_BYTES) throw new CallRefused(`a body is at most 65,536 bytes, and ${file.slice(0, 200)} is ${size}`);
    return readFileSync(path);
  } catch (error) {
    if (error instanceof CallRefused) throw error;
    throw new CallRefused(`--data-file: ${file.slice(0, 200)} could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

/** What FILE is, wherever a command to approve a POST names it. */
export const BODY_FILE_IS = 'FILE is a file that holds exactly the body that was sent, with no line end added';

/**
 * The call a command line asks for, checked. Throws `CallRefused`. `cwd` is
 * the folder a relative `--data-file` is read from.
 */
export function callFrom(options: Map<string, string>, cwd: string): CallOptions {
  const named = options.get('--method');
  const method = named?.toUpperCase();
  if (method !== undefined && method !== 'GET' && method !== 'POST') throw new CallRefused('--method is GET or POST');
  const text = options.get('--data');
  const file = options.get('--data-file');
  if (text !== undefined && file !== undefined) throw new CallRefused('give --data or --data-file, not both');
  let body: Uint8Array | undefined;
  if (text !== undefined) {
    // A string far over the limit is not encoded just to be counted.
    if (text.length > MAX_BODY_BYTES) throw new CallRefused('a body is at most 65,536 bytes');
    body = new TextEncoder().encode(text);
  } else if (file !== undefined) {
    body = bodyFromFile(file, cwd);
  }
  const contentType = options.get('--content-type');
  const call: CallOptions = {
    // A body with no method named is a POST, as a person means it.
    ...(method !== undefined ? { method } : body !== undefined ? { method: 'POST' } : {}),
    ...(body === undefined ? {} : { body }),
    ...(contentType === undefined ? {} : { contentType }),
  };
  const problem = callProblem(call);
  if (problem !== undefined) throw new CallRefused(problem);
  return call;
}

/** One line saying how the URL is called, without the body. Undefined for a GET. */
export function callSaid(call: CallOptions): string | undefined {
  if (call.method !== 'POST') return undefined;
  const bytes = call.body?.byteLength ?? 0;
  return bytes === 0 ? 'with POST and no body' : `with POST and a body of ${bytes} byte${bytes === 1 ? '' : 's'} (${call.contentType ?? 'application/json'})`;
}
