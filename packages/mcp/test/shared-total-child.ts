/**
 * One of two processes in shared-total.test.ts. Not a test by itself.
 *
 * It is an engine on one network with real funds, wired to the shared total
 * the way the payment server wires it, with the mock provider in place of a
 * wallet: nothing is signed and nothing leaves this machine. For each folder
 * it is given it makes one payment of 0.10 USDC, at a moment agreed with the
 * other process, and prints what became of each.
 *
 *   node shared-total-child.ts <network name> <folder> [<folder> ...]
 *
 * It prints `ready`, waits for one line on standard input holding the start
 * time in milliseconds, and makes payment N at start + N * 100 ms.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Engine, Ledger, MockProvider, signPolicy } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { ledgerNameFor, sharedTotal } from '../src/index.ts';

const [name, ...homes] = process.argv.slice(2);
const network = networkNamed(name!);
const developer = generateKeyPairSync('ed25519');
const SERVICE = '0xServiceWallet';
// 0.10 a payment and 2.00 in all, under the id the payments already in the folders were made under: only its total can refuse these payments.
const rule = signPolicy(
  {
    id: 'pol_shared_total',
    version: 1,
    agentId: 'agent',
    asset: 'USDC',
    maxPerPayment: '100000',
    maxTotal: '2000000',
    allowedDestinations: [SERVICE],
    notBefore: '2026-01-01T00:00:00Z',
    expiresAt: '2100-01-01T00:00:00Z',
  },
  developer.privateKey,
);

// Everything is open before the start, so that the payment is all that happens at the agreed moment.
const rounds = homes.map((home) => {
  const ledger = new Ledger(join(home, ledgerNameFor(network)), network);
  const engine = new Engine({ ledger, provider: new MockProvider(), developerPublicKey: developer.publicKey, submitTimeoutMs: 1000, ...sharedTotal(network, home) });
  return { ledger, engine };
});

console.log('ready');
const input = createInterface({ input: process.stdin });
const start = Number(await new Promise<string>((resolve) => input.once('line', resolve)));
input.close();

const results: Array<[string, string]> = [];
for (const [round, { ledger, engine }] of rounds.entries()) {
  // Spin, not sleep: both processes must reach the payment within the same millisecond.
  while (Date.now() < start + round * 100) {
    /* wait */
  }
  const result = await engine.pay({ idempotencyKey: randomUUID(), agentId: 'agent', destination: SERVICE, amount: '100000', asset: 'USDC' }, rule);
  results.push([result.payment.state, result.reason ?? '']);
  ledger.close();
}
console.log(JSON.stringify(results));
