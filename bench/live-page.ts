/**
 * What the live benchmark writes: its results, and the page made from them.
 * Counts only: no address, transaction hash, block or clock time.
 */
import type { FaultCost, Payer, Totals } from './benchmark.ts';
import type { Fault } from './schedule.ts';

export interface LiveResults {
  date: string;
  network: string;
  facilitator: string;
  seed: string;
  payments: number;
  /** How often Anchor's payer was asked for one intended payment at most. */
  asks: number;
  payers: Record<Payer, Totals>;
  byFault: Array<{ fault: Fault; payments: number } & Record<Payer, FaultCost & { landed: number }>>;
  /** Anchor only: intended payments it made a second or third payment for, and how many such payments in all. */
  anchorMadeAgain: { intents: number; payments: number };
  /** The naive payer's deliveries that came after more than one transfer for the same intended payment. */
  naiveDeliveredAfterPayingTwice: number;
  checks: {
    faultsThatDidNotLand: Record<Payer, number>;
    transfersNoPaymentAccountsFor: Record<Payer, number>;
    transfersToAnotherAddressOrOfAnotherAmount: number;
    walletSpentWhatTheTransfersAddUpTo: boolean;
    anchorCompletedPaymentsWhoseRecordedHashIsOnChain: string;
  };
  notInTheSchedule: {
    facilitatorCallsWithNoAnswer: Record<Payer, number>;
    facilitatorCallsAnsweredWithAFailure: Record<Payer, number>;
  };
  schedule: Fault[];
}

const NAMES: Record<Payer, string> = { anchor: 'Anchor', naive: 'Naive payer' };

/** The table's first line, which the run also prints. */
export const LIVE_HEADER = '| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |';

