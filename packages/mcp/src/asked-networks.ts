/**
 * Which networks a seller asks to be paid on, read from the one answer it
 * already gave.
 *
 * A payment server pays on one network. A seller on another is refused with
 * no price, and the adapter that refused it knows only its own protocol: to
 * one that pays over x402, a seller that is paid over MPP asks for nothing.
 * So the service listens in on the answer each adapter gets to its unpaid
 * request (`watchingAnswers`) and reads both protocols' headers there. No
 * request is added, and the adapter gets the very answer it would have got.
 *
 * What a seller writes is a stranger's text and none of it is passed on.
 * An offer counts only when its network and its token are ones on Anchor's
 * own lists, and what comes out is the name on the list.
 */
import { MPP_NETWORKS, parseChallenges, readChargeRequest } from '@withanchor/mpp';
import { NETWORKS } from '@withanchor/x402';

/** What a seller's 402 answer says of networks. */
export interface AskedNetworks {
  /** The ids it names, whatever the token, as far as they are on Anchor's lists. */
  ids: string[];
  /** The names, from Anchor's lists, of those where it asks for the token Anchor pays with. */
  names: string[];
}

interface Offer {
  network: string;
  asset: string;
}

/** The offers of an x402 answer: exact payments only. */
function x402Offers(header: string): Offer[] {
  const required = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts?: unknown } | null;
  const accepts = Array.isArray(required?.accepts) ? (required.accepts as unknown[]).slice(0, 32) : [];
  return accepts.flatMap((one) => {
    const { scheme, network, asset } = (one ?? {}) as Record<string, unknown>;
    return scheme === 'exact' && typeof network === 'string' && typeof asset === 'string' ? [{ network, asset }] : [];
  });
}

/** The offers of an MPP answer: Tempo charges only. */
function mppOffers(header: string): Offer[] {
  return parseChallenges(header).flatMap((challenge) => {
    if (challenge.method !== 'tempo' || challenge.intent !== 'charge') return [];
    const charge = readChargeRequest(challenge.request);
    return 'problem' in charge ? [] : [{ network: `tempo:${charge.chainId}`, asset: charge.currency }];
  });
}

/** The networks a 402 answer asks to be paid on. Never throws: what cannot be read names none. */
export function askedNetworks(headers: Headers): AskedNetworks {
  const read = (header: string | null, offers: (header: string) => Offer[]): Offer[] => {
    try {
      return header === null ? [] : offers(header);
    } catch {
      return [];
    }
  };
  const offers = [...read(headers.get('PAYMENT-REQUIRED'), x402Offers), ...read(headers.get('WWW-Authenticate'), mppOffers)];
  const listed = [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)];
  const on = (network: (typeof listed)[number]) => offers.filter((offer) => offer.network === network.id);
  return {
    ids: listed.filter((network) => on(network).length > 0).map((network) => network.id),
    names: listed.filter((network) => on(network).some((offer) => offer.asset.toLowerCase() === network.token.address.toLowerCase())).map((network) => network.name),
  };
}

/** The same `fetch`, with every 402 answer it gets also shown to `seen`, which cannot change it, delay it or fail it. Its body is not touched. */
export function watchingAnswers(through: typeof fetch, seen: (headers: Headers) => void): typeof fetch {
  return async (input, init) => {
    const response = await through(input, init);
    try {
      if (response.status === 402) seen(response.headers);
    } catch {
      // The listener's trouble is never the caller's.
    }
    return response;
  };
}
