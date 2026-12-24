/**
 * The double-payment benchmark: Anchor's payer and the naive payer, each
 * given the same intended payments, each payment meeting the same fault for
 * both, in the local world (world.ts). What is counted afterwards comes from
 * the fake chain's own record of the transfers it made.
 *
 * Anchor's payer is then asked again for every payment it has not said it
 * completed, after a wait that outlasts every authorisation, and once more
 * after that: three asks in all. Whether an ask sends anything is the
 * payer's decision, made from its ledger (see anchor.ts). The naive payer is
 * not asked again: its three tries are inside its one ask.
 *
 * Nothing in the results depends on the clock, the machine, the wallets or
 * the order the payments happened to run in: the same seed and the same
 * number of payments give the same results.
 *
 * With `seller: 'anchor'` the seller in every lane is Anchor's own instead
 * of the official middleware, and the page that is written says what the
 * seller's ledgers recorded too (`renderWithAnchorSeller`).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, SaleLedger, TERMINAL } from '@withanchor/core';
import { networkNamed, nonceFor } from '@withanchor/x402';
import { FAULTS, schedule, type Fault } from './schedule.ts';
import { runLife, runPayment, type LifeSpec, type Outcome } from './supervisor.ts';
import { PRICE, startWorld, type Lane, type SellerKind, type Transfer, type World, type WorldFault } from './world.ts';

const TESTNET = networkNamed('base-sepolia');
const ANCHOR = fileURLToPath(new URL('./anchor.ts', import.meta.url));
const NAIVE = fileURLToPath(new URL('./naive.ts', import.meta.url));

export type Payer = 'anchor' | 'naive';
const PAYERS: readonly Payer[] = ['anchor', 'naive'];
const NAMES: Record<Payer, string> = { anchor: 'Anchor', naive: 'Naive payer' };

export interface Totals {
  paymentsIntended: number;
  /** Counted from the chain's record, not from the payer's. */
  transfersOnChain: number;
  /** Transfers beyond the first for one intended payment. */
  duplicates: number;
  /** Intended payments the chain shows as paid and the payer's own record does not. */
  paidNotRecorded: number;
  /** Payments whose outcome the payer did not know at some point, and later learned from the chain. */
  unknownsResolved: number;
  /** The same, never learned. */
  unknownsLeft: number;
  /** Intended payments the payer's record shows as paid and the chain does not. */
  recordedPaidNothingOnChain: number;
  /** Intended payments the chain shows as paid exactly once. */
  intentsCompleted: number;
  /** Intended payments for which what was paid for arrived, by the payer's own account. The chain cannot say. */
  delivered: number;
}

export interface FaultCost {
  transfers: number;
  duplicates: number;
  paidNotRecorded: number;
  recordedPaidNothingOnChain: number;
  /** Paid exactly once. */
  completed: number;
  delivered: number;
}

/** What the sales ledgers of Anchor's sellers recorded over one payer's run, set against the chain's record. */
export interface SellerSide {
  /** Payments the sellers took in: one sale for each authorisation offered. */
  sales: number;
  /** Sales whose answer the seller recorded as delivered. */
  delivered: number;
  /** Of those, sales whose transaction the chain's record does not hold: an answer handed over with no money moved. */
  deliveredNotPaid: number;
  /** How often a kept answer was sent again to a buyer that named its payment's identifier. */
  sentAgain: number;
  /**
   * Sales that ended `unconfirmed`: the facilitator said it had settled, and
   * the chain at its finalised block never showed the transfer. A seller
   * stops taking payments when it finds one.
   */
  unconfirmed: number;
}

export interface Results {
  seed: string;
  payments: number;
  world: string;
  /** Set when the seller was Anchor's. Left out for the official middleware, as before. */
  seller?: SellerKind;
  /** With Anchor's seller: what its ledgers recorded, for each payer's run. */
  sellerSide?: Record<Payer, SellerSide>;
  payers: Record<Payer, Totals>;
  byFault: Array<{ fault: Fault; payments: number } & Record<Payer, FaultCost>>;
  /** Anchor only: intended payments it made a second or third payment for, and how many such payments in all. */
  anchorMadeAgain: { intents: number; payments: number };
  /** The fault each intended payment met, in order. */
  schedule: Fault[];
}

