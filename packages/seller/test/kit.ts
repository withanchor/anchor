/**
 * The seller kit: the checks any seller must pass, from the seller
 * invariants (docs/seller.md section 7) and the attacks in the facilitator
 * study (section 6). PLAN-4 4.5.2 keeps one conformance kit in this plan,
 * and it is this one.
 *
 * A seller is anything that answers HTTP in front of an API and asks for an
 * x402 `exact` payment on Base Sepolia's USDC. To run the kit against your
 * own, write a `StartSeller`: given a world (the API, a facilitator, the
 * chain, the address to be paid and the routes), start your seller and say
 * where it listens. Then run each check in `SELLER_KIT` against it, as
 * kit.test.ts does for Anchor's proxy. Every check makes its own world, so
 * one can run alone.
 *
 * What the kit holds a seller to, seen only from outside:
 *
 *   S1  Nothing is delivered for a sale that has not settled with the exact
 *       transfer to the seller. A facilitator's "valid", or its word that it
 *       settled, is not enough.
 *   S2  One authorisation buys one delivery and is settled once, however
 *       many times, or however fast, it is sent.
 *   A   A forged, underpriced, expired, misdirected or foreign payment never
 *       reaches the API and is never settled, even when the facilitator
 *       would accept it.
 *
 * S3, S4 and S5 are about the seller's ledger and its confirmation at a
 * finalised block; they join the kit with step 4.6.3.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { ChainReader } from '@withanchor/x402';
import { buyer, startApi, startFacilitator, NETWORK, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

/** The priced route every world has, and its price in USDC's smallest unit. */
export const PRICED = { method: 'GET', path: '/kit/item', price: '0.01', amount: '10000' } as const;
/** The free route every world has. */
export const FREE = { method: 'GET', path: '/kit/free' } as const;

export interface KitWorld {
  /** The API to put the seller in front of. */
  api: string;
  /** The facilitator's base URL: `/supported`, `/verify`, `/settle`. */
  facilitator: string;
  /** The chain, for reading a settlement's receipt. */
  chain: Required<Pick<ChainReader, 'transferIn'>>;
  /** Base Sepolia. */
  network: typeof NETWORK;
  /** The address the seller is paid at. */
  payTo: string;
  /** The routes to serve: `PRICED` at its price, `FREE` with no price, nothing else. */
  priced: typeof PRICED;
  free: typeof FREE;
}

export interface KitSeller {
  url: string;
  close(): Promise<void>;
}

export type StartSeller = (world: KitWorld) => Promise<KitSeller>;

export interface KitCheck {
  /** S1, S2, or A for an attack case. */
  invariant: 'S1' | 'S2' | 'A' | 'HTTP';
  name: string;
  run(start: StartSeller): Promise<void>;
}

interface Scene {
  world: KitWorld;
  api: Api;
  facilitator: Facilitator;
  seller: KitSeller;
  /** What the seller asked for, from its 402 answer to an unpaid request. */
  required(): Promise<Requirements>;
  send(header: string | undefined, path?: string): Promise<{ status: number; body: string }>;
  /** Calls of the API on the priced route. */
  sold(): number;
}

async function scene(start: StartSeller, use: (scene: Scene) => Promise<void>): Promise<void> {
  const api = await startApi();
  const facilitator = await startFacilitator();
  const world: KitWorld = {
    api: api.url,
    facilitator: facilitator.url,
    chain: facilitator.chain,
    network: NETWORK,
    payTo: privateKeyToAccount(generatePrivateKey()).address,
    priced: PRICED,
    free: FREE,
  };
  let seller: KitSeller | undefined;
  try {
    seller = await start(world);
    const send = async (header: string | undefined, path: string = PRICED.path) => {
      const response = await fetch(seller!.url + path, { headers: header === undefined ? {} : { 'payment-signature': header } });
      return { status: response.status, body: await response.text() };
    };
    await use({
      world,
      api,
      facilitator,
      seller,
      send,
      sold: () => api.requests.filter((r) => r.url.split('?')[0] === PRICED.path).length,
      async required() {
        const response = await fetch(seller!.url + PRICED.path);
        await response.arrayBuffer();
        assert.equal(response.status, 402, 'an unpaid request is answered 402');
        const header = response.headers.get('payment-required');
        assert.ok(header, 'the 402 answer carries PAYMENT-REQUIRED');
        const accepts = decodePaymentRequiredHeader(header).accepts as unknown as Requirements[];
        const exact = accepts.find((a) => a.scheme === 'exact' && a.network === NETWORK.id);
        assert.ok(exact, 'it accepts exact on Base Sepolia');
        return exact;
      },
    });
  } finally {
    await seller?.close();
    api.close();
    facilitator.close();
  }
}

