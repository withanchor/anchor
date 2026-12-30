/**
 * Bazaar discovery: ask a directory which paid HTTP resources exist.
 *
 * x402 sellers that declare the `bazaar` extension are catalogued by their
 * facilitator, and a facilitator may publish that catalogue:
 *
 *   GET {facilitator}/discovery/resources   a list, in an `items` array
 *   GET {facilitator}/discovery/search      a search, in a `resources` array
 *
 * `find` asks one such endpoint once and keeps the entries this adapter could
 * pay: scheme `exact`, on the network and in the asset asked for, at or below
 * a maximum price.
 *
 * A listing is a lead, not a price. It is what a directory says a seller said
 * at some earlier time, and every word of it was written by somebody else. So:
 *
 *   - Nothing here signs, pays or touches a ledger. To learn what a URL costs
 *     now, `quote` it; the amount signed is always the one the seller states
 *     when it is paid.
 *   - The filters are applied here whatever the directory does with the query.
 *     One real endpoint ignores `network` altogether.
 *   - Entries that cannot be read are skipped, text is cut to one short
 *     printable line, and an answer too large to be a listing is not read.
 *   - It never throws. A directory that is down, slow or talking nonsense
 *     comes back as `unavailable` with the reason, and paying does not depend
 *     on it in any way.
 */
import { getAddress } from 'viem';
import { declaredMethod, SENT_METHODS, unsentCall } from './method.ts';
import { isAddress, isObject, isUnits, quoted, same } from './text.ts';

/**
 * The discovery search of the Coinbase Developer Platform facilitator. Public,
 * no key. Chosen because it honours the `network` filter and lists test
 * networks; the facilitator at x402.org publishes no catalogue.
 */
export const DEFAULT_DISCOVERY_URL = 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/search';

/** The most that endpoint returns for one question, and so the default asked for. */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
/** Twenty real entries are about 70 kB, a hundred about 360 kB. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_URL_LENGTH = 2048;

/** One paid HTTP resource, as a directory listed it. */
export interface Service {
  /** The URL to quote and pay. */
  url: string;
  /** The listed price, in the asset's smallest unit. The seller may ask something else today. */
  amount: string;
  /** Who the listing says is paid, as a checksummed address. */
  destination: string;
  /** The token contract. */
  asset: string;
  /** CAIP-2 network. */
  network: string;
  scheme: 'exact';
  /** The protocol version the entry was catalogued under. */
  x402Version: number;
  /** How long the seller allows for a payment, if the listing says. */
  maxTimeoutSeconds?: number;
  /**
   * The HTTP method the listing declares, upper case, if it declares one.
   * GET and POST are the ones that can be paid for.
   */
  method?: string;
  /**
   * Set when the listing says the service is called with a method this
   * adapter does not send: any but GET and POST. It says why, in one line.
   * Such a service cannot be paid yet. Left out for a listing that declares
   * GET, POST, a request body, or nothing.
   */
  cannotBePaidYet?: string;
  /** The seller's own description, cut to one short printable line. Untrusted. */
  description?: string;
  /** When the directory last saw the seller, if it says. */
  lastUpdated?: string;
  /**
   * What a published delivery record says about this URL and method, when a
   * record was asked for and could be read. `date` is UTC ISO 8601, or `null`
   * when the record has no matching row or no usable date, which is not a
   * bad mark. A claim of `source`, the record's host. Untrusted.
   */
  lastDelivery?: { date: string | null; source: string };
}

export type Found =
  | {
      status: 'listed';
      /** Services that passed every filter, in the directory's order, at most `limit` of them. */
      services: Service[];
      /** How many entries the directory sent. */
      received: number;
      /** How many of those could not be read and were left out. */
      skipped: number;
      /** True when the directory has more than it sent, or more passed the filters than `limit`. */
      partial: boolean;
      /**
       * How the delivery record was read. Left out when none was asked for.
       * On a record that was read, `reason` says why `maxAgeDays` was not
       * applied, and is left out otherwise.
       */
      deliveryRecord?:
        | { status: 'read'; source: string; partial: boolean; filtered: boolean; reason?: string }
        | { status: 'unavailable'; source: string; reason: string; filtered: false };
    }
  | { status: 'unavailable'; reason: string };

