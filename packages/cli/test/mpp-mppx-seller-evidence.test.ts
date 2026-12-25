/**
 * The record of Anchor's buyer paying a seller made with the reference SDK,
 * `mppx`, on a live network: docs/evidence/mpp-mppx-seller.json. That seller
 * paid the network fee, so this is the other of the two forms a payment
 * takes. The record is held to the network's own numbers.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MPP_NETWORKS } from '@withanchor/mpp';

const root = join(import.meta.dirname, '..', '..', '..');

interface Line {
  at: string;
  from: string | null;
  to: string;
  source: string;
  kind?: string;
  providerRef?: string;
  delivery?: { bytes: number; sha256: string; complete: boolean };
}

interface Ask {
  command: string;
  exitCode: number;
  standardOutput: string;
  standardError: string[];
}

const raw = readFileSync(join(root, 'docs', 'evidence', 'mpp-mppx-seller.json'), 'utf8');
const evidence = JSON.parse(raw) as {
  network: { name: string; id: string; realFunds: boolean; token: string; tokenAddress: string };
  setup: { sdk: { name: string; version: string } };
  amounts: { priceUnits: string; countedUnits: string; ruleLeftBeforeUnits: string };
  run: Ask & { buyerLedger: Line[]; sellerLog: string[] };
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
    balances: Record<'wallet' | 'paidTo' | 'feePayer', { before: string; after: string }>;
  };
  oneSignature: { journalLinesBefore: number; journalLinesAfterThePayment: number; journalLinesAfterTheSecondAsk: number };
  oneSend: { transactionsOfTheWalletInThisRun: string[] };
  secondAsk: Ask & { buyerLedgerLines: { before: number; after: number }; paidAnswersTheSellerServed: number };
};

const network = MPP_NETWORKS[evidence.network.name]!;

test('the payment on record was on a test network, to a seller made with the SDK version the tests pin', () => {
  assert.ok(network, `${evidence.network.name} is not a network paid on over MPP`);
  assert.equal(evidence.network.id, network.id);
  assert.equal(network.realFunds, false);
  assert.equal(evidence.network.realFunds, false);
  assert.equal(evidence.network.tokenAddress, network.token.address);

  const pinned = (JSON.parse(readFileSync(join(root, 'packages', 'seller', 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }).devDependencies.mppx;
  assert.equal(evidence.setup.sdk.name, 'mppx');
  assert.equal(evidence.setup.sdk.version, pinned, 'the seller ran the version the offline tests run');

  const { amounts, run } = evidence;
  // The seller pays the fee, so the rule and the signer are asked about the price and nothing more.
  assert.equal(amounts.countedUnits, amounts.priceUnits);
  assert.ok(BigInt(amounts.ruleLeftBeforeUnits) >= BigInt(amounts.countedUnits), 'the rule had room for it');
  assert.match(run.command, /^withanchor fetch /);
  assert.equal(run.exitCode, 0);
  assert.ok(run.standardOutput.length > 0, 'the content was printed');
  assert.match(run.standardError[0]!, /^fetch: paid /);
});

test('the chain shows the wallet paid the price and no fee: the seller paid it', () => {
  const { chain, amounts } = evidence;
  assert.match(chain.transactionHash, /^0x[0-9a-f]{64}$/);
  assert.equal(chain.status, '0x1');
  assert.equal(chain.type, '0x76');
  assert.notEqual(chain.feePayer.toLowerCase(), chain.from.toLowerCase(), 'the fee payer is not the wallet');
  assert.equal(BigInt(chain.gasLimit), network.gas.limit);
  assert.equal(BigInt(chain.maxFeePerGas), network.gas.maxFeePerGasSponsored);
  assert.ok(chain.gasUsed <= chain.gasLimit);
  assert.ok(chain.block <= chain.finalizedBlockWhenRead, 'read at or below the finalised block');

  const fromWallet = chain.transfers.filter((t) => t.from.toLowerCase() === chain.from.toLowerCase());
  assert.deepEqual(fromWallet.map((t) => [t.to.toLowerCase(), t.units]), [[chain.paidTo.toLowerCase(), amounts.priceUnits]], 'one transfer from the wallet: the price, to the address the rule names');
  const fromFeePayer = chain.transfers.filter((t) => t.from.toLowerCase() === chain.feePayer.toLowerCase());
  assert.deepEqual(fromFeePayer.map((t) => t.units), [chain.feeUnits], 'the fee came from the fee payer');
  assert.equal(chain.transfers.length, 2);

  const { wallet, paidTo, feePayer } = chain.balances;
  assert.equal(BigInt(wallet.before) - BigInt(wallet.after), BigInt(amounts.priceUnits), 'the wallet is the price poorer and not a unit more');
  assert.equal(BigInt(paidTo.after) - BigInt(paidTo.before), BigInt(amounts.priceUnits));
  assert.equal(BigInt(feePayer.before) - BigInt(feePayer.after), BigInt(chain.feeUnits));

  assert.deepEqual(evidence.oneSend.transactionsOfTheWalletInThisRun, [chain.transactionHash], 'one send');
  const { oneSignature } = evidence;
  assert.equal(oneSignature.journalLinesAfterThePayment, oneSignature.journalLinesBefore + 1, 'one signature');
});

test("the buyer's ledger tells it: paid once, the whole answer arrived, completed on the chain's word", () => {
  const { buyerLedger, sellerLog } = evidence.run;
  assert.deepEqual(buyerLedger.filter((line) => line.from !== line.to).map((line) => line.to), ['created', 'authorized', 'submitting', 'submitted', 'completed']);
  // I5: a payment is completed on the chain's word only, not on the seller's receipt.
  assert.equal(buyerLedger.find((line) => line.to === 'completed' && line.from !== 'completed')!.source, 'verified');
  assert.deepEqual([...new Set(buyerLedger.map((line) => line.providerRef).filter(Boolean))], [evidence.chain.transactionHash]);
  const arrived = buyerLedger.find((line) => line.kind === 'delivery')!.delivery!;
  assert.equal(arrived.complete, true);
  assert.equal(arrived.bytes, Buffer.byteLength(evidence.run.standardOutput), 'what was printed is what arrived');
  assert.equal(sellerLog.filter((line) => / 200 paid, /.test(line)).length, 1, 'the seller served one paid answer');
});

test('asking again for the same purchase paid nothing', () => {
  const { secondAsk, run, oneSignature } = evidence;
  assert.equal(secondAsk.command, run.command, 'the same command, with the same intent');
  assert.equal(secondAsk.exitCode, 0);
  assert.equal(secondAsk.standardOutput, run.standardOutput, 'the same content');
  assert.match(secondAsk.standardError[0]!, /^fetch: already paid for this purchase: .* Nothing was paid now$/);
  assert.equal(oneSignature.journalLinesAfterTheSecondAsk, oneSignature.journalLinesAfterThePayment, 'no new signature');
  assert.equal(secondAsk.buyerLedgerLines.after, secondAsk.buyerLedgerLines.before, 'no new payment');
  assert.equal(secondAsk.paidAnswersTheSellerServed, 1, 'the seller was not asked for a second paid answer');
});

test('the record holds no secret of the purchase and names no folder of the machine it ran on', () => {
  for (const name of ['deliverySecret', 'paymentIdentifier', 'idempotencyKey', 'fingerprint', 'passphrase', 'key', 'secret', 'secretKey', 'privateKey', 'memo']) {
    assert.ok(!raw.includes(`"${name}"`), `the record has a ${name}`);
  }
  assert.doesNotMatch(raw, /C:\\\\Users|C:\/Users|\/home\//);
});
