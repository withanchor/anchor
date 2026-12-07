/**
 * How a seller is reached: one connection per request.
 *
 * The global `fetch` keeps connections open and reuses them. A reused
 * connection can be one the seller is closing for being idle at that moment:
 * the request is then never read, and the client sees a reset. For a paid
 * request that reset means "outcome not known", a payment held as `unknown`
 * until its authorisation expires, and no content, when in fact nothing was
 * read. On a connection that has carried nothing before, a reset can only
 * mean something happened to this request. The cost is one handshake per
 * request.
 *
 * This is undici's own `fetch` with undici's own dispatcher, so the two always
 * match, whichever undici the running Node bundles.
 */
import { Agent, fetch as undiciFetch } from 'undici';

/**
 * `fetch`, on a new connection that carries this one request and is closed
 * after its answer has been read or let go of. Nothing is retried.
 */
export const fetchOnNewConnection: typeof fetch = async (input, init) => {
  // No keep-alive: the connection is not offered for another request.
  const agent = new Agent({ pipelining: 0 });
  try {
    const response = await undiciFetch(input as Parameters<typeof undiciFetch>[0], { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: agent });
    // Waits for the answer to be read before it closes: the body is not cut short.
    agent.close().catch(() => {});
    return response as unknown as Response;
  } catch (error) {
    agent.destroy().catch(() => {});
    throw error;
  }
};