export function renderLive(results: LiveResults): string {
  const { payers, checks, notInTheSchedule } = results;
  const row = (payer: Payer) => {
    const t = payers[payer];
    return `| ${NAMES[payer]} | ${t.paymentsIntended} | ${t.transfersOnChain} | ${t.duplicates} | ${t.paidNotRecorded} | ${t.unknownsResolved} | ${t.unknownsLeft} | ${t.intentsCompleted} | ${t.delivered} |`;
  };
  const anchorDeliveredLess = payers.anchor.delivered < payers.naive.delivered;
  return [
    '# Double-payment benchmark, live on Base Sepolia',
    '',
    `Anchor, the open-source payments engine, and a naive x402 payer, each given`,
    `the same ${results.payments} payments of 0.01 test USDC to make, on ${results.date}. Each payment`,
    'meets the same fault for both. The table is what the chain showed afterwards.',
    '',
    LIVE_HEADER,
    '|---|---|---|---|---|---|---|---|---|',
    row('anchor'),
    row('naive'),
    '',
    '**Intents completed** is how many of the intended payments the chain shows',
    'paid exactly once. **Delivered** is how many of them the payer says it got',
    'what it paid for. The chain cannot say that; the payer\'s own record does.',
    ...(anchorDeliveredLess
      ? [
          '',
          `Anchor delivered less than the naive payer: ${payers.anchor.delivered} against ${payers.naive.delivered}. The naive`,
          'payer got content by paying twice: when an answer is lost it pays again,',
          'and the second payment brings the content. Anchor pays once, records',
          `"paid, not delivered", and stops. ${results.naiveDeliveredAfterPayingTwice} of the naive payer's ${payers.naive.delivered} deliveries`,
          'came after it had paid more than once for the same thing.',
        ]
      : []),
    '',
    `Made by \`npm run bench:live\`, seed \`${results.seed}\`. Test network, test wallets, test`,
    `USDC. The seller settled through the ${results.facilitator} test facilitator. Unlike the`,
    'local benchmark in `results.md`, this one does not come out the same twice:',
    'a kill falls while a real facilitator is at work.',
    '',
    '## By fault',
    '',
    '| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |',
    '|---|---|---|---|---|---|---|---|',
    ...results.byFault.map(
      (f) => `| \`${f.fault}\` | ${f.payments} | ${f.anchor.transfers} | ${f.anchor.duplicates} | ${f.anchor.paidNotRecorded} | ${f.naive.transfers} | ${f.naive.duplicates} | ${f.naive.paidNotRecorded} |`,
    ),
    '',
    '| Fault | Payments | Anchor: completed | Anchor: delivered | Naive: completed | Naive: delivered |',
    '|---|---|---|---|---|---|',
    ...results.byFault.map((f) => `| \`${f.fault}\` | ${f.payments} | ${f.anchor.completed} | ${f.anchor.delivered} | ${f.naive.completed} | ${f.naive.delivered} |`),
    '',
    '- `none`: nothing goes wrong.',
    '- `kill-before-send`: the payer process is killed once it has decided to pay and before it has sent anything.',
    '- `kill-after-send`: the payer process is killed the moment the seller starts the facilitator\'s settle call.',
    '- `seller-dies-after-settlement`: the seller process is killed once the facilitator has answered its settle call, before it answers the payer. It is not started again until the payer has given up.',
    '- `restart-during-recovery`: killed after sending, as above, and killed once more just after it has started again.',
    '',
    '## What ran',
    '',
    '- The payers, the seller and the kills are real: separate processes, killed',
    '  outright from outside. The facilitator and the chain are real too.',
    '- The payments were made one at a time, all of Anchor\'s and then all of the',
    '  naive payer\'s, from one test wallet.',
    '- A payer that died was started again for the same payment, with nothing',
    '  handed to it. Anchor\'s payer has its ledger file. The naive payer, which',
    '  is the official x402 client in a loop of three attempts, has nothing.',
    '- Then Anchor\'s ledger was recovered until nothing in it was open, which',
    '  means waiting for every authorisation it signed to be used or to expire.',
    `- Anchor's payer was then asked again for every payment it had not said it`,
    `  completed, as a caller would ask, for the same intent: asked again, up to ${results.asks} times in all,`,
    '  with a recovery after each round and no fault placed on these asks. The',
    '  engine makes a new payment only where the ledger shows the last one as',
    '  `failed` on the chain\'s evidence; in every other case it sends nothing.',
    `  ${results.anchorMadeAgain.intents} of Anchor's ${results.payments} intended payments were made again, in ${results.anchorMadeAgain.payments} new payments.`,
    '- The naive payer is not asked again. Its three tries are inside its one',
    '  ask, and it keeps nothing that could tell a second ask what the first',
    '  one did.',
    '',
    '## How the transfers were counted',
    '',
    'From the token contract\'s logs, read after the run: every `Transfer` out of',
    'the wallet and every `AuthorizationUsed` by it. Neither payer was asked.',
    '',
    '- Anchor: an intended payment counts as paid once for each payment made',
    '  for it whose nonce the chain shows used. Any other transfer out of the',
    '  wallet while Anchor was paying, asked again or recovering counts as a',
    '  duplicate.',
    '- Naive payer: its nonces are random and it keeps none, so a transfer is put',
    '  down to the payment in whose block window it landed. A window was closed',
    '  only once the seller had nothing in hand and the chain had moved on ten',
    '  blocks.',
    '',
    'Checks made on the same logs:',
    '',
    `- Payments whose fault did not take effect as meant: Anchor ${checks.faultsThatDidNotLand.anchor}, naive payer ${checks.faultsThatDidNotLand.naive}.`,
    `- Transfers that no intended payment accounts for: Anchor ${checks.transfersNoPaymentAccountsFor.anchor}, naive payer ${checks.transfersNoPaymentAccountsFor.naive}.`,
    `- Transfers to another address or of another amount: ${checks.transfersToAnotherAddressOrOfAnotherAmount}.`,
    `- The wallet's balance fell by exactly what the transfers add up to: ${checks.walletSpentWhatTheTransfersAddUpTo ? 'yes' : 'NO'}.`,
    `- Anchor's completed payments whose recorded transaction hash is the one on the chain: ${checks.anchorCompletedPaymentsWhoseRecordedHashIsOnChain}.`,
    '',
    '## What happened that the schedule did not ask for',
    '',
    'The network and the facilitator are real, and now and then one of them fails',
    'by itself. Either kind below can keep a payment from being made, or from',
    'being made twice, whatever fault the schedule gave it. They are why a count',
    'above can fall short of what the faults alone would give.',
    '',
    `- Calls from the seller to the facilitator that got no answer: Anchor ${notInTheSchedule.facilitatorCallsWithNoAnswer.anchor}, naive payer ${notInTheSchedule.facilitatorCallsWithNoAnswer.naive}.`,
    `- Calls the facilitator answered with a failure and no transaction: Anchor ${notInTheSchedule.facilitatorCallsAnsweredWithAFailure.anchor}, naive payer ${notInTheSchedule.facilitatorCallsAnsweredWithAFailure.naive}.`,
    '',
    '## What this does not show',
    '',
    `- **Much.** ${results.payments} payments for each payer, once, on one day, one at a time,`,
    '  through one facilitator and one public RPC endpoint.',
    '- **How often a fault happens.** Each one is placed where it does its',
    '  damage.',
    '- **Two faults of the local benchmark.** A facilitator that answers 200',
    '  with no transfer, and a connection cut with nobody killed, cannot be made',
    '  against a real facilitator.',
    '- **A careful client without Anchor.** The naive payer is one simple loop.',
    '- **Anything about real funds.** Nothing here was run on a network where',
    '  money is real.',
    '',
  ].join('\n');
}
