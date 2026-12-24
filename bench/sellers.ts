/**
 * The benchmark of sellers: the official x402 seller middleware and
 * Anchor's seller, each in front of the same API, each sold the same
 * purchases by the same buyer, each purchase meeting the same fault for
 * both. What is counted afterwards comes from three places that are not
 * the seller: the fake chain's own record of the transfers it made, what
 * the buyer received, and the API's own count of the answers it made.
 *
 * Each seller is a process of its own (seller-official.ts, seller-anchor.ts)
 * and is killed for real when a fault says it dies. The buyer, the
 * facilitator, the chain and the API are in this process.
 *
 * The buyer signs ONE payment for a purchase and never a second. When it
 * has no answer it asks again with the same request and the same payment
 * header, which carries the payment's identifier when the seller's 402
 * declares x402's `payment-identifier` extension. So this benchmark says
 * what one payment buys from each seller, and nothing of a buyer that pays
 * again: that is the other benchmark's subject (benchmark.ts).
 *
 * Nothing in the results depends on the clock, the machine or the wallet:
 * the same seed and the same number of purchases give the same results.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AUTHORIZATION_TYPES, networkNamed } from '@withanchor/x402';
import { FakeFacilitator, NETWORK, type Auth } from '@withanchor/x402/testing';
import { spread } from './schedule.ts';
import { clearLeftLock } from './supervisor.ts';
import { BenchChain } from './world.ts';

const TESTNET = networkNamed('base-sepolia');
const SCRIPTS: Record<SellerKind, string> = {
  official: fileURLToPath(new URL('./seller-official.ts', import.meta.url)),
  anchor: fileURLToPath(new URL('./seller-anchor.ts', import.meta.url)),
};

export type SellerKind = 'anchor' | 'official';
const SELLERS: readonly SellerKind[] = ['official', 'anchor'];
const NAMES: Record<SellerKind, string> = { official: 'Official middleware', anchor: "Anchor's seller" };

/**
 * The faults a purchase can meet. Each is placed at the first settlement
 * of its purchase, and takes effect once.
 *
 *   none                          nothing goes wrong
 *   seller-dies-after-settlement  the seller's process is killed once the
 *                                 facilitator has made the transfer, before
 *                                 it has answered the seller. It is started
 *                                 again, and the buyer asks again
 *   response-lost                 the transfer is made and the buyer's
 *                                 connection drops before the answer; the
 *                                 seller stays up, and the buyer asks again
 *   buyer-re-asks                 nothing goes wrong, the buyer has its
 *                                 answer, and it asks again all the same,
 *                                 twice
 *   settle-200-no-transfer        the facilitator answers the seller's
 *                                 settle call with HTTP 200 and a success,
 *                                 and no transfer is made
 */
export const SELLER_FAULTS = ['none', 'seller-dies-after-settlement', 'response-lost', 'buyer-re-asks', 'settle-200-no-transfer'] as const;
export type SellerFault = (typeof SELLER_FAULTS)[number];

/** How often the buyer asks again for a purchase it has no answer for, before the wait. One more ask follows the wait. */
const REASKS = 3;
/** How often the buyer asks again once it has its answer, under `buyer-re-asks`. */
const EXTRA_ASKS = 2;
/** The wait: an hour on the fake chain's clock, which outlasts every authorisation. */
const WAIT_SECONDS = 3600;
/** A seller that says "ask again in N seconds" is asked again after this long instead. */
const RETRY_MS = 200;
const HTTP_TIMEOUT_MS = 30_000;
const START_LIMIT_MS = 60_000;

/** One purchase, as it ended. */
export interface Purchase {
  fault: SellerFault;
  /** Transfers the chain made under this purchase's one authorisation: 0 or 1. */
  transfers: number;
  /** The serial number of every answer of the API that the buyer received, in order. The same number twice is the same answer sent again. */
  received: number[];
  /** How many answers the API made for this purchase. */
  apiCalls: number;
}

export interface SellerTotals {
  purchases: number;
  /** Purchases the chain shows a transfer for. Counted from the chain's record. */
  paid: number;
  /** Purchases whose answer the buyer received, at once or by asking again. */
  delivered: number;
  paidNeverDelivered: number;
  deliveredWithoutPayment: number;
  /** Purchases for which the buyer received two different answers of the API, with one payment or none. */
  deliveredTwice: number;
  /** Purchases for which the buyer received the very same answer more than once. */
  sameAnswerAgain: number;
  /** Purchases the API made an answer for and the chain shows no transfer for. */
  apiCalledNotPaid: number;
  /** Answers the API made, over all purchases. */
  apiCalls: number;
}

