/**
 * The seller kit (kit.ts) against Anchor's proxy, and against sellers
 * broken in known ways, which it must catch: one that trusts the
 * facilitator's "valid" and never settles; one that settles but does no
 * checks of its own and believes the facilitator's "settled"; one that asks
 * the facilitator before its sale is on disk (S3); one that confirms on the
 * facilitator's word instead of the chain's (S4); and one that rewrites its
 * ledger (S5).
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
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
  const seller = await startSeller(config, { env: {}, ledger: world.ledger, facilitatorUrl: world.facilitator, chain: world.chain, finalised: world.finalised, confirmEveryMs: 0, log: () => {} });
  return { url: seller.url, confirm: () => seller.confirm(), close: () => seller.close() };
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
    const server = createServer((req, res) => {
      handle(req, res).catch(() => res.destroy());
    });
    const handle = async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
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
    };
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      confirm: () => inner.confirm(),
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
  for (const name of named((check) => ['S1', 'S2', 'A'].includes(check.invariant))) assert.ok(failed.includes(name), `not caught: ${name}`);
  for (const name of named((check) => check.invariant === 'HTTP')) assert.ok(!failed.includes(name), `the HTTP part is Anchor's own and passes: ${name}`);
});

test('the kit catches a seller that settles but believes the facilitator: a false "settled" and every attack get through', async () => {
  const failed = await failing(trustsSettle);
  assert.ok(failed.includes('a facilitator that says "settled" and moved nothing gets no delivery'), 'S1, a false settled');
  for (const name of named((check) => check.invariant === 'A')) assert.ok(failed.includes(name), `not caught: ${name}`);
});

/** Asks the facilitator to verify a payment before Anchor's proxy has written the sale: the order S3 forbids. */
const verifiesFirst: StartSeller = broken(async (world, payload) => {
  await ask(world, '/verify', payload);
  return false; // then handled by the proxy, as usual
});

/**
 * Anchor's proxy with its confirmation reading the facilitator's word
 * instead of the chain: any transaction named is taken to show the
 * transfer, at once.
 */
const believesFacilitator: StartSeller = (world) =>
  anchor({
    ...world,
    finalised: {
      transferIn: async () => ({ block: 1, logIndex: 0 }),
      authorizationUsed: async () => true,
      findAuthorizationUse: async () => `0x${'01'.repeat(32)}`,
      authorizationUseIn: async () => true,
      latestBlockTime: () => world.finalised.latestBlockTime(),
    },
  });

/** Anchor's proxy, and on each stop its ledger is tidied: the facts are taken out, leaving a file that still reads. */
const rewritesLedger: StartSeller = async (world) => {
  const inner = await anchor(world);
  return {
    ...inner,
    close: async () => {
      await inner.close();
      const lines = readFileSync(world.ledger, 'utf8').split('\n').filter((line) => line && !line.includes('"kind":"seen"') && !line.includes('"kind":"delivered"'));
      writeFileSync(world.ledger, lines.map((line) => line + '\n').join(''));
    },
  };
};

const byName = (invariant: string) => named((check) => check.invariant === invariant);

test('the kit catches a seller that asks the facilitator before its sale is on disk (S3)', async () => {
  const failed = await failing(verifiesFirst);
  assert.ok(failed.includes(byName('S3')[0]!), 'the order on disk');
});

test('the kit catches a seller that confirms on the facilitator\'s word (S4)', async () => {
  const failed = await failing(believesFacilitator);
  for (const name of byName('S4').slice(0, 3)) assert.ok(failed.includes(name), `not caught: ${name}`);
});

test('the kit catches a seller that rewrites its ledger (S5)', async () => {
  const failed = await failing(rewritesLedger);
  assert.ok(failed.includes(byName('S5')[0]!), 'the ledger only grows');
});
