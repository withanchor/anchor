/**
 * The network is a setting, chosen by name from a fixed list.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NETWORKS } from '@withanchor/x402';
import { assertNetwork } from '@withanchor/core';
import { MPP_NETWORKS, mppNetworkNamed, mppNetworkWithId, selfPaidFeeCeiling, UnknownMppNetwork } from '../src/index.ts';

test('the list holds Tempo\'s test network, and no network with real funds', () => {
  assert.deepEqual(Object.keys(MPP_NETWORKS), ['tempo-moderato']);
  const moderato = mppNetworkNamed('tempo-moderato');
  assert.equal(moderato.id, 'tempo:42431');
  assert.equal(moderato.chainId, 42431);
  assert.equal(moderato.realFunds, false);
  assert.equal(moderato.support, 'test');
  assert.deepEqual(moderato.token, { address: '0x20c0000000000000000000006a37da5c996874be', label: 'OUSD', decimals: 6 });
  assert.equal(moderato.rpcUrl, 'https://rpc.moderato.tempo.xyz');
  for (const network of Object.values(MPP_NETWORKS)) assert.equal(network.realFunds, false, `${network.name}: real funds wait for the owner`);
});

test('every entry is something a ledger can be bound to, and says what it is called', () => {
  for (const [name, network] of Object.entries(MPP_NETWORKS)) {
    assert.equal(network.name, name);
    assert.doesNotThrow(() => assertNetwork(network));
    assert.match(network.id, /^tempo:\d+$/);
    assert.equal(network.id, `tempo:${network.chainId}`);
    assert.equal(network.token.address, network.token.address.toLowerCase(), 'the token address is in lower case');
    assert.match(network.token.address, /^0x[0-9a-f]{40}$/);
    assert.match(network.rpcUrl, /^https:\/\//);
    assert.match(network.explorerUrl, /^https:\/\//);
    assert.ok(network.logRange >= 1 && network.logRange <= 10_000);
    assert.equal(mppNetworkWithId(network.id), network);
    // A network with real funds is read at a block that cannot be undone, and starts out untested.
    if (network.realFunds) {
      assert.equal(network.readAt, 'finalized');
      assert.notEqual(network.support, 'test');
    } else assert.equal(network.support, 'test');
  }
});

test('no name and no id is shared with the x402 list, so one setting names one network', () => {
  for (const network of Object.values(MPP_NETWORKS)) {
    assert.ok(!Object.hasOwn(NETWORKS, network.name), network.name);
    assert.ok(!Object.values(NETWORKS).some((other) => other.id === network.id || other.chainId === network.chainId), network.id);
    assert.doesNotMatch(network.id, /^eip155:/);
  }
});

test('the list cannot be changed by code that holds it', () => {
  const moderato = mppNetworkNamed('tempo-moderato');
  assert.ok(Object.isFrozen(MPP_NETWORKS) && Object.isFrozen(moderato) && Object.isFrozen(moderato.token) && Object.isFrozen(moderato.gas));
  assert.throws(() => ((MPP_NETWORKS as Record<string, unknown>)['tempo'] = moderato), TypeError);
  assert.throws(() => ((moderato as { realFunds: boolean }).realFunds = true), TypeError);
  assert.throws(() => ((moderato.token as { address: string }).address = '0x' + '11'.repeat(20)), TypeError);
  assert.throws(() => ((moderato.gas as { limit: bigint }).limit = 1n), TypeError);
});

test('a name that is not on the list is refused, and the refusal can be printed', () => {
  for (const name of ['tempo', 'base-sepolia', 'Tempo-Moderato', '', 'toString', '__proto__', 'constructor']) {
    assert.throws(() => mppNetworkNamed(name), UnknownMppNetwork, name);
  }
  assert.throws(() => mppNetworkNamed(undefined as unknown as string), UnknownMppNetwork);
  assert.throws(() => mppNetworkNamed('bad\u0007\nname'), (error: Error) => error instanceof UnknownMppNetwork && /^[\x20-\x7E]+$/.test(error.message) && error.message.includes('tempo-moderato'));
  assert.equal(mppNetworkWithId('eip155:42431'), undefined);
  assert.equal(mppNetworkWithId('tempo:4217'), undefined);
});

test('the gas values are inside what Tempo and a seller that pays the fee allow', () => {
  for (const network of Object.values(MPP_NETWORKS)) {
    const { limit, maxPriorityFeePerGas, maxFeePerGasSponsored, maxFeePerGasSelfPaid } = network.gas;
    // Tempo's base fee moves between 6 x 10^8 and 1.2 x 10^10 attodollars per gas.
    const FLOOR = 600_000_000n;
    const CAP = 12_000_000_000n;
    assert.equal(maxFeePerGasSponsored, CAP, 'a sponsored payment can be included at any base fee');
    assert.ok(maxFeePerGasSelfPaid > FLOOR + maxPriorityFeePerGas && maxFeePerGasSelfPaid <= CAP);
    assert.ok(maxPriorityFeePerGas >= 1n && maxPriorityFeePerGas < FLOOR);
    // A transfer to a recipient that never held the token: about 300,000 gas.
    assert.ok(limit >= 300_000n);
    // The reference seller's limits when it pays the fee (mppx 0.24.1): 2,000,000 gas, 10^11 per gas, 5 x 10^16 in all.
    assert.ok(limit <= 2_000_000n && maxFeePerGasSponsored <= 100_000_000_000n && limit * maxFeePerGasSponsored <= 50_000_000_000_000_000n);
  }
});

test('the most a wallet can be charged for a fee is a number known beforehand', () => {
  const moderato = mppNetworkNamed('tempo-moderato');
  // 400,000 gas x 1.44 x 10^9 attodollars = 5.76 x 10^14 attodollars = 576 units of a token with 6 decimals.
  assert.equal(selfPaidFeeCeiling(moderato), 576n);
  // Under a tenth of a cent.
  assert.ok(selfPaidFeeCeiling(moderato) < 1000n);
});
