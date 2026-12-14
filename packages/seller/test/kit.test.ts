/**
 * The seller kit (kit.ts) against Anchor's proxy, and against two sellers
 * broken in known ways, which it must catch: one that trusts the
 * facilitator's "valid" and never settles, and one that settles but does no
 * checks of its own and believes the facilitator's "settled".
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { parseSellerConfig, startSeller } from '../src/index.ts';
import { FREE, SELLER_KIT, type KitWorld, type StartSeller } from './kit.ts';

/** Anchor's proxy, as the kit's world describes it. */
const anchor: StartSeller = async (world: KitWorld) => {
  const config = parseSellerConfig(
    JSON.stringify({
      version: 1,
      upstream: { url: world.api },
      listen: { port: 0 },
      payTo: world.payTo,
      routes: [
        { method: world.priced.method, path: world.priced.path, price: world.priced.price },
        { method: FREE.method, path: FREE.path, free: true },
      ],
      refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
    }),
    {},
  );
  const seller = await startSeller(config, { env: {}, facilitatorUrl: world.facilitator, chain: world.chain, log: () => {} });
  return { url: seller.url, close: () => seller.close() };
};

for (const check of SELLER_KIT) {
  test(`kit ${check.invariant}: ${check.name}`, () => check.run(anchor));
}

/**
 * A seller broken on purpose: Anchor's proxy answers unpaid requests, and a
 * paid one is handled by `paid` instead, with none of the proxy's checks.
 */
function broken(paid: (world: KitWorld, payload: any) => Promise<boolean>): StartSeller {
  return async (world) => {
    const inner = await anchor(world);
    const server = createServer(async (req, res) => {
      const header = req.headers['payment-signature'];
      let payload: any;
      try {
        payload = typeof header === 'string' ? decodePaymentSignatureHeader(header) : undefined;
      } catch {
        payload = undefined;
      }
      if (payload !== undefined && (await paid(world, payload))) {
        const answer = await fetch(world.api + req.url);
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        return res.end(await answer.text());
      }
      const answer = await fetch(inner.url + req.url, { headers: typeof header === 'string' ? { 'payment-signature': header } : {} });
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: async () => {
        server.closeAllConnections();
        server.close();
        await inner.close();
      },
    };
  };
}

const ask = async (world: KitWorld, path: '/verify' | '/settle', payload: any) => {
  const response = await fetch(world.facilitator + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: payload.accepted }),
  });
  return (await response.json()) as { isValid?: boolean; success?: boolean };
};

/** Delivers on the facilitator's "valid", and never settles. */
const trustsVerify = broken(async (world, payload) => (await ask(world, '/verify', payload)).isValid === true);
/** Verifies and settles, with no checks of its own, and delivers on the facilitator's "settled". */
const trustsSettle = broken(async (world, payload) => (await ask(world, '/verify', payload)).isValid === true && (await ask(world, '/settle', payload)).success === true);

async function failing(start: StartSeller): Promise<string[]> {
  const failed: string[] = [];
  for (const check of SELLER_KIT) {
    await check.run(start).then(
      () => {},
      () => failed.push(check.name),
    );
  }
  return failed;
}

const named = (filter: (check: (typeof SELLER_KIT)[number]) => boolean) => SELLER_KIT.filter(filter).map((check) => check.name);

test('the kit catches a seller that delivers on the facilitator\'s "valid": every S1, S2 and attack check fails', async () => {
  const failed = await failing(trustsVerify);
  for (const name of named((check) => check.invariant !== 'HTTP')) assert.ok(failed.includes(name), `not caught: ${name}`);
  for (const name of named((check) => check.invariant === 'HTTP')) assert.ok(!failed.includes(name), `the HTTP part is Anchor's own and passes: ${name}`);
});

test('the kit catches a seller that settles but believes the facilitator: a false "settled" and every attack get through', async () => {
  const failed = await failing(trustsSettle);
  assert.ok(failed.includes('a facilitator that says "settled" and moved nothing gets no delivery'), 'S1, a false settled');
  for (const name of named((check) => check.invariant === 'A')) assert.ok(failed.includes(name), `not caught: ${name}`);
});
