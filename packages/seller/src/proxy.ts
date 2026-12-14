/**
 * The seller's proxy (docs/seller.md sections 2, 5 and 6): a plain
 * `node:http` server in front of any HTTP API.
 *
 *   a listed free route    passed to the API and back, untouched
 *   a listed priced route  402 without a payment; with one, the proxy's own
 *                          checks, then the facilitator, then the API, in
 *                          the route's order of work
 *   anything else          404, and the API never sees it
 *
 * The protocol is the official packages': `x402HTTPResourceServer` builds
 * the 402 answer through the `HTTPAdapter` below, `x402ResourceServer`
 * builds each route's requirements and settles, `HTTPFacilitatorClient`
 * talks to the facilitator, and `ExactEvmScheme` is the scheme. The proxy
 * decodes the payment itself and runs its checks between the packages'
 * calls, so that nothing a facilitator says is asked before them.
 *
 * Order of work for a priced route:
 *
 *   authorization (default)  checks, reserve, /verify, call the API and hold
 *                            its answer, /settle, read the transfer, send.
 *                            An API that fails is passed back uncharged:
 *                            /settle is never asked.
 *   upfront                  checks, reserve, /verify, /settle, read the
 *                            transfer, then call the API and send.
 *
 * Delivery: under `included` (the default) the answer is sent only once the
 * proxy's own read of the settling transaction's receipt shows the exact
 * transfer to the seller, in a transaction not counted for another sale.
 * Under `facilitator`, on the facilitator's word.
 *
 * Kept in memory in this step: the reservation of each authorisation (one
 * authorisation is one sale, for the life of the process) and the
 * transactions counted. The sales ledger, which makes both survive a
 * restart, and the confirmation at the finalised block, are step 4.6.3.
 *
 * The proxy holds no key and refuses to start beside one. It never logs a
 * header, a query, a body or a credential: only methods, paths, statuses
 * and sale ids.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { saleIdFor } from '@withanchor/core';
import type { ChainReader, TransferFound } from '@withanchor/x402';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, PAYMENT_REQUIRED_CACHE_CONTROL } from '@x402/core/http';
import { HTTPFacilitatorClient, x402HTTPResourceServer, x402ResourceServer, type HTTPAdapter, type HTTPRequestContext, type RouteConfig } from '@x402/core/server';
import { VerifyError } from '@x402/core/types';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { coinbaseAuthHeaders } from './cdp.ts';
import { checkPayment } from './checks.ts';
import { BUYER_VALIDITY_SECONDS, RECEIPT_SECONDS, routeFor, SETTLE_SECONDS, WALLET_VARIABLES, type SellerConfig, type SellerRoute } from './config.ts';
import { BodyTooLarge, callAndHold, callAndStream, headersForApi, headersFromApi, readRequestBody } from './forward.ts';

type Env = Readonly<Record<string, string | undefined>>;

export interface StartOptions {
  /** Where the API's credential, Coinbase's credential and any wallet key would be. Read once, at start. */
  env: Env;
  /**
   * For tests: the address of the facilitator to call instead of the named
   * one's. Everything else about the named facilitator still holds,
   * Coinbase's credential included. `sell start` never sets it.
   */
  facilitatorUrl?: string;
  /** Reads a transaction's receipt for the `included` delivery. Default: the network's public endpoint, at the latest block. */
  chain?: Pick<ChainReader, 'transferIn'>;
  /** Where the proxy's lines go. Default: standard error. */
  log?: (line: string) => void;
  /** The time, in seconds. Default: this machine's clock. */
  now?: () => number;
  /** For tests: shorter limits for settling and for the receipt read, in milliseconds. */
  limits?: { settleMs?: number; receiptMs?: number };
}

export interface RunningSeller {
  /** `http://<host>:<port>`, with no trailing slash. */
  url: string;
  server: Server;
  /** Whether the facilitator has answered and priced routes are open. */
  ready(): boolean;
  close(): Promise<void>;
}

