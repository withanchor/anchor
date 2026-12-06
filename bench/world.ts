/**
 * The local world the benchmark's payers run in.
 *
 * Real: the official seller middleware (@x402/express) on localhost, the HTTP
 * exchange, EIP-712 signature checks, and a JSON-RPC endpoint a payer in
 * another process can read the chain through.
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
import { FakeChain, FakeFacilitator, FakeRpc, startSeller, type Auth, type Seller } from '@withanchor/x402/testing';

/** What the seller charges, in the token's smallest unit: 0.01 USDC. */
export const PRICE = '10000';
const PRICE_AS_THE_SELLER_WRITES_IT = '$0.01';

/**
 * Something the world does to one payment. Each takes effect once, at the
 * first settlement after it is armed.
 *
 *   kill-after-send  the payer process is killed once its payment has
 *                    settled, before the seller answers it
 */
export type WorldFault = 'none' | 'kill-after-send';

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
 * forward to stand in for waiting.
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
    this.now = this.rpc.timeOf(this.rpc.latest);
  }

  /** Move chain time forward, as waiting would. */
  skip(seconds: number): void {
    this.skipped += seconds;
    this.tick();
  }

  /** Throws, as the contract reverts, for a used nonce or an expired authorisation. */
  override execute(auth: Auth): string {
    this.tick();
    super.execute(auth);
    const transaction = this.rpc.use(auth.from, auth.nonce, this.rpc.latest);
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
    const before = this.lane.chain.log.length;
    const answer = await super.settle(payload);
    this.lane.transfers.push(...this.lane.chain.log.slice(before));
    if (fault === 'kill-after-send') await this.lane.killPayer();
    return answer;
  }
}

export class Lane {
  readonly chain: BenchChain;
  /** The paid URL of this lane's seller. */
  url = '';
  /** The payer process running against this lane now, if there is one. */
  payer?: ChildProcess;
  /** Transfers settled through this lane since `begin` was last called. */
  transfers: Transfer[] = [];
  private armed: WorldFault = 'none';
  private seller?: Seller;

  constructor(chain: BenchChain) {
    this.chain = chain;
  }

  async start(payTo: string): Promise<this> {
    const facilitator = new LaneFacilitator(this.chain, this);
    this.seller = await startSeller(facilitator, [{ path: '/report', price: PRICE_AS_THE_SELLER_WRITES_IT, payTo, body: { report: 'paid content' } }]);
    this.url = `${this.seller.origin}/report`;
    return this;
  }

  /** Start a new intended payment on this lane, with the fault it is to meet. */
  begin(fault: WorldFault): void {
    this.transfers = [];
    this.armed = fault;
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

  close(): void {
    this.seller?.close();
  }
}

export interface World {
  chain: BenchChain;
  /** JSON-RPC endpoint of the fake chain, for a payer that reads the chain. */
  rpcUrl: string;
  /** Who every lane's seller asks to be paid. */
  payTo: string;
  lanes: Lane[];
  close(): void;
}

export async function startWorld(options: { lanes: number }): Promise<World> {
  // Nobody holds a key for this address and nothing real is ever sent to it.
  const payTo = '0x00000000000000000000000000000000000B0b01';
  const chain = await new BenchChain().start();
  const lanes: Lane[] = [];
  for (let n = 0; n < options.lanes; n += 1) lanes.push(await new Lane(chain).start(payTo));
  return {
    chain,
    rpcUrl: chain.rpc.url,
    payTo,
    lanes,
    close: () => {
      for (const lane of lanes) lane.close();
      chain.close();
    },
  };
}
