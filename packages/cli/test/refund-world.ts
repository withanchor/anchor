/**
 * What the refund tests need around them: a buyer and a seller, each with a
 * state folder, a signer and a wallet of its own, on one pretend chain.
 *
 *   the buyer    a project made by `withanchor init`, a rule that lists the
 *                seller's receiving address, and `withanchor fetch` to buy
 *   the seller   a small API, the real proxy in front of it with its sales
 *                ledger beside its configuration, and a project of its own
 *                with a signer and a wallet to refund from
 *   the chain    one fake chain and one fake facilitator for both, on
 *                localhost. The proxy's read at the finalised block is the
 *                same chain: a transfer is final at once unless a test holds
 *                it back
 *
 * Nothing here touches a network, the default signer port, or the state
 * folder of whoever runs the tests. Every passphrase is made up for the run.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, SaleLedger, type Payment, type Sale } from '@withanchor/core';
import { parseSellerConfig, readRefundFile, refundsFolderFor, startSeller, type RefundFile, type RunningSeller, type SellerConfig } from '@withanchor/seller';
import { networkNamed } from '@withanchor/x402';
import { startFacilitator, type FacilitatorServer, type FakeChain, type FakeFacilitator } from '@withanchor/x402/testing';
import { INIT_LEDGER, runCli, sellerDir, type CliIo } from '../src/index.ts';
import { salesLedgerFor } from '../src/sell.ts';
import { makeWorld, type World } from './world.ts';

export const TESTNET = networkNamed('base-sepolia');
export const PRICE = '10000'; // 0.01 USDC
export const ANSWER = JSON.stringify({ posts: ['what was paid for'] });
const REFUNDS = { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:payments@example.com', windowDays: 7 };

/** What a command printed, and how it ended. */
export interface Ran {
  code: number;
  out: string;
  err: string;
  all: string;
  /** The questions the person was asked, in order. */
  asked: string[];
}

export interface RefundWorld {
  buyer: World;
  seller: World;
  chain: FakeChain;
  facilitator: FakeFacilitator;
  /** The facilitator `send` hands a transfer to. A test makes it fail, or stops a run at a point in it. */
  relay: FacilitatorServer;
  /** The address the seller is paid at. Not the wallet it refunds from. */
  payTo: `0x${string}`;
  config: SellerConfig;
  /** The seller's configuration file, its sales ledger and its folder of refund files. */
  configFile: string;
  salesFile: string;
  refundsFolder: string;
  proxy: RunningSeller;
  proxyLines: string[];
  /** Run a command as the seller. `typed`: what the person types when asked for a word. `io` changes what the command is given. */
  sell(args: string[], typed?: string[], io?: Partial<CliIo>): Promise<Ran>;
  /** Run a command as the buyer. */
  buy(args: string[], io?: Partial<CliIo>): Promise<Ran>;
  /** The buyer buys once more. Returns the sale, confirmed by the chain unless `confirm` is false. */
  sale(confirm?: boolean): Promise<Sale>;
  sales(): Sale[];
  saleNow(id: string): Sale;
  /** The seller's own payments: what `send` recorded. */
  payments(): Payment[];
  /** The buyer's payments. */
  bought(): Payment[];
  /** A sale's refund file, as it is on disk. */
  file(saleId: string): RefundFile | { problem: string } | undefined;
  /** How many transfers `send` handed to the facilitator. */
  settles(): number;
  /** Stop the proxy and start it again on the same ledger and refund files. */
  restartProxy(): Promise<void>;
  close(): Promise<void>;
}

/** A facilitator's whole HTTP interface over the fake one, as the proxy reaches it. */
async function facilitatorFor(facilitator: FakeFacilitator): Promise<{ url: string; server: Server }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text === '' ? undefined : JSON.parse(text);
    const path = new URL(req.url ?? '/', 'http://facilitator.invalid').pathname;
    const answer = async () => {
      if (req.method === 'GET' && path === '/supported') return facilitator.getSupported();
      if (req.method === 'POST' && path === '/verify') return facilitator.verify(body.paymentPayload, body.paymentRequirements);
      if (req.method === 'POST' && path === '/settle') return facilitator.settle(body.paymentPayload);
      return undefined;
    };
    const result = await answer();
    res.writeHead(result === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ?? { errorMessage: 'not found' }));
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/** The small API the seller puts a price on. */
async function startApi(): Promise<{ url: string; server: Server }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(ANSWER);
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

