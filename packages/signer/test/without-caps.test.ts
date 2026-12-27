/**
 * What the signer still refuses where funds are real when the hard caps are
 * not there: more than the rule's own limits, counted over every network,
 * and an asset that is not paid with real funds.
 *
 * The caps refuse first, so these are not seen in the other tests. This file
 * loads the core with the caps' numbers too large to matter, and gives one
 * network's token another name, for this process only. It asks for the
 * decision, which is a function: no key exists here and nothing is signed.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { getAddress } from 'viem';
import type { Policy } from '@withanchor/core';
import type { JournalEntry } from '../src/index.ts';

const changed: string[] = [];
function swap(text: string, name: string, from: string, to: string): string {
  assert.equal(text.split(from).length, 2, `${name} is written as this test expects`);
  changed.push(name);
  return text.replace(from, to);
}
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    const text = () => String(typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source as Uint8Array));
    if (/\/core\/(?:src|dist\/src)\/caps\.[jt]s$/.test(url)) {
      const wide = (asset: string) => `${asset}: Object.freeze({ decimals: 6, maxPerPayment: '${'9'.repeat(40)}', maxTotal: '${'9'.repeat(40)}' })`;
      return { ...loaded, source: swap(text(), 'caps', "USDC: Object.freeze({ decimals: 6, maxPerPayment: '100000', maxTotal: '2000000' })", `${wide('USDC')}, ${wide('OUSD')}`) };
    }
    if (/\/x402\/(?:src|dist\/src)\/networks\.[jt]s$/.test(url)) {
      const token = (label: string) => `token: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', label: '${label}'`;
      return { ...loaded, source: swap(text(), 'networks', token('USDC'), token('OUSD')) };
    }
    return loaded;
  },
});
const { signPolicy } = await import('@withanchor/core');
const { decide } = await import('../src/index.ts');

const BASE = 'eip155:8453';
const ARBITRUM = 'eip155:42161';
const wallet = '0x1111111111111111111111111111111111111111';
const seller = getAddress('0x2222222222222222222222222222222222222222');
const developer = generateKeyPairSync('ed25519');
const NOW = new Date('2026-12-28T12:00:00Z');
const seconds = Math.floor(NOW.getTime() / 1000);

const rule = (over: Partial<Policy> = {}) =>
  signPolicy(
    { id: 'pol_one', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '3000000', maxTotal: '5000000', allowedDestinations: [seller], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z', ...over },
    developer.privateKey,
  );
const nonce = () => `0x${randomBytes(32).toString('hex')}`;
const asked = (network: string, value: string, signed = rule()) => ({
  network,
  authorization: { from: wallet, to: seller, value, validAfter: String(seconds - 60), validBefore: String(seconds + 60), nonce: nonce() },
  rule: signed,
});
const entry = (network: string, value: string, policyId = 'pol_one'): JournalEntry =>
  ({ seq: 1, at: NOW.toISOString(), network, realFunds: true, asset: 'USDC', payer: wallet, to: seller, value, validBefore: seconds + 60, nonce: nonce(), policyId, policyVersion: 1 });
const ask = (request: ReturnType<typeof asked>, entries: JournalEntry[] = []) =>
  decide(request, { address: wallet, pinned: developer.publicKey, realFunds: true, allowUntested: true, now: NOW, entries });
const why = (decision: ReturnType<typeof decide>) => (decision.allowed ? 'allowed' : decision.reason);

test("without the caps, the rule's own limits stand in the signer, over every network", () => {
  assert.deepEqual([...changed].sort(), ['caps', 'networks'], 'the caps are out of the way in this process');
  assert.equal(why(ask(asked(BASE, '3000000'))), 'allowed');
  assert.equal(why(ask(asked(BASE, '3000001'))), 'amount is above the per-payment limit');
  const elsewhere = [entry('eip155:10', '3000000')];
  assert.equal(why(ask(asked(BASE, '2000000'), elsewhere)), 'allowed');
  assert.equal(why(ask(asked(BASE, '2000001'), elsewhere)), 'amount would exceed the total budget');
  assert.equal(why(ask(asked(BASE, '2000001', rule({ version: 2 })), elsewhere)), 'amount would exceed the total budget');
  assert.equal(why(ask(asked(BASE, '3000000', rule({ id: 'pol_two' })), elsewhere)), 'allowed');
});

test('without the caps, a token that is not paid with real funds is not signed for', () => {
  assert.equal(why(ask(asked(ARBITRUM, '1', rule({ asset: 'OUSD' })))), `OUSD is not an asset Anchor pays in where funds are real, so nothing is paid in it on ${ARBITRUM}`);
});
