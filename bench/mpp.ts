/**
 * The chaos run for the MPP adapter: Anchor's payer makes a seeded schedule
 * of payments over MPP, in the local world (mpp-world.ts), and meets the
 * same faults the x402 benchmark places (schedule.ts), through the same
 * supervisor (supervisor.ts): it is killed before sending, killed after
 * the seller broadcast, killed again during recovery, the answer is lost,
 * the seller dies, and the seller says "paid" and makes no transfer.
 *
 * What is counted afterwards comes from the fake chain's own record of
 * transfers and from the payer's ledgers, read by a reader that writes
 * nothing. The number that matters is `duplicates`: transfers beyond one
 * for a single intended payment. It must be zero.
 *
 *   node bench/mpp.ts [--payments 70] [--seed anchor-mpp] [--lanes 4]
 *
 * It compares nothing with a naive payer and writes no results file: that
 * comparison is the x402 benchmark's (run.ts). This says one thing, for one
 * adapter, in a world that is faked.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, TERMINAL } from '@withanchor/core';
import { mppNetworkNamed } from '@withanchor/mpp';
import { MPP_PRICE, MPP_PRICE_WITH_FEE, nonceOf, startMppWorld, type MppLane, type MppTransfer } from './mpp-world.ts';
import { FAULTS, schedule, type Fault } from './schedule.ts';
import { runLife, runPayment, type LifeSpec, type Outcome } from './supervisor.ts';
import type { WorldFault } from './world.ts';

const PAYER = fileURLToPath(new URL('./anchor-mpp.ts', import.meta.url));
const TESTNET = mppNetworkNamed('tempo-moderato');
/** How often the payer is asked for one intended payment at most: once, and again after each wait. */
const ASKS = 3;

/** What the world does for each fault in the schedule. The two kills the payer is paused for are not the world's. */
const IN_THE_WORLD: Record<Fault, WorldFault> = {
  none: 'none',
  'kill-before-send': 'none',
  'kill-after-send': 'kill-after-send',
  'seller-dies-after-settlement': 'seller-dies',
  'settle-200-no-transfer': 'no-transfer',
  'response-lost': 'response-lost',
  'restart-during-recovery': 'kill-after-send',
};

/** How many lives of the payer each fault ends with a kill. Checked, so a fault that did not land is never counted. */
const KILLS: Record<Fault, number> = {
  none: 0,
  'kill-before-send': 1,
  'kill-after-send': 1,
  'seller-dies-after-settlement': 0,
  'settle-200-no-transfer': 0,
  'response-lost': 0,
  'restart-during-recovery': 2,
};

const pauseFor = (fault: Fault, life: number): string | undefined => (fault === 'kill-before-send' && life === 1 ? 'intent' : fault === 'restart-during-recovery' && life === 2 ? 'recovery' : undefined);

export interface MppChaosOptions {
  seed: string;
  payments: number;
  /** How many payments run side by side. It changes how long a run takes and nothing else. */
  lanes?: number;
  onProgress?: (done: number, of: number) => void;
}

export interface MppChaosEntry {
  fault: Fault;
  /** Who the seller left the network fee to. The second time a fault comes up in the schedule, and every other time after, it is the wallet. */
  feePaidBy: 'seller' | 'wallet';
  /** Transfers the chain made for this intended payment. */
  transfers: number;
  /** Whether a ledger holds a completed payment for it. */
  recordedPaid: boolean;
  /** Whether its outcome was not known at some point. */
  unknown: boolean;
  /** How many payments the ledgers hold for it: the first, and any made after one that failed. */
  attempts: number;
  /** Whether every one of them is in a final state. */
  settled: boolean;
}

export interface MppChaosResults {
  seed: string;
  payments: number;
  world: string;
  /** Transfers on the chain, in all. */
  onChain: number;
  /** Transfers beyond one for a single intended payment. The number that matters. */
  duplicates: number;
  /** Intended payments the chain shows as paid and no ledger records as paid. */
  paidNotRecorded: number;
  /** Intended payments a ledger records as paid and the chain does not show. */
  recordedNotPaid: number;
  /** Intended payments left with an attempt whose outcome is still open. */
  leftOpen: number;
  /** Intended payments whose outcome was unknown at some point. */
  wereUnknown: number;
  /** Intended payments whose seller left the network fee to the wallet. */
  feePaidByWallet: number;
  /** What left the wallet in all, transfers and fees, in the token's smallest unit. */
  spent: string;
  /** What the ledgers hold for the payments they call completed: the price, and the fee's ceiling where the wallet paid the fee. */
  counted: string;
  /** How much more left the wallet than the ledgers count. Zero, unless a fee or a transfer went uncounted. */
  spentBeyondCounted: string;
  byFault: Array<{ fault: Fault; payments: number; transfers: number; recordedPaid: number; madeAgain: number }>;
  entries: MppChaosEntry[];
}