/** The proxy must not start. The message is safe to print. */
export class SellerStartRefused extends Error {}

/** Answers to a buyer that are the proxy's own. */
const PAYMENT_UNAVAILABLE = 'payment unavailable: the facilitator is not answering. Nothing was charged and the API was not called';

/** Paths that could reach somewhere else once the API normalises them. Refused before any route is matched. */
function unsafePath(path: string): boolean {
  if (!path.startsWith('/') || path.includes('\\') || path.includes('//')) return true;
  if (/%(2e|2f|5c|00)/i.test(path)) return true;
  return path.split('/').some((segment) => segment === '.' || segment === '..');
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers });
  res.end(text);
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/** Start the proxy for a checked configuration. Refuses with `SellerStartRefused`. */
export async function startSeller(config: SellerConfig, options: StartOptions): Promise<RunningSeller> {
  const { env } = options;
  const log = options.log ?? ((line: string) => console.error(line));
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const settleMs = options.limits?.settleMs ?? SETTLE_SECONDS * 1000;
  const receiptMs = options.limits?.receiptMs ?? RECEIPT_SECONDS * 1000;

  // No key, anywhere in reach. The value is never read, quoted or checked for shape.
  for (const name of WALLET_VARIABLES) {
    if (env[name] !== undefined) {
      throw new SellerStartRefused(`${name} is set where the proxy starts. The proxy holds the receiving address only and never a key; it does not start beside one. Remove ${name} from its environment`);
    }
  }

  // The API's own credential: read once, here, and held only in this closure.
  const apiHeaders: Record<string, string> = {};
  for (const [header, variable] of Object.entries(config.upstream.headersFromEnv)) {
    const value = env[variable];
    if (value === undefined || value === '') throw new SellerStartRefused(`upstream.headersFromEnv names ${variable}, and it is not set where the proxy starts`);
    apiHeaders[header] = value;
  }

  const facilitatorUrl = options.facilitatorUrl ?? config.facilitator.url;
  let createAuthHeaders: Awaited<ReturnType<typeof coinbaseAuthHeaders>> | undefined;
  if (config.facilitator.use === 'coinbase') {
    try {
      createAuthHeaders = await coinbaseAuthHeaders(facilitatorUrl, env);
    } catch (error) {
      throw new SellerStartRefused((error as Error).message);
    }
  }
  const facilitator = new HTTPFacilitatorClient({ url: facilitatorUrl, timeoutMs: settleMs, ...(createAuthHeaders ? { createAuthHeaders } : {}) });
  const resourceServer = new x402ResourceServer(facilitator).register(config.network.id as `${string}:${string}`, new ExactEvmScheme());

  let chain = options.chain;
  if (!chain) {
    const { rpcChainReader } = await import('@withanchor/x402');
    // At the latest block: this read decides delivery, and a finalised block trails by minutes on Base.
    chain = rpcChainReader(config.network.rpcUrl, { chainId: config.network.chainId, chainName: config.network.name, logRange: config.network.logRange, blockTag: 'latest' });
  }
  const transferIn = chain.transferIn?.bind(chain);
  if (config.delivery === 'included' && !transferIn) throw new SellerStartRefused('delivery "included" needs a chain reader that reads a transaction\'s receipt');

  const refundText = `Refunds: ${config.refunds.terms} Ask within ${config.refunds.windowDays} days: ${config.refunds.contact}`;
  /** What the package is told about each priced route: one route, matching any path, because the proxy has already matched it. */
  const routeConfig = (route: SellerRoute): RouteConfig => ({
    accepts: {
      scheme: 'exact',
      network: config.network.id as `${string}:${string}`,
      payTo: config.payTo,
      price: { amount: route.amount!, asset: config.network.token.address, extra: { name: config.network.token.eip712Name, version: config.network.token.eip712Version } },
      maxTimeoutSeconds: BUYER_VALIDITY_SECONDS,
      ...(route.flow === 'upfront' ? { extra: { paymentFlow: 'upfront' } } : {}),
    },
    description: route.description ? `${route.description} ${refundText}` : refundText,
    ...(route.mimeType ? { mimeType: route.mimeType } : {}),
    extensions: { anchor: { refunds: config.refunds, delivery: config.delivery, flow: route.flow } },
  });
  const priced = config.routes.filter((route) => !route.free);
  const httpServers = new Map(priced.map((route) => [route, new x402HTTPResourceServer(resourceServer, routeConfig(route))]));

  // The facilitator's list of what it supports is needed to build any 402.
  // Asked at start; while it does not answer, priced routes answer 503 and
  // it is asked again, at most every few seconds.
  let ready = false;
  let lastTry = 0;
  let trying: Promise<boolean> | undefined;
  const initialise = (): Promise<boolean> => {
    if (ready) return Promise.resolve(true);
    if (trying) return trying;
    if (Date.now() - lastTry < 2000 && lastTry !== 0) return Promise.resolve(false);
    lastTry = Date.now();
    trying = (async () => {
      try {
        for (const server of httpServers.values()) await server.initialize();
        ready = true;
        log(`anchor seller: the facilitator (${config.facilitator.use}) answered; priced routes are open`);
      } catch (error) {
        log(`anchor seller: the facilitator (${config.facilitator.use}) did not answer (${errorName(error)}); priced routes answer 503 until it does`);
      }
      trying = undefined;
      return ready;
    })();
    return trying;
  };

  /** Authorisations held by this process: one authorisation is one sale, whatever became of it. */
  const reserved = new Set<string>();
  /** Transactions counted for a sale, so one transaction never pays for two. */
  const counted = new Map<string, string>();

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`anchor seller: ${req.method} ${pathOf(req)} failed inside the proxy (${errorName(error)})`);
      if (!res.headersSent) json(res, 500, { error: 'the proxy failed; nothing was charged' });
      else res.destroy();
    });
  });

  const pathOf = (req: IncomingMessage) => (req.url ?? '/').split('?')[0]!;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const target = req.url ?? '/';
    const path = target.split('?')[0]!;
    if (unsafePath(path)) return json(res, 400, { error: 'this path is not taken here' });
    const route = routeFor(config, method, path);
    if (!route) {
      log(`anchor seller: ${method} ${path} 404 (not a listed route)`);
      return json(res, 404, { error: 'not found' });
    }
    let body: Buffer;
    try {
      body = await readRequestBody(req, config.upstream.maxRequestBytes);
    } catch (error) {
      if (error instanceof BodyTooLarge) return json(res, 413, { error: `the request body is larger than ${config.upstream.maxRequestBytes} bytes` }, { connection: 'close' });
      throw error;
    }
    const call = (extra: Record<string, string>) => ({
      url: config.upstream.url + target,
      method,
      headers: headersForApi(req.headers, { ...apiHeaders, ...extra }),
      body,
      timeoutMs: config.upstream.timeoutSeconds * 1000,
    });

    if (route.free) {
      const result = await callAndStream(call({}), res);
      if ('why' in result) json(res, result.why === 'timeout' ? 504 : 502, { error: result.why === 'timeout' ? 'the API did not answer in time' : 'the API could not be reached' });
      log(`anchor seller: ${method} ${path} ${'status' in result ? result.status : result.why} (free)`);
      return;
    }

    if (!(await initialise())) {
      log(`anchor seller: ${method} ${path} 503 (the facilitator is not answering)`);
      return json(res, 503, { error: PAYMENT_UNAVAILABLE }, { 'retry-after': '10' });
    }
    const httpServer = httpServers.get(route)!;
    const header = typeof req.headers['payment-signature'] === 'string' ? req.headers['payment-signature'] : undefined;
    const adapter: HTTPAdapter = {
      // The package never sees a payment header: the proxy decodes and checks it itself.
      getHeader: (name) => {
        const lower = name.toLowerCase();
        if (lower === 'payment-signature' || lower === 'x-payment') return undefined;
        const value = req.headers[lower];
        return Array.isArray(value) ? value.join(', ') : value;
      },
      getMethod: () => method,
      getPath: () => path,
      getUrl: () => `http://${req.headers.host ?? `${config.listen.host}:${config.listen.port}`}${path}`,
      getAcceptHeader: () => String(req.headers.accept ?? ''),
      getUserAgent: () => String(req.headers['user-agent'] ?? ''),
    };
    const context: HTTPRequestContext = { adapter, path, method };

    if (header === undefined) {
      const result = await httpServer.processHTTPRequest(context);
      if (result.type !== 'payment-error') throw new Error(`the package did not ask for payment on a priced route (${result.type})`);
      const { status, headers, body: answer, isHtml } = result.response;
      const text = isHtml ? String(answer) : JSON.stringify(answer ?? {});
      res.writeHead(status, { ...headers, 'content-length': String(Buffer.byteLength(text)) });
      res.end(text);
      log(`anchor seller: ${method} ${path} ${status} (no payment)`);
      return;
    }

    // The requirements and the resource, as the package builds them, for any 402 below.
    const options = { scheme: 'exact', ...(routeConfig(route).accepts as object) } as never;
    const requirements = await resourceServer.buildPaymentRequirementsFromOptions([options], context);
    const declared = routeConfig(route);
    const resource = { url: adapter.getUrl(), description: declared.description ?? '', mimeType: declared.mimeType ?? '' };
    const paymentRequired = async (reason: string, saleId?: string) => {
      const answer = await resourceServer.createPaymentRequiredResponse(requirements, resource, reason, declared.extensions);
      json(res, 402, { error: reason }, { 'payment-required': encodePaymentRequiredHeader(answer), 'cache-control': PAYMENT_REQUIRED_CACHE_CONTROL });
      log(`anchor seller: ${method} ${path} 402 (${reason.split(':')[0]})${saleId ? ` ${saleId}` : ''}`);
    };

    let payment;
    try {
      payment = decodePaymentSignatureHeader(header);
    } catch {
      return paymentRequired('invalid_payment: the PAYMENT-SIGNATURE header does not hold a payment');
    }
    // Checks 1 to 6.
    const checked = await checkPayment(payment, route, config, now());
    if (!checked.ok) return paymentRequired(checked.reason);
    // Check 7, and the reservation, in one turn: nothing runs between them.
    if (reserved.has(checked.key)) return paymentRequired('authorization_already_used: this authorisation was already offered here; a payment buys one call');
    reserved.add(checked.key);
    const saleId = saleIdFor(checked.key);

    const matched = resourceServer.findMatchingRequirements(requirements, payment);
    if (!matched) return paymentRequired('invalid_payment: the payment does not accept this route\'s requirements', saleId);

    // The facilitator's /verify, in both orders of work.
    let verified;
    try {
      verified = await facilitator.verify(payment, matched);
    } catch (error) {
      if (error instanceof VerifyError) return paymentRequired(`${error.invalidReason ?? 'invalid_payment'}: the facilitator refused the payment`, saleId);
      log(`anchor seller: ${method} ${path} 503 (the facilitator did not verify: ${errorName(error)}) ${saleId}`);
      return json(res, 503, { error: PAYMENT_UNAVAILABLE }, { 'retry-after': '10' });
    }
    if (!verified.isValid) return paymentRequired(`${verified.invalidReason ?? 'invalid_payment'}: the facilitator refused the payment`, saleId);

    const forApi = () => call({ 'Anchor-Sale': saleId });
    const hold = () => callAndHold({ ...forApi(), maxBytes: config.upstream.maxResponseBytes });
    const transport = { request: context };

    /** Settle once. Undefined when the money is not shown to have moved to the seller: the answer must not be sent. */
    const settle = async (phase: 'after-handler' | 'before-handler'): Promise<Record<string, string> | undefined> => {
      let settled;
      try {
        // No response headers are passed: an API must not be able to change what is settled.
        settled = await httpServer.processSettlement(payment, matched, declared.extensions, transport, undefined, undefined, phase);
      } catch (error) {
        await paymentRequired(`settlement_unknown: the facilitator did not answer the settlement (${errorName(error)}). Nothing was delivered`, saleId);
        return undefined;
      }
      if (!settled.success) {
        await paymentRequired(`${settled.errorReason}: the facilitator did not settle. Nothing was delivered`, saleId);
        return undefined;
      }
      const transaction = String(settled.transaction ?? '');
      if (config.delivery === 'facilitator') return settled.headers;
      if (!/^0x[0-9a-fA-F]{64}$/.test(transaction)) {
        await paymentRequired('settlement_unconfirmed: the facilitator named no transaction. Nothing was delivered', saleId);
        return undefined;
      }
      const other = counted.get(transaction.toLowerCase());
      if (other !== undefined && other !== saleId) {
        await paymentRequired('settlement_unconfirmed: the transaction the facilitator named already paid for another sale. Nothing was delivered', saleId);
        return undefined;
      }
      let found: TransferFound | undefined;
      try {
        found = await withTimeout(transferIn!(config.network.token.address, checked.authorization.from, config.payTo, route.amount!, checked.authorization.nonce, transaction as `0x${string}`), receiptMs);
      } catch {
        await paymentRequired('settlement_unconfirmed: the transaction could not be read from the chain in time. Nothing was delivered', saleId);
        return undefined;
      }
      if (!found) {
        await paymentRequired('settlement_unconfirmed: the transaction does not show this payment reaching the seller. Nothing was delivered', saleId);
        return undefined;
      }
      counted.set(transaction.toLowerCase(), saleId);
      return settled.headers;
    };

    const send = (answer: { status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }, paymentHeaders: Record<string, string>) => {
      res.writeHead(answer.status, { ...headersFromApi(answer.headers, true), ...paymentHeaders, 'content-length': String(answer.body.length) });
      res.end(answer.body);
    };
    const apiFailed = (why: 'timeout' | 'too_large' | 'unreachable') =>
      why === 'timeout'
        ? json(res, 504, { error: 'the API did not answer in time' })
        : why === 'too_large'
          ? json(res, 502, { error: `the API's answer is larger than ${config.upstream.maxResponseBytes} bytes` })
          : json(res, 502, { error: 'the API could not be reached' });

    if (route.flow === 'authorization') {
      const answer = await hold();
      if (!answer.ok) {
        apiFailed(answer.why);
        log(`anchor seller: ${method} ${path} ${answer.why} from the API; not settled, nothing charged ${saleId}`);
        return;
      }
      if (answer.status >= 400) {
        // The API's own failure, passed back as it is. Settle is never asked.
        send(answer, {});
        log(`anchor seller: ${method} ${path} ${answer.status} from the API; not settled, nothing charged ${saleId}`);
        return;
      }
      const paid = await settle('after-handler');
      if (!paid) return;
      send(answer, paid);
      log(`anchor seller: ${method} ${path} ${answer.status} delivered ${saleId}`);
      return;
    }

    // upfront: settle first, then call the API.
    const paid = await settle('before-handler');
    if (!paid) return;
    const answer = await hold();
    if (!answer.ok) {
      apiFailed(answer.why);
      log(`anchor seller: ${method} ${path} ${answer.why} from the API after settling: paid and not delivered ${saleId}`);
      return;
    }
    send(answer, paid);
    log(`anchor seller: ${method} ${path} ${answer.status} ${answer.status >= 400 ? 'from the API after settling: paid and not delivered' : 'delivered'} ${saleId}`);
  }

  await initialise();
  server.listen(config.listen.port, config.listen.host);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address() as AddressInfo;
  const url = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;
  log(`anchor seller: listening on ${url}, in front of the API, on ${config.network.name}, paid to ${config.payTo}, through ${config.facilitator.use}${options.facilitatorUrl ? ' (address replaced for a test)' : ''}`);
  return {
    url,
    server,
    ready: () => ready,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A name for an error, safe to log: its class, never its message. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : 'unknown error';
}
