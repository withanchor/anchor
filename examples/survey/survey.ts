/**
 * The survey: a public x402 catalogue, read in full, and each listing put
 * beside what Anchor's buyer sends and signs.
 *
 * Reading a catalogue asks one directory. It asks no seller anything, signs
 * nothing and pays nothing. What comes out is a count of listings that fit
 * as listed. It is not a count of sellers that were paid: a listing is what
 * a directory says a seller said earlier.
 *
 * Everything in a listing was written by somebody else. It is counted here,
 * and cut and cleaned before it is printed.
 */
import { NETWORKS, type X402Network } from '@withanchor/x402';

/** Coinbase's public catalogue of x402 resources, as a list. */
export const CATALOGUE_URL = 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources';

/** One way a listing says it can be paid. */
export interface ListedOffer {
  scheme?: string;
  network?: string;
  asset?: string;
  /** `extra.assetTransferMethod`: absent means a signed authorisation (EIP-3009). */
  transferMethod?: string;
  /** `extra.name` and `extra.version`: the token's signing domain, as the seller states it. */
  tokenName?: string;
  tokenVersion?: string;
}

/** The few fields of a catalogue entry the survey reads. */
export interface Listing {
  url: string;
  type?: string;
  version?: number;
  updated?: string;
  /** The method the listing declares in its `bazaar` extension, in capitals. */
  method?: string;
  bodyType?: string;
  offers: ListedOffer[];
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 && value.length <= 2048 ? value : undefined);

/** A catalogue entry as a `Listing`, or nothing when it names no resource. */
export function listingFrom(item: unknown): Listing | undefined {
  if (typeof item !== 'object' || item === null) return undefined;
  const entry = item as Record<string, any>;
  const url = text(entry.resource) ?? text(entry.url);
  if (url === undefined) return undefined;
  const input = entry.extensions?.bazaar?.info?.input;
  const method = text(input?.method)?.toUpperCase();
  const type = text(entry.type);
  const updated = text(entry.lastUpdated);
  const bodyType = text(input?.bodyType);
  return {
    url,
    ...(type === undefined ? {} : { type }),
    ...(typeof entry.x402Version === 'number' ? { version: entry.x402Version } : {}),
    ...(updated === undefined ? {} : { updated }),
    ...(method === undefined ? {} : { method }),
    ...(bodyType === undefined ? {} : { bodyType }),
    offers: (Array.isArray(entry.accepts) ? entry.accepts : []).slice(0, 32).map((offer: any): ListedOffer => {
      const one: ListedOffer = {};
      const set = (key: keyof ListedOffer, value: unknown) => {
        const read = text(value);
        if (read !== undefined) one[key] = read;
      };
      set('scheme', offer?.scheme);
      set('network', offer?.network);
      set('asset', offer?.asset);
      set('transferMethod', offer?.extra?.assetTransferMethod);
      set('tokenName', offer?.extra?.name);
      set('tokenVersion', offer?.extra?.version);
      return one;
    }),
  };
}

/** The verdicts, in the order they are printed. Each listing gets exactly one. */
export const VERDICTS = [
  'fits as listed: GET',
  'fits as listed: POST',
  'fits, but only on a network Anchor lists as untested',
  'fits, but only on a test network',
  'method not declared',
  'no: a method Anchor does not send',
  'no: not x402 version 2',
  'no: not an HTTP resource',
  'no: another transfer method',
  'no: another token name or version than the contract has',
  'no: another asset or scheme, on a network Anchor lists',
  'no: Solana only',
  'no: no network Anchor lists',
] as const;
export type Verdict = (typeof VERDICTS)[number];

/** `yes`: fits what the buyer sends and signs. `maybe`: fits but for something the listing does not say. */
export const fitOf = (verdict: Verdict): 'yes' | 'maybe' | 'no' => (verdict.startsWith('fits as listed') ? 'yes' : verdict.startsWith('no:') ? 'no' : 'maybe');

export interface Classified {
  verdict: Verdict;
  /** The name of the network the verdict rests on, when there is one. */
  network?: string;
}

const RANK = { proven: 0, untested: 1, test: 2 } as const;