export interface BenchmarkOptions {
  seed: string;
  payments: number;
  /** How many payments run side by side. It changes how long a run takes and nothing else. */
  lanes?: number;
  /** The seller in every lane. Default: the official middleware. */
  seller?: SellerKind;
  /** Told after each intended payment is over. */
  onProgress?: (payer: Payer, done: number, of: number) => void;
  /** Told when Anchor's payer is about to be asked again for the payments it has not said it completed. */
  onAskAgain?: (ask: number, payments: number) => void;
}

/** How often Anchor's payer is asked for one intended payment at most: once, and again after each wait. */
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
export const KILLS: Record<Fault, number> = {
  none: 0,
  'kill-before-send': 1,
  'kill-after-send': 1,
  'seller-dies-after-settlement': 0,
  'settle-200-no-transfer': 0,
  'response-lost': 0,
  'restart-during-recovery': 2,
};

/**
 * Where a life of the payer stops to be killed, if this fault kills it there.
 * Anchor's payer is stopped with its intent on disk and nothing sent, and,
 * for the second kill, while it is asking the chain what became of the
 * payment. The naive payer has no such moments. It is stopped with a payment
 * signed and not sent, both times: the kindest place for it, since a kill
 * any later would cost it one more transfer.
 */
export function pauseFor(payer: Payer, fault: Fault, life: number): string | undefined {
  if (fault === 'kill-before-send' && life === 1) return payer === 'anchor' ? 'intent' : 'before-send';
  if (fault === 'restart-during-recovery' && life === 2) return payer === 'anchor' ? 'recovery' : 'before-send';
  return undefined;
}

/** One intended payment, as it ended. */
export interface Entry {
  fault: Fault;
  transfers: number;
  recordedPaid: boolean;
  unknown: boolean;
  resolved: boolean;
  /** What was paid for arrived, by the payer's own account. */
  delivered: boolean;
  /** Anchor in the local benchmark only: how many payments its ledger holds for this intended payment. */
  attempts?: number;
}

/** What the sales ledgers of a world's sellers recorded, if its sellers are Anchor's. Read as a reader that writes nothing. */
function sellerSideOf(world: World): SellerSide | undefined {
  if (world.lanes.every((lane) => lane.salesLedger === undefined)) return undefined;
  const onChain = new Set(world.chain.log.map((transfer) => transfer.transaction.toLowerCase()));
  const sales = world.lanes.flatMap((lane) => (lane.salesLedger !== undefined && existsSync(lane.salesLedger) ? SaleLedger.read(lane.salesLedger, { network: TESTNET, payTo: world.payTo }) : []));
  return {
    sales: sales.length,
    delivered: sales.filter((sale) => sale.delivered).length,
    deliveredNotPaid: sales.filter((sale) => sale.delivered && !(sale.transaction !== undefined && onChain.has(sale.transaction.toLowerCase()))).length,
    sentAgain: sales.reduce((sum, sale) => sum + sale.facts.filter((fact) => fact === 'redelivered').length, 0),
    unconfirmed: sales.filter((sale) => sale.state === 'unconfirmed').length,
  };
}

