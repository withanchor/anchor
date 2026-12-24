/**
 * The record of the live purchases with kills: docs/evidence/delivery-kills.json
 * (PLAN-4 task 4.7.6). Its totals are held to its own list of purchases, and
 * what the docs say of the run is held to it.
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
interface Purchase {
  n: number;
  intent: string;
  kill: string;
  runs: Array<number | 'killed'>;
  payments: Array<{ payment: string; state: string; nonce: string }>;
  transfersOnChain: number;
  transaction: string;
  delivered: boolean;
  deliveredLate?: { sellerStateWhenKilled: string; secondsFromSettlementToConfirmed: number };
}

const raw = read('docs', 'evidence', 'delivery-kills.json');
const evidence = JSON.parse(raw) as {
  network: { name: string; id: string; realFunds: boolean };
  kills: { buyer: number; seller: number; controls: number };
  atTheChainsHead: { verdicts: Verdicts };
  atAFinalisedBlock: { verdicts: Verdicts; transfersToSeller: number; buyerBalanceFellBy: string; recipientBalanceRoseBy: string; seller: { confirmed: number; delivered: number; deliveredNotOnChain: number } };
  purchases: Purchase[];
};
const { purchases } = evidence;

test('the run on record was on a test network, and every purchase was paid once, by the chain', () => {
  const network = NETWORKS[evidence.network.name];
  assert.ok(network, `${evidence.network.name} is not a listed network`);
  assert.equal(evidence.network.id, network.id);
  assert.equal(network.realFunds, false);
  assert.equal(evidence.network.realFunds, false);

  const final = evidence.atAFinalisedBlock;
  assert.equal(purchases.length, 30);
  assert.equal(final.verdicts.purchases, 30);
  assert.equal(final.verdicts.paid, purchases.filter((each) => each.transfersOnChain >= 1).length);
  assert.equal(final.verdicts.paid, 30);
  assert.equal(final.verdicts.duplicates, 0);
  assert.ok(purchases.every((each) => each.transfersOnChain === 1), 'one transfer for each purchase');
  assert.equal(new Set(purchases.map((each) => each.transaction)).size, 30, 'thirty transactions, each its own');
  assert.equal(final.verdicts.extraTransfers, 0);
  assert.equal(final.transfersToSeller, 30);
  assert.equal(final.buyerBalanceFellBy, '300000');
  assert.equal(final.recipientBalanceRoseBy, '300000');
  for (const key of ['lost', 'phantom', 'unresolved', 'paidNotDelivered', 'deliveredNotPaid'] as const) assert.equal(final.verdicts[key], 0, key);
  // Each purchase's payments carry the nonce their reference gives, and exactly one of them completed.
  for (const each of purchases) {
    assert.ok(each.payments.every((payment) => payment.nonce === nonceFor(payment.payment)));
    assert.equal(each.payments.filter((payment) => payment.state === 'completed').length, 1, `purchase ${each.n}`);
    assert.ok(each.payments.every((payment) => payment.state === 'completed' || payment.state === 'failed'));
  }
});

test('the kills, the controls and the late deliveries are counted as they happened', () => {
  const killed = (who: string) => purchases.filter((each) => each.kill === who).length;
  assert.deepEqual(evidence.kills, { ...evidence.kills, buyer: killed('buyer'), seller: killed('seller'), controls: killed('none: a control') });
  assert.equal(evidence.kills.buyer + evidence.kills.seller + evidence.kills.controls, 30);
  assert.ok(evidence.kills.buyer >= 8 && evidence.kills.seller >= 8, 'processes were killed on both sides');
  // A killed buyer's first run is the one that was killed; a control ends with the content at once.
  for (const each of purchases) {
    if (each.kill === 'buyer') assert.equal(each.runs[0], 'killed', `purchase ${each.n}`);
    if (each.kill === 'none: a control') assert.deepEqual(each.runs, [0], `purchase ${each.n}`);
    assert.equal(each.runs.at(-1), 0, `purchase ${each.n} ended with the content`);
    assert.equal(each.delivered, true);
  }
  const late = purchases.filter((each) => each.deliveredLate !== undefined);
  assert.equal(evidence.atAFinalisedBlock.verdicts.delivered, 30);
  assert.equal(evidence.atTheChainsHead.verdicts.delivered, 30 - late.length, 'what was delivered before the finalised read');
  assert.equal(evidence.atTheChainsHead.verdicts.paidNotDelivered, late.length);
  assert.ok(late.length > 0);
  for (const each of late) {
    assert.equal(each.kill, 'seller', 'only a killed seller holds an answer back');
    assert.match(each.deliveredLate!.sellerStateWhenKilled, /^(settling|claimed)$/);
  }
  assert.equal(evidence.atAFinalisedBlock.seller.confirmed, 30);
  assert.equal(evidence.atAFinalisedBlock.seller.delivered, 30);
  assert.equal(evidence.atAFinalisedBlock.seller.deliveredNotOnChain, 0);
});

test('the record holds no secret of a purchase, and the docs say what the run showed, the wait included', () => {
  for (const name of ['deliverySecret', 'paymentIdentifier', 'idempotencyKey', 'fingerprint', 'passphrase']) {
    assert.ok(!raw.includes(`"${name}"`), `the record has a ${name}`);
  }
  assert.doesNotMatch(raw, /Users|\/home\//, "the record names no folder of the owner's machine");
  const waits = purchases.filter((each) => each.deliveredLate).map((each) => each.deliveredLate!.secondsFromSettlementToConfirmed);
  const [least, most] = [Math.floor(Math.min(...waits) / 60), Math.ceil(Math.max(...waits) / 60)];
  const redelivery = read('site', 'src', 'content', 'docs', 'sell-redelivery.md').replace(/\s+/g, ' ');
  assert.ok(redelivery.includes('docs/evidence/delivery-kills.json'));
  assert.ok(redelivery.includes(`${least} to ${most} minutes`), 'the page gives another wait than the record');
  assert.match(redelivery, /503 `sale_in_progress`/);
  const run = read('site', 'src', 'content', 'docs', 'what-has-run.md').replace(/\s+/g, ' ');
  assert.ok(run.includes(`${evidence.kills.buyer + evidence.kills.seller} processes were killed`));
  assert.ok(run.includes('thirty transfers on the chain and no duplicate'));
  assert.ok(run.includes(`${waits.length} of them only after`));
});
