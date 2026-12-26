/**
 * What the seller's tests run against, all on localhost:
 *
 *   an API        the one behind the proxy. It remembers every request that
 *                 reaches it, and answers as the test says.
 *   a facilitator its HTTP interface (`/supported`, `/verify`, `/settle`),
 *                 settling on the fake chain. As Coinbase it also demands a
 *                 bearer token: an EdDSA JWT signed by the CDP key, bound to
 *                 the method, host and path of each call. It remembers every
 *                 request, with its headers.
 *   a buyer       signs EIP-3009 authorisations, honest or tampered with.
 *   the chain at  the fake chain as a reader at its finalised block sees it,
 *   its finalised trailing the latest by as much as a test says.
 *   block
 *
 * Real: the proxy, the official x402 packages inside it, EIP-712 signing,
 * HTTP, the sales ledger on disk. Faked: the facilitators and the chain. No
 * network is touched.
 */
import { generateKeyPairSync, randomBytes, verify as verifySignature, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { AUTHORIZATION_TYPES, networkNamed, type ChainReader } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, type Auth } from '@withanchor/x402/testing';

export const NETWORK = networkNamed('base-sepolia');
export const USDC = NETWORK.token.address;

/** A sales ledger file in a new temporary folder, for one proxy. */
export const freshLedger = (): string => join(mkdtempSync(join(tmpdir(), 'seller-sales-')), 'sales.ledger.jsonl');

/** Wait until `condition` holds, looking every few milliseconds. Throws after `timeoutMs`. */
export async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const listen = async (server: Server): Promise<string> => {
  // The fakes share the proxy's process. Under a burst its event loop runs
  // late, and a fake's idle timer (5 s by default) can close a kept-alive
  // connection just as the proxy sends on it: a reset no separate server
  // would cause at that moment. A long idle time keeps that out of the tests.
  server.keepAliveTimeout = 60_000;
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const shut = (server: Server) => {
  server.closeAllConnections();
  server.close();
};
const readBody = (req: import('node:http').IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

export interface ApiRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}
export interface ApiAnswer {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Wait this long before answering. */
  delayMs?: number;
}

/** The API behind the proxy. Answers 200 with a small JSON body unless `answer` says otherwise. */
export async function startApi() {
  const requests: ApiRequest[] = [];
  const api = {
    requests,
    url: '',
    /** How to answer a request. Returning undefined answers as by default. It may take its time: an answer that is awaited is held until then. */
    answer: undefined as undefined | ((request: ApiRequest) => ApiAnswer | undefined | Promise<ApiAnswer | undefined>),
    close: () => shut(server),
  };
  const server = createServer(async (req, res) => {
    const request = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: await readBody(req) };
    requests.push(request);
    const answer = (await api.answer?.(request)) ?? { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: 42, path: request.url }) };
    if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
    res.writeHead(answer.status, answer.headers ?? {});
    res.end(answer.body ?? '');
  });
  api.url = await listen(server);
  return api;
}
export type Api = Awaited<ReturnType<typeof startApi>>;

/**
 * Send `count` requests at once: every connection is opened first, a few at
 * a time with a pause between (a burst of connections is refused by the
 * listening socket's queue on Windows before any server code runs), and all
 * the requests are written in one turn of the event loop. `headersOf(i)`
 * gives each request's headers. Each answer is its status and the raw text
 * after its headers.
 */
export async function burst(url: string, path: string, count: number, headersOf: (i: number) => Record<string, string>): Promise<Array<{ status: number; body: string }>> {
  const { connect } = await import('node:net');
  const { hostname, port } = new URL(url);
  const sockets: import('node:net').Socket[] = [];
  for (let opened = 0; opened < count; opened += 50) {
    const batch = Array.from({ length: Math.min(50, count - opened) }, () => {
      const socket = connect(Number(port), hostname);
      sockets.push(socket);
      return new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
    });
    await Promise.all(batch);
    // Time for the server to accept them: Windows refuses past about 600 waiting in its queue.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const answers = sockets.map(
    (socket) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const chunks: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => chunks.push(chunk));
        socket.on('error', reject);
        socket.on('close', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const split = text.indexOf('\r\n\r\n');
          resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), body: split < 0 ? '' : text.slice(split + 4) });
        });
      }),
  );
  sockets.forEach((socket, i) => {
    const headers = { host: `${hostname}:${port}`, connection: 'close', ...headersOf(i) };
    socket.write(`GET ${path} HTTP/1.1\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`);
  });
  return Promise.all(answers);
}

