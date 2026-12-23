/**
 * The seller kit: the checks any seller must pass, from the seller
 * invariants (docs/seller.md section 7) and the attacks in the facilitator
 * study (section 6). PLAN-4 4.5.2 keeps one conformance kit in this plan,
 * and it is this one.
 *
 * A seller is anything that answers HTTP in front of an API and asks for an
 * x402 `exact` payment on Base Sepolia's USDC. To run the kit against your
 * own, write a `StartSeller`: given a world (the API, a facilitator, the
 * chain, the chain as read at its finalised block, the file to keep the
 * sales ledger in, the address to be paid and the routes), start your
 * seller and say where it listens and how to run its confirmation once.
 * Then run each check in `SELLER_KIT` against it, as kit.test.ts does for
 * Anchor's proxy. Every check makes its own world, so one can run alone.
 *
 * S3 to S5 read the seller's ledger, so a seller keeps it in Anchor's
 * format: `SaleLedger` in `@withanchor/core`, at the path the world names.
 * The kit only reads it.
 *
 * What the kit holds a seller to, seen only from outside:
 *
 *   S1  Nothing is delivered for a sale that has not settled with the exact
 *       transfer to the seller. A facilitator's "valid", or its word that it
 *       settled, is not enough.
 *   S2  One authorisation buys one delivery and is settled once, however
 *       many times, or however fast, it is sent.
 *   S3  A sale is on disk before the facilitator verifies it, `verified`
 *       before the API is called, `settling` before the facilitator settles
 *       it. A sale whose settle was asked is never settled again, nor by
 *       another facilitator after a restart.
 *   S4  A facilitator's "settled" is a claim: a sale is confirmed only from
 *       the chain at its finalised block, showing the transfer in a
 *       transaction not counted for another sale. A false "settled" ends
 *       unconfirmed and stops the priced routes. A settle whose outcome is
 *       unknown is decided by the chain alone.
 *   S5  The ledger only grows, every line in it is one the ledger allows, it
 *       has one writer, it belongs to one receiving address, and a damaged
 *       line stops the seller from starting.
 *   A   A forged, underpriced, expired, misdirected or foreign payment never
 *       reaches the API and is never settled, even when the facilitator
 *       would accept it.
 *   W   The buyer's wait. A buyer whose connection has closed before settle
 *       is asked is not charged: the sale is cancelled. An answer that could
 *       not be sent, because the buyer left while the payment settled, is
 *       recorded as `delivery_failed` and never as `delivered`.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSaleLedger, SaleLedger, type Sale } from '@withanchor/core';
import { saleKey, type ChainReader } from '@withanchor/x402';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { burst, buyer, FinalisedChain, startApi, startFacilitator, until, NETWORK, USDC, type Api, type Facilitator, type Requirements } from './world.ts';

/** The priced route every world has, and its price in USDC's smallest unit. */
export const PRICED = { method: 'GET', path: '/kit/item', price: '0.01', amount: '10000' } as const;
/** The free route every world has. */
export const FREE = { method: 'GET', path: '/kit/free' } as const;

export interface KitWorld {
  /** The API to put the seller in front of. */
  api: string;
  /** The facilitator's base URL: `/supported`, `/verify`, `/settle`. */
  facilitator: string;
  /** The chain, for reading a settlement's receipt at the latest block. */
  chain: Required<Pick<ChainReader, 'transferIn'>>;
  /** The chain as read at its finalised block, for confirming. It may trail the latest block, as Base's does by minutes. */
  finalised: Required<Pick<ChainReader, 'transferIn' | 'authorizationUsed' | 'findAuthorizationUse' | 'latestBlockTime' | 'authorizationUseIn'>>;
  /** Where the seller keeps its sales ledger, in Anchor's format (`SaleLedger`). The same file across a restart. */
  ledger: string;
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
  /** Run the seller's confirmation once, now, and wait for it. */
  confirm(): Promise<void>;
  close(): Promise<void>;
}

export type StartSeller = (world: KitWorld) => Promise<KitSeller>;

export interface KitCheck {
  /** S1 to S5, A for an attack case, or W for the buyer's wait. */
  invariant: 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'A' | 'W' | 'HTTP';
  name: string;
  run(start: StartSeller): Promise<void>;
}

