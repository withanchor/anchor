/**
 * Which networks may be used, backed by evidence (PLAN-3 task 1.4).
 *
 *   test       no real funds; always usable
 *   proven     a real payment through the separate signer is recorded in
 *              docs/evidence/<name>.json; usable
 *   untested   configured, no such payment recorded; refused unless
 *              ALLOW_UNTESTED_NETWORKS=1
 *
 * Anything not in the list is not supported and is refused by name.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ALLOW_UNTESTED_NETWORKS, NETWORKS, networkNamed, untestedRefusal, UntestedNetwork, usableNetwork } from '../src/index.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const EVIDENCE = join(REPO, 'docs', 'evidence');
const evidenceFor = (name: string) => join(EVIDENCE, `${name}.json`);

test('every network is in exactly one group, and only the test network has no real funds', () => {
  for (const network of Object.values(NETWORKS)) {
    assert.ok(['test', 'proven', 'untested'].includes(network.support), `${network.name}: ${network.support}`);
    assert.equal(network.support === 'test', !network.realFunds, network.name);
  }
});

test('a network marked proven has its evidence file, and the file is for that network', () => {
  for (const network of Object.values(NETWORKS).filter((n) => n.support === 'proven')) {
    const path = evidenceFor(network.name);
    assert.ok(existsSync(path), `${network.name} is marked proven, but docs/evidence/${network.name}.json does not exist`);
    const evidence = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    assert.equal(evidence.network, network.id, `${network.name}: the evidence is for another network`);
    assert.match(String(evidence.transactionHash), /^0x[0-9a-fA-F]{64}$/, `${network.name}: no transaction hash`);
    assert.equal(evidence.throughSigner, true, `${network.name}: the payment was not made through the separate signer`);
    assert.equal(evidence.state, 'completed', `${network.name}: the payment did not complete`);
  }
});

test('every evidence file belongs to a network marked proven, so no evidence is left unused', () => {
  if (!existsSync(EVIDENCE)) return;
  // agents.json is about agent tools, transfers.json about `send`, sales.json about the seller, social-sales.json
  // about the worked example's seller, redelivery.json about a lost answer sent again, delivery-kills.json and
  // delivery-kills-rerun.json about purchases with a process killed in them and compatibility.json about sellers
  // and clients of other people's. mpp-sale.json, mpp-mppx-seller.json and mpp-payment-server.json are about
  // payments over MPP on a test network, which is on another list and is not marked proven by them: none is a
  // network's file.
  const notNetworks = ['agents.json', 'transfers.json', 'sales.json', 'social-sales.json', 'redelivery.json', 'delivery-kills.json', 'delivery-kills-rerun.json', 'compatibility.json', 'mpp-sale.json', 'mpp-mppx-seller.json', 'mpp-payment-server.json'];
  for (const file of readdirSync(EVIDENCE).filter((f) => f.endsWith('.json') && !notNetworks.includes(f))) {
    const name = file.slice(0, -'.json'.length);
    assert.ok(Object.hasOwn(NETWORKS, name), `docs/evidence/${file} names no listed network`);
    assert.equal(NETWORKS[name]!.support, 'proven', `docs/evidence/${file} exists, but ${name} is not marked proven`);
  }
});

test('an untested network is refused by default, with a message that names the setting and the risk', () => {
  const untested = Object.values(NETWORKS).filter((n) => n.support === 'untested');
  assert.ok(untested.length > 0);
  for (const network of untested) {
    assert.throws(() => usableNetwork(network, {}), (error: Error) => {
      assert.ok(error instanceof UntestedNetwork);
      assert.match(error.message, new RegExp(`${network.name} is configured but untested`));
      assert.match(error.message, /ALLOW_UNTESTED_NETWORKS=1/);
      assert.match(error.message, /real/);
      return true;
    });
    assert.throws(() => usableNetwork(network, { [ALLOW_UNTESTED_NETWORKS]: 'yes' }), UntestedNetwork, 'only "1" allows it');
    assert.throws(() => usableNetwork(network, { [ALLOW_UNTESTED_NETWORKS]: '' }), UntestedNetwork);
    assert.equal(usableNetwork(network, { [ALLOW_UNTESTED_NETWORKS]: '1' }), network);
    assert.equal(untestedRefusal(network), (() => {
      try {
        usableNetwork(network, {});
      } catch (error) {
        return (error as Error).message;
      }
    })());
  }
});

test('the test network and proven networks are used without the setting', () => {
  assert.equal(usableNetwork(networkNamed('base-sepolia'), {}), networkNamed('base-sepolia'));
  for (const network of Object.values(NETWORKS).filter((n) => n.support === 'proven')) assert.equal(usableNetwork(network, {}), network);
});

test("the docs' network table says what the code says, row for row", () => {
  const readme = readFileSync(join(REPO, 'site', 'src', 'content', 'docs', 'mainnet.md'), 'utf8');
  const rows = new Map<string, string>();
  for (const line of readme.split(/\r?\n/)) {
    const cells = line.split('|').map((cell) => cell.trim());
    const name = /^`([a-z0-9-]+)`$/.exec(cells[1] ?? '')?.[1];
    if (name && Object.hasOwn(NETWORKS, name) && cells.length >= 8) rows.set(name, cells[cells.length - 2]!);
  }
  const SAID: Record<string, string> = { test: 'test network', proven: 'proven', untested: 'configured, untested' };
  assert.deepEqual([...rows.keys()].sort(), Object.keys(NETWORKS).sort(), 'one row per network');
  for (const network of Object.values(NETWORKS)) assert.equal(rows.get(network.name), SAID[network.support], network.name);
});
