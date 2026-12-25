/**
 * The record of the run in which the payment server paid over MPP on a live
 * network: docs/evidence/mpp-payment-server.json. Four cases on Tempo's test
 * network: a plain payment, an answer lost, the server killed with the
 * credential then delivered, and the server killed with the credential never
 * delivered. It is held to the network's own numbers and to itself, so that
 * the record cannot say more than was shown.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MPP_NETWORKS, selfPaidFeeCeiling } from '@withanchor/mpp';

const root = join(import.meta.dirname, '..', '..', '..');

interface Line {
  at: string;
  from: string | null;
  to: string;
  source: string;
  kind?: string;
  note?: string;
  transaction?: string;
  providerRef?: string;
  finalised?: boolean;
  settled?: string;
  delivery?: { bytes: number; sha256: string; complete: boolean };
}
interface Answer {
  asked: string;
  at: string;
  state: string;
  replayed?: boolean;
  ask_again: string;
  delivered: boolean;
  provider_reference?: string;
  sha256?: string;
}
interface Relayed {
  at: string;
  credential: boolean;
  did: string;
  status?: number;
}
interface Case {
  case: number;
  intent: string;
  payment: string;
  sale: string | null;
  transaction: string | null;
  answers: Answer[];
  relay: Relayed[];
  killed?: { at: string; ledgerStatesWhenKilled: string[]; relayToldTo: string };
  buyerLedger: Line[];
  salesLedger: Line[];
  journalLinesUnderTheRule: { before: number; after: number; afterAskingAgain?: number };
}
interface Transaction {
  hash: string;
  type: string;
  from: string;
  feeToken: string;
  feePayer: string;
  gasLimit: number;
  gasUsed: number;
  maxFeePerGas: string;
  feeUnits: string;
  validBefore: number;
  status: string;
  block: number;
  blockTime: string;
  transfers: { from: string; to: string; units: string }[];
}

const raw = readFileSync(join(root, 'docs', 'evidence', 'mpp-payment-server.json'), 'utf8');
const evidence = JSON.parse(raw) as {
  network: { name: string; id: string; realFunds: boolean; token: string; tokenAddress: string };
  amounts: { priceUnits: string; feeCeilingUnits: string; countedUnits: string; ruleMaxPerPaymentUnits: string; ruleMaxTotalUnits: string };
  setup: { tools: string[] };
  cases: Case[];
  chain: {
    paidTo: string;
    wallet: string;
    transactions: Transaction[];
    walletTransfers: { fromBlock: number; toBlock: number; transactions: string[] };
    balances: { wallet: { before: string; after: string }; paidTo: { before: string; after: string } };
    finalizedBlockWhenRead: number;
  };
  signatures: { journalLinesUnderTheRule: { before: number; after: number } };
  failed: { intentToSendRecordedAt: string; deadline: string; failedAt: string; validitySeconds: number };
};

const network = MPP_NETWORKS[evidence.network.name]!;
const [plain, lost, restarted, never] = evidence.cases as [Case, Case, Case, Case];
/** The states a payment or a sale went through, without the lines that stay in one state. */
const path = (ledger: Line[]) => ledger.filter((line) => line.from !== line.to).map((line) => line.to);

test('the run on record was on a test network, through the payment server, for the price and the fee ceiling the network gives', () => {
  assert.ok(network, `${evidence.network.name} is not a network paid on over MPP`);
  assert.equal(evidence.network.id, network.id);
  assert.equal(network.realFunds, false);
  assert.equal(evidence.network.realFunds, false);
  assert.equal(evidence.network.token, network.token.label);
  assert.equal(evidence.network.tokenAddress, network.token.address);
  assert.deepEqual(evidence.setup.tools, ['quote', 'pay', 'read'], 'the tools of the payment server');

  const { amounts } = evidence;
  const ceiling = selfPaidFeeCeiling(network);
  assert.equal(amounts.feeCeilingUnits, ceiling.toString());
  assert.equal(BigInt(amounts.countedUnits), BigInt(amounts.priceUnits) + ceiling);
  assert.equal(amounts.ruleMaxPerPaymentUnits, amounts.countedUnits, 'the rule allowed this payment and nothing larger');
  assert.equal(evidence.cases.length, 4);
  assert.deepEqual(evidence.cases.map((one) => one.case), [1, 2, 3, 4]);
  assert.equal(BigInt(amounts.ruleMaxTotalUnits), 4n * BigInt(amounts.countedUnits), 'the rule had room for the four signatures and no more');
  assert.equal(new Set(evidence.cases.map((one) => one.intent)).size, 4, 'four purchases, each with a name of its own');
  assert.equal(new Set(evidence.cases.map((one) => one.payment)).size, 4, 'four payments on the ledger');
});

