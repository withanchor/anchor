/**
 * Passing a request to the API behind the proxy, and its answer back.
 *
 * Bytes go through as they are: the request body the buyer sent and the
 * answer the API gave, with its own encoding. Nothing here reads either.
 *
 * Headers that belong to one connection are not passed on, nor are the
 * payment headers (a signed authorisation is never sent anywhere but the
 * facilitator, and a signed Tempo transaction nowhere but the chain), nor an
 * `Anchor-Sale` header a buyer made up. The API's own credential, when the
 * configuration names one, is set here from the value read at start; it
 * replaces any header of that name the buyer sent.
 *
 * MPP's credential travels in `Authorization`, which an API may use for
 * its own callers. So an `Authorization` whose scheme is `Payment` is
 * never passed on, and any other is, as before (docs/seller.md section 11).
 */
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isPaymentAuthorization, parseChallenges } from './mpp-wire.ts';

/** Headers about one connection (RFC 9110 section 7.6.1), never passed on in either direction. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
/** Headers the buyer sends that never reach the API. */
const NOT_TO_THE_API = new Set([
  'host',
  'content-length',
  'payment-signature',
  'x-payment',
  'payment-authorization',
  'anchor-sale',
  // A route is priced by its method. These ask an API to treat the request as another one.
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
]);
/** Headers from the API that never reach a buyer of a priced route: the proxy alone speaks for payment. */
const NOT_FROM_THE_API = new Set(['payment-required', 'payment-response', 'x-payment-response', 'settlement-overrides', 'payment-receipt']);

/** Whether a `WWW-Authenticate` value holds a challenge of the Payment scheme. */
const asksForPayment = (value: string) => parseChallenges(value).length > 0;

/** The headers to send the API: the buyer's, cleaned, then the proxy's own. */
export function headersForApi(incoming: IncomingHttpHeaders, own: Record<string, string>): OutgoingHttpHeaders {
  const named = new Set(Object.keys(own).map((name) => name.toLowerCase()));
  const connectionNamed = new Set(String(incoming.connection ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean));
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower) || NOT_TO_THE_API.has(lower) || connectionNamed.has(lower) || named.has(lower)) continue;
    // An MPP credential: a signed transaction, good until its deadline.
    if (lower === 'authorization' && isPaymentAuthorization(Array.isArray(value) ? value.join(', ') : value)) continue;
    out[lower] = value;
  }
  for (const [name, value] of Object.entries(own)) out[name] = value;
  return out;
}

/** The API's headers, as a buyer may see them. */
export function headersFromApi(incoming: IncomingHttpHeaders, priced: boolean): OutgoingHttpHeaders {
  const connectionNamed = new Set(String(incoming.connection ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean));
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower) || connectionNamed.has(lower)) continue;
    if (priced && (NOT_FROM_THE_API.has(lower) || lower === 'content-length')) continue;
    if (priced && lower === 'www-authenticate') {
      // A Payment challenge is the proxy's to hand out. Any other scheme's is the API's own.
      const kept = (Array.isArray(value) ? value : [value]).filter((one) => !asksForPayment(one));
      if (kept.length > 0) out[lower] = Array.isArray(value) ? kept : kept[0];
      continue;
    }
    out[lower] = value;
  }
  // What was paid for is for the buyer who paid. An API that lets shared caches keep its answers
  // would have one in front of the proxy hand a paid answer to anyone who asks for the same address.
  if (priced) {
    const theirs = String(out['cache-control'] ?? '').toLowerCase();
    if (!theirs.includes('private') && !theirs.includes('no-store')) out['cache-control'] = 'private';
  }
  return out;
}

export class BodyTooLarge extends Error {}

/** Read a request body, up to `limit` bytes. Throws `BodyTooLarge` beyond it, without reading the rest. */
export function readRequestBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) return reject(new BodyTooLarge());
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.removeAllListeners('data');
        req.pause();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export type Held =
  | { ok: true; status: number; headers: IncomingHttpHeaders; body: Buffer }
  | { ok: false; why: 'timeout' | 'too_large' | 'unreachable' };

interface Call {
  /** The API's base and the request's own path and query, joined. */
  url: string;
  method: string;
  headers: OutgoingHttpHeaders;
  body: Buffer;
  timeoutMs: number;
}

/** Send the call. The request is returned so that a caller past its own deadline can close it. */
function open(call: Call, onResponse: (response: IncomingMessage) => void, onError: (why: 'timeout' | 'unreachable') => void): ClientRequest {
  const url = new URL(call.url);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers = { ...call.headers, ...(call.body.length > 0 || !['GET', 'HEAD', 'DELETE'].includes(call.method) ? { 'content-length': String(call.body.length) } : {}) };
  let settled = false;
  const outgoing = send(url, { method: call.method, headers }, (response) => {
    settled = true;
    onResponse(response);
  });
  outgoing.setTimeout(call.timeoutMs, () => {
    outgoing.destroy(new Error('timeout'));
    if (!settled) {
      settled = true;
      onError('timeout');
    }
  });
  outgoing.on('error', () => {
    if (!settled) {
      settled = true;
      onError('unreachable');
    }
  });
  outgoing.end(call.body);
  return outgoing;
}

/**
 * Call the API and hold its whole answer, up to `maxBytes`, within the time
 * limit. For a priced route: the answer is sent only once the payment has
 * settled, and is never read.
 *
 * The limit is on the whole answer, from the call to its last byte. At the
 * limit the connection to the API is closed: an answer still arriving is
 * never read, held or sent.
 */
export function callAndHold(call: Call & { maxBytes: number }): Promise<Held> {
  return new Promise((resolve) => {
    let finished = false;
    const deadline = setTimeout(() => {
      outgoing.destroy();
      done({ ok: false, why: 'timeout' });
    }, call.timeoutMs);
    const done = (held: Held) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      resolve(held);
    };
    const outgoing = open(
      call,
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > call.maxBytes) {
            response.destroy();
            done({ ok: false, why: 'too_large' });
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => done({ ok: true, status: response.statusCode ?? 502, headers: response.headers, body: Buffer.concat(chunks) }));
        response.on('error', () => done({ ok: false, why: 'unreachable' }));
      },
      (why) => done({ ok: false, why }),
    );
  });
}

/** Call the API and stream its answer straight back: for a free route. */
export function callAndStream(call: Call, res: ServerResponse): Promise<{ status: number } | { why: 'timeout' | 'unreachable' }> {
  return new Promise((resolve) => {
    open(
      call,
      (response) => {
        res.writeHead(response.statusCode ?? 502, headersFromApi(response.headers, false));
        response.pipe(res);
        response.on('end', () => resolve({ status: response.statusCode ?? 502 }));
        response.on('error', () => {
          res.destroy();
          resolve({ status: response.statusCode ?? 502 });
        });
      },
      (why) => resolve({ why }),
    );
  });
}