/** A made-up CDP API key: an Ed25519 key, written as Coinbase writes one (base64 of the seed and the public key). Opens nothing. */
export function madeUpCdpKey(): { id: string; secret: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { id: `made-up-key-${randomBytes(4).toString('hex')}`, secret: Buffer.concat([seed, raw]).toString('base64'), publicKey };
}

/** An answer a test's facilitator gives by hand. `text` is sent as it is, so it need not be JSON; `hangUp` closes the connection with no answer. */
export interface OwnAnswer {
  status?: number;
  json?: unknown;
  text?: string;
  hangUp?: boolean;
}

export interface FacilitatorRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: any;
}

/**
 * A facilitator's HTTP interface over the fake facilitator and chain.
 *
 * `lenient`: it answers "valid" to every /verify and settles whatever it is
 * asked to, as the facilitators in the study that accepted forged,
 * underpriced, expired and misdirected payments did. The proxy's own checks
 * must stop those before it is asked.
 *
 * `down`: every call fails, as a facilitator that is not answering.
 *
 * `cdpKey`: it is Coinbase's: every call needs `Authorization: Bearer <JWT>`,
 * signed by that key and naming this call's method, host and path in its
 * `uri` claim. Without one it answers 401.
 *
 * `chain`: settle on this chain instead of a new one, so that two
 * facilitators settle on the same chain.
 */
