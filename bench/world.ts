/**
 * The local world the benchmark's payers run in.
 *
 * Real: the official seller middleware (@x402/express) on localhost, the HTTP
 * exchange, EIP-712 signature checks, and a JSON-RPC endpoint a payer in
 * another process can read the chain through.
 *
 * A world can be started with Anchor's seller in each lane instead (the
 * proxy `sell start` starts, in front of a small API, with its sales ledger
 * on disk). It reaches the lane's facilitator over HTTP and reads the chain
 * through the same JSON-RPC endpoint, as it would a real one.
 *
 * Faked: the facilitator and the chain, both in this process. No network is
 * touched, and nothing here says how x402.org or Base Sepolia behave.
 *
 * A world has one chain and one or more lanes. A lane is one seller with its
 * own facilitator, used by one payer process at a time, so that a fault can
 * be aimed at exactly one payment and every transfer can be put down to the
 * payment that caused it without asking the payer.
 */
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { SALE_TERMINAL, SaleLedger } from '@withanchor/core';
import { parseSellerConfig, startSeller as startAnchorSeller, type RunningSeller } from '@withanchor/seller';
import { rpcChainReader } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, FakeRpc, NETWORK, startSeller, type Auth, type Seller } from '@withanchor/x402/testing';

/** Which seller a lane runs: the official x402 seller middleware, or Anchor's. */
export type SellerKind = 'official' | 'anchor';

/** What the seller charges, in the token's smallest unit: 0.01 USDC. */
export const PRICE = '10000';
const PRICE_AS_THE_SELLER_WRITES_IT = '$0.01';

/**
 * Something the world does to one payment. Each takes effect once, at the
 * first settlement after it is armed.
 *
 *   kill-after-send  the payer process is killed once its payment has
 *                    settled, before the seller answers it
 *   response-lost    the payment settles and the connection is dropped
 *                    before the seller answers; the seller stays up
 *   seller-dies      the same, and the seller then drops every connection
 *                    made to it until the next payment begins
 *   no-transfer      the facilitator answers the settle call with a success
 *                    and a transaction hash, and makes no transfer
 */
export type WorldFault = 'none' | 'kill-after-send' | 'response-lost' | 'seller-dies' | 'no-transfer';

/** One transfer the chain made. */
export interface Transfer {
  from: string;
  to: string;
  value: string;
  nonce: string;
  transaction: string;
}

/**
 * The fake token contract, with a JSON-RPC endpoint in front of it. Chain
 * time follows this machine's clock, one block a second, and can be moved
 * forward to stand in for waiting. Every block is final at once: a reader
 * that asks for the finalised block is given the latest.
 */
export class BenchChain extends FakeChain {
  readonly rpc = new FakeRpc();
  /** Every transfer made, in order. This is the record the benchmark counts from. */
  readonly log: Transfer[] = [];
  private skipped = 0;
  private ticker?: NodeJS.Timeout;

  async start(): Promise<this> {
    this.rpc.genesis = Math.floor(Date.now() / 1000) - this.rpc.latest;
    await this.rpc.start();
    this.tick();
    this.ticker = setInterval(() => this.tick(), 100);
    this.ticker.unref();
    return this;
  }

  /** Bring the chain's latest block up to the present. */
  private tick(): void {
    this.rpc.latest = Math.floor(Date.now() / 1000) + this.skipped - this.rpc.genesis;
    this.rpc.finalized = this.rpc.latest;
    this.now = this.rpc.timeOf(this.rpc.latest);
  }

  /** Move chain time forward, as waiting would. */
  skip(seconds: number): void {
    this.skipped += seconds;
    this.tick();
  }

  /** How far chain time has been moved ahead of this machine's clock, in seconds. */
  get ahead(): number {
    return this.skipped;
  }

  /** Throws, as the contract reverts, for a used nonce or an expired authorisation. */
  override execute(auth: Auth): string {
    this.tick();
    super.execute(auth);
    // The receipt holds the transfer too, as the token logs it, for a seller that reads the chain.
    const transaction = this.rpc.use(auth.from, auth.nonce, this.rpc.latest, { to: auth.to, value: auth.value });
    this.log.push({ from: auth.from, to: auth.to, value: auth.value, nonce: auth.nonce.toLowerCase(), transaction });
    return transaction;
  }