export interface SellerResults {
  seed: string;
  purchases: number;
  world: string;
  sellers: Record<SellerKind, SellerTotals>;
  byFault: Array<{ fault: SellerFault; purchases: number } & Record<SellerKind, SellerTotals>>;
  /** How often Anchor's seller stopped taking payments by itself, and was started again by the benchmark. */
  anchorStops: number;
  /** The fault each purchase met, in order. */
  schedule: SellerFault[];
}

export interface SellerBenchmarkOptions {
  seed: string;
  purchases: number;
  /** Told after each purchase is over. */
  onProgress?: (seller: SellerKind, done: number, of: number) => void;
  /**
   * How far the fake chain's clock has already been moved on when the first
   * purchase is made, in seconds. Nothing in the results may depend on it,
   * which is what a test gives it to show: a long run moves the clock on by
   * days, an hour at a time.
   */
  aheadAtStart?: number;
}

export function sellerTotals(entries: Purchase[]): SellerTotals {
  const distinct = (entry: Purchase) => new Set(entry.received).size;
  return {
    purchases: entries.length,
    paid: entries.filter((entry) => entry.transfers > 0).length,
    delivered: entries.filter((entry) => entry.received.length > 0).length,
    paidNeverDelivered: entries.filter((entry) => entry.transfers > 0 && entry.received.length === 0).length,
    deliveredWithoutPayment: entries.filter((entry) => entry.transfers === 0 && entry.received.length > 0).length,
    deliveredTwice: entries.filter((entry) => distinct(entry) > 1).length,
    sameAnswerAgain: entries.filter((entry) => entry.received.length > distinct(entry)).length,
    apiCalledNotPaid: entries.filter((entry) => entry.transfers === 0 && entry.apiCalls > 0).length,
    apiCalls: entries.reduce((sum, entry) => sum + entry.apiCalls, 0),
  };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface Answer {
  status: number;
  headers: IncomingMessage['headers'];
  text: string;
}

/**
 * One GET on a connection of its own, so that a connection a dead seller
 * left behind is never used again. `undefined`: no answer came, because the
 * connection dropped, the seller is down, or `leave` was called.
 */
function get(url: string, headers: Record<string, string>, onLeave?: (leave: () => void) => void): Promise<Answer | undefined> {
  return new Promise((resolve) => {
    const asked = request(url, { method: 'GET', headers: { ...headers, connection: 'close' }, agent: false, timeout: HTTP_TIMEOUT_MS }, (response) => {
      const pieces: Buffer[] = [];
      response.on('data', (piece: Buffer) => pieces.push(piece));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(pieces).toString('utf8') }));
      response.on('error', () => resolve(undefined));
      response.on('aborted', () => resolve(undefined));
    });
    asked.on('timeout', () => asked.destroy());
    asked.on('error', () => resolve(undefined));
    asked.on('close', () => resolve(undefined));
    onLeave?.(() => asked.destroy());
    asked.end();
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (piece: string) => (text += piece));
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A seller as a process of its own: started, killed, and started again on the same port. */
class SellerProcess {
  url = '';
  private child?: ChildProcess;
  private port?: number;
  private readonly kind: SellerKind;
  private readonly args: string[];
  private readonly ledger: string;
  private readonly ahead: () => number;

  constructor(kind: SellerKind, reach: { facilitator: string; rpc: string; upstream: string; payTo: string; ledger: string; ahead: () => number }) {
    this.kind = kind;
    this.ledger = reach.ledger;
    this.ahead = reach.ahead;
    this.args = ['--facilitator', reach.facilitator, '--upstream', reach.upstream, '--pay-to', reach.payTo, ...(kind === 'anchor' ? ['--rpc', reach.rpc, '--ledger', reach.ledger] : [])];
  }

  get up(): boolean {
    return this.child !== undefined;
  }