export interface FindOptions {
  /** CAIP-2 network to pay on, e.g. `eip155:84532` for Base Sepolia. */
  network: string;
  /** Token contract to pay in on that network. */
  asset: string;
  /** Highest listed price to keep, in the asset's smallest unit. No limit if left out. */
  maxAmount?: string;
  /** Most services to return, and the number asked of the directory. Default 20. */
  limit?: number;
  /** Free-text search, for endpoints that take one. */
  query?: string;
  /** A discovery list or search endpoint. Default `DEFAULT_DISCOVERY_URL`. */
  discoveryUrl?: string;
  fetch?: typeof fetch;
  /** Give up on the directory after this long. Default 30 seconds. */
  httpTimeoutMs?: number;
  /**
   * A published delivery record to read once and match locally. No default.
   * Listed URLs are not sent to it.
   */
  deliveryRecord?: {
    url: string;
    /** Keep only services delivered in the last N days, 1 to the file's `window_days`. Left out: show the dates, drop nothing. */
    maxAgeDays?: number;
  };
}

const unavailable = (reason: string): Found => ({ status: 'unavailable', reason: reason.slice(0, 300) });

/** An http or https URL short enough to print, with no credentials in it. Otherwise undefined. */
function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return undefined;
  return url.href.length <= MAX_URL_LENGTH ? url.href : undefined;
}

/**
 * One catalogue entry. `unreadable` is an entry that is not what the
 * specification describes; `other` is a well-formed entry this adapter cannot
 * pay on this network in this asset.
 */
function readEntry(entry: unknown, network: string, asset: string): Service | 'unreadable' | 'other' {
  if (!isObject(entry) || !Array.isArray(entry.accepts)) return 'unreadable';
  const url = httpUrl(entry.resource);
  const version = entry.x402Version;
  if (!url || typeof version !== 'number' || !Number.isInteger(version) || version < 1) return 'unreadable';
  if (entry.type !== undefined && entry.type !== 'http') return 'other';

  // The same choice `quote` makes: the first `exact` offer on our network in our asset.
  const offer = entry.accepts
    .filter(isObject)
    .find((a) => a.scheme === 'exact' && a.network === network && typeof a.asset === 'string' && same(a.asset, asset));
  if (!offer) return 'other';

  // Version 1 named the price `maxAmountRequired`.
  const amount = offer.amount ?? offer.maxAmountRequired;
  if (!isUnits(amount) || !isAddress(offer.payTo)) return 'unreadable';

  const service: Service = { url, amount, destination: getAddress(offer.payTo), asset, network, scheme: 'exact', x402Version: version };
  const timeout = offer.maxTimeoutSeconds;
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 1) service.maxTimeoutSeconds = Math.floor(timeout);
  const method = declaredMethod(entry.extensions);
  if (method) service.method = method;
  const other = unsentCall(entry.extensions);
  if (other) service.cannotBePaidYet = `listed as called with ${other.calledWith}, and Anchor sends ${SENT_METHODS.join(' and ')} only`;
  // Version 1 kept the description on the offer.
  const description = typeof entry.description === 'string' ? entry.description : offer.description;
  if (typeof description === 'string' && description.length > 0) service.description = quoted(description);
  const updated = typeof entry.lastUpdated === 'string' ? Date.parse(entry.lastUpdated) : Number.NaN;
  if (Number.isFinite(updated)) service.lastUpdated = new Date(updated).toISOString();
  return service;
}

/** The response body as text, or undefined once it passes the size limit. */
async function readLimited(response: Response): Promise<string | undefined> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      void reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const DELIVERY_DATE_FIELD = 'last_delivered_at';
const STRICT_UTC_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/;

const rowMethod = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[A-Za-z]{1,10}$/.test(value) ? value : undefined;

/** Same default as `quote`: a listing with no declared method is a GET. */
const listingMethod = (service: Service): string => service.method ?? 'GET';

type DeliveryIndex = Map<string, string | null>;

function deliveryKey(url: string, method: string, network: string): string | undefined {
  const href = httpUrl(url);
  if (!href) return undefined;
  return `${href}\0${method}\0${network}`;
}

/** Read `last_delivered_at` strictly; UTC `Z` or `+00:00`, valid calendar, not in the future. */
function deliveryDate(value: unknown, now: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return null;
  const match = STRICT_UTC_ISO.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const frac = match[7];
  const ms = frac === undefined ? 0 : Number(frac.slice(0, 3).padEnd(3, '0'));
  if (hour > 23 || minute > 59 || second > 59 || ms > 999) return null;
  if (month < 1 || month > 12 || day < 1) return null;
  const instant = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (
    new Date(instant).getUTCFullYear() !== year ||
    new Date(instant).getUTCMonth() !== month - 1 ||
    new Date(instant).getUTCDate() !== day
  ) {
    return null;
  }
  if (instant > now) return null;
  return new Date(instant).toISOString();
}