export async function makeRefundWorld(): Promise<RefundWorld> {
  const home = process.cwd();
  const buyer = await makeWorld([]);
  const seller = await makeWorld([]);
  // The shared world gives every command 1.5 seconds for a payment and 2 for a request, for the tests in which a
  // seller is made to hang. Nothing hangs in this world, and a purchase here is a whole sale through the real
  // proxy: verify, the API, settle and the receipt. On a slow machine that took longer than 1.5 seconds; the
  // payment was then rightly recorded as not known, and a test that went on to read it as paid failed by chance.
  // So both sides wait here as the commands do for a person: by their own limits.
  for (const side of [buyer, seller]) {
    const { httpTimeoutMs: _request, submitTimeoutMs: _payment, ...reach } = side.io.reach!;
    side.io.reach = reach;
  }
  // One chain and one facilitator for both sides.
  const { chain, facilitator } = buyer;
  seller.io.reach = { ...seller.io.reach, chain };
  const relay = await startFacilitator(facilitator);
  seller.io.env.ANCHOR_FACILITATOR_URL = relay.url;
  // `sell refund --sent` and `--cancel` read the chain at the finalised block: the same chain.
  seller.io.sellerReach = { finalised: chain };
  const forProxy = await facilitatorFor(facilitator);
  const api = await startApi();
  const payTo = privateKeyToAccount(generatePrivateKey()).address;

  /** Run `withanchor <args>` in a side's own project folder, as a person there would. */
  const run = async (side: World, args: string[], typed: string[] = [], io: Partial<CliIo> = {}): Promise<Ran> => {
    side.out.length = 0;
    side.err.length = 0;
    const asked: string[] = [];
    const words = [...typed];
    process.chdir(side.project);
    try {
      const code = await runCli(args, {
        ...side.io,
        line: async (question) => {
          asked.push(question);
          // `policy create` asks before it replaces a rule. Everything else is a word the test types.
          if (/Type "replace"/.test(question)) return 'replace';
          if (words.length === 0) assert.fail(`the person was asked something the test did not expect: ${question}`);
          return words.shift()!;
        },
        ...io,
      });
      return { code, out: side.out.join('\n'), err: side.err.join('\n'), all: [...side.out, ...side.err].join('\n'), asked };
    } finally {
      process.chdir(home);
    }
  };

  // The seller: its configuration in its own state folder, as `sell init` leaves it, and the proxy in front of the API.
  const configFile = join(sellerDir('default', seller.io.env), 'seller.json');
  mkdirSync(dirname(configFile), { recursive: true });
  writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      upstream: { url: api.url },
      listen: { port: 0 },
      payTo,
      routes: [{ method: 'GET', path: '/v1/search', price: '0.01' }],
      refunds: REFUNDS,
      limits: { perSource: false, perBuyer: false },
    }),
  );
  const config = parseSellerConfig(readFileSync(configFile, 'utf8'), {});
  const salesFile = salesLedgerFor(configFile, config, seller.io.env);
  const proxyLines: string[] = [];
  const startProxy = () =>
    startSeller(config, { env: {}, ledger: salesFile, facilitatorUrl: forProxy.url, chain, finalised: chain, confirmEveryMs: 0, log: (line) => proxyLines.push(line) });
  let proxy = await startProxy();

  // Each side's payment settings, rule and signer, made by the commands a person runs.
  for (const side of [buyer, seller]) {
    assert.equal((await run(side, ['init', '--env', '.env'])).code, 0, side.said.join('\n'));
    // `withanchor signer`, in a terminal of its own: here in this process, on a port of its own.
    assert.equal((await run(side, ['signer'])).code, 0, side.said.join('\n'));
  }
  // The buyer may pay the seller's receiving address, many times over.
  const rule = await run(buyer, ['policy', 'create', '--asset', 'USDC', '--max-per-payment', PRICE, '--max-total', '5000000', '--destination', payTo, '--expires-in', '1h']);
  assert.equal(rule.code, 0, rule.all);

  const binding = { network: { id: TESTNET.id, realFunds: false }, payTo };
  const sales = () => SaleLedger.read(salesFile, binding);
  let bought = 0;
  const world: RefundWorld = {
    buyer,
    seller,
    chain,
    facilitator,
    relay,
    payTo,
    config,
    configFile,
    salesFile,
    refundsFolder: refundsFolderFor(salesFile),
    get proxy() {
      return proxy;
    },
    proxyLines,
    sell: (args, typed, io) => run(seller, args, typed, io),
    buy: (args, io) => run(buyer, args, [], io),
    sale: async (confirm = true) => {
      const before = sales().length;
      const paid = await run(buyer, ['fetch', `${proxy.url}/v1/search?q=${(bought += 1)}`, '--max', '0.01']);
      assert.equal(paid.code, 0, paid.all);
      assert.equal(paid.out, ANSWER);
      if (confirm) await proxy.confirm();
      const all = sales();
      assert.equal(all.length, before + 1, 'one more sale in the ledger');
      const made = all.at(-1)!;
      assert.equal(made.state, confirm ? 'confirmed' : 'claimed');
      return made;
    },
    sales,
    saleNow: (id) => sales().find((sale) => sale.id === id)!,
    payments: () => Ledger.read(join(seller.project, INIT_LEDGER), TESTNET),
    bought: () => Ledger.read(join(buyer.project, INIT_LEDGER), TESTNET),
    file: (saleId) => readRefundFile(refundsFolderFor(salesFile), saleId),
    settles: () => relay.requests.length,
    restartProxy: async () => {
      await proxy.close();
      proxy = await startProxy();
    },
    close: async () => {
      process.chdir(home);
      await proxy.close();
      relay.close();
      forProxy.server.close();
      api.server.close();
      await buyer.close();
      await seller.close();
    },
  };
  return world;
}