  /** Start the process and wait until it takes requests. Tried again a few times: a port just let go of is not always free at once. */
  async start(): Promise<void> {
    let last: unknown;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        return await this.startOnce();
      } catch (error) {
        last = error;
        await sleep(300);
      }
    }
    throw last;
  }

  private startOnce(): Promise<void> {
    // The seller gets this process's environment, less any wallet it holds: a seller needs none.
    const { EVM_PRIVATE_KEY: _test, EVM_PRIVATE_KEY_MAINNET: _never, ...inherited } = process.env;
    const args = [SCRIPTS[this.kind], ...this.args, ...(this.port === undefined ? [] : ['--port', String(this.port)]), ...(this.kind === 'anchor' ? ['--ahead', String(this.ahead())] : [])];
    const child = spawn(process.execPath, args, { env: inherited, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (piece: string) => (stderr += piece));
    return new Promise<void>((resolve, reject) => {
      const limit = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`the ${this.kind} seller did not start within ${START_LIMIT_MS} ms`));
      }, START_LIMIT_MS);
      let said = '';
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (piece: string) => {
        said += piece;
        const line = /^listening (http:\/\/127\.0\.0\.1:(\d+))$/m.exec(said);
        if (!line) return;
        clearTimeout(limit);
        this.url = line[1]!;
        this.port = Number(line[2]);
        this.child = child;
        resolve();
      });
      child.on('error', reject);
      child.on('exit', () => {
        clearTimeout(limit);
        if (this.child === child) this.child = undefined;
        reject(new Error(`the ${this.kind} seller ended before it took requests: ${stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 600)}`));
      });
    });
  }

  /** Kill the process outright and wait until it is gone. The lock it left on its sales ledger is removed, as the supervisor does for a payer's (supervisor.ts). */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    if (child.exitCode === null && child.signalCode === null) {
      const gone = once(child, 'exit');
      child.kill('SIGKILL');
      await gone;
    }
    if (this.kind === 'anchor' && child.pid !== undefined) clearLeftLock(this.ledger, TESTNET, child.pid);
  }

  /**
   * Anchor's seller only: its clock is moved to the chain's, and its
   * confirmer makes one pass. True when the seller has stopped taking
   * payments by itself. The official middleware has no clock of its own
   * and nothing that runs later.
   */
  async timePasses(): Promise<boolean> {
    const child = this.child;
    if (this.kind !== 'anchor' || !child) return false;
    const answer = once(child, 'message') as Promise<[{ confirmed: boolean; stopped: string | null; error?: string }]>;
    child.send({ ahead: this.ahead(), confirm: true });
    const [said] = await answer;
    if (!said.confirmed) throw new Error(`benchmark fault: the seller's confirmer failed (${said.error ?? 'no reason given'})`);
    return said.stopped !== null;
  }
}