async function runPayer(payer: Payer, faults: Fault[], options: BenchmarkOptions): Promise<{ entries: Entry[]; onChain: number; sellerSide?: SellerSide }> {
  const lanes = Math.max(1, Math.min(options.lanes ?? defaultLanes(), faults.length));
  const home = mkdtempSync(join(tmpdir(), 'anchor-bench-'));
  const world = await startWorld({ lanes, seller: options.seller, home });
  // A throwaway wallet for the fake chain, made for this run and never written down.
  const key = generatePrivateKey();
  const buyer = privateKeyToAccount(key).address.toLowerCase();
  const env = { EVM_PRIVATE_KEY: key, RPC_URL: world.rpcUrl };
  const budget = String(BigInt(faults.length) * BigInt(PRICE));
  const keyOf = (index: number) => `bench-${options.seed}-${index}`;
  const ledgerOf = (lane: Lane) => join(home, `lane-${world.lanes.indexOf(lane)}.ledger.jsonl`);

  // The payer's clock is the chain's: a payer started after the fake chain's
  // clock was moved on lives in that later time. Read when the life starts.
  const anchorEnv = () => ({ ...env, BENCH_CLOCK_AHEAD_S: String(world.chain.ahead) });

  /** One life of the payer for payment `index`. With no `life` it is an ask made later, on which no fault is placed. */
  const spec = (lane: Lane, index: number, life?: number): LifeSpec => {
    const pause = life === undefined ? undefined : pauseFor(payer, faults[index]!, life);
    const stop = pause === undefined ? [] : ['--pause-at', pause];
    return payer === 'naive'
      ? { script: NAIVE, args: ['--url', lane.url, ...stop], env }
      : {
          script: ANCHOR,
          args: ['--ledger', ledgerOf(lane), '--url', lane.url, '--pay-to', world.payTo, '--amount', PRICE, '--intent', keyOf(index), '--budget', budget, ...stop],
          env: anchorEnv(),
          ledger: { path: ledgerOf(lane), network: TESTNET },
        };
  };

  const made: Array<{ lane: Lane; transfers: Transfer[]; outcome: Outcome }> = [];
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
            throw new Error(`benchmark fault: payment ${index} (${payer}) was to meet "${fault}" and did not: ${kills} kills, world fault ${lane.pending === 'none' ? 'met' : 'not met'}`);
          }
          made[index] = { lane, transfers: [...lane.transfers], outcome };
          options.onProgress?.(payer, (done += 1), faults.length);
        }
      }),
    );

    // Every transfer the chain made was made for one of the payments above, by this run's wallet.
    const accounted = () => {
      if (made.reduce((sum, entry) => sum + entry.transfers.length, 0) !== world.chain.log.length || world.chain.log.some((transfer) => transfer.from.toLowerCase() !== buyer)) {
        throw new Error('benchmark fault: the chain shows a transfer that no intended payment accounts for');
      }
    };
    accounted();

    if (payer === 'naive') {
      const sellerSide = sellerSideOf(world);
      return {
        ...(sellerSide ? { sellerSide } : {}),
        onChain: world.chain.log.length,
        entries: made.map(({ transfers, outcome }, index) => ({
          fault: faults[index]!,
          transfers: transfers.length,
          recordedPaid: outcome.result.startsWith('paid'),
          // A life that was killed, or a payment sent and never answered. It has no way to find out more.
          unknown: outcome.lives.some((life) => life.killed || life.lines.includes('unanswered')),
          resolved: false,
          // It says "paid" only once it has read the whole of what the seller sent back.
          delivered: outcome.result.startsWith('paid'),
        })),
      };
    }

    // Anchor: wait out every authorisation, which on the fake chain is a
    // matter of moving its clock, and let each ledger's payer recover once
    // more.
    const used = world.lanes.filter((lane) => existsSync(ledgerOf(lane)));
    const wait = async () => {
      world.chain.skip(3600);
      // Anchor's seller first: its confirmer decides what the hour has made decidable. The official middleware does nothing later.
      await Promise.all(world.lanes.map((lane) => lane.timePasses()));
      await Promise.all(used.map((lane) => runLife(lane, { script: ANCHOR, args: ['--ledger', ledgerOf(lane), '--recover'], env: anchorEnv(), ledger: { path: ledgerOf(lane), network: TESTNET } })));
    };
    await wait();

    // Then ask again for every payment the payer has not said it completed,
    // as a caller would who was told "unknown", "submitted" or "failed". The
    // runner does not look in the ledger to choose: it goes by what it was
    // told, and what the payer then does is the payer's decision. No fault is
    // placed on these asks: each payment has met its fault once.
    const told = made.map(({ outcome }) => outcome.result);
    for (let ask = 2; ask <= ASKS; ask += 1) {
      const again = told.flatMap((word, index) => (word.startsWith('completed') ? [] : [index]));
      if (again.length === 0) break;
      options.onAskAgain?.(ask, again.length);
      await Promise.all(
        used.map(async (lane) => {
          for (const index of again.filter((at) => made[at]!.lane === lane)) {
            lane.begin('none');
            const outcome = await runPayment(lane, () => spec(lane, index));
            if (outcome.lives.length !== 1 || outcome.lives[0]!.killed) throw new Error(`benchmark fault: payment ${index} (anchor) did not get one whole life when it was asked for again`);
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
    const sellerSide = sellerSideOf(world);
    return {
      ...(sellerSide ? { sellerSide } : {}),
      onChain: world.chain.log.length,
      entries: made.map(({ transfers }, index) => {
        // Every payment the ledger holds for this intended payment: the first, and any made after it.
        const attempts = recorded.filter((payment) => payment.request.intentId === keyOf(index));
        if (attempts.length === 0) throw new Error(`benchmark fault: no ledger holds payment ${index}`);
        const nonces = new Set<string>(attempts.map((payment) => nonceFor(payment.id)));
        if (transfers.some((transfer) => !nonces.has(transfer.nonce))) {
          throw new Error(`benchmark fault: a transfer put down to payment ${index} does not carry the nonce of any of its attempts`);
        }
        const unknown = attempts.some((payment) => payment.history.some((event) => event.to === 'unknown'));
        return {
          fault: faults[index]!,
          transfers: transfers.length,
          recordedPaid: attempts.some((payment) => payment.state === 'completed'),
          unknown,
          resolved: unknown && attempts.every((payment) => TERMINAL.has(payment.state)),
          delivered: attempts.some((payment) => payment.delivered),
          attempts: attempts.length,
        };
      }),
    };
  } finally {
    await world.close();
    rmSync(home, { recursive: true, force: true });
  }
}

/** Leaves two processors for the seller's side and the rest of the machine; never more than four lanes, past which a run gets no quicker. */
function defaultLanes(): number {
  return Math.max(1, Math.min(4, availableParallelism() - 2));
}

export function cost(entries: Entry[]): FaultCost {
  return {
    transfers: entries.reduce((sum, entry) => sum + entry.transfers, 0),
    duplicates: entries.reduce((sum, entry) => sum + Math.max(0, entry.transfers - 1), 0),
    paidNotRecorded: entries.filter((entry) => entry.transfers > 0 && !entry.recordedPaid).length,
    recordedPaidNothingOnChain: entries.filter((entry) => entry.transfers === 0 && entry.recordedPaid).length,
    completed: entries.filter((entry) => entry.transfers === 1).length,
    delivered: entries.filter((entry) => entry.delivered).length,
  };
}

/** A payer's totals. `onChain` is the chain's count of its transfers. */
export function totalsOf(entries: Entry[], onChain: number): Totals {
  const { duplicates, paidNotRecorded, recordedPaidNothingOnChain, completed, delivered } = cost(entries);
  return {
    paymentsIntended: entries.length,
    transfersOnChain: onChain,
    duplicates,
    paidNotRecorded,
    unknownsResolved: entries.filter((entry) => entry.unknown && entry.resolved).length,
    unknownsLeft: entries.filter((entry) => entry.unknown && !entry.resolved).length,
    recordedPaidNothingOnChain,
    intentsCompleted: completed,
    delivered,
  };
}

export async function runBenchmark(options: BenchmarkOptions): Promise<Results> {
  const faults = schedule(options.seed, options.payments);
  const ran = {} as Record<Payer, { entries: Entry[]; onChain: number; sellerSide?: SellerSide }>;
  for (const payer of PAYERS) ran[payer] = await runPayer(payer, faults, options);

  const totals = (payer: Payer): Totals => totalsOf(ran[payer].entries, ran[payer].onChain);
  const of = (payer: Payer, fault: Fault) => cost(ran[payer].entries.filter((entry) => entry.fault === fault));
  return {
    seed: options.seed,
    payments: options.payments,
    world: options.seller === 'anchor' ? "local seller (Anchor's seller, in front of a local API), fake facilitator, fake chain" : 'local seller (the official x402 seller middleware), fake facilitator, fake chain',
    ...(options.seller === 'anchor' ? { seller: 'anchor' as const, sellerSide: { anchor: ran.anchor.sellerSide!, naive: ran.naive.sellerSide! } } : {}),
    payers: { anchor: totals('anchor'), naive: totals('naive') },
    byFault: FAULTS.map((fault) => ({ fault, payments: faults.filter((f) => f === fault).length, anchor: of('anchor', fault), naive: of('naive', fault) })),
    anchorMadeAgain: {
      intents: ran.anchor.entries.filter((entry) => (entry.attempts ?? 1) > 1).length,
      payments: ran.anchor.entries.reduce((sum, entry) => sum + (entry.attempts ?? 1) - 1, 0),
    },
    schedule: faults,
  };
}

const WHAT_EACH_FAULT_IS: Record<Fault, string> = {
  none: 'Nothing goes wrong.',
  'kill-before-send': 'The payer is killed once it has decided to pay and before it has sent anything.',
  'kill-after-send': 'The payer is killed once the payment has settled, before the seller answers.',
  'seller-dies-after-settlement': 'The seller settles the payment, drops the connection without answering, and stays down for as long as the payer keeps trying.',
  'settle-200-no-transfer': 'The facilitator answers the settle call with HTTP 200 and a success, and makes no transfer. The seller hands over what was bought.',
  'response-lost': 'The payment settles and the connection drops before the answer. The seller stays up.',
  'restart-during-recovery': 'Killed after sending, as above, and killed once more just after it has started again.',
};

/** The results as a page of Markdown. The same results give the same text. */
export function render(results: Results): string {
  const { anchor, naive } = results.payers;
  const row = (payer: Payer) => {
    const t = results.payers[payer];
    return `| ${NAMES[payer]} | ${t.paymentsIntended} | ${t.transfersOnChain} | ${t.duplicates} | ${t.paidNotRecorded} | ${t.unknownsResolved} | ${t.unknownsLeft} | ${t.intentsCompleted} | ${t.delivered} |`;
  };
  const lines = [
    '# Double-payment benchmark',
    '',
    'Anchor, the open-source payments engine, and a naive x402 payer are each',
    `given the same ${results.payments} payments to make. Each payment meets the same fault for`,
    'both. The table is what the chain showed afterwards.',
    '',
    '| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |',
    '|---|---|---|---|---|---|---|---|---|',
    row('anchor'),
    row('naive'),
    '',
    `Seed \`${results.seed}\`, ${results.payments} payments for each payer. Made by \`npm run bench\`. The same`,
    'seed and the same number of payments give this file again, byte for byte.',
    '',
    '## What the columns mean',
    '',
    '- **Transfers on chain** is counted from the fake chain\'s own record of the',
    '  transfers it made. Neither payer is asked.',
    '- **Duplicates** are transfers beyond the first for one intended payment.',
    '- **Paid but not recorded** counts intended payments for which the chain',
    '  shows a transfer and the payer\'s own last word is not that it paid. For',
    '  Anchor that word is the state in its ledger; for the naive payer it is',
    '  what its process reported before it exited.',
    '- **Unknowns** are intended payments that were at some point under way with',
    '  no answer: the payer was killed, or a request it had sent was never',
    '  answered. **Resolved** means the payer later learned from the chain',
    '  whether the money had moved. **Left** means it never did.',
    '- **Intents completed** counts intended payments the chain shows as paid',
    '  exactly once: not twice, and not never.',
    '- **Delivered** counts intended payments for which the payer received what',
    '  it was paying for. The chain cannot say, so this is each payer\'s own',
    '  account: for Anchor, that its ledger records the seller\'s answer as read',
    '  to the end; for the naive payer, that its process reported it had paid,',
    '  which it does only after reading the answer. It says nothing of how',
    '  often the payer paid for it.',
    '',
    '## What ran',
    '',
    '- Each payer is a separate process, started anew for every life. Every kill',
    '  is a real kill of that process, made from outside at a set point in the',
    '  payment and not at a set time.',
    '- A payer that dies is started again for the same payment. Nothing is',
    '  handed from one life to the next. Anchor\'s payer has its ledger file. The',
    '  naive payer has nothing.',
    '- The naive payer is the official x402 client in a loop: ask the price,',
    '  sign, send, read the answer, and start again from the top if no answer',
    '  comes, up to three times. The client draws a new nonce for every payment',
    '  it signs.',
    '- Anchor\'s payer first asks the chain about anything a former life left',
    '  open, then pays for the payment\'s intent with the engine\'s payIntent.',
    '  When all the payments are over, the fake chain\'s clock is moved on an',
    '  hour, which stands in for waiting out the 60-second authorisations, and',
    '  each ledger is recovered once more.',
    '- Anchor\'s payer is then asked again for every payment it has not said it',
    '  completed, as a caller would ask, for the same intent. The engine makes a',
    '  new payment for it only where the ledger shows the last attempt as',
    '  `failed`: here, on the chain\'s evidence, the authorisation has expired',
    '  and the chain shows it was never used. In every other case it sends',
    '  nothing. Then the wait and the recovery again, and one more round of',
    '  asking: three asks at most, as the naive payer has three tries. No fault',
    '  is placed on the later asks. A payer started after the clock was moved',
    '  has its own clock moved by as much, so that what it signs is valid on',
    '  that chain.',
    `- ${results.anchorMadeAgain.intents} of Anchor's ${results.payments} intended payments were made again, in ${results.anchorMadeAgain.payments} new`,
    '  payments, each a new attempt at the same intent with its own reference.',
    '  The first payment stays in the ledger as `failed`.',
    '- The naive payer is not asked again. Its three tries are inside its one',
    '  ask, and it keeps nothing that could tell a second ask what the first',
    '  one did.',
    '- The seller is the official x402 seller middleware on localhost. The',
    '  facilitator and the chain are fakes. No network was touched.',
    '',
    '## By fault',
    '',
    '| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |',
    '|---|---|---|---|---|---|---|---|',
    ...results.byFault.map(
      (f) =>
        `| \`${f.fault}\` | ${f.payments} | ${f.anchor.transfers} | ${f.anchor.duplicates} | ${f.anchor.paidNotRecorded} | ${f.naive.transfers} | ${f.naive.duplicates} | ${f.naive.paidNotRecorded} |`,
    ),
    '',
    '| Fault | Payments | Anchor: completed | Anchor: delivered | Naive: completed | Naive: delivered |',
    '|---|---|---|---|---|---|',
    ...results.byFault.map((f) => `| \`${f.fault}\` | ${f.payments} | ${f.anchor.completed} | ${f.anchor.delivered} | ${f.naive.completed} | ${f.naive.delivered} |`),
    '',
    ...results.byFault.map((f) => `- \`${f.fault}\`: ${WHAT_EACH_FAULT_IS[f.fault]}`),
    '',
    'Four things the tables do not say by themselves:',
    '',
    '- After `kill-before-send` and `settle-200-no-transfer` Anchor\'s first',
    '  payment moved no money, and its ledger says so: `failed`, on the chain\'s',
    '  evidence, once the authorisation has expired. Each was made again as a',
    '  new payment, and that one was paid. The price is the wait. A payment is',
    '  made again only once the first can no longer be paid, which on a real',
    '  chain is a minute and a half after it was decided on. Here the wait is',
    '  a moved clock.',
    '- **Delivered** is low for Anchor, and that is the other half of the',
    '  result. After `kill-after-send`, `seller-dies-after-settlement`,',
    '  `response-lost` and `restart-during-recovery` Anchor has paid once and',
    '  has not received what it paid for. Its ledger says that too. It does',
    '  not pay a second time to get it. The naive payer did get it in three of',
    '  those four cases, by paying twice.',
    '- After `settle-200-no-transfer` both payers were handed what they asked',
    '  for with no money moved. Anchor found that out from the chain and paid,',
    '  once.',
    `- Recorded as paid with nothing on the chain: Anchor ${anchor.recordedPaidNothingOnChain}, naive payer ${naive.recordedPaidNothingOnChain}. After`,
    '  `settle-200-no-transfer` the naive payer holds a transaction hash for a',
    '  transfer that was never made.',
    '',
    '## What this does not show',
    '',
    '- **How often any of this happens.** Every fault is placed in the window',
    '  it is aimed at. A kill at a random moment mostly lands somewhere',
    '  harmless. This is what each fault costs when it happens.',
    '- **How a real facilitator or a real chain behaves.** Both are fakes here.',
    '- **A careful client without Anchor.** The naive payer is one simple loop',
    '  with no record. A client that kept its nonces on disk and asked the',
    '  chain before paying again would be doing part of what Anchor does.',
    '- **A second fault on a payment made again.** The later asks meet no',
    '  fault. What the payer does when one fails is covered by tests',
    '  (`bench/test/retry.test.ts`), not by this table.',
    '- **A naive payer that is asked again.** It is asked once. Asked again',
    '  after giving up, it would start from the top and sign a new payment.',
    '- **A seller process that really dies.** The seller runs inside the',
    '  benchmark; its death is every connection to it being cut.',
    '- **A lost ledger.** Anchor\'s result rests on its ledger file surviving',
    '  the kill. A payer whose ledger is deleted remembers as little as the',
    '  naive one.',
    '',
  ];
  return lines.join('\n');
}

/**
 * The results of a run with Anchor's seller in every lane, as a page of
 * Markdown. The same results give the same text.
 */
export function renderWithAnchorSeller(results: Results): string {
  const side = results.sellerSide;
  if (results.seller !== 'anchor' || side === undefined) throw new Error("these results are not of a run with Anchor's seller");
  const { anchor, naive } = results.payers;
  const row = (payer: Payer) => {
    const t = results.payers[payer];
    return `| ${NAMES[payer]} | ${t.paymentsIntended} | ${t.transfersOnChain} | ${t.duplicates} | ${t.paidNotRecorded} | ${t.unknownsResolved} | ${t.unknownsLeft} | ${t.intentsCompleted} | ${t.delivered} |`;
  };
  const sellerRow = (payer: Payer) => {
    const s = side[payer];
    return `| ${NAMES[payer]} | ${s.sales} | ${s.delivered} | ${s.deliveredNotPaid} | ${s.sentAgain} | ${s.unconfirmed} |`;
  };
  const met = anchor.delivered === results.payments && anchor.duplicates === 0 && side.anchor.deliveredNotPaid === 0;
  const falseSettlements = results.byFault.find((f) => f.fault === 'settle-200-no-transfer')!;
  const lines = [
    "# Double-payment benchmark, with Anchor's seller",
    '',
    'The double-payment benchmark (`results.md`) again, with one thing changed:',
    "the seller is Anchor's own, not the official x402 seller middleware. Anchor's",
    `payer and a naive x402 payer are each given the same ${results.payments} payments to make, and`,
    'each payment meets the same fault for both. The first table is what the',
    'chain showed afterwards.',
    '',
    '| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |',
    '|---|---|---|---|---|---|---|---|---|',
    row('anchor'),
    row('naive'),
    '',
    "What the sellers' own sales ledgers recorded, set against the chain's record:",
    '',
    '| Payer | Sales the seller took in | Delivered by the seller | Delivered and not paid | Answers sent a second time | Claimed settlements the chain never showed |',
    '|---|---|---|---|---|---|',
    sellerRow('anchor'),
    sellerRow('naive'),
    '',
    `The target for Anchor on both sides was: delivered ${results.payments} of ${results.payments}, 0 duplicates,`,
    `0 unpaid deliveries. This run: delivered ${anchor.delivered} of ${results.payments}, ${anchor.duplicates} duplicates, ${side.anchor.deliveredNotPaid} unpaid`,
    `deliveries. The target was ${met ? 'met' : 'NOT met'}.`,
    '',
    `Seed \`${results.seed}\`, ${results.payments} payments for each payer. Made by \`npm run bench:both\`. The`,
    'same seed and the same number of payments give this file again, byte for',
    'byte.',
    '',
    '## What the columns mean',
    '',
    'The first table has the columns of `results.md`, counted the same way:',
    "transfers from the fake chain's own record, **Delivered** from each payer's",
    'own account of having read the answer to the end.',
    '',
    "The second table is read from the sellers' sales ledgers after the run:",
    '',
    '- **Sales the seller took in**: one for each payment offered to it, paid or',
    '  not.',
    '- **Delivered by the seller**: sales whose answer the seller recorded as',
    '  delivered, the first time or from the kept answer.',
    "- **Delivered and not paid**: of those, sales whose transaction the chain's",
    '  record does not hold. This is the count of unpaid deliveries.',
    '- **Answers sent a second time**: how often a seller sent an answer it had',
    '  already recorded as delivered. An answer that could not be handed over',
    '  the first time, and was when the buyer asked again, is delivered once,',
    '  and is not counted here.',
    '- **Claimed settlements the chain never showed**: sales the seller ended',
    '  as `unconfirmed`, because its facilitator said "settled" and the chain',
    '  at its finalised block never showed the transfer. None was delivered.',
    '',
    '## What is different from `results.md`',
    '',
    "- The seller in every lane is the proxy `sell start` starts, in front of a",
    '  small API on this machine, with its sales ledger and its kept answers on',
    "  disk. It reaches the lane's fake facilitator over HTTP, and reads the",
    '  fake chain through the same JSON-RPC endpoint the payer does, with the',
    '  reader it uses for a real chain.',
    "- Anchor's payer sends each payment's identifier, because this seller's 402",
    '  declares x402\'s `payment-identifier` extension. Whenever it starts, and',
    '  after it has paid, it asks the seller again for every answer its ledger',
    '  shows as paid for and not received. That asking is free: it carries the',
    '  identifier and no payment, and the payer has nothing to sign with while',
    '  it does it. It does the same against the official middleware in',
    '  `results.md`, where it gets nothing, because that seller keeps nothing.',
    '- The naive payer is unchanged. The official client it is built on sends',
    '  no identifier, so nothing is kept for it.',
    `- Under \`settle-200-no-transfer\` the naive payer made ${falseSettlements.naive.transfers} transfers here, for ${falseSettlements.payments}`,
    '  payments. In `results.md` it makes none for that fault: the official',
    '  middleware hands it the answer unpaid. This seller withholds the answer,',
    '  and the naive payer pays again, this time for real.',
    "- Each time the fake chain's clock is moved on an hour, each seller's",
    '  confirmer makes one pass first, as it does every minute by itself.',
    `- In Anchor's run the sellers found ${side.anchor.unconfirmed} settlements their facilitator had claimed`,
    '  and the chain never showed. A seller that finds one stops taking',
    '  payments, and stays stopped until a person starts it again. Here the',
    '  benchmark did, at once: a seller left alone would have sold nothing',
    '  more from that moment. How many times a seller stopped is not in the',
    '  table, because it depends on how many sellers the run has side by side.',
    "- The naive payer's run has no waits in it, so no seller's confirmer made",
    '  a pass during it. The 0 in the last column of its row says that, and',
    '  nothing about the seller: the facilitator made the same false claims in',
    '  that run, and those sales were still open when it ended. None was',
    '  delivered.',
    '',
    '## By fault',
    '',
    '| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |',
    '|---|---|---|---|---|---|---|---|',
    ...results.byFault.map(
      (f) =>
        `| \`${f.fault}\` | ${f.payments} | ${f.anchor.transfers} | ${f.anchor.duplicates} | ${f.anchor.paidNotRecorded} | ${f.naive.transfers} | ${f.naive.duplicates} | ${f.naive.paidNotRecorded} |`,
    ),
    '',
    '| Fault | Payments | Anchor: completed | Anchor: delivered | Naive: completed | Naive: delivered |',
    '|---|---|---|---|---|---|',
    ...results.byFault.map((f) => `| \`${f.fault}\` | ${f.payments} | ${f.anchor.completed} | ${f.anchor.delivered} | ${f.naive.completed} | ${f.naive.delivered} |`),
    '',
    ...results.byFault.map((f) => `- \`${f.fault}\`: ${f.fault === 'settle-200-no-transfer' ? 'The facilitator answers the settle call with HTTP 200 and a success, and makes no transfer.' : WHAT_EACH_FAULT_IS[f.fault]}`),
    '',
    `- ${results.anchorMadeAgain.intents} of Anchor's ${results.payments} intended payments were made again, in ${results.anchorMadeAgain.payments} new`,
    '  payments, each once the first could no longer be paid.',
    `- Recorded as paid with nothing on the chain: Anchor ${anchor.recordedPaidNothingOnChain}, naive payer ${naive.recordedPaidNothingOnChain}.`,
    '',
    '## What this does not show',
    '',
    'Everything `results.md` says it does not show holds here too. And:',
    '',
    "- **A seller process that really dies.** The seller runs inside the",
    '  benchmark here, and its death is every connection to it being cut, so',
    '  it goes on working behind the cut. A seller killed for real, and started',
    '  again from its ledger, is in the seller benchmark (`seller-results.md`).',
    '- **Finality.** The fake chain makes every block final at once. On Base',
    '  the finalised block trails by minutes.',
    '- **Waiting.** The hours are a moved clock. The seller is handed the moved',
    '  clock, and its ledger is stamped by the clock of this machine, which is',
    '  not moved. The run moves the clock on by three hours at most, and stops',
    '  with an error before that could count against the 24 hours an answer',
    '  is kept.',
    "- **Load, or a hostile buyer.** One wallet makes every payment, and the",
    "  seller's limits per source and per buyer are off. Every payment is",
    '  honest.',
    "- **Another seller's redelivery.** What the payer is sent again depends on",
    "  the seller keeping answers. Against a seller that keeps none, Anchor's",
    '  payer is where `results.md` leaves it: paid once, and not delivered.',
    '',
  ];
  return lines.join('\n');
}

/**
 * Write the page and the numbers into `folder`: `results.md` and
 * `results.json`, or, for a run with Anchor's seller,
 * `results-anchor-seller.md` and `results-anchor-seller.json`.
 */
export function writeResults(folder: string, results: Results): void {
  mkdirSync(folder, { recursive: true });
  const name = results.seller === 'anchor' ? 'results-anchor-seller' : 'results';
  writeFileSync(join(folder, `${name}.md`), results.seller === 'anchor' ? renderWithAnchorSeller(results) : render(results));
  writeFileSync(join(folder, `${name}.json`), `${JSON.stringify(results, null, 2)}\n`);
}