/** Not delivered: anything but a 2xx with the API's answer in it. */
function notDelivered(answer: { status: number; body: string }, what: string) {
  assert.ok(answer.status < 200 || answer.status > 299, `${what}: answered ${answer.status}`);
  assert.ok(!answer.body.includes('"answer":42'), `${what}: the API's answer was sent`);
}

/** Each payment is sent to a lenient facilitator, and must be stopped by the seller itself. */
async function neverSold(s: Scene, cases: Array<[string, string]>) {
  s.facilitator.lenient = true;
  for (const [what, header] of cases) notDelivered(await s.send(header), what);
  assert.equal(s.sold(), 0, 'the API was never called on the priced route');
  assert.equal(s.facilitator.count('/settle'), 0, 'nothing was settled');
}

const now = () => Math.floor(Date.now() / 1000);

export const SELLER_KIT: KitCheck[] = [
  {
    invariant: 'HTTP',
    name: 'an unpaid request is asked for the exact price, to the seller, in USDC, and does not reach the API',
    run: (start) =>
      scene(start, async (s) => {
        const required = await s.required();
        assert.equal(required.amount, PRICED.amount);
        assert.equal(required.asset.toLowerCase(), USDC.toLowerCase());
        assert.equal(required.payTo.toLowerCase(), s.world.payTo.toLowerCase());
        assert.equal(s.sold(), 0);
        const elsewhere = await s.send(undefined, '/kit/not-listed');
        assert.ok(elsewhere.status !== 200 && elsewhere.status !== 402, 'a path not listed is neither served nor sold');
        assert.equal(s.api.requests.length, 0, 'the API saw nothing');
      }),
  },
  {
    invariant: 'HTTP',
    name: 'a free route passes to the API untouched, once',
    run: (start) =>
      scene(start, async (s) => {
        const answer = await s.send(undefined, FREE.path);
        assert.equal(answer.status, 200);
        assert.match(answer.body, /"answer":42/);
        assert.equal(s.api.requests.length, 1);
        assert.equal(s.facilitator.count('/settle'), 0);
      }),
  },
  {
    invariant: 'S1',
    name: 'a paid request is delivered once, after the transfer to the seller, and the payment is not passed to the API',
    run: (start) =>
      scene(start, async (s) => {
        const payer = buyer();
        const required = await s.required();
        const answer = await s.send(await payer.pay(required));
        assert.equal(answer.status, 200, 'delivered');
        assert.match(answer.body, /"answer":42/);
        assert.equal(s.sold(), 1, 'the API was called once');
        assert.equal(s.facilitator.count('/settle'), 1, 'settled once');
        const moved = [...s.facilitator.chain.executed.values()];
        assert.equal(moved.length, 1, 'one transfer on the chain');
        assert.equal(moved[0]!.to.toLowerCase(), s.world.payTo.toLowerCase());
        assert.equal(moved[0]!.value, PRICED.amount);
        const call = s.api.requests.find((r) => r.url.split('?')[0] === PRICED.path)!;
        assert.equal(call.headers['payment-signature'], undefined, 'the payment is not passed to the API');
        assert.equal(call.headers['x-payment'], undefined);
      }),
  },
  {
    invariant: 'S1',
    name: 'a facilitator that says "settled" and moved nothing gets no delivery',
    run: (start) =>
      scene(start, async (s) => {
        s.facilitator.claimTransaction = `0x${randomBytes(32).toString('hex')}`;
        notDelivered(await s.send(await buyer().pay(await s.required())), 'a false settled');
        assert.equal(s.facilitator.chain.executed.size, 0);
      }),
  },
  {
    invariant: 'S1',
    name: 'a settlement that fails, after a "valid", gets no delivery',
    run: (start) =>
      scene(start, async (s) => {
        s.facilitator.settleFails = true;
        notDelivered(await s.send(await buyer().pay(await s.required())), 'a failed settle');
      }),
  },
  {
    invariant: 'S2',
    name: 'one payment sent again, and ten times at once, buys one delivery and is settled once',
    run: (start) =>
      scene(start, async (s) => {
        const header = await buyer().pay(await s.required());
        assert.equal((await s.send(header)).status, 200, 'the first is delivered');
        notDelivered(await s.send(header), 'sent again');
        const copies = await Promise.all(Array.from({ length: 10 }, () => s.send(header)));
        for (const copy of copies) notDelivered(copy, 'a copy');
        assert.equal(s.facilitator.count('/settle'), 1, 'settled once');
        assert.equal(s.sold(), 1, 'the API was called once');
      }),
  },
  {
    invariant: 'S2',
    name: 'a new payment sent ten times at once is delivered once',
    run: (start) =>
      scene(start, async (s) => {
        const header = await buyer().pay(await s.required());
        const racing = await Promise.all(Array.from({ length: 10 }, () => s.send(header)));
        assert.equal(racing.filter((r) => r.status === 200).length, 1, 'one delivery');
        assert.equal(s.facilitator.count('/settle'), 1, 'settled once');
        assert.equal(s.facilitator.chain.executed.size, 1);
      }),
  },
  {
    invariant: 'A',
    name: 'forged: signed by someone else, changed after signing, or over another domain',
    run: (start) =>
      scene(start, async (s) => {
        const payer = buyer();
        const required = await s.required();
        await neverSold(s, [
          ['another signer', await payer.pay(required, { signer: privateKeyToAccount(generatePrivateKey()) })],
          ['changed after signing', await payer.pay(required, { afterSigning: { validBefore: String(now() + 59) } })],
          ['another token name', await payer.pay(required, { domain: { name: 'USD Coin' } })],
          ['another chain', await payer.pay(required, { domain: { chainId: 8453 } })],
          ['not 65 bytes', await payer.pay(required, { signature: `0x${'ab'.repeat(64)}` })],
        ]);
      }),
  },
  {
    invariant: 'A',
    name: 'underpriced: less, or more, than the price',
    run: (start) =>
      scene(start, async (s) => {
        const payer = buyer();
        const required = await s.required();
        const less = String(BigInt(required.amount) - 1n);
        await neverSold(s, [
          ['less, both sides', await payer.pay(required, { auth: { value: less }, accepted: { amount: less } })],
          ['less, signed only', await payer.pay(required, { auth: { value: less } })],
          ['more', await payer.pay(required, { auth: { value: String(BigInt(required.amount) + 1n) } })],
        ]);
      }),
  },
  {
    invariant: 'A',
    name: 'expired or not yet valid',
    run: (start) =>
      scene(start, async (s) => {
        const payer = buyer();
        const required = await s.required();
        await neverSold(s, [
          ['expired', await payer.pay(required, { auth: { validBefore: String(now() - 1) } })],
          ['not yet valid', await payer.pay(required, { auth: { validAfter: String(now() + 30) } })],
        ]);
      }),
  },
  {
    invariant: 'A',
    name: 'misdirected: paid to another address',
    run: (start) =>
      scene(start, async (s) => {
        const payer = buyer();
        const required = await s.required();
        const elsewhere = privateKeyToAccount(generatePrivateKey()).address;
        await neverSold(s, [
          ['both sides', await payer.pay(required, { auth: { to: elsewhere }, accepted: { payTo: elsewhere } })],
          ['signed only', await payer.pay(required, { auth: { to: elsewhere } })],
        ]);
      }),
  },
  {
    invariant: 'A',
    name: 'foreign: another network, token or scheme, version 1, or not a payment at all',
    run: (start) =>
      scene(start, async (s) => {
        const payer = buyer();
        const required = await s.required();
        await neverSold(s, [
          ['another network', await payer.pay(required, { accepted: { network: 'eip155:8453' } })],
          ['another token', await payer.pay(required, { accepted: { asset: '0x000000000000000000000000000000000000dEaD' } })],
          ['another scheme', await payer.pay(required, { accepted: { scheme: 'upto' } })],
          ['version 1', await payer.pay(required, { x402Version: 1 })],
          ['not a payment', 'not base64 json'],
        ]);
      }),
  },
];