export async function startFacilitator(options: { cdpKey?: { id: string; publicKey: KeyObject }; chain?: FakeChain } = {}) {
  const chain = options.chain ?? new FakeChain();
  const facilitator = new FakeFacilitator(chain);
  const requests: FacilitatorRequest[] = [];
  const handle = {
    chain,
    facilitator,
    requests,
    url: '',
    lenient: false,
    down: false,
    /** Set to answer /settle with success and this transaction, settling nothing: a false "settled". */
    claimTransaction: undefined as string | undefined,
    /** Set to answer /settle with a failure, settling nothing. */
    settleFails: false,
    /** Set to settle on the chain and then answer /settle with a failure: money moved, and the seller is told it did not. */
    settleThenFail: false,
    /** Set to hold /settle open for this long before answering. */
    settleDelayMs: 0,
    /** Set to hold /verify open for this long before answering. */
    verifyDelayMs: 0,
    /**
     * Set to answer /verify or /settle by hand, as a facilitator that is faulty
     * in a way the switches above do not cover. Return what to send, or
     * undefined to go on as usual. It may move money on the chain itself first.
     */
    verifyAnswer: undefined as undefined | ((body: any) => OwnAnswer | undefined),
    settleAnswer: undefined as undefined | ((body: any) => OwnAnswer | undefined),
    /** Called with each call's path and body as it arrives, before it is answered. */
    onRequest: undefined as undefined | ((path: string, body: any) => void),
    authFailures: 0,
    count: (path: string) => requests.filter((r) => r.path === path).length,
    close: () => shut(server),
  };
  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const own = (res: import('node:http').ServerResponse, answer: OwnAnswer) => {
    if (answer.hangUp) return void res.destroy();
    res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' });
    res.end(answer.text ?? JSON.stringify(answer.json));
  };
  const host = () => new URL(handle.url).host;
  const authorised = (req: import('node:http').IncomingMessage, path: string): boolean => {
    const key = options.cdpKey;
    if (!key) return true;
    const match = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(String(req.headers.authorization ?? ''));
    if (!match) return false;
    const [, head, body, signature] = match;
    try {
      const header = JSON.parse(Buffer.from(head!, 'base64url').toString('utf8'));
      const claims = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'));
      const ok = verifySignature(null, Buffer.from(`${head}.${body}`), key.publicKey, Buffer.from(signature!, 'base64url'));
      const now = Math.floor(Date.now() / 1000);
      return (
        ok &&
        header.alg === 'EdDSA' &&
        header.kid === key.id &&
        claims.sub === key.id &&
        claims.iss === 'cdp' &&
        // The docs show one `uri`; Coinbase's own helper writes `uris`, a list of one.
        (claims.uri === `${req.method} ${host()}${path}` || (Array.isArray(claims.uris) && claims.uris.length === 1 && claims.uris[0] === `${req.method} ${host()}${path}`)) &&
        claims.exp > now &&
        claims.nbf <= now + 5
      );
    } catch {
      return false;
    }
  };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', handle.url).pathname;
    const text = (await readBody(req)).toString('utf8');
    const body = text === '' ? undefined : JSON.parse(text);
    requests.push({ method: req.method ?? '', path, headers: req.headers, body });
    if (handle.down) return res.destroy();
    if (!authorised(req, path)) {
      handle.authFailures += 1;
      return json(res, 401, { errorMessage: 'unauthorised' });
    }
    handle.onRequest?.(path, body);
    if (req.method === 'GET' && path === '/supported') return json(res, 200, await facilitator.getSupported());
    if (req.method === 'POST' && path === '/verify') {
      if (handle.verifyDelayMs) await new Promise((resolve) => setTimeout(resolve, handle.verifyDelayMs));
      const said = handle.verifyAnswer?.(body);
      if (said) {
        facilitator.verifyCalls += 1;
        return own(res, said);
      }
      if (handle.lenient) {
        facilitator.verifyCalls += 1;
        return json(res, 200, { isValid: true, payer: body.paymentPayload.payload.authorization.from });
      }
      return json(res, 200, await facilitator.verify(body.paymentPayload, body.paymentRequirements));
    }
    if (req.method === 'POST' && path === '/settle') {
      facilitator.settleCalls += 1;
      if (handle.settleDelayMs) await new Promise((resolve) => setTimeout(resolve, handle.settleDelayMs));
      const said = handle.settleAnswer?.(body);
      if (said) return own(res, said);
      const auth: Auth = body.paymentPayload.payload.authorization;
      if (handle.claimTransaction) return json(res, 200, { success: true, transaction: handle.claimTransaction, network: NETWORK.id, payer: auth.from });
      if (handle.settleFails) return json(res, 200, { success: false, errorReason: 'insufficient_funds', transaction: '', network: NETWORK.id, payer: auth.from });
      if (handle.settleThenFail) {
        try {
          chain.execute(auth);
        } catch {
          // already used: it fails all the same
        }
        return json(res, 200, { success: false, errorReason: 'unexpected_settle_error', transaction: '', network: NETWORK.id, payer: auth.from });
      }
      try {
        const transaction = chain.execute(auth);
        return json(res, 200, { success: true, transaction, network: NETWORK.id, payer: auth.from });
      } catch (error) {
        return json(res, 200, { success: false, errorReason: 'invalid_transaction_state', errorMessage: (error as Error).message, transaction: '', network: NETWORK.id, payer: auth.from });
      }
    }
    json(res, 404, { errorMessage: 'not found' });
  });
  handle.url = await listen(server);
  return handle;
}
export type Facilitator = Awaited<ReturnType<typeof startFacilitator>>;

/** What the buyer saw in the 402 answer, as the official package writes it. */
export interface Requirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

export interface Tamper {
  /** Changes to the authorisation that is signed. */
  auth?: Partial<Auth>;
  /** Changes made to the authorisation after signing: what a forger sends. */
  afterSigning?: Partial<Auth>;
  /** Changes to `accepted`, the requirements the buyer says it is paying. */
  accepted?: Partial<Requirements>;
  /** Signs with this account instead of the payer's own. */
  signer?: PrivateKeyAccount;
  /** Replaces the signature outright. */
  signature?: string;
  /** The payload's version. */
  x402Version?: number;
  /** The EIP-712 domain to sign over, instead of the token's. */
  domain?: Partial<{ name: string; version: string; chainId: number; verifyingContract: `0x${string}` }>;
  /** The payment's `extensions`, as a client that echoes the 402's would send them. Left out, the payment has none. */
  extensions?: Record<string, unknown>;
}

