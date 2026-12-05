/**
 * End-to-end demonstration against the mock provider.
 *
 *   An agent is asked to buy a report. A developer-signed policy caps what it
 *   may spend and where. The provider executes the payment but never answers.
 *   The process "restarts", asks the provider what happened, and recovers
 *   without paying twice. The agent then tries to pay an address that is not
 *   on the list and is refused.
 *
 * Run:  npm run demo
 */
import { generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';
import { Engine, Ledger, MockProvider, paidNotDelivered, signPolicy } from '@withanchor/core';

const LEDGER_PATH = 'demo.ledger.jsonl';
rmSync(LEDGER_PATH, { force: true });

const usdc = (units: string) => `${(Number(units) / 1e6).toFixed(2)} USDC`;
const step = (n: number, text: string) => console.log(`\n${n}. ${text}`);

// The developer signs a policy. In real use this key lives nowhere near the agent.
const developer = generateKeyPairSync('ed25519');
const REPORT_SERVICE = '0xReportService';
const policy = signPolicy(
  {
    id: 'pol_research_agent',
    version: 1,
    agentId: 'research-agent',
    asset: 'USDC',
    maxPerPayment: '2000000',
    maxTotal: '5000000',
    allowedDestinations: [REPORT_SERVICE],
    notBefore: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  },
  developer.privateKey,
);

const provider = new MockProvider();
const start = () => {
  const ledger = new Ledger(LEDGER_PATH);
  return { ledger, engine: new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 200 }) };
};

step(1, `Policy signed by the developer: up to ${usdc(policy.policy.maxPerPayment)} per payment, ${usdc(policy.policy.maxTotal)} in total, to ${REPORT_SERVICE} only.`);

let { ledger, engine } = start();

step(2, 'The agent pays 1.50 USDC for a report. The provider executes it but never answers.');
provider.fault = 'timeout_after_execute';
const purchase = { idempotencyKey: 'task-42-report', agentId: 'research-agent', destination: REPORT_SERVICE, amount: '1500000', asset: 'USDC' };
const first = await engine.pay(purchase, policy);
console.log(`   state: ${first.payment.state}  (${first.reason})`);

step(3, 'The agent, impatient, asks again with the same idempotency key.');
const again = await engine.pay(purchase, policy);
console.log(`   replayed: ${again.replayed}, state: ${again.payment.state}, provider calls so far: ${provider.submitCalls}`);

step(4, 'The process restarts and reloads the ledger from disk.');
ledger.close();
provider.fault = 'none';
({ ledger, engine } = start());
console.log(`   reloaded state: ${ledger.findByKey('task-42-report')!.state}`);

step(5, 'Recovery asks the provider what happened. It does not send anything.');
await engine.recover();
const recovered = ledger.findByKey('task-42-report')!;
console.log(`   state: ${recovered.state} (source: ${recovered.history.at(-1)!.source})`);
console.log(`   provider submit calls: ${provider.submitCalls}, duplicate payments: ${provider.duplicatePayments()}`);
console.log(`   delivered: ${recovered.delivered ? 'yes' : 'no'}${paidNotDelivered(recovered) ? '  (paid, not delivered: the answer never arrived, and nothing fetches it again yet)' : ''}`);

step(6, 'A compromised agent tries to send 1.00 USDC to an address that is not on the list.');
const theft = await engine.pay({ idempotencyKey: 'task-43', agentId: 'research-agent', destination: '0xAttacker', amount: '1000000', asset: 'USDC' }, policy);
console.log(`   state: ${theft.payment.state}  (${theft.reason})`);

step(7, 'Operational ledger for the report payment:');
for (const e of recovered.history) {
  // A line with a `kind` is a fact about the payment; it does not move it.
  const what = e.kind ? `(${e.kind})`.padEnd(24) : `${(e.from ?? '-').padEnd(10)} -> ${e.to.padEnd(10)}`;
  console.log(`   #${e.seq}  ${what} ${e.source.padEnd(8)} ${e.providerRef ?? e.note ?? ''}`);
}
ledger.close();
