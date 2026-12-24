/**
 * The signer's listener: HTTP on 127.0.0.1, for programs on this machine.
 *
 *   GET  /v1/info   the wallet's address, the networks, the pinned key's fingerprint
 *   POST /v1/sign   six values and a signed rule in; a signature or a refusal out
 *   POST /v1/sign/tempo  the values of one Tempo transfer and a signed rule in; the same out
 *   POST /v1/pause  stop signing. Anyone here may ask: it only ever stops money
 *   POST /v1/resume a statement signed with the rule key in; signing again, or a refusal
 *
 * There is no authentication, on purpose. The payment server runs where the
 * agent runs, so any secret it held the agent could read. The signer
 * therefore trusts nobody and checks everything itself.
 *
 * It is bound to the literal address 127.0.0.1: not a name, not every
 * interface, not a setting. A web page in a browser on this machine could
 * still send it a request, so three things a page cannot avoid are refused:
 * an `Origin` header, a `Host` that is not this address and port (which is
 * what DNS rebinding produces), and a body that is not sent as JSON.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Signer } from './signer.ts';

/** The one address the signer listens on. */
export const SIGNER_HOST = '127.0.0.1';
export const DEFAULT_SIGNER_PORT = 4025;

/** The largest request read. A signed rule with a long list of recipients fits many times over. */
const MAX_BODY_BYTES = 64 * 1024;

export interface Listening {
  /** `http://127.0.0.1:<port>`, with no trailing slash. */
  url: string;
  port: number;
  close(): void;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', connection: 'close' });
  res.end(text);
}

/** Read the body, up to the limit. Resolves to undefined if it is larger; the rest is let go of unread. */
function bodyOf(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) over = true;
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(over ? undefined : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Start listening on 127.0.0.1. `port` 0 takes a free one. */
export function listen(signer: Signer, options: { port?: number } = {}): Promise<Listening> {
  let host = '';
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A browser says where a request came from. No program on this machine has a reason to.
    if (req.headers.origin !== undefined) return send(res, 403, { refused: 'requests from a web page are not taken' });
    if (req.headers.host !== host) return send(res, 403, { refused: `the signer is asked at ${host} and by no other name` });

    const path = (req.url ?? '').split('?')[0];
    if (path === '/v1/info') {
      if (req.method !== 'GET') return send(res, 405, { refused: 'GET only' });
      return send(res, 200, signer.info());
    }
    if (path !== '/v1/sign' && path !== '/v1/sign/tempo' && path !== '/v1/pause' && path !== '/v1/resume') return send(res, 404, { refused: 'there is nothing here' });
    if (req.method !== 'POST') return send(res, 405, { refused: 'POST only' });
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { refused: 'the request must be sent as application/json' });

    const raw = await bodyOf(req);
    if (raw === undefined) return send(res, 413, { refused: 'the request is too large' });
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return send(res, 400, { refused: 'the request is not JSON' });
    }
    if (path === '/v1/pause') return send(res, 200, { paused: signer.pause() });
    if (path === '/v1/resume') {
      const lifted = signer.resume(body);
      return lifted.resumed ? send(res, 200, { resumed: true }) : send(res, 403, { refused: lifted.reason });
    }
    const answer = path === '/v1/sign/tempo' ? await signer.signTempo(body) : await signer.sign(body);
    if (answer.outcome === 'signed') return send(res, 200, { signature: answer.signature, address: answer.address });
    return send(res, answer.outcome === 'malformed' ? 400 : answer.outcome === 'refused' ? 403 : 500, { refused: answer.reason });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      // Nothing about what went wrong is said to the caller.
      if (!res.headersSent) send(res, 500, { refused: 'the signer could not answer' });
      else res.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', (error) => reject(new Error(`the signer cannot listen on ${SIGNER_HOST}:${options.port ?? DEFAULT_SIGNER_PORT}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`)));
    server.listen(options.port ?? DEFAULT_SIGNER_PORT, SIGNER_HOST, () => {
      const { port } = server.address() as AddressInfo;
      host = `${SIGNER_HOST}:${port}`;
      resolve({
        url: `http://${host}`,
        port,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      });
    });
  });
}