  close(): void {
    clearInterval(this.ticker);
    this.rpc.close();
  }
}

class LaneFacilitator extends FakeFacilitator {
  private readonly lane: Lane;
  constructor(chain: BenchChain, lane: Lane) {
    super(chain);
    this.lane = lane;
  }

  override async settle(payload: any) {
    const fault = this.lane.takeFault();
    if (fault === 'no-transfer') {
      // Everything about the answer says the payment was made. The chain was never asked to make it.
      this.settleCalls += 1;
      return { success: true, transaction: `0x${'0'.repeat(64)}`, network: NETWORK, payer: payload.payload.authorization.from };
    }
    const before = this.lane.chain.log.length;
    const answer = await super.settle(payload);
    this.lane.transfers.push(...this.lane.chain.log.slice(before));
    if (fault === 'kill-after-send') await this.lane.killPayer();
    if (fault === 'response-lost' || fault === 'seller-dies') this.lane.dropConnections(fault === 'seller-dies');
    return answer;
  }
}

/** How far the clock may be moved on while Anchor's seller runs in a lane: half the time it keeps an answer for. */
const LONGEST_MOVED_CLOCK_SECONDS = 12 * 3600;

/**
 * How long Anchor's seller in a lane is given, by this machine's clock, to
 * finish the requests it still has in hand once time has passed on the chain.
 * Its own limits for one request are 20 seconds for a settlement and 10 for a
 * receipt, so this is reached only by a seller that hangs, and then the run
 * stops and says so.
 */
const LONGEST_IN_HAND_MS = 60_000;
const IN_HAND_PAUSE_MS = 100;