export async function runMppChaos(options: MppChaosOptions): Promise<MppChaosResults> {
  const faults = schedule(options.seed, options.payments);
  const lanes = Math.max(1, Math.min(options.lanes ?? Math.max(1, Math.min(4, availableParallelism() - 2)), faults.length));
  const home = mkdtempSync(join(tmpdir(), 'anchor-mpp-chaos-'));
  const world = await startMppWorld({ lanes });
  // A throwaway wallet for the fake chain, made for this run and never written down.
  const key = generatePrivateKey();
  const buyer = privateKeyToAccount(key).address.toLowerCase();
  // Half the sellers leave the network fee to the wallet: the second time a fault comes up, and every other time after.
  const ownFee = faults.map((fault, index) => faults.slice(0, index).filter((earlier) => earlier === fault).length % 2 === 1);
  const budget = String(BigInt(faults.length) * BigInt(MPP_PRICE_WITH_FEE));
  const keyOf = (index: number) => `mpp-chaos-${options.seed}-${index}`;
  const ledgerOf = (lane: MppLane) => join(home, `lane-${world.lanes.indexOf(lane)}.ledger.jsonl`);
  // The payer's clock is the chain's. Read when the life starts.
  const env = () => ({ EVM_PRIVATE_KEY: key, RPC_URL: world.rpcUrl, BENCH_CLOCK_AHEAD_S: String(world.chain.ahead) });

  /** One life of the payer for payment `index`. With no `life` it is an ask made later, on which no fault is placed. */
  const spec = (lane: MppLane, index: number, life?: number): LifeSpec => {
    const pause = life === undefined ? undefined : pauseFor(faults[index]!, life);
    return {
      script: PAYER,
      // What is authorised is what could leave the wallet: the price, and with it the fee's ceiling where the wallet pays the fee.
      args: ['--ledger', ledgerOf(lane), '--url', ownFee[index] ? lane.ownFeeUrl : lane.url, '--pay-to', world.payTo, '--amount', ownFee[index] ? MPP_PRICE_WITH_FEE : MPP_PRICE, '--intent', keyOf(index), '--budget', budget, ...(pause === undefined ? [] : ['--pause-at', pause])],
      env: env(),
      ledger: { path: ledgerOf(lane), network: TESTNET },
    };
  };

  const made: Array<{ lane: MppLane; transfers: MppTransfer[]; outcome: Outcome }> = [];
  let next = 0;
  let done = 0;
  try {
    await Promise.all(
      world.lanes.map(async (lane) => {
        for (let index = next++; index < faults.length; index = next++) {
          const fault = faults[index]!;
          lane.begin(IN_THE_WORLD[fault]);
          const outcome = await runPayment(lane, (life) => spec(lane, index, life));
          const kills = outcome.lives.filter((life) => life.killed).length;
          if (lane.pending !== 'none' || kills !== KILLS[fault]) {
            throw new Error(`chaos run fault: payment ${index} was to meet "${fault}" and did not: ${kills} kills, world fault ${lane.pending === 'none' ? 'met' : 'not met'}`);
          }
          made[index] = { lane, transfers: [...lane.transfers], outcome };
          options.onProgress?.((done += 1), faults.length);
        }
      }),
    );

    // Every transfer the chain made was made for one of the payments above, by this run's wallet.
    const accounted = () => {
      if (made.reduce((sum, entry) => sum + entry.transfers.length, 0) !== world.chain.log.length || world.chain.log.some((transfer) => transfer.from.toLowerCase() !== buyer)) {
        throw new Error('chaos run fault: the chain shows a transfer that no intended payment accounts for');
      }
    };
    accounted();

    // Wait out every transaction's deadline, which on the fake chain is a
    // matter of moving its clock, and let each ledger's payer recover once more.
    const used = world.lanes.filter((lane) => existsSync(ledgerOf(lane)));
    const wait = async () => {
      world.chain.skip(3600);
      await Promise.all(used.map((lane) => runLife(lane, { script: PAYER, args: ['--ledger', ledgerOf(lane), '--recover'], env: env(), ledger: { path: ledgerOf(lane), network: TESTNET } })));
    };
    await wait();

    // Then ask again for every payment the payer has not said it completed,
    // as a caller would who was told "unknown", "submitted" or "failed". The
    // runner does not look in the ledger to choose: it goes by what it was
    // told. No fault is placed on these asks.
    const told = made.map(({ outcome }) => outcome.result);
    for (let ask = 2; ask <= ASKS; ask += 1) {
      const again = told.flatMap((word, index) => (word.startsWith('completed') ? [] : [index]));
      if (again.length === 0) break;
      await Promise.all(
        used.map(async (lane) => {
          for (const index of again.filter((at) => made[at]!.lane === lane)) {
            lane.begin('none');
            const outcome = await runPayment(lane, () => spec(lane, index));
            if (outcome.lives.length !== 1 || outcome.lives[0]!.killed) throw new Error(`chaos run fault: payment ${index} did not get one whole life when it was asked for again`);
            made[index]!.transfers.push(...lane.transfers);
            told[index] = outcome.result;
          }
        }),
      );
      await wait();
    }
    accounted();

    // Read the ledgers, as a reader that writes nothing.
    const recorded = used.flatMap((lane) => Ledger.read(ledgerOf(lane), TESTNET));
    const entries: MppChaosEntry[] = made.map(({ transfers }, index) => {
      const attempts = recorded.filter((payment) => payment.request.intentId === keyOf(index));
      if (attempts.length === 0) throw new Error(`chaos run fault: no ledger holds payment ${index}`);
      const nonces = new Set<bigint>(attempts.map((payment) => nonceOf(payment.id)));
      if (transfers.some((transfer) => !nonces.has(transfer.nonce))) throw new Error(`chaos run fault: a transfer put down to payment ${index} does not carry the nonce of any of its attempts`);
      // Each transfer moved the price, in the form its seller asked for.
      if (transfers.some((transfer) => transfer.value !== MPP_PRICE || transfer.form !== (ownFee[index] ? 'self-paid' : 'sponsored'))) throw new Error(`chaos run fault: a transfer for payment ${index} is not of the price, or not in the form its seller asked for`);
      return {
        fault: faults[index]!,
        feePaidBy: ownFee[index] ? 'wallet' : 'seller',
        transfers: transfers.length,
        recordedPaid: attempts.some((payment) => payment.state === 'completed'),
        unknown: attempts.some((payment) => payment.history.some((event) => event.to === 'unknown')),
        attempts: attempts.length,
        settled: attempts.every((payment) => TERMINAL.has(payment.state)),
      };
    });
    const count = (which: (entry: MppChaosEntry) => boolean) => entries.filter(which).length;
    // What left the wallet, fees included, against what the ledgers count for the payments they call completed.
    const spent = world.chain.balance - world.chain.held(buyer);
    const counted = recorded.filter((payment) => payment.state === 'completed').reduce((sum, payment) => sum + BigInt(payment.request.amount), 0n);
    return {
      seed: options.seed,
      payments: options.payments,
      world: 'local seller (a fake that charges over MPP), fake Tempo chain',
      onChain: world.chain.log.length,
      duplicates: entries.reduce((sum, entry) => sum + Math.max(0, entry.transfers - 1), 0),
      paidNotRecorded: count((entry) => entry.transfers > 0 && !entry.recordedPaid),
      recordedNotPaid: count((entry) => entry.recordedPaid && entry.transfers === 0),
      leftOpen: count((entry) => !entry.settled),
      wereUnknown: count((entry) => entry.unknown),
      feePaidByWallet: count((entry) => entry.feePaidBy === 'wallet'),
      spent: spent.toString(),
      counted: counted.toString(),
      spentBeyondCounted: (spent > counted ? spent - counted : 0n).toString(),
      byFault: FAULTS.map((fault) => {
        const met = entries.filter((entry) => entry.fault === fault);
        return { fault, payments: met.length, transfers: met.reduce((sum, entry) => sum + entry.transfers, 0), recordedPaid: met.filter((entry) => entry.recordedPaid).length, madeAgain: met.filter((entry) => entry.attempts > 1).length };
      }),
      entries,
    };
  } finally {
    world.close();
    rmSync(home, { recursive: true, force: true });
  }
}