function indexDeliveryRows(rows: unknown[], now: number): DeliveryIndex {
  const index: DeliveryIndex = new Map();
  for (const row of rows) {
    if (!isObject(row) || typeof row.url !== 'string' || typeof row.network !== 'string') continue;
    const method = rowMethod(row.method);
    if (!method) continue;
    const key = deliveryKey(row.url, method, row.network);
    if (!key) continue;
    const date = deliveryDate(row[DELIVERY_DATE_FIELD], now);
    const prev = index.get(key);
    if (prev === undefined) {
      index.set(key, date);
      continue;
    }
    if (prev === null) {
      if (date !== null) index.set(key, date);
      continue;
    }
    if (date === null) continue;
    if (Date.parse(date) > Date.parse(prev)) index.set(key, date);
  }
  return index;
}

function recordUrl(value: unknown): { url: string; host: string } | undefined {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return undefined;
  return { url: value, host: parsed.host };
}

function fileWindowDays(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return undefined;
  return Number.isInteger(value) ? value : undefined;
}

async function readJson(
  target: URL | string,
  fetchFn: typeof fetch,
  httpTimeoutMs: number,
  who: 'discovery service' | 'delivery record',
): Promise<{ ok: true; body: unknown } | { ok: false; reason: string }> {
  let status: number;
  let text: string | undefined;
  try {
    const response = await fetchFn(target, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(httpTimeoutMs) });
    status = response.status;
    text = await readLimited(response);
  } catch (error) {
    const name = error instanceof Error ? error.name : undefined;
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, reason: `the ${who} gave no answer within ${httpTimeoutMs} ms` };
    return { ok: false, reason: `could not reach the ${who}: ${quoted(error instanceof Error ? error.message : String(error))}` };
  }
  if (text === undefined) return { ok: false, reason: `the ${who}'s answer is larger than ${MAX_RESPONSE_BYTES} bytes` };
  if (status < 200 || status > 299) {
    const body = parsed(text);
    const said = isObject(body) && typeof body.errorMessage === 'string' ? `: ${quoted(body.errorMessage)}` : '';
    return { ok: false, reason: `the ${who} answered HTTP ${status}${said}` };
  }
  const body = parsed(text);
  if (body === undefined) return { ok: false, reason: `the ${who}'s answer is not JSON` };
  return { ok: true, body };
}

function attachDelivery(
  services: Service[],
  index: DeliveryIndex,
  source: string,
): Service[] {
  return services.map((service) => {
    const key = deliveryKey(service.url, listingMethod(service), service.network);
    const date = key ? (index.get(key) ?? null) : null;
    return { ...service, lastDelivery: { date, source } };
  });
}

function withinAgeDays(iso: string, maxAgeDays: number, now: number): boolean {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return false;
  return ms >= now - maxAgeDays * 86_400_000;
}

function filterByAge(services: Service[], maxAgeDays: number, now: number): Service[] {
  return services.filter((service) => {
    const date = service.lastDelivery?.date;
    return typeof date === 'string' && withinAgeDays(date, maxAgeDays, now);
  });
}

/**
 * List services a discovery endpoint knows of that can be paid on `network`
 * in `asset`, priced at or below `maxAmount`. One GET, and one more when a
 * delivery record is asked for. Signs nothing, writes nothing, never throws.
 */