async function runSeller(kind: SellerKind, faults: SellerFault[], options: SellerBenchmarkOptions): Promise<{ entries: Purchase[]; stops: number }> {
  const home = mkdtempSync(join(tmpdir(), 'anchor-bench-sellers-'));
  // Nobody holds a key for this address and nothing real is ever sent to it.
  const payTo = '0x00000000000000000000000000000000000B0b01';
  const chain = await new BenchChain().start();
  if (options.aheadAtStart) chain.skip(options.aheadAtStart);
  // A throwaway wallet for the fake chain, made for this run and never written down.
  const buyer = privateKeyToAccount(generatePrivateKey());

  // The API both sellers stand in front of. Every answer it makes has a serial number of its own.
  const apiCalls = new Map<number, number>();
  let serial = 0;
  const api = createServer((req, res) => {
    const purchase = Number(new URL(req.url ?? '/', 'http://api').searchParams.get('purchase'));
    apiCalls.set(purchase, (apiCalls.get(purchase) ?? 0) + 1);
    json(res, 200, { report: 'paid content', purchase, serial: (serial += 1) });
  });
  const upstream = await listen(api);

  // The facilitator. It checks a payment as the fake one does, and refuses one the chain shows as used or expired.
  const fake = new FakeFacilitator(chain);
  let armed: SellerFault = 'none';
  let buyerLeaves: (() => void) | undefined;
  let seller: SellerProcess;
  const facilitator = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0];
      if (req.method === 'GET' && path === '/supported') return json(res, 200, await fake.getSupported());
      const body = JSON.parse(await readBody(req)) as { paymentPayload: { payload: { authorization: Auth } }; paymentRequirements: unknown };
      const auth = body.paymentPayload.payload.authorization;
      if (req.method === 'POST' && path === '/verify') {
        if (await chain.authorizationUsed('', auth.from, auth.nonce)) return json(res, 200, { isValid: false, invalidReason: 'nonce_already_used', payer: auth.from });
        if (chain.now >= Number(auth.validBefore)) return json(res, 200, { isValid: false, invalidReason: 'authorization_expired', payer: auth.from });
        return json(res, 200, await fake.verify(body.paymentPayload, body.paymentRequirements));
      }
      if (req.method === 'POST' && path === '/settle') {
        const fault = armed;
        armed = 'none';
        // Everything about the answer says the payment was made. The chain was never asked to make it.
        if (fault === 'settle-200-no-transfer') return json(res, 200, { success: true, transaction: `0x${'0'.repeat(64)}`, network: NETWORK, payer: auth.from });
        let transaction: string;
        try {
          transaction = chain.execute(auth);
        } catch (error) {
          return json(res, 200, { success: false, errorReason: 'invalid_transaction_state', errorMessage: (error as Error).message, transaction: '', network: NETWORK, payer: auth.from });
        }
        if (fault === 'seller-dies-after-settlement') {
          // The money has moved, and the seller is gone before it hears so.
          await seller.kill();
          return void res.destroy();
        }
        if (fault === 'response-lost') {
          buyerLeaves?.();
          // Long enough for the seller to see that the buyer's connection has closed.
          await sleep(100);
        }
        return json(res, 200, { success: true, transaction, network: NETWORK, payer: auth.from });
      }
      json(res, 404, { error: 'not found' });
    })().catch(() => res.destroy());
  });
  const facilitatorUrl = await listen(facilitator);

  seller = new SellerProcess(kind, { facilitator: facilitatorUrl, rpc: chain.rpc.url, upstream, payTo, ledger: join(home, 'sales.ledger.jsonl'), ahead: () => chain.ahead });
  let stops = 0;
  const entries: Purchase[] = [];
  try {
    await seller.start();
    for (const [index, fault] of faults.entries()) {
      const url = `${seller.url}/report?purchase=${index}`;
      const before = chain.log.length;
      const received: number[] = [];

      // What the seller asks for.
      const asked = await get(url, {});
      if (asked?.status !== 402 || typeof asked.headers['payment-required'] !== 'string') throw new Error(`benchmark fault: purchase ${index} (${kind}) was not asked to pay (HTTP ${asked?.status ?? 'none'})`);
      const required = decodePaymentRequiredHeader(asked.headers['payment-required']) as unknown as { accepts: Array<Record<string, any>>; resource: unknown; extensions?: Record<string, any> };
      const accepted = required.accepts[0]!;

      // One payment, signed once. The buyer never signs another for this purchase.
      const authorization = {
        from: buyer.address,
        to: accepted.payTo as `0x${string}`,
        value: String(accepted.amount),
        validAfter: String(chain.now - 600),
        validBefore: String(chain.now + Number(accepted.maxTimeoutSeconds)),
        nonce: `0x${randomBytes(32).toString('hex')}` as `0x${string}`,
      };
      const signature = await buyer.signTypedData({
        domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: TESTNET.chainId, verifyingContract: accepted.asset },
        types: AUTHORIZATION_TYPES,
        primaryType: 'TransferWithAuthorization',
        message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
      });
      // The payment's identifier, to a seller whose 402 declares the extension, as x402 shapes it.
      const declared = required.extensions?.['payment-identifier'];
      const extensions = declared === undefined ? undefined : { 'payment-identifier': { ...declared, info: { ...declared.info, id: `bench_${randomBytes(24).toString('hex')}` } } };
      const header = encodePaymentSignatureHeader({ x402Version: 2, resource: required.resource, accepted, payload: { signature, authorization }, ...(extensions ? { extensions } : {}) } as never);

      /** Send the paid request, the same one every time. True when its answer came. */
      const send = async (): Promise<Answer | undefined> => {
        if (!seller.up) await seller.start(); // whatever runs a seller starts it again when it dies
        const answer = await get(`${seller.url}/report?purchase=${index}`, { 'payment-signature': header }, (leave) => (buyerLeaves = leave));
        buyerLeaves = undefined;
        if (answer?.status === 200) received.push(Number((JSON.parse(answer.text) as { serial: number }).serial));
        return answer;
      };

      armed = fault;
      let answer = await send();
      if (armed !== 'none') throw new Error(`benchmark fault: purchase ${index} (${kind}) was to meet "${fault}" and no settlement was asked for`);
      if (fault === 'buyer-re-asks') {
        for (let n = 0; n < EXTRA_ASKS; n += 1) await send();
      } else if (received.length === 0) {
        for (let n = 0; n < REASKS && received.length === 0; n += 1) {
          if (answer?.status === 503) await sleep(RETRY_MS);
          answer = await send();
        }
        if (received.length === 0) {
          // An hour passes. A seller that has stopped by itself is started again, as the person it waits for would.
          chain.skip(WAIT_SECONDS);
          if (!seller.up) await seller.start();
          if (await seller.timePasses()) {
            stops += 1;
            await seller.kill();
            await seller.start();
          }
          await send();
        }
      }

      const transfers = chain.log.slice(before);
      if (transfers.some((transfer) => transfer.nonce !== authorization.nonce.toLowerCase())) throw new Error(`benchmark fault: the chain shows a transfer during purchase ${index} that is not its payment`);
      entries.push({ fault, transfers: transfers.length, received, apiCalls: apiCalls.get(index) ?? 0 });
      options.onProgress?.(kind, index + 1, faults.length);
    }
    if (entries.reduce((sum, entry) => sum + entry.transfers, 0) !== chain.log.length) throw new Error('benchmark fault: the chain shows a transfer that no purchase accounts for');
    return { entries, stops };
  } finally {
    await seller.kill();
    api.closeAllConnections();
    api.close();
    facilitator.closeAllConnections();
    facilitator.close();
    chain.close();
    rmSync(home, { recursive: true, force: true });
  }
}

