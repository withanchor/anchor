/**
 * The record of a lost answer sent again on a live network:
 * docs/evidence/redelivery.json. What the docs say has run is held to it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { NETWORKS } from '@withanchor/x402';

const root = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(root, ...path), 'utf8');

interface Line {
  at: string;
  from: string | null;
  to: string;
  source: string;
  kind?: string;
  transaction?: string;
  providerRef?: string;
  finalised?: boolean;
  delivery?: { bytes: number; sha256: string; complete: boolean };
}

const raw = read('docs', 'evidence', 'redelivery.json');
const evidence = JSON.parse(raw) as {
  network: { name: string; id: string; realFunds: boolean };
  run: { command: string; exitCode: number; standardOutput: string; standardError: string[]; relay: string[]; buyerLedger: Line[]; salesLedger: Line[] };
  chain: { transactionHash: string; amountUnits: string; finalisedRead: { at: string; block: number } | null };
};

test('the lost answer on record was on a test network, and the command that lost it ended with the content', () => {
  const network = NETWORKS[evidence.network.name];
  assert.ok(network, `${evidence.network.name} is not a listed network`);
  assert.equal(evidence.network.id, network.id);
  assert.equal(network.realFunds, false, 'fetch pays on test networks only');
  assert.equal(evidence.network.realFunds, false);

  const { run } = evidence;
  assert.match(run.command, /^withanchor fetch /);
  assert.equal(run.exitCode, 0);
  assert.ok(run.standardOutput.length > 0, 'the content was printed');
  assert.match(run.standardError[0]!, /Its response did not arrive at first; the seller was asked for it again, free, and sent it$/);
  // The relay lost the answer to the one request that paid, and passed on the one that asked again.
  assert.equal(run.relay.filter((line) => /  paid  .*: LOST/.test(line)).length, 1);
  assert.equal(run.relay.filter((line) => /  paid  /.test(line)).length, 1, 'one request carried a payment');
  assert.equal(run.relay.filter((line) => /  asks again  seller answered 200, .*: passed on$/.test(line)).length, 1);
});

test('both ledgers tell it the same way: unknown, settled by the chain, one answer delivered and sent again', () => {
  const { buyerLedger, salesLedger } = evidence.run;
  const states = buyerLedger.filter((line) => line.from !== line.to).map((line) => line.to);
  assert.deepEqual(states, ['created', 'authorized', 'submitting', 'unknown', 'completed']);
  // I5: only the chain's word ends unknown.
  assert.equal(buyerLedger.find((line) => line.from === 'unknown')!.source, 'verified');
  const arrived = buyerLedger.find((line) => line.kind === 'delivery')!.delivery!;
  assert.equal(arrived.complete, true);

  const delivered = salesLedger.filter((line) => line.kind === 'delivered');
  const again = salesLedger.filter((line) => line.kind === 'redelivered');
  assert.equal(delivered.length, 1);
  assert.equal(again.length, 1);
  assert.equal(delivered[0]!.delivery!.sha256, arrived.sha256, 'the buyer has what the seller delivered');
  assert.equal(again[0]!.delivery!.sha256, arrived.sha256);
  assert.ok(Date.parse(again[0]!.at) > Date.parse(buyerLedger.find((line) => line.to === 'unknown')!.at), 'sent again after the loss');

  // One transaction, the same on both sides and on the chain, read at a finalised block.
  const { chain } = evidence;
  assert.match(chain.transactionHash, /^0x[0-9a-f]{64}$/);
  assert.deepEqual([...new Set(salesLedger.map((line) => line.transaction).filter(Boolean))], [chain.transactionHash]);
  assert.ok(buyerLedger.some((line) => line.providerRef === chain.transactionHash));
  assert.equal(chain.amountUnits, '10000');
  assert.ok(chain.finalisedRead, 'the sale was read at a finalised block');
  const confirmed = salesLedger.find((line) => line.to === 'confirmed');
  assert.ok(confirmed && confirmed.finalised === true, "the seller's ledger counts the sale as paid");
});

test('the record holds no secret of the purchase, and the docs point at it for what has run', () => {
  for (const name of ['deliverySecret', 'paymentIdentifier', 'idempotencyKey', 'fingerprint', 'passphrase']) {
    assert.ok(!raw.includes(`"${name}"`), `the record has a ${name}`);
  }
  assert.doesNotMatch(raw, /C:\\\\Users|\/home\//, "the record names no folder of the owner's machine");
  const reference = read('site', 'src', 'content', 'docs', 'reference.md').replace(/\s+/g, ' ');
  assert.ok(reference.includes('docs/evidence/redelivery.json'));
  assert.match(reference, /has run once on a real network: one purchase on Base Sepolia, a test network/);
  assert.match(reference, /while the chain has not shown the payment is tested offline only/);
});
