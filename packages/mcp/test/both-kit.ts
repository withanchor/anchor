/**
 * What the tests of one server for two networks stand on, used by
 * both.test.ts and by the process it kills (both-child.ts).
 *
 * `startTwoWayShop` is one seller at one address that is paid either way. In
 * front it answers an unpaid request once, with both protocols' headers in
 * the one 402. Behind it are the two fakes the adapters are tested against:
 * the official x402 middleware with the fake facilitator, and the fake MPP
 * seller on the fake Tempo chain. A paid request goes to the one it is for.
 * It counts what it is asked, and a test can hold an answer back, change
 * what is asked for from one look to the next, or act at a point of a paid
 * request: that is where processes are killed.
 *
 * `serveChain` and `chainAt` put the fake Base chain, which lives in one
 * process, within reach of another: each question is one HTTP request.
 *
 * Not a test file, and nothing here reaches a real network.
 */
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChainReader } from '@withanchor/x402';

export type Way = 'x402' | 'mpp';

export interface TwoWayShop {
  origin: string;
  /** Every request that reached it, in order: what it carried, and the URL's path and query. */
  requests: Array<{ kind: 'look' | 'redelivery' | Way; method: string; path: string; body: string }>;
  /** Requests of one kind so far. */
  count(kind: 'look' | 'redelivery' | Way): number;
  /** Called before an unpaid request is answered, with how many there have been. Holds the answer until it resolves. */
  onLook?: (look: number, path: string) => void | Promise<void>;
  /** Which route an unpaid request is priced as, when not the one it asked for: a seller that changes its mind. */
  pricedAs?: (look: number, path: string) => string;
  /** Called when a paid request has arrived, before anything is done with it. */
  onPaid?: (way: Way) => void | Promise<void>;
  /** Called when the money has moved and the answer is ready. `drop` closes the connection in place of it. */
  onSettled?: (way: Way) => void | 'drop' | Promise<void | 'drop'>;
  /** Paid answers that are sent again to whoever asks with an x402 payment's identifier. */
  sendsAgain: boolean;
  reset(): void;
  close(): void;
}

const bodyOf = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

const listening = async (server: Server): Promise<string> => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

export async function startTwoWayShop(behind: Record<Way, string>): Promise<TwoWayShop> {
  let looks = 0;
  let last: { status: number; headers: Record<string, string>; body: Buffer } | undefined;

  /** The request as it came, made again to one of the shops behind. */
  const pass = (way: Way, request: IncomingMessage, path: string, body: Buffer): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const name of ['payment-signature', 'authorization', 'content-type']) if (typeof request.headers[name] === 'string') headers[name] = request.headers[name];
    return fetch(behind[way] + path, { method: request.method, headers, redirect: 'manual', ...(body.length > 0 ? { body: new Uint8Array(body) } : {}) });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const body = await bodyOf(request);
    const path = request.url ?? '/';
    const signature = request.headers['payment-signature'];
    const way: Way | undefined = typeof signature === 'string' ? 'x402' : /^Payment /i.test(request.headers.authorization ?? '') ? 'mpp' : undefined;
    const note = (kind: TwoWayShop['requests'][number]['kind']) => shop.requests.push({ kind, method: request.method ?? '', path, body: body.toString('utf8') });

    if (way === undefined) {
      note('look');
      looks += 1;
      const look = looks;
      await shop.onLook?.(look, path);
      const priced = shop.pricedAs?.(look, path) ?? path;
      const answers = await Promise.all([pass('x402', request, priced, body), pass('mpp', request, priced, body)]);
      const asking = answers.filter((answer) => answer.status === 402);
      await Promise.all(answers.map((answer) => answer.arrayBuffer()));
      if (asking.length === 0) return void response.writeHead(404).end();
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      for (const name of ['payment-required', 'www-authenticate']) {
        const value = asking.map((answer) => answer.headers.get(name)).find((one) => one !== null);
        if (value) headers[name] = value;
      }
      response.writeHead(402, headers);
      return void response.end('{}');
    }

    // An empty payment: an earlier one's answer is asked for again.
    if (way === 'x402' && Object.keys((JSON.parse(Buffer.from(signature as string, 'base64').toString('utf8')) as { payload?: object }).payload ?? {}).length === 0) {
      note('redelivery');
      if (!shop.sendsAgain || !last) return void response.writeHead(503).end();
      response.writeHead(last.status, last.headers);
      return void response.end(last.body);
    }

    note(way);
    await shop.onPaid?.(way);
    const answer = await pass(way, request, path, body);
    const paid = { status: answer.status, headers: Object.fromEntries(['content-type', 'payment-response', 'payment-receipt', 'www-authenticate'].flatMap((name) => (answer.headers.has(name) ? [[name, answer.headers.get(name)!]] : []))), body: Buffer.from(await answer.arrayBuffer()) };
    if (answer.ok) last = paid;
    if ((await shop.onSettled?.(way)) === 'drop') return void response.destroy();
    response.writeHead(paid.status, paid.headers);
    response.end(paid.body);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.destroy());
  });
  const shop: TwoWayShop = {
    origin: '',
    requests: [],
    count: (kind) => shop.requests.filter((one) => one.kind === kind).length,
    sendsAgain: false,
    reset() {
      shop.requests.length = 0;
      looks = 0;
      last = undefined;
      shop.sendsAgain = false;
      delete shop.onLook;
      delete shop.pricedAs;
      delete shop.onPaid;
      delete shop.onSettled;
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  shop.origin = await listening(server);
  return shop;
}

// ---- A chain in another process ----

const QUESTIONS = ['balanceOf', 'findAuthorizationUse', 'authorizationUseIn', 'transferIn', 'transferTo', 'authorizationUsed', 'latestBlockTime'] as const;
const written = (value: unknown): string => JSON.stringify({ value }, (_key, one: unknown) => (typeof one === 'bigint' ? { big: one.toString() } : one));
const readBack = (text: string): unknown =>
  (JSON.parse(text, (_key, one: unknown) => (typeof one === 'object' && one !== null && 'big' in one ? BigInt((one as { big: string }).big) : one)) as { value?: unknown }).value;

/** Answer another process's questions from this chain. */
export async function serveChain(chain: ChainReader): Promise<{ url: string; close(): void }> {
  const server = createServer((request, response) => {
    void (async () => {
      const { ask, args } = JSON.parse((await bodyOf(request)).toString('utf8')) as { ask: string; args: unknown[] };
      try {
        const answer = await (chain as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[ask]!(...args);
        response.end(written(answer));
      } catch (error) {
        response.writeHead(500).end((error as Error).message);
      }
    })().catch(() => response.destroy());
  });
  return {
    url: await listening(server),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The chain that `serveChain` answers for. */
export function chainAt(url: string): ChainReader {
  const ask = (name: string) => async (...args: unknown[]) => {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ ask: name, args }) });
    const text = await response.text();
    if (!response.ok) throw new Error(text);
    return readBack(text);
  };
  return Object.fromEntries(QUESTIONS.map((name) => [name, ask(name)])) as unknown as ChainReader;
}