async function listening(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export class Lane {
  readonly chain: BenchChain;
  /** The paid URL of this lane's seller. */
  url = '';
  /** With Anchor's seller: its sales ledger. */
  salesLedger?: string;
  private anchor?: RunningSeller;
  private restartAnchor?: () => Promise<void>;
  /** With Anchor's seller: how many sales in its ledger have not ended. Read as a reader that writes nothing. */
  private salesNotEnded?: () => number;
  private readonly servers: Server[] = [];
  /** The payer process running against this lane now, if there is one. */
  payer?: ChildProcess;
  /** Transfers settled through this lane since `begin` was last called. */
  transfers: Transfer[] = [];
  private armed: WorldFault = 'none';
  private down = false;
  private seller?: Seller;

  constructor(chain: BenchChain) {
    this.chain = chain;
  }

  async start(payTo: string, seller: SellerKind = 'official', ledger?: string): Promise<this> {
    const facilitator = new LaneFacilitator(this.chain, this);
    if (seller === 'anchor') return this.startWithAnchor(facilitator, payTo, ledger);
    this.seller = await startSeller(facilitator, [{ path: '/report', price: PRICE_AS_THE_SELLER_WRITES_IT, payTo, body: { report: 'paid content' } }]);
    this.url = `${this.seller.origin}/report`;
    // A seller that is down takes no request: whoever connects is cut off at once.
    this.seller.server.on('connection', (socket) => {
      if (this.down) socket.destroy();
    });
    return this;
  }

  /**
   * Anchor's seller in this lane: the proxy, an API behind it, and the
   * lane's facilitator given the HTTP interface the proxy calls. The limits
   * per source and per buyer are off, because one wallet on one machine
   * makes every payment; the proxy's clock is the chain's; and its
   * confirmer runs when `timePasses` is called. Everything else is as
   * `sell start` has it.
   */
  private async startWithAnchor(facilitator: LaneFacilitator, payTo: string, ledger?: string): Promise<this> {
    if (ledger === undefined) throw new Error("a lane with Anchor's seller needs a file for its sales ledger");
    this.salesLedger = ledger;
    const json = (res: import('node:http').ServerResponse, body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const api = createServer((_req, res) => json(res, { report: 'paid content' }));
    const facilitatorServer = createServer((req, res) => {
      let text = '';
      req.setEncoding('utf8');
      req.on('data', (piece: string) => (text += piece));
      req.on('end', () => {
        void (async () => {
          const path = (req.url ?? '/').split('?')[0];
          if (req.method === 'GET' && path === '/supported') return json(res, await facilitator.getSupported());
          const body = JSON.parse(text) as { paymentPayload: any; paymentRequirements: unknown };
          if (req.method === 'POST' && path === '/verify') return json(res, await facilitator.verify(body.paymentPayload, body.paymentRequirements));
          if (req.method === 'POST' && path === '/settle') {
            try {
              return json(res, await facilitator.settle(body.paymentPayload));
            } catch (error) {
              // The token contract refused: a used nonce, or an expired authorisation.
              return json(res, { success: false, errorReason: 'invalid_transaction_state', errorMessage: (error as Error).message, transaction: '', network: NETWORK, payer: body.paymentPayload.payload.authorization.from });
            }
          }
          res.writeHead(404).end();
        })().catch(() => res.destroy());
      });
    });
    this.servers.push(api, facilitatorServer);
    const [apiUrl, facilitatorUrl] = [await listening(api), await listening(facilitatorServer)];
    let port = 0;
    this.restartAnchor = async () => {
      const config = parseSellerConfig(
        JSON.stringify({
          version: 1,
          upstream: { url: apiUrl },
          listen: { port },
          payTo,
          routes: [{ method: 'GET', path: '/report', price: '0.01' }],
          refunds: { terms: 'Refunded in full if nothing was delivered.', contact: 'mailto:bench@example.com', windowDays: 7 },
          limits: { perSource: false, perBuyer: false },
        }),
        {},
      );
      if (config.network.realFunds || config.network.id !== NETWORK) throw new Error('the benchmark runs on its fake of Base Sepolia and on nothing else');
      this.salesNotEnded = () => SaleLedger.read(ledger, { network: config.network, payTo }).filter((sale) => !SALE_TERMINAL.has(sale.state)).length;
      const reader = (blockTag: 'latest' | 'finalized') => rpcChainReader(this.chain.rpc.url, { chainId: config.network.chainId, chainName: config.network.name, logRange: config.network.logRange, blockTag });
      const running = await startAnchorSeller(config, {
        env: {},
        ledger,
        facilitatorUrl,
        chain: reader('latest'),
        finalised: reader('finalized'),
        confirmEveryMs: 0,
        log: () => {},
        now: () => Math.floor(Date.now() / 1000) + this.chain.ahead,
      });
      for (let waited = 0; !running.ready() && waited < 10_000; waited += 20) await new Promise((done) => setTimeout(done, 20));
      if (!running.ready()) throw new Error("the lane's facilitator did not answer, so Anchor's seller never opened its priced route");
      running.server.on('connection', (socket) => {
        if (this.down) socket.destroy();
      });
      port = Number(new URL(running.url).port);
      this.anchor = running;
      this.url = `${running.url}/report`;
    };
    await this.restartAnchor();
    return this;
  }

  /**
   * Time has passed on the chain: long enough for every authorisation to
   * have expired, so the chain can now decide every sale. Anchor's seller
   * makes a pass of its confirmer, as it does every minute by itself. If it
   * has then stopped taking payments, which it does when a settlement its
   * facilitator claimed is never shown by the chain, it is started again on
   * the same ledger and port, as the person it waits for would. True when
   * it was. The official middleware has nothing that runs later.
   *
   * One pass does not always stand for the hour. The confirmer leaves alone
   * a sale whose request the proxy still has in hand, and the proxy waits
   * for a receipt by this machine's clock, up to ten seconds, which no move
   * of the chain's clock shortens. A payer gives up after five. So a pass
   * made within ten seconds of a settlement the facilitator lied about
   * skipped that sale, and a run whose last pass came that soon ended with
   * the sale still `claimed`: the count of unconfirmed sales then depended
   * on how fast the machine was. The seller's own passes would come back to
   * such a sale within the minute. So does this: it makes passes until no
   * sale in the lane's ledger is left open.
   */
  async timePasses(): Promise<boolean> {
    if (!this.anchor) return false;
    // This seller runs inside the benchmark, so only the clock it is handed is moved on: what it
    // writes in its ledger is stamped by this machine's clock, which is not. A few hours of that
    // change nothing. A day of it would make every kept answer look older than the 24 hours it is
    // kept for, and the table would be wrong, so a run that long stops here instead.
    if (this.chain.ahead > LONGEST_MOVED_CLOCK_SECONDS) throw new Error(`benchmark fault: the clock was moved on by more than ${LONGEST_MOVED_CLOCK_SECONDS / 3600} hours with Anchor's seller in the lanes`);
    let restarted = false;
    for (const limit = Date.now() + LONGEST_IN_HAND_MS; ; ) {
      await this.anchor.confirm();
      if (this.anchor.stopped() !== undefined) {
        await this.anchor.close();
        await this.restartAnchor!();
        restarted = true;
      }
      const open = this.salesNotEnded!();
      if (open === 0) return restarted;
      if (Date.now() >= limit) throw new Error(`benchmark fault: ${open} of a lane's sales had not ended ${LONGEST_IN_HAND_MS / 1000} seconds after every authorisation had expired on the chain`);
      await new Promise((done) => setTimeout(done, IN_HAND_PAUSE_MS));
    }
  }

  /** Start a new intended payment on this lane, with the fault it is to meet. The seller is up again if it was down. */
  begin(fault: WorldFault): void {
    this.transfers = [];
    this.armed = fault;
    this.down = false;
  }

  /** The fault armed for this payment and not yet met. `none` once it has taken effect. */
  get pending(): WorldFault {
    return this.armed;
  }

  /** Cut every connection to the seller, answered or not. With `stayDown`, keep cutting new ones. */
  dropConnections(stayDown: boolean): void {
    this.down = stayDown;
    (this.seller?.server ?? this.anchor?.server)?.closeAllConnections();
  }

  takeFault(): WorldFault {
    const fault = this.armed;
    this.armed = 'none';
    return fault;
  }

  /** Kill the payer process outright and wait until it is gone. */
  async killPayer(): Promise<void> {
    const child = this.payer;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = once(child, 'exit');
    child.kill('SIGKILL');
    await gone;
  }

  /** Resolves once Anchor's seller has let go of its ledger. The official middleware is closed at once. */
  async close(): Promise<void> {
    this.seller?.close();
    await this.anchor?.close();
    for (const server of this.servers) {
      server.closeAllConnections();
      server.close();
    }
  }
}

export interface World {
  chain: BenchChain;
  /** JSON-RPC endpoint of the fake chain, for a payer that reads the chain. */
  rpcUrl: string;
  /** Who every lane's seller asks to be paid. */
  payTo: string;
  lanes: Lane[];
  /** Resolves once every seller has let go of its files. */
  close(): Promise<void>;
}

/** `seller`: which seller every lane runs; the official middleware unless Anchor's is named. `home`: the folder for Anchor's sales ledgers, one a lane. */
export async function startWorld(options: { lanes: number; seller?: SellerKind; home?: string }): Promise<World> {
  // Nobody holds a key for this address and nothing real is ever sent to it.
  const payTo = '0x00000000000000000000000000000000000B0b01';
  const chain = await new BenchChain().start();
  const lanes: Lane[] = [];
  if (options.seller === 'anchor' && options.home === undefined) throw new Error("a world with Anchor's seller needs a folder for its sales ledgers");
  for (let n = 0; n < options.lanes; n += 1) lanes.push(await new Lane(chain).start(payTo, options.seller, options.home === undefined ? undefined : join(options.home, `lane-${n}.sales.ledger.jsonl`)));
  return {
    chain,
    rpcUrl: chain.rpc.url,
    payTo,
    lanes,
    close: async () => {
      await Promise.all(lanes.map((lane) => lane.close()));
      chain.close();
    },
  };
}
