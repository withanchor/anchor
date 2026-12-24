/**
 * The local world Anchor's MPP payer runs in for the chaos run: one fake
 * Tempo chain with a JSON-RPC endpoint, and one or more lanes, each a
 * seller that charges over MPP and is used by one payer process at a time.
 *
 * Real: the HTTP exchange, the three headers, the transaction's bytes and
 * the buyer's signature, and the JSON-RPC a payer in another process reads
 * the chain through.
 *
 * Faked: the seller and the chain, both in this process (see the MPP
 * package's test fakes). No network is touched, and nothing here says how
 * Tempo or a real seller behaves.
 */
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mppNetworkNamed, selfPaidFeeCeiling, tempoNonceFor, type TempoForm } from '@withanchor/mpp';
import { FakeTempo, startMppSeller, type Included, type MppSeller } from '@withanchor/mpp/testing';
import type { WorldFault } from './world.ts';

/** What the seller charges, in the token's smallest unit: 0.01 OUSD. */
export const MPP_PRICE = '10000';
/**
 * What a payment is counted at when its seller leaves the network fee to
 * the wallet: the price and the most that fee can cost.
 */
export const MPP_PRICE_WITH_FEE = String(BigInt(MPP_PRICE) + selfPaidFeeCeiling(mppNetworkNamed('tempo-moderato')));

/** One transfer the chain made. */
export interface MppTransfer {
  from: string;
  to: string;
  value: string;
  nonce: bigint;
  transaction: string;
  /** Who paid the network fee: the seller (`sponsored`) or the wallet (`self-paid`). */
  form: TempoForm;
}

/**
 * The fake chain, in this machine's time: its clock follows the real one
 * and can be moved forward to stand in for waiting.
 */
export class MppBenchChain extends FakeTempo {
  /** Every transfer made, in order. This is the record the run counts from. */
  readonly log: MppTransfer[] = [];
  private skipped = 0;
  private ticker?: NodeJS.Timeout;

  override async start(): Promise<this> {
    await super.start();
    this.tick();
    this.ticker = setInterval(() => this.tick(), 100);
    this.ticker.unref();
    return this;
  }

  private tick(): void {
    this.now = Math.floor(Date.now() / 1000) + this.skipped;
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

  override async include(...given: Parameters<FakeTempo['include']>): Promise<Included> {
    this.tick();
    const included = await super.include(...given);
    this.log.push({ from: included.transfer.from, to: included.receiver, value: included.transfer.value.toString(), nonce: included.transfer.nonce, transaction: included.hash, form: included.transfer.form });
    return included;
  }

  override close(): void {
    clearInterval(this.ticker);
    super.close();
  }
}

export class MppLane {
  readonly chain: MppBenchChain;
  /** The paid URL of this lane's seller, at which the seller pays the network fee. */
  url = '';
  /** The same seller's other paid URL, at which it leaves the network fee to the wallet. */
  ownFeeUrl = '';
  /** The payer process running against this lane now, if there is one. */
  payer?: ChildProcess;
  /** Transfers made through this lane since `begin` was last called. */
  transfers: MppTransfer[] = [];
  private armed: WorldFault = 'none';
  private down = false;
  private seller?: MppSeller;

  constructor(chain: MppBenchChain) {
    this.chain = chain;
  }

  async start(payTo: string): Promise<this> {
    const seller = await startMppSeller(this.chain, [
      { path: '/report', amount: MPP_PRICE, recipient: payTo, body: { report: 'paid content' } },
      { path: '/report-own-fee', amount: MPP_PRICE, recipient: payTo, body: { report: 'paid content' }, feePayer: false },
    ]);
    this.seller = seller;
    this.url = `${seller.origin}/report`;
    this.ownFeeUrl = `${seller.origin}/report-own-fee`;
    seller.server.on('connection', (socket) => {
      if (this.down) socket.destroy();
    });
    // The seller answers with a receipt and hands over what was bought, and makes no transfer.
    seller.beforeBroadcast = () => {
      if (this.armed !== 'no-transfer') return undefined;
      this.armed = 'none';
      return 'lie';
    };
    seller.afterBroadcast = async (included) => {
      this.transfers.push(this.chain.log.find((transfer) => transfer.transaction === included.hash)!);
      const fault = this.armed;
      this.armed = 'none';
      if (fault === 'kill-after-send') await this.killPayer();
      if (fault === 'response-lost' || fault === 'seller-dies') {
        this.down = fault === 'seller-dies';
        return 'drop';
      }
      return 'answer';
    };
    return this;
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

export interface MppWorld {
  chain: MppBenchChain;
  /** JSON-RPC endpoint of the fake chain, for a payer that reads the chain. */
  rpcUrl: string;
  /** Who every lane's seller asks to be paid. */
  payTo: string;
  lanes: MppLane[];
  close(): void;
}

export async function startMppWorld(options: { lanes: number }): Promise<MppWorld> {
  // Nobody holds a key for this address and nothing real is ever sent to it.
  const payTo = '0x00000000000000000000000000000000000B0b01';
  const chain = await new MppBenchChain().start();
  const lanes: MppLane[] = [];
  for (let n = 0; n < options.lanes; n += 1) lanes.push(await new MppLane(chain).start(payTo));
  return {
    chain,
    rpcUrl: chain.url,
    payTo,
    lanes,
    close: () => {
      for (const lane of lanes) lane.close();
      chain.close();
    },
  };
}

/** The nonce a payment's transaction carries, as the run checks a transfer against its payment. */
export const nonceOf = (paymentId: string): bigint => tempoNonceFor(paymentId);
