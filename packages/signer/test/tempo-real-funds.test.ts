/**
 * The signer signs no Tempo transaction where funds are real, by a check of
 * its own that says so.
 *
 * No Tempo network with real funds is on the list, and the list is frozen.
 * This file puts a made-up one on it as the list is read, for this process
 * only, and gives the made-up network a token no guard on assets would stop.
 * Then it asks the decision, which signs nothing, and a whole signer whose
 * key fails the test if it is used.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { signPolicy } from '@withanchor/core';

let changed = 0;
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!/\/mpp\/(?:src|dist\/src)\/networks\.[jt]s$/.test(url)) return loaded;
    const text = String(typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source as Uint8Array));
    const entry = "'tempo-moderato': frozen({";
    assert.equal(text.split(entry).length, 2, 'the list is written as this test expects');
    changed += 1;
    const source = text.replace(entry, `'made-up-tempo': frozen({ name: 'made-up-tempo', id: 'tempo:99999', chainId: 99999, realFunds: true, token: { address: '0x20c0000000000000000000006a37da5c996874be', label: 'USDC', decimals: 6 }, rpcUrl: 'http://127.0.0.1:9', logRange: 1000, explorerUrl: 'http://127.0.0.1:9', readAt: 'finalized', support: 'proven', gas: { limit: 400000n, maxPriorityFeePerGas: 1n, maxFeePerGasSponsored: 1n, maxFeePerGasSelfPaid: 1n } }),\n    ${entry}`);
    return { ...loaded, source };
  },
});
const { decideTempo, Journal, Signer } = await import('../src/index.ts');

const SAYS = 'made-up-tempo has real funds, and this version of Anchor pays over MPP on test networks only. Nothing is signed or paid on it';
const wallet = '0x1111111111111111111111111111111111111111';
const seller = '0x2222222222222222222222222222222222222222';
const developer = generateKeyPairSync('ed25519');
const rule = signPolicy(
  { id: 'pol_tempo', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '10000', maxTotal: '50000', allowedDestinations: [seller], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' },
  developer.privateKey,
);
const body = (network: string) => ({
  network,
  transfer: { from: wallet, to: seller, value: '10000', memo: `0x${'ab'.repeat(32)}`, nonce: '7', validAfter: String(Math.floor(Date.now() / 1000) - 60), validBefore: String(Math.floor(Date.now() / 1000) + 60) },
  rule,
});

test('a payment the rule and the caps would allow, on a Tempo network with real funds: refused for what the network is', () => {
  const request = { ...body('tempo:99999'), transfer: { ...body('tempo:99999').transfer, form: 'sponsored' as const } };
  const decision = decideTempo(request, { address: wallet, pinned: developer.publicKey, realFunds: true, allowUntested: true, now: new Date(), entries: [] });
  assert.equal(changed, 1, 'the made-up network is on the list this process reads');
  assert.deepEqual(decision, { allowed: false, reason: SAYS });
});

test('a whole signer for real funds: nothing is signed there and nothing is counted', async () => {
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'signer-tempo-real-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: 'keystore-under-test' });
  const signer = new Signer({
    address: wallet,
    signTypedData: () => assert.fail('a signature was asked for'),
    signTempoTransfer: () => assert.fail('a Tempo signature was asked for'),
    pinned: developer.publicKey,
    realFunds: true,
    allowUntested: true,
    journal,
    log: () => {},
  });
  try {
    assert.ok(!signer.info().networks.some((id) => id.startsWith('tempo:')), 'it does not say it signs there either');
    assert.deepEqual(await signer.signTempo(body('tempo:99999')), { outcome: 'refused', reason: SAYS });
    assert.equal(journal.entries.length, 0);
  } finally {
    journal.close();
  }
});