/**
 * Put one listing beside what Anchor's buyer does: x402 version 2, an HTTP
 * resource, scheme `exact`, USDC as Circle issues it on a listed network,
 * paid by a signed authorisation over the token contract's own name and
 * version, asked for with GET or POST.
 */
export function classify(listing: Listing, networks: Readonly<Record<string, X402Network>> = NETWORKS): Classified {
  if (listing.version !== 2) return { verdict: 'no: not x402 version 2' };
  if (listing.type !== undefined && listing.type !== 'http') return { verdict: 'no: not an HTTP resource' };
  const byId = new Map(Object.values(networks).map((network) => [network.id, network]));
  const onListed = listing.offers.flatMap((offer) => {
    const network = offer.network === undefined ? undefined : byId.get(offer.network);
    return network ? [{ offer, network }] : [];
  });
  const inToken = onListed.filter(({ offer, network }) => offer.scheme === 'exact' && offer.asset?.toLowerCase() === network.token.address.toLowerCase());
  const signable = inToken.filter(({ offer }) => offer.transferMethod === undefined || offer.transferMethod === 'eip3009');
  const sameDomain = signable.filter(
    ({ offer, network }) => (offer.tokenName === undefined || offer.tokenName === network.token.eip712Name) && (offer.tokenVersion === undefined || offer.tokenVersion === network.token.eip712Version),
  );
  if (sameDomain.length === 0) {
    if (signable.length > 0) return { verdict: 'no: another token name or version than the contract has' };
    if (inToken.length > 0) return { verdict: 'no: another transfer method' };
    if (onListed.length > 0) return { verdict: 'no: another asset or scheme, on a network Anchor lists' };
    const named = listing.offers.map((offer) => offer.network ?? '');
    if (named.length > 0 && named.every((network) => network.toLowerCase().startsWith('solana'))) return { verdict: 'no: Solana only' };
    return { verdict: 'no: no network Anchor lists' };
  }
  const [best] = sameDomain.map(({ network }) => network).sort((a, b) => RANK[a.support] - RANK[b.support]);
  const network = best!.name;
  if (listing.method === undefined) return { verdict: 'method not declared', network };
  if (listing.method !== 'GET' && listing.method !== 'POST') return { verdict: 'no: a method Anchor does not send', network };
  if (best!.support === 'test') return { verdict: 'fits, but only on a test network', network };
  if (best!.support === 'untested') return { verdict: 'fits, but only on a network Anchor lists as untested', network };
  return { verdict: listing.method === 'GET' ? 'fits as listed: GET' : 'fits as listed: POST', network };
}

export const hostOf = (url: string): string => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '(not a URL)';
  }
};

type Counts = Record<string, number>;
const add = (counts: Counts, key: string) => void (counts[key] = (counts[key] ?? 0) + 1);

export interface Summary {
  /** When the catalogue was read. */
  readAt: string;
  catalogue: string;
  /** What the catalogue said it holds, entries read, and entries left after identical ones are counted once. */
  total?: number;
  read: number;
  distinct: number;
  hosts: number;
  /** Pages that could not be read. Any makes the counts partial. */
  failedPages: number;
  listings: Counts;
  /** Each host counted once, by its most common verdict. */
  hostsByVerdict: Counts;
  /** Hosts with at least one listing that fits as listed, by GET or POST. */
  hostsWithAFit: number;
  fitsOnNetwork: Counts;
  versions: Counts;
  declaredMethods: Counts;
  postBodyTypes: Counts;
  transferMethods: Counts;
  /** Networks offered: a listing may offer several, and is counted once for each. */
  networksOffered: Counts;
  largestHosts: Array<{ host: string; listings: number; verdict: Verdict }>;
  /** Listings the catalogue says were updated in the 30 days before it was read. */
  updatedIn30Days: number;
  undated: number;
}

export interface SummaryInput {
  listings: Listing[];
  readAt: string;
  catalogue?: string;
  total?: number;
  read?: number;
  failedPages?: number;
  networks?: Readonly<Record<string, X402Network>>;
}