test('four signatures, three transactions: each the price to the seller and a fee under the ceiling, and nothing else left the wallet', () => {
  const { chain, amounts, signatures } = evidence;
  assert.equal(signatures.journalLinesUnderTheRule.before, 0);
  assert.equal(signatures.journalLinesUnderTheRule.after, 4, 'one line of the journal for each payment, and none for an ask');
  let lines = 0;
  for (const one of evidence.cases) {
    assert.equal(one.journalLinesUnderTheRule.before, lines);
    assert.equal(one.journalLinesUnderTheRule.after, lines + 1, `case ${one.case}: one signature`);
    if (one.journalLinesUnderTheRule.afterAskingAgain !== undefined) assert.equal(one.journalLinesUnderTheRule.afterAskingAgain, lines + 1, `case ${one.case}: asking again signed nothing`);
    lines += 1;
  }

  assert.equal(chain.transactions.length, 3);
  assert.deepEqual(chain.transactions.map((tx) => tx.hash), [plain.transaction, lost.transaction, restarted.transaction]);
  assert.equal(never.transaction, null, 'the fourth payment has no transaction');
  assert.equal(new Set(chain.transactions.map((tx) => tx.hash)).size, 3, 'no transaction twice');
  let moved = 0n;
  for (const tx of chain.transactions) {
    assert.match(tx.hash, /^0x[0-9a-f]{64}$/);
    assert.equal(tx.status, '0x1');
    assert.equal(tx.type, '0x76');
    assert.equal(tx.from.toLowerCase(), chain.wallet.toLowerCase());
    assert.equal(tx.feeToken, network.token.address);
    assert.equal(tx.feePayer.toLowerCase(), tx.from.toLowerCase(), 'the wallet paid its own fee');
    assert.equal(BigInt(tx.gasLimit), network.gas.limit);
    assert.equal(BigInt(tx.maxFeePerGas), network.gas.maxFeePerGasSelfPaid);
    assert.ok(BigInt(tx.feeUnits) <= BigInt(amounts.feeCeilingUnits), 'the fee is under what was counted for it');
    assert.ok(tx.block <= chain.finalizedBlockWhenRead, 'read at or below the finalised block');
    assert.deepEqual(tx.transfers.filter((t) => t.to.toLowerCase() === chain.paidTo.toLowerCase()).map((t) => t.units), [amounts.priceUnits], 'one transfer to the seller, of the price');
    const sum = tx.transfers.reduce((total, t) => total + BigInt(t.units), 0n);
    assert.equal(sum, BigInt(amounts.priceUnits) + BigInt(tx.feeUnits), 'the price and the fee, and nothing else');
    moved += sum;
  }
  // Every transfer of the token the wallet made in the run's blocks is in one of the three.
  assert.deepEqual(chain.walletTransfers.transactions, chain.transactions.map((tx) => tx.hash), 'no fourth transaction, and none unexplained');
  assert.ok(chain.walletTransfers.fromBlock < chain.transactions[0]!.block && chain.walletTransfers.toBlock > chain.transactions[2]!.block);
  assert.equal(BigInt(chain.balances.wallet.before) - BigInt(chain.balances.wallet.after), moved, 'the wallet holds less by exactly what the three moved');
  assert.equal(BigInt(chain.balances.paidTo.after) - BigInt(chain.balances.paidTo.before), 3n * BigInt(amounts.priceUnits));
});

