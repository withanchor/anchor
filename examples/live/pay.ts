/**
 * Pay the local seller through the engine, on Base Sepolia.
 *
 * First run against Base Sepolia on 2026-12-05; see NOTES.md for what happened.
 *
 *   npm run pay                          make one payment, then poll the chain until it is final
 *   npm run pay -- --recover             do not pay; resolve whatever the ledger left open
 *   npm run pay -- --data '{"query":"x"}'  pay for a POST with that body, as JSON (RESOURCE_URL names the
 *                                        route, such as http://localhost:4021/ask)
 *   npm run pay -- --crash-after-intent  TEST ONLY: exit (code 86) once the intent is on disk,
 *                                        before anything is signed or sent
 *
 * The restart test: run with --crash-after-intent, then with --recover.
 *
 * This script holds the test wallet's key itself, from .env, and makes its
 * own rule: it shows the engine and recovery. It does not use the separate
 * signer, and no rule a signer enforces protects that key.
 */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { Engine, paidNotDelivered, signPolicy, TERMINAL } from '@withanchor/core';
import { openAlone } from '@withanchor/mcp';
import { chainReaderFor, networkNamed, X402Adapter } from '@withanchor/x402';

// The live scripts run on the test network only. This is not a setting.
const TESTNET = networkNamed('base-sepolia');

const key = process.env.EVM_PRIVATE_KEY as `0x${string}` | undefined;
const payTo = process.env.PAY_TO;
if (!key || !payTo) throw new Error('Set EVM_PRIVATE_KEY (a TEST wallet only) and PAY_TO in .env');
const resource = process.env.RESOURCE_URL ?? 'http://localhost:4021/report';

const buyer = privateKeyToAccount(key);
// A ledger that a payment server holds together with another network's is not opened by itself: this throws.
const ledger = openAlone(process.env.LEDGER_PATH ?? 'live.ledger.jsonl', TESTNET);
const adapter = new X402Adapter({
  signer: buyer,
  chain: chainReaderFor(TESTNET, process.env.RPC_URL ?? TESTNET.rpcUrl),
  ...(process.env.MAX_VALIDITY_SECONDS ? { maxValiditySeconds: Number(process.env.MAX_VALIDITY_SECONDS) } : {}),
  network: TESTNET.id,
  asset: TESTNET.token.address,
  onDelivered: async (_ref, response) => console.log('delivered:', await response.text()),
});

// For this script the "developer" key is made on the spot. In real use it is
// created once, kept away from the agent, and only its public half lives here.
const developer = generateKeyPairSync('ed25519');
// TEST ONLY: with --crash-after-intent the process exits the instant the intent
// to pay is on disk, before anything is signed or sent.
const crashAfterIntent = process.argv.includes('--crash-after-intent');
// With --data the request is a POST with that body, and the body is part of the purchase.
const dataAt = process.argv.indexOf('--data');
const data = dataAt === -1 ? undefined : process.argv[dataAt + 1];
if (dataAt !== -1 && data === undefined) throw new Error('--data needs the body, as JSON text');
const engine = new Engine({
  ledger,
  provider: adapter,
  developerPublicKey: developer.publicKey,
  submitTimeoutMs: 60_000,
  ...(crashAfterIntent
    ? {
        testCrashAfterIntent: () => {
          console.log('crash switch: the intent is on disk and nothing has been sent. Exiting now.');
          process.exit(86);
        },
      }
    : {}),
});

const show = () => {
  for (const p of ledger.all()) {
    console.log(`\npayment ${p.id}  ${p.state}  ${p.verifiedRef ? `verified transaction ${p.verifiedRef}` : (p.providerRef ?? '')}`);
    console.log(`  delivered: ${p.delivered ? 'yes' : 'no'}${paidNotDelivered(p) ? '   <-- PAID, NOT DELIVERED (nothing fetches it again yet)' : ''}`);
    for (const e of p.history) {
      // A line with a `kind` is a fact about the payment; it does not move it.
      const what = e.kind ? `(${e.kind})`.padEnd(24) : `${(e.from ?? '-').padEnd(10)} -> ${e.to.padEnd(10)}`;
      console.log(`  #${e.seq} ${e.at} ${what} ${e.source.padEnd(8)} ${e.providerRef ?? e.note ?? ''}`);
    }
  }
};

if (!process.argv.includes('--recover')) {
  const policy = signPolicy(
    {
      id: 'pol_live_test',
      version: 1,
      agentId: 'live-test-agent',
      asset: 'USDC',
      maxPerPayment: '10000', // 0.01 USDC
      maxTotal: '50000', //     0.05 USDC
      allowedDestinations: [payTo],
      notBefore: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    developer.privateKey,
  );
  if (data === undefined) {
    console.log(`paying 0.01 test USDC from ${buyer.address} to ${payTo} for ${resource}`);
    const result = await engine.pay(
      { idempotencyKey: randomUUID(), agentId: 'live-test-agent', destination: payTo, amount: '10000', asset: 'USDC', resource },
      policy,
    );
    console.log(`after pay(): ${result.payment.state}${result.reason ? `  (${result.reason})` : ''}`);
  } else {
    // A POST: the seller is asked its price with the same body, and the engine pays at most 0.01.
    const body = new TextEncoder().encode(data);
    console.log(`paying at most 0.01 test USDC from ${buyer.address} for POST ${resource} with a body of ${body.length} bytes (sha256 ${createHash('sha256').update(body).digest('hex')})`);
    const result = await engine.payIntent({ agentId: 'live-test-agent', asset: 'USDC', resource, maxAmount: '10000', method: 'POST', body, contentType: 'application/json' }, policy);
    console.log(`after payIntent(): ${result.outcome}${result.payment ? `, payment ${result.payment.state}` : ''}${result.reason ? `  (${result.reason})` : ''}`);
  }
}

// Poll the chain until every payment is final, or about seven minutes pass.
for (let i = 0; i < 85 && ledger.all().some((p) => !TERMINAL.has(p.state)); i++) {
  await engine.recover();
  if (ledger.all().some((p) => !TERMINAL.has(p.state))) await new Promise((r) => setTimeout(r, 5000));
}
show();
ledger.close();