export async function runSellerBenchmark(options: SellerBenchmarkOptions): Promise<SellerResults> {
  const faults = spread(options.seed, options.purchases, SELLER_FAULTS);
  const ran = {} as Record<SellerKind, { entries: Purchase[]; stops: number }>;
  for (const kind of SELLERS) ran[kind] = await runSeller(kind, faults, options);
  if (ran.official.stops !== 0) throw new Error('benchmark fault: the official middleware was counted as having stopped');
  const of = (kind: SellerKind, fault: SellerFault) => sellerTotals(ran[kind].entries.filter((entry) => entry.fault === fault));
  return {
    seed: options.seed,
    purchases: options.purchases,
    world: 'each seller a process of its own on this machine, in front of one local API; fake facilitator, fake chain',
    sellers: { official: sellerTotals(ran.official.entries), anchor: sellerTotals(ran.anchor.entries) },
    byFault: SELLER_FAULTS.map((fault) => ({ fault, purchases: faults.filter((met) => met === fault).length, official: of('official', fault), anchor: of('anchor', fault) })),
    anchorStops: ran.anchor.stops,
    schedule: faults,
  };
}

const WHAT_EACH_FAULT_IS: Record<SellerFault, string> = {
  none: 'Nothing goes wrong.',
  'seller-dies-after-settlement':
    'The seller\'s process is killed once the facilitator has made the transfer and before the facilitator has answered the seller. It is started again, and the buyer asks again.',
  'response-lost': 'The transfer is made and the buyer\'s connection drops before the answer. The seller stays up, and the buyer asks again.',
  'buyer-re-asks': `Nothing goes wrong. The buyer has its answer and asks again all the same, ${EXTRA_ASKS} times, with the same request and the same payment.`,
  'settle-200-no-transfer': 'The facilitator answers the seller\'s settle call with HTTP 200 and a success, and makes no transfer.',
};