/** Count identical entries once: the same resource, method and offers. */
export function distinct(listings: Listing[]): Listing[] {
  const seen = new Set<string>();
  return listings.filter((listing) => {
    const key = JSON.stringify([listing.url, listing.method, listing.offers]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function summarise(input: SummaryInput): Summary {
  const rows = distinct(input.listings);
  const now = Date.parse(input.readAt);
  const listings: Counts = {};
  const fitsOnNetwork: Counts = {};
  const versions: Counts = {};
  const declaredMethods: Counts = {};
  const postBodyTypes: Counts = {};
  const transferMethods: Counts = {};
  const networksOffered: Counts = {};
  const hosts = new Map<string, { listings: number; verdicts: Counts }>();
  let updatedIn30Days = 0;
  let undated = 0;
  for (const row of rows) {
    const { verdict, network } = classify(row, input.networks);
    add(listings, verdict);
    if (fitOf(verdict) === 'yes' && network) add(fitsOnNetwork, network);
    add(versions, row.version === undefined ? '(none)' : String(row.version));
    add(declaredMethods, row.method ?? '(not declared)');
    if (row.method === 'POST') add(postBodyTypes, row.bodyType ?? '(not declared)');
    for (const offer of row.offers) add(transferMethods, offer.transferMethod ?? '(not named: a signed authorisation)');
    for (const offered of new Set(row.offers.map((offer) => offer.network ?? '(none)'))) add(networksOffered, offered);
    const host = hostOf(row.url);
    const entry = hosts.get(host) ?? { listings: 0, verdicts: {} };
    entry.listings++;
    add(entry.verdicts, verdict);
    hosts.set(host, entry);
    const updated = Date.parse(row.updated ?? '');
    if (Number.isNaN(updated)) undated++;
    else if (now - updated < 30 * 86_400_000) updatedIn30Days++;
  }
  // A host's verdict is its most common one; a tie goes to the one printed first.
  const top = (verdicts: Counts) => VERDICTS.reduce((best, verdict) => ((verdicts[verdict] ?? 0) > (verdicts[best] ?? 0) ? verdict : best));
  const hostsByVerdict: Counts = {};
  let hostsWithAFit = 0;
  for (const entry of hosts.values()) {
    add(hostsByVerdict, top(entry.verdicts));
    if (VERDICTS.some((verdict) => fitOf(verdict) === 'yes' && entry.verdicts[verdict])) hostsWithAFit++;
  }
  const largestHosts = [...hosts.entries()]
    .sort((a, b) => b[1].listings - a[1].listings || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([host, entry]) => ({ host, listings: entry.listings, verdict: top(entry.verdicts) }));
  return {
    readAt: input.readAt,
    catalogue: input.catalogue ?? CATALOGUE_URL,
    ...(input.total === undefined ? {} : { total: input.total }),
    read: input.read ?? input.listings.length,
    distinct: rows.length,
    hosts: hosts.size,
    failedPages: input.failedPages ?? 0,
    listings,
    hostsByVerdict,
    hostsWithAFit,
    fitsOnNetwork,
    versions,
    declaredMethods,
    postBodyTypes,
    transferMethods,
    networksOffered,
    largestHosts,
    updatedIn30Days,
    undated,
  };
}

/** Text from a catalogue, made safe for a terminal: printable ASCII only, and cut. */
export const shown = (value: string, most = 60): string => {
  const clean = value.replace(/[^\x20-\x7e]/g, '?');
  return clean.length > most ? `${clean.slice(0, most)}...` : clean;
};

const share = (count: number, of: number) => (of === 0 ? '0.0' : ((100 * count) / of).toFixed(count > 0 && (100 * count) / of < 0.05 ? 2 : 1));
const number = (count: number) => count.toLocaleString('en-US');

function table(counts: Counts, of: number, order?: readonly string[], most = 12): string[] {
  const keys = order ? order.filter((key) => counts[key]) : Object.keys(counts).sort((a, b) => counts[b]! - counts[a]! || a.localeCompare(b));
  const lines = keys.slice(0, most).map((key) => `  ${number(counts[key]!).padStart(8)}  ${share(counts[key]!, of).padStart(5)}%  ${shown(key)}`);
  if (keys.length > most) lines.push(`  ${''.padStart(8)}  ${''.padStart(6)}  and ${keys.length - most} more`);
  return lines.length > 0 ? lines : ['  none'];
}

/** How the survey was made. Printed with every table, and on the docs page. */
export const METHOD = [
  'One public catalogue is read in full, page by page: the list of x402 resources that Coinbase publishes. No seller is asked anything, nothing is signed and nothing is paid.',
  'Entries with the same resource, method and offers are counted once.',
  "A listing fits as listed when it is x402 version 2, an HTTP resource, declares GET or POST, and has an offer with scheme exact, in USDC as Circle issues it, on a network where Anchor has a real payment on record, paid by a signed authorisation (EIP-3009) over the token contract's own name and version.",
  'Each listing gets one verdict, the first that applies. A host is counted once, by its most common verdict.',
];

/** What the numbers do not show. Printed with every table, and on the docs page. */
export const LIMITS = [
  'A listing is not a seller, and fitting is not being paid. No listing in this count was paid, and a seller may answer otherwise today than the catalogue says it did.',
  "One catalogue, run by Coinbase. It leans to Base and to sellers on Coinbase's facilitator, and says nothing of sellers that are not listed in it.",
  'Listings are not services: some hosts list more than a thousand routes that differ by one word. Read the count by host beside the count by listing.',
  'A POST that fits may still need a body only its seller can describe. Anchor sends the body it is given, and does not make one from a schema.',
  'The catalogue changes by the hour. These are the counts at the time printed above, and a page that could not be read makes them partial.',
];

/** The tables, with the method and the limits beside them. */
export function render(summary: Summary): string {
  const lines: string[] = [];
  lines.push(`x402 catalogue survey, read ${summary.readAt}`);
  lines.push(`Catalogue: ${summary.catalogue}`);
  lines.push(`Entries read ${number(summary.read)}, distinct ${number(summary.distinct)}, on ${number(summary.hosts)} hosts.`);
  // The catalogue's own count moves while it is read, and has been lower than the entries it then served.
  if (summary.total !== undefined) lines.push(`The catalogue said it holds ${number(summary.total)}.`);
  if (summary.failedPages > 0) lines.push(`PARTIAL: ${summary.failedPages} page${summary.failedPages === 1 ? '' : 's'} could not be read. Every count below is of what was read.`);
  if (summary.total !== undefined && summary.failedPages === 0 && summary.read < summary.total) lines.push(`PARTIAL: the catalogue stopped answering with entries before the number it says it holds. Every count below is of what was read.`);
  lines.push('', "LISTINGS, beside what Anchor's buyer sends and signs");
  lines.push(...table(summary.listings, summary.distinct, VERDICTS, VERDICTS.length));
  lines.push('', 'HOSTS, each counted once by its most common verdict');
  lines.push(...table(summary.hostsByVerdict, summary.hosts, VERDICTS, VERDICTS.length));
  lines.push(`  Hosts with at least one listing that fits as listed: ${number(summary.hostsWithAFit)} of ${number(summary.hosts)} (${share(summary.hostsWithAFit, summary.hosts)}%).`);
  lines.push('', 'LISTINGS THAT FIT AS LISTED, by network');
  lines.push(...table(summary.fitsOnNetwork, summary.distinct));
  lines.push('', 'DECLARED METHOD');
  lines.push(...table(summary.declaredMethods, summary.distinct));
  lines.push('', 'BODY TYPE of listings that declare POST');
  lines.push(...table(summary.postBodyTypes, summary.declaredMethods.POST ?? 0));
  lines.push('', 'x402 VERSION');
  lines.push(...table(summary.versions, summary.distinct));
  lines.push('', 'NETWORKS OFFERED (a listing may offer several)');
  lines.push(...table(summary.networksOffered, summary.distinct, undefined, 10));
  lines.push('', 'TRANSFER METHOD, per offer');
  lines.push(...table(summary.transferMethods, Object.values(summary.transferMethods).reduce((sum, count) => sum + count, 0)));
  lines.push('', 'LARGEST HOSTS');
  lines.push(...(summary.largestHosts.length > 0 ? summary.largestHosts.map((host) => `  ${number(host.listings).padStart(8)}  ${shown(host.host, 48)}  ->  ${host.verdict}`) : ['  none']));
  lines.push('', `Updated in the 30 days before the read, by the catalogue's own dates: ${number(summary.updatedIn30Days)} of ${number(summary.distinct)} (no date: ${number(summary.undated)}).`);
  lines.push('', 'METHOD', ...METHOD.map((line) => `  - ${line}`));
  lines.push('', 'LIMITS', ...LIMITS.map((line) => `  - ${line}`));
  return lines.join('\n');
}

export interface Collected {
  listings: Listing[];
  /** What the catalogue says it holds, when it says. */
  total?: number;
  /** Entries read, before identical ones are counted once. */
  read: number;
  /** Pages that could not be read after every attempt. */
  failedPages: number;
}

export interface CollectOptions {
  url?: string;
  fetch?: typeof fetch;
  /** Entries asked for in one page. Default 1,000. */
  pageSize?: number;
  /** Times one page is asked for before it is given up. Default 5. */
  attempts?: number;
  /** The wait between pages, and the unit of the wait before another attempt. Default 400 ms. */
  pauseMs?: number;
  timeoutMs?: number;
  /** No more pages than this. Default 500, which is half a million entries. */
  maxPages?: number;
  onPage?: (offset: number, entries: number, total: number | undefined) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Read the whole catalogue, page by page. Asks the catalogue only. */
export async function collect(options: CollectOptions = {}): Promise<Collected> {
  const request = options.fetch ?? fetch;
  const pageSize = options.pageSize ?? 1000;
  const attempts = options.attempts ?? 5;
  const pauseMs = options.pauseMs ?? 400;
  const maxPages = options.maxPages ?? 500;
  const page = async (offset: number): Promise<any | undefined> => {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const target = new URL(options.url ?? CATALOGUE_URL);
        target.searchParams.set('limit', String(pageSize));
        target.searchParams.set('offset', String(offset));
        const answer = await request(target, { signal: AbortSignal.timeout(options.timeoutMs ?? 90_000), redirect: 'error' });
        if (answer.ok) return await answer.json();
        void answer.body?.cancel().catch(() => {});
        // Anything but "too many" or a server's own failure will not get better by asking again.
        if (answer.status !== 429 && answer.status < 500) return undefined;
      } catch {
        // No answer, or one that is not JSON: ask again.
      }
      if (attempt < attempts) await sleep(pauseMs * 5 * attempt);
    }
    return undefined;
  };
  const listings: Listing[] = [];
  let total: number | undefined;
  let read = 0;
  let failedPages = 0;
  let offset = 0;
  for (let pages = 0; pages < maxPages && (total === undefined || offset < total); pages++) {
    const body = await page(offset);
    if (body === undefined) {
      failedPages++;
      // Without a total there is no knowing where the catalogue ends: stop.
      if (total === undefined) break;
      offset += pageSize;
      continue;
    }
    if (typeof body.pagination?.total === 'number' && Number.isSafeInteger(body.pagination.total) && body.pagination.total >= 0) total = body.pagination.total;
    const items: unknown[] = Array.isArray(body.items) ? body.items : [];
    options.onPage?.(offset, items.length, total);
    if (items.length === 0) break;
    read += items.length;
    for (const item of items) {
      const listing = listingFrom(item);
      if (listing) listings.push(listing);
    }
    offset += items.length;
    if (pauseMs > 0) await sleep(pauseMs);
  }
  return { listings, ...(total === undefined ? {} : { total }), read, failedPages };
}

/**
 * A sample for a live check: up to `size` listings that fit as listed with
 * `method`, one for each host. The hosts are ordered by a hash of the seed
 * and the host, so the choice is fixed by the seed and not made by hand.
 */
export function sample(listings: Listing[], method: 'GET' | 'POST', size: number, hash: (text: string) => string, networks?: Readonly<Record<string, X402Network>>): Array<{ listing: Listing; network: string }> {
  const perHost = new Map<string, { listing: Listing; network: string }>();
  for (const listing of distinct(listings)) {
    const { verdict, network } = classify(listing, networks);
    if (verdict !== `fits as listed: ${method}` || network === undefined) continue;
    const host = hostOf(listing.url);
    const kept = perHost.get(host);
    if (!kept || hash(listing.url) < hash(kept.listing.url)) perHost.set(host, { listing, network });
  }
  return [...perHost.entries()]
    .sort((a, b) => (hash(a[0]) < hash(b[0]) ? -1 : 1))
    .slice(0, size)
    .map(([, chosen]) => chosen);
}
