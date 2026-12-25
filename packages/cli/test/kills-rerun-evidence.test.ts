/**
 * The record of the second run of live purchases with kills:
 * docs/evidence/delivery-kills-rerun.json (PLAN-4 task 4.7.6). It was made
 * after the seller learned to read a sale's transfer for itself when the
 * buyer asks again (task 4.7.2), to show that on a live network. Its totals
 * are held to its own list of purchases, what it says of each seller kill
 * is held to the times it gives, and what the docs say of the run is held
 * to it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NETWORKS, nonceFor } from '@withanchor/x402';

const root = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(root, ...path), 'utf8');

interface Verdicts {
  purchases: number;
  paid: number;
  duplicates: number;
  lost: number;
  phantom: number;
  unresolved: number;
  delivered: number;
  paidNotDelivered: number;
  deliveredNotPaid: number;
  extraTransfers: number;
}
interface AfterTheKill {
  sellerStateWhenKilled: 'settling' | 'claimed';
  settlementAskedOrDoneAt: string;
  killedAt: string;
  sellerReadTheTransferItselfAt?: string;
  confirmedAtAFinalisedBlockAt?: string;
  answerSentAt: string;
  secondsFromKillToAnswer: number;
  answeredBeforeTheFinalisedRead: boolean;
}
interface Purchase {
  n: number;
  intent: string;
  kill: string;
  runs: Array<number | 'killed'>;
  payments: Array<{ payment: string; state: string; nonce: string }>;
  transfersOnChain: number;
  transaction: string;
  delivered: boolean;
  afterTheKill?: AfterTheKill;
}
interface Left {
  sellerKills: number;
  nothingOpen: number;
  claimedAndNotSeen: number;
  ofThoseAnsweredAfterTheSellersOwnReadBeforeTheFinalisedRead: number;
  secondsFromKillToAnswer: number[];
  settling: number;
  settlingSecondsFromKillToAnswer: number[];
}
interface Counted {
  verdicts: Verdicts;
  transfersToSeller: number;
  buyerBalanceFellBy: string;
  recipientBalanceRoseBy: string;
  seller: { confirmed: number; delivered: number; deliveredNotOnChain: number };
}

const raw = read('docs', 'evidence', 'delivery-kills-rerun.json');
const evidence = JSON.parse(raw) as {
  network: { name: string; id: string; realFunds: boolean };
  code: string;
  setup: { seed: number; seedNote: string; latestMomentMs: number };
  kills: { buyer: number; seller: number; controls: number };
  atTheChainsHead: Counted;
  atAFinalisedBlock: Counted;
  whatTheSellerKillsLeft: Left;
  whatTheCommandSaid: Array<{ said: string; runs: number }>;
  trial: { kills: { buyer: number; seller: number; controls: number }; atTheChainsHead: Counted; whatTheSellerKillsLeft: Left; purchases: Purchase[] };
  purchases: Purchase[];
};
const { purchases } = evidence;
const ms = (at: string) => Date.parse(at);

/** One transfer for each purchase, by the chain, and a ledger that agrees. */
function paidOnce(list: Purchase[], counted: Counted, units: string) {
  assert.equal(counted.verdicts.purchases, list.length);
  assert.equal(counted.verdicts.paid, list.length);
  assert.equal(counted.verdicts.duplicates, 0);
  assert.ok(list.every((each) => each.transfersOnChain === 1), 'one transfer for each purchase');
  assert.equal(new Set(list.map((each) => each.transaction)).size, list.length, 'each purchase has a transaction of its own');
  assert.equal(counted.verdicts.extraTransfers, 0);
  assert.equal(counted.transfersToSeller, list.length);
  assert.equal(counted.buyerBalanceFellBy, units);
  assert.equal(counted.recipientBalanceRoseBy, units);
  for (const key of ['lost', 'phantom', 'unresolved', 'deliveredNotPaid'] as const) assert.equal(counted.verdicts[key], 0, key);
  assert.equal(counted.seller.deliveredNotOnChain, 0);
  // Each purchase's payments carry the nonce their reference gives, and exactly one of them completed.
  for (const each of list) {
    assert.ok(each.payments.every((payment) => payment.nonce === nonceFor(payment.payment)));
    assert.equal(each.payments.filter((payment) => payment.state === 'completed').length, 1, `purchase ${each.n}`);
    assert.ok(each.payments.every((payment) => payment.state === 'completed' || payment.state === 'failed'));
  }
}

