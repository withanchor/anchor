/**
 * Small things the proxy's two sale paths share (proxy.ts for x402,
 * mpp-sale.ts for MPP): a JSON answer, a time limit on a promise, what the
 * ledger records of a request, and a name for an error that is safe to log.
 */
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers });
  res.end(text);
}

/** `withTimeout`'s refusal: the time ran out before the answer came. */
export class TimedOut extends Error {}

export const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimedOut('timed out')), ms);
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

/** What a buyer paid for, as the ledger records it: never the body, only a hash over the request. */
export function fingerprint(method: string, target: string, body: Buffer): string {
  return `sha256:${createHash('sha256').update(`${method}\n${target}\n`).update(body).digest('hex')}`;
}

/** A name for an error, safe to log: its class, never its message. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : 'unknown error';
}
