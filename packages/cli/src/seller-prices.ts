/**
 * What a seller asks for one URL, on one network or on two, from one request
 * to it.
 *
 * A seller that is paid both ways says both in one answer. So the second
 * network's price is read from the answer the first one got, and the seller
 * is not asked twice. Where the two would ask in different words, each asks
 * for itself. Reads prices and pays nothing.
 */
import type { ResourceCall } from '@withanchor/core';
import { watchingAnswers } from '@withanchor/mcp';
import { MPP_NETWORKS, quoteMpp, type MppNetwork, type MppQuote } from '@withanchor/mpp';
import { fetchOnNewConnection, quote, type Quote, type X402Network } from '@withanchor/x402';

/** How the seller is reached, and how long to wait. Left out, the network. */
export interface Reach {
  fetch?: typeof fetch;
  httpTimeoutMs?: number;
}

/** What a request is, in every part, or undefined for one that cannot be told from another. */
function requestLine(input: unknown, init: RequestInit = {}): string | undefined {
  const { body } = init;
  if (typeof input !== 'string' || (body !== undefined && body !== null && !(body instanceof Uint8Array))) return undefined;
  const headers = [...new Headers(init.headers)].sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([input, init.method ?? 'GET', headers, body ? Buffer.from(body).toString('base64') : null]);
}

/**
 * The same `fetch`, except that a request that is the same in every part as
 * the first one gets that one's answer again: its status and its headers,
 * which is all that a price is read from. One that failed fails again. For
 * reading prices only: nothing that is paid may go through it.
 */
export function askedOnce(through: typeof fetch): typeof fetch {
  let first: { asked: string; again: () => Response } | undefined;
  return async (input, init) => {
    const asked = requestLine(input, init);
    if (first !== undefined && first.asked === asked) return first.again();
    const keep = (again: () => Response) => {
      if (first === undefined && asked !== undefined) first = { asked, again };
    };
    try {
      const response = await through(input, init);
      const { status } = response;
      const headers = new Headers(response.headers);
      keep(() => new Response(null, { status, headers }));
      return response;
    } catch (error) {
      keep(() => {
        throw error;
      });
      throw error;
    }
  };
}

/** The price on each of these networks, in their order. `seen` is shown the headers of the seller's 402 answer. */
export async function pricesOn(url: string, networks: ReadonlyArray<X402Network | MppNetwork>, call: ResourceCall | undefined, reach: Reach = {}, seen: (headers: Headers) => void = () => {}): Promise<Array<Quote | MppQuote>> {
  const through = askedOnce(watchingAnswers(reach.fetch ?? fetchOnNewConnection, seen));
  const prices: Array<Quote | MppQuote> = [];
  for (const network of networks) {
    const asking = { network: network.id, asset: network.token.address, fetch: through, ...(reach.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: reach.httpTimeoutMs }) };
    prices.push(await (Object.hasOwn(MPP_NETWORKS, network.name) ? quoteMpp : quote)(url, asking, call));
  }
  return prices;
}