/** What the record says the seller kills left, held to the purchases and to the times they give. */
function killsLeft(list: Purchase[], left: Left) {
  const killed = list.filter((each) => each.kill === 'seller');
  const open = killed.filter((each) => each.afterTheKill !== undefined);
  const claimed = open.filter((each) => each.afterTheKill!.sellerStateWhenKilled === 'claimed');
  const settling = open.filter((each) => each.afterTheKill!.sellerStateWhenKilled === 'settling');
  assert.equal(left.sellerKills, killed.length);
  assert.equal(left.nothingOpen, killed.length - open.length);
  assert.equal(left.claimedAndNotSeen, claimed.length);
  assert.equal(left.settling, settling.length);
  assert.ok(list.every((each) => each.kill === 'seller' || each.afterTheKill === undefined), 'only a killed seller leaves a sale open');
  const sorted = (of: Purchase[]) => of.map((each) => each.afterTheKill!.secondsFromKillToAnswer).sort((a, b) => a - b);
  assert.deepEqual(left.secondsFromKillToAnswer, sorted(claimed));
  assert.deepEqual(left.settlingSecondsFromKillToAnswer, sorted(settling));
  for (const each of open) {
    const after = each.afterTheKill!;
    assert.ok(ms(after.settlementAskedOrDoneAt) <= ms(after.killedAt), `purchase ${each.n}: the sale stood there before the kill`);
    assert.equal(after.secondsFromKillToAnswer, Math.round((ms(after.answerSentAt) - ms(after.killedAt)) / 1000), `purchase ${each.n}`);
  }
  // Claimed and not seen: the seller read the transfer itself after it was started again, and sent the kept answer
  // then, before any read at a finalised block.
  for (const each of claimed) {
    const after = each.afterTheKill!;
    assert.ok(after.sellerReadTheTransferItselfAt !== undefined, `purchase ${each.n}: no read of its own`);
    assert.ok(ms(after.sellerReadTheTransferItselfAt!) > ms(after.killedAt));
    assert.ok(ms(after.answerSentAt) >= ms(after.sellerReadTheTransferItselfAt!), 'the read comes before the answer');
    assert.equal(after.answeredBeforeTheFinalisedRead, true);
    if (after.confirmedAtAFinalisedBlockAt !== undefined) assert.ok(ms(after.confirmedAtAFinalisedBlockAt) > ms(after.answerSentAt));
  }
  // Settling: the seller knew no transaction, and only the finalised read let the answer go.
  for (const each of settling) {
    const after = each.afterTheKill!;
    assert.equal(after.sellerReadTheTransferItselfAt, undefined, `purchase ${each.n}`);
    assert.equal(after.answeredBeforeTheFinalisedRead, false);
    assert.ok(ms(after.confirmedAtAFinalisedBlockAt!) <= ms(after.answerSentAt), 'the finalised read comes before the answer');
  }
  assert.equal(left.ofThoseAnsweredAfterTheSellersOwnReadBeforeTheFinalisedRead, claimed.length);
  return { claimed, settling };
}

test('the second run on record was on a test network, on the merged code, and every purchase was paid once, by the chain', () => {
  const network = NETWORKS[evidence.network.name];
  assert.ok(network, `${evidence.network.name} is not a listed network`);
  assert.equal(evidence.network.id, network.id);
  assert.equal(network.realFunds, false);
  assert.equal(evidence.network.realFunds, false);
  assert.match(evidence.code, /plan4\/delivered-for-certain at 5157102/);

  assert.equal(purchases.length, 17);
  paidOnce(purchases, evidence.atAFinalisedBlock, '170000');
  paidOnce(purchases, evidence.atTheChainsHead, '170000');
  assert.equal(evidence.atAFinalisedBlock.verdicts.delivered, 17);
  assert.equal(evidence.atAFinalisedBlock.verdicts.paidNotDelivered, 0);
  assert.equal(evidence.atAFinalisedBlock.seller.confirmed, 17);
  assert.equal(evidence.atAFinalisedBlock.seller.delivered, 17);
  for (const each of purchases) {
    assert.equal(each.runs.at(-1), 0, `purchase ${each.n} ended with the content`);
    assert.equal(each.delivered, true);
  }
});

