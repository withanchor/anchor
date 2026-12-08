/**
 * The owner's sample API: a plain HTTP API with no price on it.
 *
 * It is the first seller of PLAN-4. Every seller step is tried against it
 * before anyone else sees that step: the seller proxy is put in front of it,
 * a price is set on its routes, and agents buy from it. It knows nothing
 * about payments, on purpose: a seller should not have to change its API to
 * sell it.
 *
 * Its answers are worked out from the request alone. It calls nothing, keeps
 * nothing and needs no key.
 *
 * Run:  npm run sample-api   (main.ts; port 4030, or SAMPLE_API_PORT)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';

export const DEFAULT_PORT = 4030;
/** The largest request body the API reads, in bytes. */
export const MAX_BODY = 64 * 1024;

/** What the API offers, as it describes itself at `/`. */
export const ROUTES = [
  { method: 'GET', path: '/', what: 'this list', meant: 'free' },
  { method: 'GET', path: '/health', what: 'whether the API is up', meant: 'free' },
  { method: 'GET', path: '/v1/fact?topic=<word>', what: 'a short fact about one of a few topics', meant: 'per call' },
  { method: 'POST', path: '/v1/words', what: 'word, sentence and character counts for a text, and its SHA-256', meant: 'per call' },
] as const;

const FACTS: Record<string, string> = {
  usdc: 'USDC has six decimal places, so 0.01 USDC is 10000 of its smallest unit.',
  base: 'Base is an Ethereum layer-2 network; Base Sepolia is its test network.',
  x402: 'x402 uses the HTTP status 402, "Payment Required", to ask for a payment before an answer.',
  nonce: 'A nonce is a number used once; a token contract refuses a payment nonce it has seen before.',
  ledger: 'An append-only ledger never changes a line it has written; it only adds new ones.',
};

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function words(text: string) {
  const trimmed = text.trim();
  return {
    characters: [...text].length,
    words: trimmed === '' ? 0 : trimmed.split(/\s+/).length,
    sentences: trimmed === '' ? 0 : trimmed.split(/[.!?]+(?:\s|$)/).filter((part) => part.trim() !== '').length,
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://sample.invalid');
  const route = `${req.method} ${url.pathname}`;
  switch (route) {
    case 'GET /':
      return send(res, 200, { name: 'Anchor sample API', routes: ROUTES });
    case 'GET /health':
      return send(res, 200, { ok: true });
    case 'GET /v1/fact': {
      const topic = (url.searchParams.get('topic') ?? '').toLowerCase();
      const fact = FACTS[topic];
      if (!fact) return send(res, 404, { error: 'unknown topic', topics: Object.keys(FACTS) });
      return send(res, 200, { topic, fact });
    }
    case 'POST /v1/words': {
      const body = await readBody(req);
      if (body === undefined) return send(res, 413, { error: `the body is larger than ${MAX_BODY} bytes` });
      let text: unknown;
      try {
        text = (JSON.parse(body) as { text?: unknown }).text;
      } catch {
        return send(res, 400, { error: 'the body is not JSON' });
      }
      if (typeof text !== 'string') return send(res, 400, { error: 'send {"text": "..."}' });
      return send(res, 200, words(text));
    }
    default:
      return send(res, 404, { error: `no route ${route}` });
  }
}

/** Starts the API on a port (0 for any free one) and resolves once it listens. */
export function startSampleApi(port = DEFAULT_PORT, host = '127.0.0.1'): Promise<Server> {
  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'the sample API failed' });
      else res.destroy();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