/** A buyer that signs payments by hand, so a test can tamper with any part of one. */
export function buyer(account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey())) {
  return {
    account,
    address: account.address,
    /** A PAYMENT-SIGNATURE header for these requirements. Valid for 60 seconds from now, unless tampered with. */
    async pay(requirements: Requirements, tamper: Tamper = {}): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const auth: Auth = {
        from: account.address,
        to: requirements.payTo,
        value: requirements.amount,
        validAfter: String(now - 5),
        validBefore: String(now + 60),
        nonce: `0x${randomBytes(32).toString('hex')}`,
        ...tamper.auth,
      };
      const domain = {
        name: String(requirements.extra.name),
        version: String(requirements.extra.version),
        chainId: NETWORK.chainId,
        verifyingContract: requirements.asset as `0x${string}`,
        ...tamper.domain,
      };
      const signature =
        tamper.signature ??
        (await (tamper.signer ?? account).signTypedData({
          domain,
          types: AUTHORIZATION_TYPES,
          primaryType: 'TransferWithAuthorization',
          message: {
            from: auth.from as `0x${string}`,
            to: auth.to as `0x${string}`,
            value: BigInt(auth.value),
            validAfter: BigInt(auth.validAfter),
            validBefore: BigInt(auth.validBefore),
            nonce: auth.nonce as `0x${string}`,
          },
        }));
      return encodePaymentSignatureHeader({
        x402Version: tamper.x402Version ?? 2,
        accepted: { ...requirements, ...tamper.accepted },
        payload: { signature, authorization: { ...auth, ...tamper.afterSigning } },
        ...(tamper.extensions ? { extensions: tamper.extensions } : {}),
      } as any);
    },
  };
}
export type Buyer = ReturnType<typeof buyer>;

/**
 * The chain as read at its finalised block, over the fake chain. A
 * settlement counts once it is at least `behind` seconds old in chain time:
 * with `behind` at 0 the finalised block is the latest one. Set `fails` to
 * have every read throw, as an endpoint that cannot be reached.
 */
export class FinalisedChain implements ChainReader {
  readonly chain: FakeChain;
  /** How far the finalised block trails the latest, in chain seconds. */
  behind = 0;
  fails = false;
  reads = 0;
  constructor(chain: FakeChain) {
    this.chain = chain;
  }
  private get time() {
    return this.chain.now - this.behind;
  }
  private settled(authorizer: string, nonce: string) {
    const found = this.chain.settlements.get(`${authorizer.toLowerCase()}:${nonce.toLowerCase()}`);
    return found && found.at <= this.time ? found : undefined;
  }
  private read() {
    this.reads += 1;
    if (this.fails) throw new Error('rpc: the endpoint cannot be reached');
  }
  async authorizationUsed(_token: string, authorizer: string, nonce: string) {
    this.read();
    return this.settled(authorizer, nonce) !== undefined;
  }
  async latestBlockTime() {
    this.read();
    return this.time;
  }
  async findAuthorizationUse(_token: string, authorizer: string, nonce: string, fromTime: number, toTime: number) {
    this.read();
    const found = this.settled(authorizer, nonce);
    return found && found.at >= fromTime && found.at <= toTime ? (found.hash as `0x${string}`) : undefined;
  }
  async authorizationUseIn(_token: string, authorizer: string, nonce: string, transaction: string) {
    this.read();
    return this.settled(authorizer, nonce)?.hash === transaction.toLowerCase();
  }
  async transferIn(token: string, from: string, to: string, value: string, nonce: string, transaction: string) {
    this.read();
    const auth = this.chain.executed.get(transaction.toLowerCase());
    if (!auth || this.settled(auth.from, auth.nonce)?.hash !== transaction.toLowerCase()) return undefined;
    return this.chain.transferIn(token, from, to, value, nonce, transaction);
  }
  /** A refund's transfer, once the finalised block has reached it. Before that there is no receipt for it. */
  async transferTo(token: string, to: string, value: string, transaction: string) {
    this.read();
    const moved = this.chain.received.get(transaction.toLowerCase());
    if (!moved || moved.at > this.time) return 'no_receipt' as const;
    return this.chain.transferTo(token, to, value, transaction);
  }
}
