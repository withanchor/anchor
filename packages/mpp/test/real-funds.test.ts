/**
 * No real funds over MPP: said by a check of its own.
 *
 * No Tempo network with real funds is on the list, and the list is frozen, so
 * nothing here can reach the check by asking for one. This file puts a
 * made-up one on the list as the list is read, for this process only, and
 * then asks the adapter for it. Nothing here signs, and the made-up network's
 * endpoint is an address that answers nobody.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

let changed = 0;
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!/\/mpp\/(?:src|dist\/src)\/networks\.[jt]s$/.test(url)) return loaded;
    const text = String(typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source as Uint8Array));
    const entry = "'tempo-moderato': frozen({";
    assert.equal(text.split(entry).length, 2, 'the list is written as this test expects');
    changed += 1;
    const source = text.replace(entry, `'made-up-tempo': frozen({ name: 'made-up-tempo', id: 'tempo:99999', chainId: 99999, realFunds: true, token: { address: '0x20c0000000000000000000006a37da5c996874be', label: 'OUSD', decimals: 6 }, rpcUrl: 'http://127.0.0.1:9', logRange: 1000, explorerUrl: 'http://127.0.0.1:9', readAt: 'finalized', support: 'proven', gas: { limit: 400000n, maxPriorityFeePerGas: 1n, maxFeePerGasSponsored: 1n, maxFeePerGasSelfPaid: 1n } }),\n    ${entry}`);
    return { ...loaded, source };
  },
});
const { MPP_NETWORKS, MppAdapter, mppNetworkNamed, realFundsRefusal } = await import('../src/index.ts');

const SAYS = 'made-up-tempo has real funds, and this version of Anchor pays over MPP on test networks only. Nothing is signed or paid on it';
const options = (network: string) => ({
  network,
  asset: '0x20c0000000000000000000006a37da5c996874be' as const,
  signer: { address: '0x1111111111111111111111111111111111111111', signTransfer: () => assert.fail('a signature was asked for') },
  chain: {},
}) as unknown as ConstructorParameters<typeof MppAdapter>[0];

test('a Tempo network with real funds is refused in words that say so, and the test network is not', () => {
  assert.equal(changed, 1, 'the made-up network is on the list this process reads');
  assert.equal(realFundsRefusal(mppNetworkNamed('made-up-tempo')), SAYS);
  assert.equal(realFundsRefusal(mppNetworkNamed('tempo-moderato')), undefined);
  assert.deepEqual(Object.keys(MPP_NETWORKS).sort(), ['made-up-tempo', 'tempo-moderato']);
});

test('no adapter is made for a Tempo network with real funds, proven or not', () => {
  assert.throws(() => new MppAdapter(options('tempo:99999')), (error: Error) => error.message === SAYS);
  assert.equal(new MppAdapter(options('tempo:42431')).name, 'mpp');
});
