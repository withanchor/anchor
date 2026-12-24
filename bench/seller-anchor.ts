/**
 * Anchor's seller, as the benchmark of sellers runs it: one process, the
 * proxy `sell start` starts (`startSeller`), in front of the API the
 * benchmark runs, with its sales ledger and its kept answers on disk.
 *
 *   node bench/seller-anchor.ts --facilitator <url> --rpc <url> --upstream <url> --pay-to <address>
 *                               --ledger <file> [--port <n>] [--ahead <seconds>]
 *
 * Three things are not as `sell start` has them, and each is the benchmark's:
 *
 * - The facilitator and the chain are the benchmark's fakes on this machine,
 *   named by `--facilitator` and `--rpc`. `sell start` takes neither from
 *   the command line. The chain is read by the same reader `sell start`
 *   uses, at the latest block for delivery and at the finalised block for
 *   everything the confirmer decides.
 * - The limits per source and per buyer are off: the benchmark's one buyer
 *   makes every purchase from one address on this machine, faster than a
 *   default limit allows.
 * - Its clock is moved ahead, as the fake chain's is, to stand in for
 *   waiting: `--ahead` at the start, and `{ ahead }` sent to it later. It
 *   is the clock of the whole process that moves (clock.ts), so that what
 *   the seller writes down and what it compares are in the same time, as on
 *   a machine where that time had passed. The confirmer's pass at the start
 *   is waited for before requests are taken, and `{ confirm: true }` runs
 *   one more pass, as the confirmer does every minute by itself.
 *
 * It holds no wallet and no key. It prints `listening <origin>` once it
 * takes requests, and never ends by itself: the benchmark kills it.
 */
import { writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseSellerConfig, startSeller } from '@withanchor/seller';
import { rpcChainReader } from '@withanchor/x402';
import { clockThatMoves } from './clock.ts';

const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/;

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const needed = (name: string) => {
  const value = option(name);
  if (value === undefined) throw new Error(`${name} is needed`);
  return value;
};
const facilitator = needed('--facilitator');
const rpc = needed('--rpc');
const upstream = needed('--upstream');
if (!LOCAL.test(facilitator) || !LOCAL.test(rpc) || !LOCAL.test(upstream)) throw new Error("this seller runs only against the benchmark's fake facilitator, chain and API on this machine");
const ledger = resolve(needed('--ledger'));
if (!ledger.startsWith(resolve(tmpdir()))) throw new Error('the benchmark keeps its sales ledger in a temporary folder, and this is not one');

const config = parseSellerConfig(
  JSON.stringify({
    version: 1,
    upstream: { url: upstream },
    listen: { port: Number(option('--port') ?? 0) },
    payTo: needed('--pay-to'),
    routes: [{ method: 'GET', path: '/report', price: '0.01' }],
    refunds: { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:bench@example.com', windowDays: 7 },
    limits: { perSource: false, perBuyer: false },
  }),
  {},
);
if (config.network.realFunds) throw new Error('the benchmark does not run on a network with real funds');

// This process lives in the fake chain's time, and moves on with it.
const moveClock = clockThatMoves(rpc, Number(option('--ahead') ?? 0));
const reader = (blockTag: 'latest' | 'finalized') => rpcChainReader(rpc, { chainId: config.network.chainId, chainName: config.network.name, logRange: config.network.logRange, blockTag });
const seller = await startSeller(config, {
  env: {},
  ledger,
  facilitatorUrl: facilitator,
  chain: reader('latest'),
  finalised: reader('finalized'),
  log: () => {},
});

process.on('message', (message: { ahead?: number; confirm?: boolean }) => {
  if (typeof message.ahead === 'number') moveClock(message.ahead);
  if (message.confirm) {
    void seller.confirm().then(
      () => process.send?.({ confirmed: true, stopped: seller.stopped() ?? null }),
      (error: unknown) => process.send?.({ confirmed: false, stopped: seller.stopped() ?? null, error: String(error) }),
    );
  }
});

// What a start does by itself: one pass of the confirmer, over whatever a former life left open.
await seller.confirm();
for (let waited = 0; !seller.ready() && waited < 10_000; waited += 20) await new Promise((done) => setTimeout(done, 20));
if (!seller.ready()) throw new Error('the facilitator did not answer, so the seller never opened its priced routes');
writeSync(1, `listening ${seller.url}\n`);
