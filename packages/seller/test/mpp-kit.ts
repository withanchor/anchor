/**
 * What the seller's MPP tests start with: an API, a fake x402 facilitator,
 * a Tempo chain in memory, and a proxy configured for both protocols.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SaleLedger, type Sale } from '@withanchor/core';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { MPP_SECRET_FILE, parseSellerConfig, startSeller, type RunningSeller, type SellerConfig, type StartOptions, type TempoReader } from '../src/index.ts';
import { FakeTempo, offeredIn, TEMPO, TempoBuyer, type Offered, type PayOptions } from './mpp-world.ts';
import { FinalisedChain, NETWORK, startApi, startFacilitator, type Api, type Facilitator } from './world.ts';

/** The two addresses a seller is paid at: one on Base Sepolia, one on Tempo. Never the same. */
export const X402_PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
export const MPP_PAY_TO = privateKeyToAccount(generatePrivateKey()).address;

export const GET_ROUTE = { method: 'GET', path: '/v1/search', price: '0.01' } as const;
export const POST_ROUTE = { method: 'POST', path: '/v1/orders', price: '0.25', flow: 'upfront' } as const;

export function mppConfig(apiUrl: string, edit: (file: any) => void = () => {}): SellerConfig {
  const file: any = {
    version: 1,
    upstream: { url: apiUrl },
    listen: { port: 0 },
    payTo: X402_PAY_TO,
    mpp: { network: 'tempo-moderato', payTo: MPP_PAY_TO },
    facilitator: { use: 'payai' },
    routes: [{ ...GET_ROUTE }, { ...POST_ROUTE }, { method: 'GET', path: '/health', free: true }],
    refunds: { terms: 'Refunded in full if the API fails after payment.', contact: 'mailto:payments@example.com', windowDays: 7 },
  };
  edit(file);
  return parseSellerConfig(JSON.stringify(file), {});
}

export interface MppWorld {
  api: Api;
  facilitator: Facilitator;
  tempo: FakeTempo;
  /** The folder the two ledgers and the secret are in. */
  folder: string;
  ledger: string;
  mppLedger: string;
  secret: string;
  /** Every line the proxies of this world logged. */
  lines: string[];
  seller: RunningSeller;
  /** Start a proxy on this world's files: the first, or another after a stop. */
  start(edit?: (file: any) => void, extra?: Partial<StartOptions>): Promise<RunningSeller>;
  /** Stop the running proxy as a kill would leave it: nothing is finished, the files are as they are. */
  stop(): Promise<void>;
  /** The MPP sales, read from the ledger file by a reader of its own. */
  sales(): Sale[];
  /** The x402 sales. */
  x402Sales(): Sale[];
  /** The MPP sale a buyer's payment made. Throws when there is none, or more than one. */
  saleOf(buyer: { address: string }): Sale;
  close(): Promise<void>;
}

/** The ledger's lines for a sale, in the order they were written: a state by its name, a fact by its kind. */
export const linesOf = (sale: Sale): string[] => sale.history.map((event) => event.kind ?? event.to ?? '?');

export interface MppWorldOptions {
  /** Change the configuration file before it is read. */
  edit?: (file: any) => void;
  /** More of, or other, start options. */
  extra?: Partial<StartOptions>;
  /** Shorter limits for the send and the receipt read, in milliseconds. */
  limits?: { sendMs?: number; receiptMs?: number };
  /** Stand between the proxy and the chain: given the chain's own reader, return the one the proxy gets. */
  reader?: (honest: TempoReader) => TempoReader;
  /** Set the world up before the first proxy starts: a facilitator that is down, a chain of another id. */
  prepare?: (parts: { api: Api; facilitator: Facilitator; tempo: FakeTempo }) => void;
}

export async function mppWorld(options: MppWorldOptions = {}): Promise<MppWorld> {
  const { edit = () => {}, extra = {} } = options;
  const api = await startApi();
  const facilitator = await startFacilitator();
  const tempo = new FakeTempo();
  options.prepare?.({ api, facilitator, tempo });
  const folder = mkdtempSync(join(tmpdir(), 'seller-mpp-'));
  const lines: string[] = [];
  const world: MppWorld = {
    api,
    facilitator,
    tempo,
    folder,
    ledger: join(folder, 'sales.ledger.jsonl'),
    mppLedger: join(folder, 'sales-tempo-moderato.ledger.jsonl'),
    secret: join(folder, MPP_SECRET_FILE),
    lines,
    seller: undefined as unknown as RunningSeller,
    start: async (again = edit, more = extra) => {
      world.seller = await startSeller(mppConfig(api.url, again), {
        env: {},
        ledger: world.ledger,
        facilitatorUrl: facilitator.url,
        chain: facilitator.chain,
        finalised: new FinalisedChain(facilitator.chain),
        confirmEveryMs: 0,
        log: (line) => lines.push(line),
        mpp: { ledger: world.mppLedger, secret: world.secret, reader: options.reader ? options.reader(tempo.reader) : tempo.reader, ...(options.limits ? { limits: options.limits } : {}) },
        ...more,
      });
      return world.seller;
    },
    stop: async () => {
      await world.seller.close();
    },
    sales: () => SaleLedger.read(world.mppLedger, { network: { id: TEMPO.id, realFunds: false }, payTo: MPP_PAY_TO }),
    x402Sales: () => SaleLedger.read(world.ledger, { network: { id: NETWORK.id, realFunds: false }, payTo: X402_PAY_TO }),
    saleOf: (buyer) => {
      const found = world.sales().filter((sale) => sale.request.payer === buyer.address);
      if (found.length !== 1) throw new Error(`expected one sale from ${buyer.address}, found ${found.length}`);
      return found[0]!;
    },
    close: async () => {
      await world.seller?.close();
      api.close();
      facilitator.close();
    },
  };
  await world.start();
  return world;
}

/** Ask a priced route with no payment and read the Payment challenge from its 402. */
export async function challengeOf(world: MppWorld, path: string = GET_ROUTE.path, init: RequestInit = {}): Promise<Offered> {
  const response = await fetch(world.seller.url + path, init);
  if (response.status !== 402) throw new Error(`expected 402, got ${response.status}`);
  return offeredIn(response);
}

/** Pay a priced route over MPP: ask, sign, ask again with the credential. */
export async function payOverMpp(world: MppWorld, buyer: TempoBuyer, path: string = GET_ROUTE.path, init: RequestInit = {}, options: PayOptions = {}) {
  const offered = await challengeOf(world, path, init);
  const paid = await buyer.pay(offered, options);
  const response = await fetch(world.seller.url + path, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: paid.authorization } });
  return { response, paid, offered };
}
