/**
 * The settings of a second network: what they give, and what is refused.
 * That a file from before there were any gives what it gave is in
 * one-network.test.ts.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { mppNetworkNamed } from '@withanchor/mpp';
import { networkNamed } from '@withanchor/x402';
import { ConfigError, loadConfig } from '../src/index.ts';

const HOME = join(tmpdir(), 'no-such-home');
const FIRST = { POLICY_FILE: 'policy.json', POLICY_PUBLIC_KEY_FILE: 'key.pem', LEDGER_PATH: 'base.ledger.jsonl' };
const SECOND = { ANCHOR_SECOND_NETWORK: 'tempo-moderato', ANCHOR_SECOND_POLICY_FILE: 'policy.tempo-moderato.json', ANCHOR_SECOND_LEDGER_PATH: 'tempo-moderato.ledger.jsonl' };
const BOTH = { ...FIRST, ...SECOND };

test('a second network adds its own five and changes nothing of the first', () => {
  const { second, ...first } = loadConfig(BOTH, HOME);
  assert.deepEqual(first, loadConfig(FIRST, HOME));
  const tempo = mppNetworkNamed('tempo-moderato');
  assert.equal(second!.network, tempo, 'the listed network itself');
  assert.deepEqual(second, { network: tempo, policyFile: 'policy.tempo-moderato.json', ledgerPath: 'tempo-moderato.ledger.jsonl', rpcUrl: tempo.rpcUrl });
  const all = loadConfig({ ...BOTH, ANCHOR_REFILL_BELOW: '0.05', ANCHOR_SECOND_RPC_URL: 'http://127.0.0.1:1', ANCHOR_SECOND_REFILL_BELOW: '0.07' }, HOME);
  assert.deepEqual([all.refillBelow, all.second!.refillBelow, all.second!.rpcUrl, all.rpcUrl], ['50000', '70000', 'http://127.0.0.1:1', networkNamed('base-sepolia').rpcUrl]);
  // Set and empty is not set, as with every setting.
  assert.equal(loadConfig({ ...FIRST, ANCHOR_SECOND_NETWORK: '', ANCHOR_SECOND_POLICY_FILE: '', ANCHOR_SECOND_LEDGER_PATH: '' }, HOME).second, undefined);
});

test('either network can be the first', () => {
  const config = loadConfig({ ...BOTH, ANCHOR_NETWORK: 'tempo-moderato', ANCHOR_SECOND_NETWORK: 'base-sepolia' }, HOME);
  assert.deepEqual([config.network.name, config.second!.network.name], ['tempo-moderato', 'base-sepolia']);
});

test('what cannot be held together is refused, by the name of the line that says it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'second-'));
  const real = join(dir, 'one.json');
  writeFileSync(real, '{}');
  const refused: Array<[string, Record<string, string>, RegExp]> = [
    ['the second has real funds', { ANCHOR_SECOND_NETWORK: 'base-mainnet' }, /^ANCHOR_SECOND_NETWORK is set, and on base-mainnet funds are real/],
    ['the first has real funds', { ANCHOR_NETWORK: 'base-mainnet', LEDGER_PATH: '' }, /^ANCHOR_SECOND_NETWORK is set, and on base-mainnet funds are real/],
    ['both have real funds', { ANCHOR_NETWORK: 'base-mainnet', LEDGER_PATH: '', ANCHOR_SECOND_NETWORK: 'polygon' }, /funds are real/],
    ['no such network', { ANCHOR_SECOND_NETWORK: 'tempo' }, /^ANCHOR_SECOND_NETWORK names no network that this server knows\. A second network is one of .*base-sepolia.*tempo-moderato/],
    ['a name that is not one of its own', { ANCHOR_SECOND_NETWORK: 'constructor' }, /names no network that this server knows/],
    ['the first network again', { ANCHOR_SECOND_NETWORK: 'base-sepolia' }, /^ANCHOR_SECOND_NETWORK names base-sepolia, which is the first network/],
    ['Tempo twice', { ANCHOR_NETWORK: 'tempo-moderato' }, /^ANCHOR_SECOND_NETWORK names tempo-moderato, which is the first network/],
    ['no rule', { ANCHOR_SECOND_POLICY_FILE: '' }, /^ANCHOR_SECOND_POLICY_FILE is not set\. ANCHOR_SECOND_NETWORK names tempo-moderato, which needs a signed rule of its own/],
    ['no ledger', { ANCHOR_SECOND_LEDGER_PATH: '' }, /^ANCHOR_SECOND_LEDGER_PATH is not set\. .*a ledger of its own/],
    ['a rule and no network', { ANCHOR_SECOND_NETWORK: '', ANCHOR_SECOND_LEDGER_PATH: '' }, /^ANCHOR_SECOND_POLICY_FILE is set and ANCHOR_SECOND_NETWORK is not/],
    ['a ledger and no network', { ANCHOR_SECOND_NETWORK: '', ANCHOR_SECOND_POLICY_FILE: '' }, /^ANCHOR_SECOND_LEDGER_PATH is set and ANCHOR_SECOND_NETWORK is not/],
    ['an endpoint and no network', { ANCHOR_SECOND_NETWORK: '', ANCHOR_SECOND_POLICY_FILE: '', ANCHOR_SECOND_LEDGER_PATH: '', ANCHOR_SECOND_RPC_URL: 'http://127.0.0.1:1' }, /^ANCHOR_SECOND_RPC_URL is set and/],
    ['a refill level and no network', { ANCHOR_SECOND_NETWORK: '', ANCHOR_SECOND_POLICY_FILE: '', ANCHOR_SECOND_LEDGER_PATH: '', ANCHOR_SECOND_REFILL_BELOW: '1' }, /^ANCHOR_SECOND_REFILL_BELOW is set and/],
    ['one rule for both', { ANCHOR_SECOND_POLICY_FILE: 'policy.json' }, /^ANCHOR_SECOND_POLICY_FILE names the file that POLICY_FILE names/],
    ['one rule, written another way', { ANCHOR_SECOND_POLICY_FILE: join(process.cwd(), 'x', '..', 'policy.json') }, /^ANCHOR_SECOND_POLICY_FILE names the file that POLICY_FILE names/],
    ['one rule that is there', { POLICY_FILE: real, ANCHOR_SECOND_POLICY_FILE: join(dir, '.', 'one.json') }, /^ANCHOR_SECOND_POLICY_FILE names the file/],
    ['one ledger for both', { ANCHOR_SECOND_LEDGER_PATH: './base.ledger.jsonl' }, /^ANCHOR_SECOND_LEDGER_PATH names the file that LEDGER_PATH names/],
    ['the ledger used when none is named', { LEDGER_PATH: '', ANCHOR_SECOND_LEDGER_PATH: 'mcp.ledger.jsonl' }, /^ANCHOR_SECOND_LEDGER_PATH names the file that is the first network's ledger when LEDGER_PATH is not set/],
    ['a ledger with real funds', { ANCHOR_SECOND_LEDGER_PATH: 'polygon.ledger.jsonl' }, /^ANCHOR_SECOND_LEDGER_PATH names polygon\.ledger\.jsonl, which is the ledger of a network with real funds/],
    ['a level that is no amount', { ANCHOR_SECOND_REFILL_BELOW: 'lots' }, /^ANCHOR_SECOND_REFILL_BELOW must be an amount in whole OUSD/],
  ];
  if (process.platform === 'win32') refused.push(['one ledger in other letters', { ANCHOR_SECOND_LEDGER_PATH: 'BASE.ledger.jsonl' }, /^ANCHOR_SECOND_LEDGER_PATH names the file that LEDGER_PATH names/]);
  for (const [name, over, said] of refused) {
    assert.throws(
      () => loadConfig({ ...BOTH, ...over }, HOME),
      (error: Error) => {
        assert.ok(error instanceof ConfigError, `${name}: ${error.stack}`);
        assert.match(error.message, said, name);
        return true;
      },
      name,
    );
  }
});
