/**
 * `sell check`: can a buyer Anchor did not write pay each priced route?
 *
 * For each priced route it sends one unpaid request to the seller, as a
 * buyer would, and hands the answer to the official x402 client
 * (`x402Client` and `x402HTTPClient` of `@x402/core`, with the `exact`
 * scheme of `@x402/evm`). The route can be paid when that client reads the
 * terms and builds a signed payment from them, and when what it would pay
 * is what the configuration says: the price, the token, the network and the
 * receiving address.
 *
 * Nothing is paid and nothing is sent after the first request. The payment
 * the client builds is signed with a key made for this one check, in
 * memory, for an address that holds nothing; the payment is dropped where
 * it is built and never leaves this process, and the key is never printed,
 * stored or returned.
 *
 * For a configuration with `mpp`, the same answer is also read for its MPP
 * challenge, and the challenge is held against the configuration: a charge
 * on Tempo, for the route's price in the network's token, to the address
 * the file names, on the network's chain, with the buyer paying its own
 * fee, and not expired. Nothing is signed for it. The reference client,
 * `mppx`, is not a dependency of Anchor, so this part does not show that it
 * can pay: the seller's tests do that, against one pinned version.
 *
 * The seller's answer is read as data. Its text is cut and cleaned before
 * it is shown, and nothing in it is followed.
 */
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { BAZAAR, declarationFor, readRouteSchemas, SchemaRefused } from './bazaar.ts';
import type { SellerConfig, SellerRoute } from './config.ts';
import { parseChallenges } from './mpp-wire.ts';

/** How long one route's answer is waited for, in milliseconds. */
export const CHECK_TIMEOUT_MS = 10_000;
/**
 * What nginx takes of an answer's headers from the server behind it unless
 * it is told otherwise (`proxy_buffer_size`, one memory page). An answer
 * with more is turned into a 502 there.
 */
export const FRONT_SERVER_HEADER_BYTES = 4096;

/** What a 402 answer's MPP challenge is, held against the configuration. */
export interface MppRouteCheck {
  /**
   * offered      the answer carries a challenge for a charge on Tempo, for
   *              what the configuration says
   * differs      it carries one for other terms, or one no buyer can pay
   * not_offered  it carries no challenge for a charge on Tempo
   * unreadable   it carries one that cannot be read
   */
  result: 'offered' | 'differs' | 'not_offered' | 'unreadable';
  /** Why, in one line, when it is not `offered`. */
  reason?: string;
}

export interface RouteCheck {
  route: SellerRoute;
  /** The request that was sent: the route's method, and its path with a made-up last part where it ends in `/*`. */
  asked: { method: string; path: string };
  /**
   * payable      the official client read the terms and built a payment for
   *              what the configuration says
   * differs      it built one, for other terms than the configuration's
   * not_payable  the answer is not one the official client can pay
   * no_answer    nothing answered
   */
  result: 'payable' | 'differs' | 'not_payable' | 'no_answer';
  /** Why, in one line, when it is not `payable`. */
  reason?: string;
  /** The answer's status, when there was one. */
  status?: number;
  /** The size of the answer's headers, in bytes, when there was one. */
  headerBytes?: number;
  /** How the answer says the route is called, in a few words; undefined when it does not say. */
  declares?: string;
  /** What is worth fixing and does not stop a buyer paying. */
  notes: string[];
  /** The answer's MPP challenge, for a configuration with `mpp` and an answer that is a 402. */
  mpp?: MppRouteCheck;
}