test('each transaction carries the deadline its payment\'s ledger gives, and each sale was confirmed at a finalised block for the price', () => {
  const { chain, amounts, failed } = evidence;
  for (const [index, one] of [plain, lost, restarted].entries()) {
    const tx = chain.transactions[index]!;
    // The deadline is the second the intent to send was recorded in, and the validity after it: nothing else was saved.
    const intent = Math.floor(Date.parse(one.buyerLedger.find((line) => line.to === 'submitting')!.at) / 1000);
    assert.equal(tx.validBefore, intent + failed.validitySeconds, `case ${one.case}: the deadline on the chain is the ledger's`);
    assert.ok(Date.parse(tx.blockTime) / 1000 < tx.validBefore, 'included before its deadline');

    const confirmed = one.salesLedger.filter((line) => line.to === 'confirmed');
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0]!.finalised, true);
    assert.equal(confirmed[0]!.settled, amounts.priceUnits, 'the seller counts what the chain showed, which is the price');
    assert.deepEqual([...new Set(one.salesLedger.map((line) => line.transaction).filter(Boolean))], [tx.hash]);
    assert.equal(one.salesLedger.filter((line) => line.kind === 'delivered').length, 1, 'the seller sent its answer once');
    assert.ok(one.sale);
  }
  assert.equal(new Set([plain.sale, lost.sale, restarted.sale]).size, 3, 'three sales');
});

test('case 1, a plain payment: paid by the server, delivered once, confirmed by the chain, and the same intent asked again paid nothing', () => {
  assert.deepEqual(path(plain.buyerLedger), ['created', 'authorized', 'submitting', 'submitted', 'completed']);
  // I5: a payment is completed on the chain's word only.
  assert.equal(plain.buyerLedger.find((line) => line.to === 'completed' && line.from !== 'completed')!.source, 'verified');
  assert.deepEqual([...new Set(plain.buyerLedger.map((line) => line.providerRef).filter(Boolean))], [plain.transaction]);
  assert.deepEqual(path(plain.salesLedger), ['received', 'verified', 'settling', 'claimed', 'confirmed']);
  const delivered = plain.salesLedger.filter((line) => line.kind === 'delivered');
  assert.equal(delivered.length, 1, 'delivered once');
  const arrived = plain.buyerLedger.find((line) => line.kind === 'delivery')!.delivery!;
  assert.equal(arrived.complete, true);
  assert.equal(delivered[0]!.delivery!.sha256, arrived.sha256, 'the buyer has what the seller delivered');

  const [first, again] = plain.answers as [Answer, Answer];
  assert.equal(plain.answers.length, 2);
  assert.equal(first.asked, 'pay');
  assert.equal(first.delivered, true);
  assert.equal(first.sha256, arrived.sha256);
  assert.equal(first.provider_reference, plain.transaction);
  assert.deepEqual([again.state, again.replayed, again.ask_again, again.provider_reference], ['completed', true, 'done', plain.transaction]);
  // The second ask sent the seller an unpaid request for the price and no credential.
  assert.equal(plain.relay.filter((line) => line.credential).length, 1, 'one request with a credential');
});