export async function find(options: FindOptions): Promise<Found> {
  const { network, asset, maxAmount } = options;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const deliveryAsked = options.deliveryRecord;
  const maxAgeDays = deliveryAsked?.maxAgeDays;
  const fetchFn = options.fetch ?? fetch;

  // ---- What we were asked. Refused here, before the directory hears anything.
  if (!/^eip155:\d+$/.test(network)) return unavailable(`find supports eip155 networks only, got ${quoted(network)}`);
  if (!isAddress(asset)) return unavailable(`asset must be a token contract address, got ${quoted(asset)}`);
  if (maxAmount !== undefined && !isUnits(maxAmount)) {
    return unavailable(`maximum price "${quoted(maxAmount)}" is not a whole number of smallest units`);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return unavailable(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
  let target: URL | undefined;
  try {
    target = new URL(options.discoveryUrl ?? DEFAULT_DISCOVERY_URL);
  } catch {
    target = undefined;
  }
  if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) {
    return unavailable('the discovery endpoint must be an http or https URL');
  }

  let recordFetchUrl: string | undefined;
  let recordHost = '';
  if (deliveryAsked) {
    if (maxAgeDays !== undefined && (!Number.isInteger(maxAgeDays) || maxAgeDays < 1)) {
      return unavailable('maxAgeDays must be a whole number from 1 upward');
    }
    const record = recordUrl(deliveryAsked.url);
    if (!record) return unavailable('the delivery record must be an http or https URL');
    recordFetchUrl = record.url;
    recordHost = record.host;
  }

  // ---- One question. The filters of the discovery specification, and nothing
  // ---- about who is asking. The price limit is not part of it and stays here.
  target.searchParams.set('type', 'http');
  target.searchParams.set('scheme', 'exact');
  target.searchParams.set('network', network);
  target.searchParams.set('asset', asset);
  target.searchParams.set('limit', String(limit));
  if (options.query) target.searchParams.set('query', options.query);

  const readDiscovery = await readJson(target, fetchFn, httpTimeoutMs, 'discovery service');
  if (!readDiscovery.ok) return unavailable(readDiscovery.reason);
  const body = readDiscovery.body;
  // A search answers with `resources`, a list with `items`.
  const entries = isObject(body) ? (Array.isArray(body.resources) ? body.resources : Array.isArray(body.items) ? body.items : undefined) : undefined;
  if (!isObject(body) || !entries) return unavailable("the discovery service's answer has no list of resources");

  // ---- Our own filters, whatever the directory did with the query.
  const ceiling = maxAmount === undefined ? undefined : BigInt(maxAmount);
  const matched: Service[] = [];
  let skipped = 0;
  for (const entry of entries) {
    const service = readEntry(entry, network, asset);
    if (service === 'unreadable') skipped += 1;
    else if (service !== 'other' && (ceiling === undefined || BigInt(service.amount) <= ceiling)) matched.push(service);
  }
  const total = isObject(body.pagination) ? body.pagination.total : undefined;
  const directoryPartial =
    body.partialResults === true || (typeof total === 'number' && total > entries.length);
  let services = matched;
  let partial = directoryPartial || matched.length > limit;

  if (!deliveryAsked || !recordFetchUrl) {
    return {
      status: 'listed',
      services: services.slice(0, limit),
      received: entries.length,
      skipped,
      partial,
    };
  }

  const read = await readJson(recordFetchUrl, fetchFn, httpTimeoutMs, 'delivery record');
  const readAt = Date.now();
  const listedBase = {
    status: 'listed' as const,
    received: entries.length,
    skipped,
  };
  if (!read.ok) {
    return {
      ...listedBase,
      services: services.slice(0, limit),
      partial,
      deliveryRecord: { status: 'unavailable', source: recordHost, reason: read.reason, filtered: false },
    };
  }
  const record = read.body;
  if (!isObject(record) || !Array.isArray(record.rows)) {
    return {
      ...listedBase,
      services: services.slice(0, limit),
      partial,
      deliveryRecord: { status: 'unavailable', source: recordHost, reason: "the delivery record's answer has no rows", filtered: false },
    };
  }
  const index = indexDeliveryRows(record.rows, readAt);
  const recordPartial = typeof record.next_cursor === 'string' && record.next_cursor.length > 0;
  const windowDays = fileWindowDays(record.window_days);
  services = attachDelivery(services, index, recordHost);
  let filtered = false;
  let filterReason: string | undefined;
  if (maxAgeDays !== undefined) {
    if (recordPartial) {
      filterReason = 'maxAgeDays was not applied because the delivery record has a next_cursor';
    } else if (windowDays === undefined) {
      filterReason = 'maxAgeDays was not applied because the delivery record has no valid window_days';
    } else if (maxAgeDays > windowDays) {
      filterReason = `maxAgeDays was not applied because it exceeds the record window_days of ${windowDays}`;
    } else {
      services = filterByAge(services, maxAgeDays, readAt);
      filtered = true;
      partial = directoryPartial || services.length > limit;
    }
  }
  const deliveryRecord: Extract<Found, { status: 'listed' }>['deliveryRecord'] = {
    status: 'read',
    source: recordHost,
    partial: recordPartial,
    filtered,
    ...(filterReason === undefined ? {} : { reason: filterReason }),
  };
  return {
    ...listedBase,
    services: services.slice(0, limit),
    partial,
    deliveryRecord,
  };
}