export interface CheckOptions {
  /** Where the seller answers: its own address, or the public one in front of it. No trailing slash. */
  url: string;
  /** For tests. Default: the global fetch. */
  fetch?: typeof fetch;
  /** Default `CHECK_TIMEOUT_MS`. */
  timeoutMs?: number;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Text from the seller's answer or from a package's error, made safe to print on one line. */
function shown(value: unknown, most = 200): string {
  const text = String(value).replace(/[^\x20-\x7e]/g, '?');
  return text.length > most ? `${text.slice(0, most)}...` : text;
}

/** The path one unpaid request is sent to: the route's own, with a made-up last part where it takes any. */
export function checkPath(route: SellerRoute): string {
  return route.path.endsWith('/*') ? `${route.path.slice(0, -1)}check` : route.path;
}

/** How a 402 answer says the route is called, from its `bazaar` extension. */
function declared(extensions: unknown): { method: string; said: string } | undefined {
  const bazaar = isObject(extensions) ? extensions[BAZAAR] : undefined;
  const info = isObject(bazaar) ? bazaar.info : undefined;
  const input = isObject(info) ? info.input : undefined;
  if (!isObject(input) || typeof input.method !== 'string') return undefined;
  const schema = isObject(bazaar) && isObject(bazaar.schema) && isObject(bazaar.schema.properties) ? bazaar.schema.properties : {};
  const inputSchema = isObject(schema.input) && isObject(schema.input.properties) ? schema.input.properties : {};
  const body = 'body' in input;
  const shape = inputSchema[body ? 'body' : 'queryParams'];
  const hasInput = isObject(shape) && isObject(shape.properties) && Object.keys(shape.properties).length > 0;
  const hasOutput = isObject(info) && isObject(info.output);
  const method = shown(input.method, 10);
  return { method: input.method, said: [method, ...(hasInput ? [body ? "the body's schema" : "the query's schema"] : []), ...(hasOutput ? ["the answer's schema and an example"] : [])].join(', ') };
}

/** The most of a `WWW-Authenticate` value, and of the request inside a challenge, that is read. */
const MAX_CHALLENGE_CHARS = 8192;

/**
 * The MPP challenge of a 402 answer, held against the configuration. Reads
 * the header and nothing else; never throws for anything the seller sends.
 */
function checkMppChallenge(mpp: NonNullable<SellerConfig['mpp']>, route: SellerRoute, header: string | null, nowMs: number): MppRouteCheck {
  const none =
    'the 402 answer has no MPP challenge. A seller offers none while its Tempo endpoint is not answering for the right chain, and a seller started without "mpp" offers none; a front server may also be removing the WWW-Authenticate header';
  if (header === null) return { result: 'not_offered', reason: none };
  if (header.length > MAX_CHALLENGE_CHARS) return { result: 'unreadable', reason: `the WWW-Authenticate header is longer than ${MAX_CHALLENGE_CHARS} characters` };
  const challenges = parseChallenges(header);
  if (challenges.length === 0) return { result: 'not_offered', reason: none };
  const challenge = challenges.find((one) => one.method === 'tempo' && one.intent === 'charge');
  if (challenge === undefined) {
    const offered = challenges.map((one) => `${shown(one.method ?? '?', 20)} ${shown(one.intent ?? '?', 20)}`).join(', ');
    return { result: 'not_offered', reason: `the 402 answer offers ${offered} over MPP, and no charge on tempo` };
  }
  for (const name of ['id', 'realm', 'request', 'expires'] as const) {
    if (typeof challenge[name] !== 'string' || challenge[name]!.length === 0) return { result: 'unreadable', reason: `the MPP challenge has no ${name}` };
  }
  let terms: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(challenge.request!)) throw new Error('not base64url');
    terms = JSON.parse(Buffer.from(challenge.request!, 'base64url').toString('utf8'));
  } catch {
    terms = undefined;
  }
  if (!isObject(terms)) return { result: 'unreadable', reason: 'the request in the MPP challenge is not base64url JSON' };
  const details = isObject(terms.methodDetails) ? terms.methodDetails : {};
  const said = { amount: route.mppAmount!, currency: mpp.network.token.address, recipient: mpp.payTo, chainId: String(mpp.network.chainId) };
  const offered = { amount: terms.amount, currency: terms.currency, recipient: terms.recipient, chainId: details.chainId };
  const names = { amount: "amount, in the token's smallest unit", currency: 'token', recipient: 'receiving address', chainId: 'chain' } as const;
  for (const field of Object.keys(said) as Array<keyof typeof said>) {
    const value = typeof offered[field] === 'string' || typeof offered[field] === 'number' ? String(offered[field]) : '';
    const same = field === 'currency' || field === 'recipient' ? value.toLowerCase() === said[field].toLowerCase() : value === said[field];
    if (!same) {
      return { result: 'differs', reason: `the ${names[field]} in the MPP challenge is ${value === '' ? 'not given' : shown(value, 80)}, and the configuration says ${said[field]}. Is this the seller this file describes, started from this file?` };
    }
  }
  // The seller holds no key: a challenge that says the seller pays the fee is one it cannot keep.
  if (details.feePayer === true) return { result: 'differs', reason: 'the MPP challenge says the seller pays the fee, and an Anchor seller holds no key to pay one with' };
  const expires = Date.parse(challenge.expires!);
  if (!Number.isFinite(expires) || expires <= nowMs) return { result: 'differs', reason: `the MPP challenge has expired, or does not say when it does (expires: ${shown(challenge.expires, 40)})` };
  return { result: 'offered' };
}

const STATUS_HINTS: Record<number, string> = {
  404: 'the route is not served there',
  429: 'too many requests from here: wait and check again',
  502: 'a front server could not pass the seller\'s answer on. Its headers may be more than the front server takes',
  503: 'the seller is not taking payments now: its facilitator has not answered, or it has stopped',
};

