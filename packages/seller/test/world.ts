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
 *
 * Real: the proxy, the official x402 packages inside it, EIP-712 signing,
 * HTTP. Faked: the facilitators and the chain. No network is touched.
 */
import { generateKeyPairSync, randomBytes, verify as verifySignature, type KeyObject } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { AUTHORIZATION_TYPES, networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, type Auth } from '@withanchor/x402/testing';

export const NETWORK = networkNamed('base-sepolia');
export const USDC = NETWORK.token.address;

const listen = async (server: Server): Promise<string> => {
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
    answer: undefined as undefined | ((request: ApiRequest) => ApiAnswer),
    close: () => shut(server),
  };
  const server = createServer(async (req, res) => {
    const request = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: await readBody(req) };
    requests.push(request);
    const answer = api.answer?.(request) ?? { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: 42, path: request.url }) };
    if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
    res.writeHead(answer.status, answer.headers ?? {});
    res.end(answer.body ?? '');
  });
  api.url = await listen(server);
  return api;
}
export type Api = Awaited<ReturnType<typeof startApi>>;

/** A made-up CDP API key: an Ed25519 key, written as Coinbase writes one (base64 of the seed and the public key). Opens nothing. */
export function madeUpCdpKey(): { id: string; secret: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { id: `made-up-key-${randomBytes(4).toString('hex')}`, secret: Buffer.concat([seed, raw]).toString('base64'), publicKey };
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
 */
export async function startFacilitator(options: { cdpKey?: { id: string; publicKey: KeyObject } } = {}) {
  const chain = new FakeChain();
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
    /** Set to hold /settle open for this long before answering. */
    settleDelayMs: 0,
    authFailures: 0,
    count: (path: string) => requests.filter((r) => r.path === path).length,
    close: () => shut(server),
  };
  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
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
    if (req.method === 'GET' && path === '/supported') return json(res, 200, await facilitator.getSupported());
    if (req.method === 'POST' && path === '/verify') {
      if (handle.lenient) {
        facilitator.verifyCalls += 1;
        return json(res, 200, { isValid: true, payer: body.paymentPayload.payload.authorization.from });
      }
      return json(res, 200, await facilitator.verify(body.paymentPayload, body.paymentRequirements));
    }
    if (req.method === 'POST' && path === '/settle') {
      facilitator.settleCalls += 1;
      if (handle.settleDelayMs) await new Promise((resolve) => setTimeout(resolve, handle.settleDelayMs));
      const auth: Auth = body.paymentPayload.payload.authorization;
      if (handle.claimTransaction) return json(res, 200, { success: true, transaction: handle.claimTransaction, network: NETWORK.id, payer: auth.from });
      if (handle.settleFails) return json(res, 200, { success: false, errorReason: 'insufficient_funds', transaction: '', network: NETWORK.id, payer: auth.from });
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
      } as any);
    },
  };
}
export type Buyer = ReturnType<typeof buyer>;
