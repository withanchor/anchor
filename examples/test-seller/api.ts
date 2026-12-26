/**
 * The API behind Anchor's test seller: three routes, and nothing else.
 *
 *   GET  /hello   one fixed line of plain text
 *   POST /echo    the size and the SHA-256 of the body it was sent
 *   GET  /        what this is, in a few lines
 *
 * It knows nothing about payments, on purpose: the seller in front of it
 * (seller.ts) asks for the payment, and a seller should not have to change
 * its API to sell it. It listens on this machine only, so the one way to it
 * from outside is through the seller.
 *
 * Its answers are worked out from the request alone. It calls nothing,
 * keeps nothing, reads no clock and needs no key. Nothing it says can go
 * stale.
 *
 * A POST is answered with its size and its SHA-256, never with its bytes.
 * That shows the buyer its body arrived whole, and it means nobody can make
 * this API say words of their choosing.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What a buyer of `GET /hello` reads: the whole answer is this line and a line break. */
export const HELLO = 'It worked. You paid with test money, and this line is what you bought.';

/** The largest body `POST /echo` reads, in bytes. */
export const MAX_BODY_BYTES = 1024;

/** What `POST /echo` answers for a body. */
export function echoLine(body: Buffer): string {
  return `It worked. Your POST arrived whole: ${body.length} bytes, SHA-256 ${createHash('sha256').update(body).digest('hex')}.`;
}

/** What `GET /` answers. The price, the networks' details and the address are the seller's to say, in its 402 answer. */
export const ABOUT = [
  "Anchor's test seller. It is for trying a first payment, with test money only: nothing here costs or earns real money.",
  '',
  'GET /hello   one line of text',
  `POST /echo   the size and the SHA-256 of the body you send, up to ${MAX_BODY_BYTES} bytes`,
  '',
  "Both are sold over x402 on Base Sepolia and over MPP on Tempo's test network.",
  'Ask either without paying, and the answer is 402 with the price and how to pay it.',
  '',
].join('\n');

function send(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    // Text, shown as text by whatever reads it, and not kept by anything on the way.
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  res.end(text);
}

/** A request's body, or undefined when it is larger than `MAX_BODY_BYTES`. The rest of one that is too large is not read. */
function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.removeAllListeners('data');
        req.resume();
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const ROUTES: Record<string, string> = { '/hello': 'GET', '/echo': 'POST', '/': 'GET' };

async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? '/').split('?')[0]!;
  const method = ROUTES[path];
  if (method === undefined) return send(res, 404, 'Not here.\n');
  if (req.method !== method) return send(res, 405, `This is asked with ${method}.\n`);
  if (path === '/hello') return send(res, 200, `${HELLO}\n`);
  if (path === '/') return send(res, 200, ABOUT);
  const body = await readBody(req);
  if (body === undefined) return send(res, 413, `A body here is at most ${MAX_BODY_BYTES} bytes.\n`);
  send(res, 200, `${echoLine(body)}\n`);
}

export interface RunningApi {
  /** `http://127.0.0.1:<port>`, with no trailing slash. */
  url: string;
  server: Server;
  close(): Promise<void>;
}

/** Start the API on this machine only, on a free port unless one is given. */
export async function startApi(port = 0): Promise<RunningApi> {
  const server = createServer((req, res) => {
    answer(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