/** The results as a few lines of text. The same results give the same text. */
export function renderMppChaos(results: MppChaosResults): string {
  const lines = [
    `MPP chaos run: ${results.payments} intended payments, seed "${results.seed}"`,
    `World: ${results.world}. Nothing here says how Tempo or a real seller behaves.`,
    '',
    `  duplicate transfers            ${results.duplicates}`,
    `  transfers on the chain         ${results.onChain}`,
    `  paid on chain, not recorded    ${results.paidNotRecorded}`,
    `  recorded paid, not on chain    ${results.recordedNotPaid}`,
    `  left with an open outcome      ${results.leftOpen}`,
    `  outcome unknown at some point  ${results.wereUnknown}`,
    `  fee paid by the wallet         ${results.feePaidByWallet}`,
    `  spent beyond what was counted  ${results.spentBeyondCounted}`,
    '',
    '  fault                          payments  transfers  recorded paid  paid on a later attempt',
    ...results.byFault.map((row) => `  ${row.fault.padEnd(30)} ${String(row.payments).padStart(8)}  ${String(row.transfers).padStart(9)}  ${String(row.recordedPaid).padStart(13)}  ${String(row.madeAgain).padStart(23)}`),
  ];
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const results = await runMppChaos({
    seed: option('--seed') ?? 'anchor-mpp',
    payments: Number(option('--payments') ?? 70),
    ...(option('--lanes') === undefined ? {} : { lanes: Number(option('--lanes')) }),
    onProgress: (done, of) => {
      if (done % 10 === 0 || done === of) process.stderr.write(`  ${done} of ${of}\n`);
    },
  });
  process.stdout.write(renderMppChaos(results));
  if (results.duplicates !== 0 || results.paidNotRecorded !== 0 || results.recordedNotPaid !== 0 || results.leftOpen !== 0 || results.spentBeyondCounted !== '0') process.exitCode = 1;
}