test('case 2, the answer lost: unknown, nothing sent when asked again, completed on the chain\'s word, and the content not here', () => {
  const [first, atOnce, after] = lost.answers as [Answer, Answer, Answer];
  assert.equal(lost.answers.length, 3);
  assert.deepEqual([first.state, first.ask_again, first.delivered], ['unknown', 'check-status', false]);
  assert.deepEqual([atOnce.state, atOnce.replayed, atOnce.ask_again], ['unknown', true, 'check-status'], 'asked again while unknown: the payment already recorded');
  assert.deepEqual([after.state, after.replayed, after.ask_again, after.delivered], ['completed', true, 'done', false], 'paid, and the answer is not here');
  assert.equal(after.provider_reference, lost.transaction);

  assert.deepEqual(path(lost.buyerLedger), ['created', 'authorized', 'submitting', 'unknown', 'completed']);
  const completed = lost.buyerLedger.find((line) => line.to === 'completed' && line.from === 'unknown')!;
  assert.equal(completed.source, 'verified', 'the chain said so, not the seller');
  assert.equal(completed.providerRef, lost.transaction);
  assert.equal(lost.buyerLedger.some((line) => line.kind === 'delivery'), false, 'no answer reached the buyer');

  // What the relay did: passed the credential on once, and threw the seller's answer away.
  const withCredential = lost.relay.filter((line) => line.credential);
  assert.equal(withCredential.length, 2);
  assert.match(withCredential[0]!.did, /^passed on/);
  assert.match(withCredential[1]!.did, /thrown away; the buyer's connection was destroyed with nothing written to it$/);
  assert.equal(withCredential[1]!.status, 200);
  // The seller sold and delivered, to a connection that led nowhere.
  assert.deepEqual(path(lost.salesLedger), ['received', 'verified', 'settling', 'claimed', 'confirmed']);
  assert.equal(lost.salesLedger.filter((line) => line.kind === 'delivered').length, 1);
});

test('case 3, the server killed at submitting and the credential delivered: a new server finds the transfer, and pays nothing', () => {
  const { killed } = restarted;
  assert.ok(killed);
  assert.equal(killed.ledgerStatesWhenKilled.at(-1), 'submitting', 'killed after the intent to send was on disk, before any answer');
  assert.equal(killed.relayToldTo, 'forward');
  const held = restarted.relay.find((line) => line.did === 'held')!;
  const released = restarted.relay.find((line) => /^released/.test(line.did))!;
  assert.ok(held.at <= killed.at && killed.at < released.at, 'held, then the server killed, then passed on');

  assert.deepEqual(path(restarted.buyerLedger), ['created', 'authorized', 'submitting', 'unknown', 'completed']);
  const lines = restarted.buyerLedger;
  assert.ok(lines.find((line) => line.to === 'unknown')!.at > killed.at, 'unknown was written by the new server');
  assert.match(lines.find((line) => line.to === 'unknown')!.note!, /interrupted/);
  const completed = lines.find((line) => line.to === 'completed' && line.from === 'unknown')!;
  assert.equal(completed.source, 'verified');
  assert.equal(completed.providerRef, restarted.transaction);

  assert.equal(restarted.answers.length, 1, 'the killed server answered nothing');
  const [after] = restarted.answers as [Answer];
  assert.deepEqual([after.state, after.replayed, after.ask_again, after.provider_reference], ['completed', true, 'done', restarted.transaction]);
  assert.deepEqual(path(restarted.salesLedger), ['received', 'verified', 'settling', 'claimed', 'confirmed']);
});

test('case 4, the server killed and the credential never delivered: failed only after the deadline, on the chain\'s word, and nothing moved', () => {
  const { killed } = never;
  assert.ok(killed);
  assert.equal(killed.ledgerStatesWhenKilled.at(-1), 'submitting');
  assert.equal(killed.relayToldTo, 'drop');
  assert.ok(never.relay.some((line) => /^dropped: never passed on/.test(line.did)));
  assert.deepEqual(never.relay.filter((line) => line.credential).map((line) => line.did.split(':')[0]), ['held', 'dropped'], 'the seller never saw the credential');
  assert.deepEqual(never.salesLedger, [], 'no sale');
  assert.equal(never.sale, null);

  assert.deepEqual(path(never.buyerLedger), ['created', 'authorized', 'submitting', 'unknown', 'failed']);
  const failed = never.buyerLedger.find((line) => line.to === 'failed')!;
  assert.equal(failed.source, 'verified', 'failed is the chain\'s word, never a guess');
  assert.equal(never.buyerLedger.some((line) => line.providerRef !== undefined), false);
  assert.deepEqual(never.answers, [], 'pay was not called again: after failed it would be the retry');

  const { failed: verdict } = evidence;
  assert.equal(verdict.failedAt, failed.at);
  // The deadline is counted from the second the intent to send was recorded in, the line that says submitting.
  assert.equal(verdict.intentToSendRecordedAt, never.buyerLedger.find((line) => line.to === 'submitting')!.at);
  assert.equal(Date.parse(verdict.deadline), Math.floor(Date.parse(verdict.intentToSendRecordedAt) / 1000) * 1000 + verdict.validitySeconds * 1000);
  assert.ok(Date.parse(verdict.failedAt) > Date.parse(verdict.deadline), 'not before the transaction could no longer be included');
  // Until then it stayed unknown: it was never called failed, or paid again, while it could still be included.
  assert.ok(never.buyerLedger.find((line) => line.to === 'unknown')!.at < verdict.deadline);
});

test('the record holds no secret of the purchases and names no folder of the machine it ran on', () => {
  for (const name of ['deliverySecret', 'paymentIdentifier', 'idempotencyKey', 'fingerprint', 'passphrase', 'key', 'secret', 'memo', 'authorization', 'credential_value']) {
    assert.ok(!raw.includes(`"${name}"`), `the record has a ${name}`);
  }
  assert.doesNotMatch(raw, /C:\\\\Users|C:\/Users|\/home\//);
  assert.doesNotMatch(raw, /Payment [A-Za-z0-9_-]{40}/, 'no credential');
});