/** Check one priced route. Never throws for anything the seller or the network does. */
async function checkRoute(config: SellerConfig, route: SellerRoute, index: number, options: CheckOptions): Promise<RouteCheck> {
  const asked = { method: route.method, path: checkPath(route) };
  const notes: string[] = [];
  // What the configuration names and the seller would leave out, read here from the same files.
  try {
    for (const problem of declarationFor(route, readRouteSchemas(config.file, route, `routes[${index}]`)).problems) notes.push(problem);
  } catch (error) {
    if (!(error instanceof SchemaRefused)) throw error;
    notes.push(`${error.message}. The seller does not start with it`);
  }

  let response: Response;
  let text: string;
  try {
    response = await (options.fetch ?? fetch)(options.url + asked.path, { method: route.method, redirect: 'manual', signal: AbortSignal.timeout(options.timeoutMs ?? CHECK_TIMEOUT_MS) });
    text = await response.text();
  } catch (error) {
    const timedOut = (error as Error)?.name === 'TimeoutError';
    return { route, asked, result: 'no_answer', reason: timedOut ? 'no answer in time' : 'nothing answered there. Is the seller running?', notes };
  }
  let headerBytes = 0;
  response.headers.forEach((value, name) => (headerBytes += name.length + value.length + 4));
  const seen = { status: response.status, headerBytes };
  if (headerBytes > FRONT_SERVER_HEADER_BYTES) {
    notes.push(`its answer's headers are ${headerBytes} bytes. nginx in front of a seller takes ${FRONT_SERVER_HEADER_BYTES} unless proxy_buffer_size is raised: shorten the description, the refund terms or the schemas, or raise it`);
  }
  if (response.status !== 402) {
    const hint = STATUS_HINTS[response.status];
    return { route, asked, ...seen, result: 'not_payable', reason: `answered ${response.status}, not 402${hint ? `: ${hint}` : ''}`, notes };
  }
  // The MPP challenge is judged apart from x402's terms: either can be on offer without the other.
  const over = config.mpp && route.mppAmount !== undefined ? { mpp: checkMppChallenge(config.mpp, route, response.headers.get('www-authenticate'), Date.now()) } : {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }

  // The official client, as its own documentation sets it up, with a key made for this check that holds nothing.
  const client = new x402HTTPClient(registerExactEvmScheme(new x402Client(), { signer: privateKeyToAccount(generatePrivateKey()) }));
  let required: Awaited<ReturnType<typeof client.getPaymentRequiredResponse>>;
  try {
    required = client.getPaymentRequiredResponse((name) => response.headers.get(name), body);
  } catch (error) {
    const missing = response.headers.get('payment-required') === null;
    return { route, asked, ...seen, ...over, result: 'not_payable', reason: missing ? 'the 402 answer has no PAYMENT-REQUIRED header. A front server may be removing it' : `the official client could not read the PAYMENT-REQUIRED header (${shown((error as Error)?.message)})`, notes };
  }
  let accepted: Json;
  try {
    // Signed here and dropped here: only the terms it agreed to are kept.
    const payment = await client.createPaymentPayload(required);
    accepted = payment.accepted as unknown as Json;
  } catch (error) {
    return { route, asked, ...seen, ...over, result: 'not_payable', reason: `the official client found nothing it can pay in the answer (${shown((error as Error)?.message)})`, notes };
  }

  const declares = declared(required.extensions);
  if (declares === undefined) notes.push('the answer does not say how the route is called (no bazaar extension). Is the seller running an older version?');
  else if (declares.method !== route.method) notes.push(`the answer says the route is called with ${shown(declares.method, 10)}, and the configuration says ${route.method}`);
  if (!isObject(body) || typeof body.howToPay !== 'string') notes.push('the answer\'s body does not say what the route costs or how to pay. Is the seller running an older version?');

  const said = { scheme: 'exact', network: config.network.id, amount: route.amount!, asset: config.network.token.address, payTo: config.payTo };
  const names = { scheme: 'scheme', network: 'network', amount: 'amount, in the token\'s smallest unit', asset: 'token', payTo: 'receiving address' } as const;
  for (const field of Object.keys(said) as Array<keyof typeof said>) {
    const offered = String(accepted[field] ?? '');
    const same = field === 'asset' || field === 'payTo' ? offered.toLowerCase() === said[field].toLowerCase() : offered === said[field];
    if (!same) {
      return { route, asked, ...seen, ...over, ...(declares ? { declares: declares.said } : {}), result: 'differs', reason: `the ${names[field]} in the answer is ${shown(offered, 80)}, and the configuration says ${said[field]}. Is this the seller the configuration describes?`, notes };
    }
  }
  return { route, asked, ...seen, ...over, ...(declares ? { declares: declares.said } : {}), result: 'payable', notes };
}

/**
 * Check every priced route of a seller, one at a time, in the order the
 * configuration lists them. One unpaid request each; nothing is paid.
 */
export async function checkSeller(config: SellerConfig, options: CheckOptions): Promise<RouteCheck[]> {
  const checks: RouteCheck[] = [];
  for (const [index, route] of config.routes.entries()) {
    if (route.free) continue;
    checks.push(await checkRoute(config, route, index, options));
  }
  return checks;
}