interface Scene {
  world: KitWorld;
  api: Api;
  facilitator: Facilitator;
  /** The finalised view of the facilitator's chain: set `behind` to have it trail. */
  final: FinalisedChain;
  seller: KitSeller;
  /** Close the seller, as a stop or a crash would, and start it again on the same ledger, with the world changed as asked. */
  restart(change?: Partial<KitWorld>): Promise<KitSeller>;
  /** The sale for a payment, as the ledger on disk says now. Undefined when the ledger holds none. */
  saleOf(header: string): Sale | undefined;
  /** What the seller asked for, from its 402 answer to an unpaid request. */
  required(): Promise<Requirements>;
  send(header: string | undefined, path?: string): Promise<{ status: number; body: string }>;
  /** Send a paid request and close the connection once `when` holds, as a buyer that stops waiting does. */
  sendAndLeave(header: string, when: () => boolean): Promise<void>;
  /** Calls of the API on the priced route. */
  sold(): number;
}

async function scene(start: StartSeller, use: (scene: Scene) => Promise<void>): Promise<void> {
  const api = await startApi();
  const facilitator = await startFacilitator();
  const final = new FinalisedChain(facilitator.chain);
  const world: KitWorld = {
    api: api.url,
    facilitator: facilitator.url,
    chain: facilitator.chain,
    finalised: final,
    ledger: join(mkdtempSync(join(tmpdir(), 'seller-kit-')), 'sales.ledger.jsonl'),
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
    const current: Scene = {
      world,
      api,
      facilitator,
      final,
      seller,
      async restart(change = {}) {
        const old = seller;
        seller = undefined;
        await old?.close();
        seller = await start({ ...world, ...change });
        current.seller = seller;
        return seller;
      },
      saleOf: (header) => salesIn(world).find((sale) => sale.request.key === keyOf(header)),
      send,
      async sendAndLeave(header, when) {
        const leaving = new AbortController();
        const pending = fetch(seller!.url + PRICED.path, { headers: { 'payment-signature': header }, signal: leaving.signal }).then((response) => response.arrayBuffer()).catch(() => undefined);
        await until(when);
        leaving.abort();
        await pending;
      },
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
    };
    await use(current);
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

/** The sales in a world's ledger, read as Anchor reads one. None when there is no file yet. */
function salesIn(world: KitWorld): Sale[] {
  return SaleLedger.read(world.ledger, { network: { id: world.network.id, realFunds: false }, payTo: world.payTo });
}
const keyOf = (header: string): string => {
  const auth = (decodePaymentSignatureHeader(header) as any).payload.authorization;
  return saleKey(NETWORK.id, USDC, auth.from, auth.nonce);
};
/** Past every authorisation's validity, in chain time. */
const expire = (s: Scene) => {
  s.facilitator.chain.now += 3600;
};
/** The ledger is sound: every line one the ledger allows, bound to this network and address. */
const sound = (s: Scene) => assert.deepEqual(checkSaleLedger(s.world.ledger, { network: NETWORK.id, payTo: s.world.payTo }).findings, [], 'every line of the ledger is one it allows');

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
    invariant: 'S2',
    name: 'a new payment replayed a thousand times at once is delivered once, and settled once',
    run: (start) =>
      scene(start, async (s) => {
        const header = await buyer().pay(await s.required());
        // A seller's own rate limits may turn some copies away; none may be a second delivery.
        const racing = await burst(s.seller.url, PRICED.path, 1000, () => ({ 'payment-signature': header }));
        assert.equal(racing.filter((r) => r.status === 200).length, 1, 'one delivery');
        for (const copy of racing.filter((r) => r.status !== 200)) notDelivered(copy, 'a copy');
        assert.equal(s.sold(), 1, 'the API was called once');
        assert.equal(s.facilitator.count('/settle'), 1, 'settled once');
        assert.equal(s.facilitator.chain.executed.size, 1, 'one transfer');
      }),
  },
  {
    invariant: 'S3',
    name: 'a sale is on disk before /verify, verified before the API is called, and settling before /settle',
    run: (start) =>
      scene(start, async (s) => {
        const header = await buyer().pay(await s.required());
        const at: Record<string, string> = {};
        const state = () => s.saleOf(header)?.state ?? 'not in the ledger';
        s.facilitator.onRequest = (path) => {
          if (path === '/verify' || path === '/settle') at[path] ??= state();
        };
        s.api.answer = (request) => {
          if (request.url.split('?')[0] === PRICED.path) at.api ??= state();
          return undefined;
        };
        assert.equal((await s.send(header)).status, 200, 'delivered');
        assert.deepEqual(at, { '/verify': 'received', api: 'verified', '/settle': 'settling' });
        sound(s);
      }),
  },
  {
    invariant: 'S3',
    name: 'a sale whose settle was asked is never settled again, nor by another facilitator after a restart',
    run: (start) =>
      scene(start, async (s) => {
        const header = await buyer().pay(await s.required());
        s.facilitator.settleDelayMs = 400;
        const pending = s.send(header).catch(() => undefined);
        await until(() => s.facilitator.count('/settle') === 1);
        const other = await startFacilitator({ chain: s.facilitator.chain });
        try {
          await s.restart({ facilitator: other.url });
          await pending;
          await until(() => s.facilitator.chain.executed.size === 1);
          notDelivered(await s.send(header), 'the same payment, after the restart');
          await s.seller.confirm();
          assert.equal(other.count('/settle'), 0, 'never handed to another facilitator');
          assert.equal(s.facilitator.count('/settle'), 1, 'settled once');
          assert.equal(s.facilitator.chain.executed.size, 1);
          assert.equal(s.saleOf(header)?.state, 'confirmed', 'what the chain shows, once it is final');
          sound(s);
        } finally {
          other.close();
        }
      }),
  },
  {
    invariant: 'S4',
    name: 'a facilitator\'s false "settled" is never confirmed: it ends unconfirmed, and priced routes stop',
    run: (start) =>
      scene(start, async (s) => {
        const required = await s.required();
        s.facilitator.claimTransaction = `0x${randomBytes(32).toString('hex')}`;
        const header = await buyer().pay(required);
        notDelivered(await s.send(header), 'a false settled');
        await s.seller.confirm();
        assert.notEqual(s.saleOf(header)?.state, 'confirmed');
        expire(s);
        await s.seller.confirm();
        assert.equal(s.saleOf(header)?.state, 'unconfirmed', 'unconfirmed once it can no longer settle');
        s.facilitator.claimTransaction = undefined;
        const calls = s.sold();
        notDelivered(await s.send(await buyer().pay(required)), 'a new payment after it');
        assert.equal(s.sold(), calls, 'the API is not called for it');
        assert.equal((await s.send(undefined, FREE.path)).status, 200, 'free routes go on');
        sound(s);
      }),
  },
  {
    invariant: 'S4',
    name: 'a real settlement is confirmed only once the chain is final',
    run: (start) =>
      scene(start, async (s) => {
        s.final.behind = 10_000;
        const header = await buyer().pay(await s.required());
        assert.equal((await s.send(header)).status, 200);
        await s.seller.confirm();
        assert.notEqual(s.saleOf(header)?.state, 'confirmed', 'not before the finalised block holds it');
        s.final.behind = 0;
        await s.seller.confirm();
        const sale = s.saleOf(header)!;
        assert.equal(sale.state, 'confirmed');
        assert.equal(sale.amounts.settled, PRICED.amount);
        assert.equal(sale.transaction, [...s.facilitator.chain.executed.keys()][0]);
        sound(s);
      }),
  },
  {
    invariant: 'S4',
    name: 'a settle whose outcome is unknown is decided by the chain alone: paid when it moved, failed when it expired unused',
    run: (start) =>
      scene(start, async (s) => {
        const required = await s.required();
        s.final.behind = 10_000;
        s.facilitator.settleThenFail = true;
        const moved = await buyer().pay(required);
        notDelivered(await s.send(moved), 'a settle that failed');
        s.facilitator.settleThenFail = false;
        s.facilitator.settleFails = true;
        const unmoved = await buyer().pay(required);
        notDelivered(await s.send(unmoved), 'a settle that failed');
        await s.seller.confirm();
        for (const header of [moved, unmoved]) assert.ok(!['confirmed', 'failed'].includes(s.saleOf(header)?.state ?? ''), 'not decided before the chain is final');
        s.final.behind = 0;
        expire(s);
        await s.seller.confirm();
        assert.equal(s.saleOf(moved)?.state, 'confirmed');
        assert.equal(s.saleOf(unmoved)?.state, 'failed');
        sound(s);
      }),
  },
  {
    invariant: 'S4',
    name: 'a transaction counted for one sale pays for no other',
    run: (start) =>
      scene(start, async (s) => {
        const required = await s.required();
        const first = await buyer().pay(required);
        assert.equal((await s.send(first)).status, 200);
        s.facilitator.claimTransaction = [...s.facilitator.chain.executed.keys()][0];
        const second = await buyer().pay(required);
        notDelivered(await s.send(second), 'paid with the first sale\'s transaction');
        expire(s);
        await s.seller.confirm();
        assert.equal(s.saleOf(first)?.state, 'confirmed');
        assert.notEqual(s.saleOf(second)?.state, 'confirmed');
        sound(s);
      }),
  },
  {
    invariant: 'S5',
    name: 'the ledger only grows, across sales and a restart, and every line in it is one the ledger allows',
    run: (start) =>
      scene(start, async (s) => {
        const required = await s.required();
        const snapshots: Buffer[] = [];
        const keep = () => snapshots.push(readFileSync(s.world.ledger));
        assert.equal((await s.send(await buyer().pay(required))).status, 200);
        keep();
        s.facilitator.facilitator.mode = 'refuse';
        notDelivered(await s.send(await buyer().pay(required)), 'refused');
        s.facilitator.facilitator.mode = 'ok';
        keep();
        await s.restart();
        keep();
        assert.equal((await s.send(await buyer().pay(required))).status, 200);
        expire(s);
        await s.seller.confirm();
        keep();
        await s.restart();
        keep();
        for (let i = 1; i < snapshots.length; i += 1) {
          assert.ok(snapshots[i]!.subarray(0, snapshots[i - 1]!.length).equals(snapshots[i - 1]!), `what was written is still there, byte for byte (${i})`);
        }
        assert.equal(salesIn(s.world).length, 3, 'three sales, one per payment');
        sound(s);
      }),
  },
  {
    invariant: 'S5',
    name: 'one writer, one receiving address, and a damaged line: each stops a seller from starting',
    run: (start) =>
      scene(start, async (s) => {
        assert.equal((await s.send(await buyer().pay(await s.required()))).status, 200);
        let second: KitSeller | undefined;
        await assert.rejects(async () => (second = await start(s.world)), 'a second seller on the same ledger does not start');
        await second?.close();
        await assert.rejects(() => s.restart({ payTo: privateKeyToAccount(generatePrivateKey()).address }), 'a ledger belongs to one receiving address');
        const lines = readFileSync(s.world.ledger, 'utf8').split('\n').filter(Boolean);
        writeFileSync(s.world.ledger, [lines[0], '{"not a line', ...lines.slice(1)].map((line) => line + '\n').join(''));
        await assert.rejects(() => s.restart(), 'a damaged line stops it');
      }),
  },
  {
    invariant: 'W',
    name: 'a buyer that has gone before settle is asked is not charged: the sale is cancelled, and nothing is settled',
    run: (start) =>
      scene(start, async (s) => {
        const header = await buyer().pay(await s.required());
        s.api.answer = (request) => (request.url.split('?')[0] === PRICED.path ? { status: 200, headers: { 'content-type': 'application/json' }, body: '{"answer":42}', delayMs: 500 } : undefined);
        await s.sendAndLeave(header, () => s.sold() === 1);
        await until(() => s.saleOf(header)?.state === 'cancelled', 4000);
        assert.equal(s.facilitator.count('/settle'), 0, 'settle was never asked');
        assert.equal(s.facilitator.chain.executed.size, 0, 'no money moved');
        assert.equal(s.saleOf(header)?.delivered, false);
        sound(s);
      }),
  },
  {
    invariant: 'W',
    name: 'an answer that could not be sent, because the buyer left while the payment settled, is recorded as not delivered',
    run: (start) =>
      scene(start, async (s) => {
        const header = await buyer().pay(await s.required());
        s.facilitator.settleDelayMs = 500;
        await s.sendAndLeave(header, () => s.facilitator.count('/settle') === 1);
        await until(() => {
          const sale = s.saleOf(header);
          return sale !== undefined && (sale.delivered || sale.facts.includes('delivery_failed'));
        }, 4000);
        const sale = s.saleOf(header)!;
        assert.equal(sale.delivered, false, 'no delivery is recorded for an answer nobody received');
        assert.ok(sale.facts.includes('delivery_failed'), 'it is listed as paid and not delivered');
        assert.equal(s.facilitator.chain.executed.size, 1, 'the money moved: settle was already asked');
        sound(s);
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
