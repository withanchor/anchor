/**
 * The record of the first sale over MPP on a live network, from Anchor's
 * buyer to Anchor's seller: docs/evidence/mpp-sale.json. It is held to the
 * network's own numbers, so that the record cannot say more than was shown.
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
  transaction?: string;
  providerRef?: string;
  finalised?: boolean;
  settled?: string;
  delivery?: { bytes: number; sha256: string; complete: boolean };
}

interface Ask {
  command: string;
  exitCode: number;
  standardOutput: string;
  standardError: string[];
}

const raw = readFileSync(join(root, 'docs', 'evidence', 'mpp-sale.json'), 'utf8');
const evidence = JSON.parse(raw) as {
  network: { name: string; id: string; realFunds: boolean; token: string; tokenAddress: string };
  amounts: { priceUnits: string; feeCeilingUnits: string; countedUnits: string; ruleMaxPerPaymentUnits: string; ruleMaxTotalUnits: string };
  run: Ask & { buyerLedger: Line[]; salesLedger: Line[] };
  chain: {
    transactionHash: string;
    type: string;
    from: string;
    feeToken: string;
    feePayer: string;
    gasLimit: number;
    gasUsed: number;
    maxFeePerGas: string;
    feeUnits: string;
    status: string;
    block: number;
    finalizedBlockWhenRead: number;
    transfers: { from: string; to: string; units: string }[];
    paidTo: string;
    balances: { wallet: { before: string; after: string }; paidTo: { before: string; after: string } };
  };
  oneSignature: { journalLinesBefore: number; journalLinesAfterTheSale: number; journalLinesAfterTheSecondAsk: number };
  oneSend: { transactionsOfTheWalletThatMovedTheToken: string[] };
  secondAsk: Ask & { buyerLedgerLines: { before: number; after: number }; salesLedgerLines: { before: number; after: number } };
};

const network = MPP_NETWORKS[evidence.network.name]!;

test('the sale on record was on a test network, for the price and the fee ceiling the network gives', () => {
  assert.ok(network, `${evidence.network.name} is not a network paid on over MPP`);
  assert.equal(evidence.network.id, network.id);
  assert.equal(network.realFunds, false);
  assert.equal(evidence.network.realFunds, false);
  assert.equal(evidence.network.token, network.token.label);
  assert.equal(evidence.network.tokenAddress, network.token.address);

  const { amounts } = evidence;
  const ceiling = selfPaidFeeCeiling(network);
  assert.equal(amounts.feeCeilingUnits, ceiling.toString());
  // What the rule and the signer are asked about: the price and the most the fee can be.
  assert.equal(BigInt(amounts.countedUnits), BigInt(amounts.priceUnits) + ceiling);
  assert.equal(amounts.ruleMaxPerPaymentUnits, amounts.countedUnits, 'the rule allowed this payment and nothing larger');
  assert.ok(BigInt(amounts.ruleMaxTotalUnits) >= BigInt(amounts.countedUnits));

  const { run } = evidence;
  assert.match(run.command, /^withanchor fetch /);
  assert.equal(run.exitCode, 0);
  assert.ok(run.standardOutput.length > 0, 'the content was printed');
  assert.match(run.standardError[0]!, /^fetch: paid /);
});

test('the chain shows one transaction of the wallet: the price to the seller, and a fee under the ceiling paid by the wallet', () => {
  const { chain, amounts } = evidence;
  assert.match(chain.transactionHash, /^0x[0-9a-f]{64}$/);
  assert.equal(chain.status, '0x1');
  assert.equal(chain.type, '0x76');
  assert.equal(chain.feeToken, network.token.address);
  assert.equal(chain.feePayer.toLowerCase(), chain.from.toLowerCase(), 'the wallet paid its own fee');
  assert.equal(BigInt(chain.gasLimit), network.gas.limit);
  assert.equal(BigInt(chain.maxFeePerGas), network.gas.maxFeePerGasSelfPaid);
  assert.ok(chain.gasUsed <= chain.gasLimit);
  assert.ok(BigInt(chain.feeUnits) <= BigInt(amounts.feeCeilingUnits), 'the fee is under what was counted for it');
  assert.ok(chain.block <= chain.finalizedBlockWhenRead, 'read at or below the finalised block');

  const toSeller = chain.transfers.filter((t) => t.to.toLowerCase() === chain.paidTo.toLowerCase());
  assert.deepEqual(toSeller.map((t) => t.units), [amounts.priceUnits], 'one transfer to the seller, of the price');
  assert.ok(chain.transfers.every((t) => t.from.toLowerCase() === chain.from.toLowerCase()));
  const moved = chain.transfers.reduce((sum, t) => sum + BigInt(t.units), 0n);
  assert.equal(moved, BigInt(amounts.priceUnits) + BigInt(chain.feeUnits), 'the price and the fee, and nothing else');

  const { wallet, paidTo } = chain.balances;
  assert.equal(BigInt(wallet.before) - BigInt(wallet.after), moved);
  assert.equal(BigInt(paidTo.after) - BigInt(paidTo.before), BigInt(amounts.priceUnits));

  assert.deepEqual(evidence.oneSend.transactionsOfTheWalletThatMovedTheToken, [chain.transactionHash], 'one send');
  const { oneSignature } = evidence;
  assert.equal(oneSignature.journalLinesAfterTheSale, oneSignature.journalLinesBefore + 1, 'one signature');
});

test('both ledgers tell it the same way: paid once, delivered once, confirmed by the chain', () => {
  const { buyerLedger, salesLedger } = evidence.run;
  const { chain, amounts } = evidence;
  assert.deepEqual(buyerLedger.filter((line) => line.from !== line.to).map((line) => line.to), ['created', 'authorized', 'submitting', 'submitted', 'completed']);
  // I5: a payment is completed on the chain's word only.
  assert.equal(buyerLedger.find((line) => line.to === 'completed' && line.from !== 'completed')!.source, 'verified');
  assert.deepEqual([...new Set(buyerLedger.map((line) => line.providerRef).filter(Boolean))], [chain.transactionHash]);

  assert.deepEqual(salesLedger.filter((line) => line.from !== line.to).map((line) => line.to), ['received', 'verified', 'settling', 'claimed', 'confirmed']);
  assert.deepEqual([...new Set(salesLedger.map((line) => line.transaction).filter(Boolean))], [chain.transactionHash]);
  const confirmed = salesLedger.find((line) => line.to === 'confirmed')!;
  assert.equal(confirmed.finalised, true);
  assert.equal(confirmed.settled, amounts.priceUnits, 'the seller counts what the chain showed, which is the price');

  const delivered = salesLedger.filter((line) => line.kind === 'delivered');
  assert.equal(delivered.length, 1, 'delivered once');
  const arrived = buyerLedger.find((line) => line.kind === 'delivery')!.delivery!;
  assert.equal(arrived.complete, true);
  assert.equal(delivered[0]!.delivery!.sha256, arrived.sha256, 'the buyer has what the seller delivered');
});

test('asking again for the same purchase paid nothing', () => {
  const { secondAsk, run, oneSignature } = evidence;
  assert.equal(secondAsk.command, run.command, 'the same command, with the same intent');
  assert.equal(secondAsk.exitCode, 0);
  assert.equal(secondAsk.standardOutput, run.standardOutput, 'the same content');
  assert.match(secondAsk.standardError[0]!, /^fetch: already paid for this purchase: .* Nothing was paid now$/);
  assert.equal(oneSignature.journalLinesAfterTheSecondAsk, oneSignature.journalLinesAfterTheSale, 'no new signature');
  assert.equal(secondAsk.buyerLedgerLines.after, secondAsk.buyerLedgerLines.before, 'no new payment');
  assert.equal(secondAsk.salesLedgerLines.after, secondAsk.salesLedgerLines.before, 'no new sale');
});

test('the record holds no secret of the purchase and names no folder of the machine it ran on', () => {
  for (const name of ['deliverySecret', 'paymentIdentifier', 'idempotencyKey', 'fingerprint', 'passphrase', 'key', 'secret', 'memo']) {
    assert.ok(!raw.includes(`"${name}"`), `the record has a ${name}`);
  }
  assert.doesNotMatch(raw, /C:\\\\Users|C:\/Users|\/home\//);
});