/** The results as a page of Markdown. The same results give the same text. */
export function renderSellers(results: SellerResults): string {
  const { official, anchor } = results.sellers;
  const row = (kind: SellerKind) => {
    const t = results.sellers[kind];
    return `| ${NAMES[kind]} | ${t.purchases} | ${t.paid} | ${t.delivered} | ${t.paidNeverDelivered} | ${t.deliveredWithoutPayment} | ${t.deliveredTwice} |`;
  };
  const lines = [
    '# Seller benchmark',
    '',
    'The official x402 seller middleware (`@x402/express`) and Anchor\'s seller',
    `are each sold the same ${results.purchases} purchases by the same buyer. Each purchase meets the`,
    'same fault for both. The buyer signs one payment for a purchase and never a',
    'second.',
    '',
    '| Seller | Purchases | Paid | Delivered | Paid but never delivered | Delivered without payment | Delivered twice for one payment |',
    '|---|---|---|---|---|---|---|',
    row('official'),
    row('anchor'),
    '',
    `Seed \`${results.seed}\`, ${results.purchases} purchases for each seller. Made by \`npm run bench:sellers\`. The`,
    'same seed and the same number of purchases give this file again, byte for',
    'byte.',
    '',
    '## What the columns mean',
    '',
    '- **Paid** counts purchases for which the fake chain\'s own record shows a',
    '  transfer to the seller. No seller and no facilitator is asked.',
    '- **Delivered** counts purchases whose answer the buyer received and read',
    '  to the end, at once or by asking again. It is the buyer\'s count, not the',
    '  seller\'s.',
    '- **Paid but never delivered**: the chain shows the transfer, and the buyer',
    '  never received the answer, however it asked.',
    '- **Delivered without payment**: the buyer received the answer, and the',
    '  chain shows no transfer.',
    '- **Delivered twice for one payment**: the buyer received two different',
    '  answers of the API for one purchase. The API numbers every answer it',
    '  makes, so the same answer sent a second time is not counted here. It is',
    '  counted in the second table below.',
    '',
    '## What ran',
    '',
    '- Each seller is a process of its own, in front of the same API on this',
    '  machine. The official middleware is set up as the Quick Start in its own',
    '  README sets it up, for one network and one route, and its route passes',
    '  the request on to the API. Anchor\'s seller is the proxy `sell start`',
    '  starts, with its sales ledger and its kept answers on disk.',
    '- The buyer asks the price, signs one EIP-3009 payment and sends it. To a',
    '  seller whose 402 declares x402\'s `payment-identifier` extension it sends',
    '  an identifier with the payment, as that extension shapes it. Anchor\'s',
    '  seller declares the extension. The official middleware, set up as its',
    '  Quick Start sets it up, does not.',
    `- A buyer with no answer asks again, up to ${REASKS} times, with the same request`,
    '  and the same payment header. Then an hour passes on the fake chain\'s',
    '  clock, which outlasts the payment\'s 60 seconds, and it asks once more. It',
    '  never signs a second payment.',
    '- A seller that dies is killed for real, from outside, at the moment the',
    '  facilitator has made the transfer. Whatever runs it starts it again:',
    '  here, the benchmark, before the buyer\'s next ask. Anchor\'s seller has its',
    '  ledger and its kept answers. The official middleware has nothing.',
    '- The facilitator and the chain are fakes. The facilitator checks the',
    '  signature, the recipient and the amount, and refuses at `/verify` a',
    '  payment the chain shows as used or expired. No network was touched.',
    '',
    '## By fault',
    '',
    '| Fault | Purchases | Official: paid | Official: delivered | Official: paid, never delivered | Official: delivered, not paid | Anchor: paid | Anchor: delivered | Anchor: paid, never delivered | Anchor: delivered, not paid |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...results.byFault.map(
      (f) =>
        `| \`${f.fault}\` | ${f.purchases} | ${f.official.paid} | ${f.official.delivered} | ${f.official.paidNeverDelivered} | ${f.official.deliveredWithoutPayment} | ${f.anchor.paid} | ${f.anchor.delivered} | ${f.anchor.paidNeverDelivered} | ${f.anchor.deliveredWithoutPayment} |`,
    ),
    '',
    '| Fault | Purchases | Official: same answer sent again | Official: API answered, nobody paid | Official: answers the API made | Anchor: same answer sent again | Anchor: API answered, nobody paid | Anchor: answers the API made |',
    '|---|---|---|---|---|---|---|---|',
    ...results.byFault.map(
      (f) => `| \`${f.fault}\` | ${f.purchases} | ${f.official.sameAnswerAgain} | ${f.official.apiCalledNotPaid} | ${f.official.apiCalls} | ${f.anchor.sameAnswerAgain} | ${f.anchor.apiCalledNotPaid} | ${f.anchor.apiCalls} |`,
    ),
    '',
    ...SELLER_FAULTS.map((fault) => `- \`${fault}\`: ${WHAT_EACH_FAULT_IS[fault]}`),
    '',
    `In all, the API made ${official.apiCalls} answers behind the official middleware and ${anchor.apiCalls}`,
    `behind Anchor's seller, for ${results.purchases} purchases each.`,
    '',
    '## What is by design, on each side',
    '',
    '- **The official middleware keeps nothing between requests, and that is',
    '  its design.** It verifies, runs the route, settles and answers, within',
    '  one request. When the answer is lost after the transfer, or the process',
    '  dies, a second request with the same payment is a payment the chain has',
    '  already used, and it is refused. That is the whole of its "paid but',
    '  never delivered". x402 offers the `payment-identifier` extension as an',
    '  idempotency key; keeping answers under it is left to whoever builds the',
    '  seller, and a seller that built that would be doing part of what',
    '  Anchor\'s seller does.',
    '- **The official middleware takes the facilitator\'s word that it settled,',
    '  and that is its design too.** It does not read the chain. Its "delivered',
    '  without payment" is every purchase the facilitator lied about.',
    '- **Anchor\'s seller sends the same answer again, on purpose.** A buyer',
    '  that names its payment\'s identifier is sent the kept answer again, up to',
    '  five times, for 24 hours. The API is not called again and nothing new is',
    '  handed out, so this is not counted as "delivered twice". It is the',
    '  "same answer sent again" column.',
    '- **Anchor\'s seller calls the API before it settles, and that costs',
    '  something.** In its default order of work the API has already answered',
    '  when the facilitator is asked to settle. Under `settle-200-no-transfer`',
    '  the answer is then withheld, and the API did the work for nothing: the',
    '  "API answered, nobody paid" column. A route can be set to settle first',
    '  (`"flow": "upfront"`), which this benchmark does not run.',
    `- **Anchor's seller stopped taking payments ${results.anchorStops} times**, once after each`,
    '  settlement the facilitator claimed and the chain never showed. It stays',
    '  stopped until a person starts it again; here the benchmark did, each',
    '  time, at once. A seller left alone would have sold nothing more after',
    '  the first of them.',
    '',
    '## What this does not show',
    '',
    '- **How often any of this happens.** Every fault is placed in the window',
    '  it is aimed at. This is what each fault costs when it happens.',
    '- **How a real facilitator or a real chain behaves.** Both are fakes. The',
    '  fake facilitator refuses a used payment at `/verify`, as the official',
    '  facilitator code in `@x402/evm` does when it simulates the transfer. A',
    '  facilitator that did not would have the official middleware run its',
    '  route a second time before the settlement failed.',
    '- **Finality.** The fake chain makes every block final at once. On Base',
    '  the finalised block trails by minutes, and a seller that died after the',
    '  transfer can tell its buyer "ask again later" for that long.',
    '- **Waiting.** Where a seller says "ask again in N seconds" the buyer asks',
    `  again after ${RETRY_MS} ms. The hour is a moved clock, moved for the whole of`,
    "  Anchor's seller process, so that what it writes down and what it compares",
    '  are in the same time.',
    '- **A buyer that pays again.** This buyer signs once. What a buyer does',
    '  after a payment that bought nothing is the other benchmark',
    '  (`results.md`, `results-anchor-seller.md`).',
    '- **A hostile buyer.** Every payment here is honest. Forged, replayed and',
    '  misdirected payments are a test, not this table',
    '  (`packages/seller/test/hostile.test.ts`).',
    '- **Load.** One buyer, one purchase at a time. Anchor\'s limits per source',
    '  and per buyer are off, because one address on one machine makes every',
    '  purchase.',
    '- **Lost files.** Anchor\'s result rests on its sales ledger and its kept',
    '  answers surviving the kill. A seller whose disk is lost remembers as',
    '  little as the official middleware.',
    '',
  ];
  return lines.join('\n');
}

/** Write `seller-results.md` and `seller-results.json` into `folder`. */
export function writeSellerResults(folder: string, results: SellerResults): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'seller-results.md'), renderSellers(results));
  writeFileSync(join(folder, 'seller-results.json'), `${JSON.stringify(results, null, 2)}\n`);
}
