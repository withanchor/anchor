/**
 * The record of transfers sent with `withanchor send`: docs/evidence/transfers.json.
 * What the docs say of transfers is held to it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decimalFromUnits } from '@withanchor/core';
import { NETWORKS } from '@withanchor/x402';

const root = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(root, ...path), 'utf8');

interface Entry {
  network: string;
  networkName: string;
  realFunds: boolean;
  date: string;
  command: string;
  throughSigner: boolean;
  state: string;
  facilitator: string;
  from: string;
  recipient: string;
  asset: string;
  token: string;
  amount: string;
  amountUnits: string;
  transactionHash: string;
  block: number;
  finalisedRead: { at: string; finalisedBlock: number };
  ledger: Array<{ at: string; from: string | null; to: string; source: string }>;
}

const { transfers } = JSON.parse(read('docs', 'evidence', 'transfers.json')) as { transfers: Entry[] };

test('every transfer on record was sent with send, through the signer, on a listed network, and completed', () => {
  assert.ok(transfers.length > 0);
  for (const entry of transfers) {
    const network = NETWORKS[entry.networkName];
    assert.ok(network, `${entry.networkName} is not a listed network`);
    assert.equal(entry.network, network.id);
    assert.equal(entry.realFunds, network.realFunds, `${entry.networkName}: real funds or not is the network's to say`);
    assert.match(entry.command, /^withanchor send /);
    assert.equal(entry.throughSigner, true);
    assert.equal(entry.state, 'completed');
    assert.equal(entry.asset, network.token.label);
    assert.equal(entry.token, network.token.address);
    assert.equal(entry.amount, decimalFromUnits(entry.amountUnits, network.token.decimals));
    assert.match(entry.transactionHash, /^0x[0-9a-f]{64}$/);
    for (const address of [entry.from, entry.recipient]) assert.match(address, /^0x[0-9a-fA-F]{40}$/);
    assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(entry.facilitator, /^https:\/\/[a-z0-9.-]+(\/[a-z0-9/-]*)?$/, 'an address, with nothing that could be a credential');
  }
});

test('each was confirmed from a finalised block, and the ledger moved it along listed transitions only', () => {
  for (const entry of transfers) {
    assert.ok(entry.finalisedRead.finalisedBlock >= entry.block, `${entry.networkName}: the block it is in was final when it was read`);
    assert.ok(!Number.isNaN(Date.parse(entry.finalisedRead.at)));
    assert.deepEqual(
      entry.ledger.map((event) => event.to),
      ['created', 'authorized', 'submitting', 'submitted', 'completed'],
      `${entry.networkName}: submitting once, and completed`,
    );
    assert.equal(entry.ledger.at(-1)!.source, 'verified', 'completed on the chain\'s word, not the facilitator\'s');
    assert.ok(entry.ledger.slice(0, -1).every((event) => event.source === 'reported'));
  }
});

test('the docs say a transfer of real funds is on record only when one is', () => {
  const real = transfers.some((entry) => entry.realFunds);
  const said = /No transfer of real\s+funds is on record yet/;
  for (const page of [read('site', 'src', 'content', 'docs', 'reference.md'), read('CHANGELOG.md')]) {
    assert.equal(said.test(page), !real, real ? 'a real transfer is on record, and a page still says none is' : 'no real transfer is on record, and a page does not say so');
  }
});

test('the record holds no key, no passphrase and no settings', () => {
  const text = read('docs', 'evidence', 'transfers.json');
  assert.doesNotMatch(text, /PRIVATE|passphrase|EVM_|\.env|keystore/i);
  // Nothing as long as a key that is not a transaction hash or a reference the ledger wrote.
  const long = text.match(/0x[0-9a-fA-F]{64}/g) ?? [];
  const known = new Set(transfers.flatMap((entry) => [entry.transactionHash]));
  assert.deepEqual(long.filter((value) => !known.has(value)), []);
});