test('every purchase had a real kill, and the kills are counted as they happened', () => {
  const killed = (who: string) => purchases.filter((each) => each.kill === who).length;
  assert.deepEqual(evidence.kills, { ...evidence.kills, buyer: killed('buyer'), seller: killed('seller'), controls: killed('none: a control') });
  assert.equal(evidence.kills.buyer + evidence.kills.seller + evidence.kills.controls, 17);
  assert.equal(evidence.kills.controls, 0, 'the latest moment was short enough that none had ended first');
  assert.ok(evidence.setup.latestMomentMs <= 2500);
  assert.ok(evidence.setup.seedNote.length > 0, 'the seed was chosen, and the record says how');
  for (const each of purchases) if (each.kill === 'buyer') assert.equal(each.runs[0], 'killed', `purchase ${each.n}`);
});

test('a seller killed after `claimed` sent its answer on its own read, within a minute, and one killed at `settling` waited', () => {
  const { claimed, settling } = killsLeft(purchases, evidence.whatTheSellerKillsLeft);
  assert.ok(claimed.length >= 1, 'no kill landed where the fix shows: the run would prove nothing of it');
  for (const each of claimed) assert.ok(each.afterTheKill!.secondsFromKillToAnswer < 60, `purchase ${each.n}`);
  for (const each of settling) assert.ok(each.afterTheKill!.secondsFromKillToAnswer > 600, `purchase ${each.n} did not wait for a finalised block`);
  // At the chain's head, the only paid purchases without their content are the ones left settling.
  assert.equal(evidence.atTheChainsHead.verdicts.paidNotDelivered, settling.length);
  assert.equal(evidence.atTheChainsHead.verdicts.delivered, 17 - settling.length);
  // For those, the command said the seller was still confirming: three runs each before the harness left them.
  const told = evidence.whatTheCommandSaid.filter((each) => each.said.includes('The seller says it is still confirming the payment'));
  assert.equal(told.reduce((sum, each) => sum + each.runs, 0), settling.length * 3);
  assert.ok(told.every((each) => each.said.startsWith('fetch: paid, and the content is not here yet.')));
});

test('the trial of two before the run is on record too, and showed the same', () => {
  const { trial } = evidence;
  assert.equal(trial.purchases.length, 2);
  paidOnce(trial.purchases, trial.atTheChainsHead, '20000');
  assert.equal(trial.atTheChainsHead.verdicts.delivered, 2);
  assert.deepEqual(trial.kills, { buyer: 1, seller: 1, controls: 0 });
  const { claimed } = killsLeft(trial.purchases, trial.whatTheSellerKillsLeft);
  assert.equal(claimed.length, 1);
  // No transaction and no payment is in both lists.
  const all = [...purchases, ...trial.purchases];
  assert.equal(new Set(all.map((each) => each.transaction)).size, 19);
  assert.equal(new Set(all.flatMap((each) => each.payments.map((payment) => payment.payment))).size, all.reduce((sum, each) => sum + each.payments.length, 0));
});

test('the record holds no secret of a purchase, and the docs say what the run showed', () => {
  for (const name of ['deliverySecret', 'paymentIdentifier', 'idempotencyKey', 'fingerprint', 'passphrase']) {
    assert.ok(!raw.includes(`"${name}"`), `the record has a ${name}`);
  }
  assert.doesNotMatch(raw, /Users|\/home\//, "the record names no folder of the owner's machine");
  const left = evidence.whatTheSellerKillsLeft;
  const [least, most] = [Math.min(...left.secondsFromKillToAnswer), Math.max(...left.secondsFromKillToAnswer)];
  const seconds = least === most ? `${least} seconds` : `${least} to ${most} seconds`;
  const redelivery = read('site', 'src', 'content', 'docs', 'sell-redelivery.md').replace(/\s+/g, ' ');
  assert.ok(redelivery.includes('docs/evidence/delivery-kills-rerun.json'));
  assert.ok(redelivery.includes(seconds), 'the page gives another wait than the record');
  const run = read('site', 'src', 'content', 'docs', 'what-has-run.md').replace(/\s+/g, ' ');
  assert.ok(run.includes('docs/evidence/delivery-kills-rerun.json'));
  assert.ok(run.includes('seventeen transfers on the chain and no duplicate'));
  assert.ok(run.includes(`${left.claimedAndNotSeen} sellers killed after`), 'the page counts other kills than the record');
  assert.ok(run.includes(seconds));
  assert.ok(run.includes(`${left.settling} killed while`));
});
