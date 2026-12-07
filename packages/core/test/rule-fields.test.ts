/**
 * A signed rule with a field this code does not know is not used.
 *
 * A rule is a list of limits. A field this version has never heard of may be
 * a limit a later version enforces, and a limit that is ignored is a wider
 * rule than the one that was signed. So the engine pays nothing under such a
 * rule, the file is not loaded, and the reason names the field.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  Engine,
  Ledger,
  loadPolicyForStart,
  MockProvider,
  PolicyNotUsable,
  readSignedPolicy,
  signPolicy,
  verifyPolicy,
  type PaymentRequest,
  type Policy,
  type SignedPolicy,
} from '../src/index.ts';

const developer = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const SERVICE = '0xServiceWallet';
const NOW = new Date('2026-12-03T00:00:00Z');

const basePolicy = (): Policy => ({
  id: 'pol_fields',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '2000000',
  maxTotal: '5000000',
  allowedDestinations: [SERVICE],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
});

/** A rule with more in it than the fields of `Policy`, signed by the developer all the same. */
const signedWith = (extra: Record<string, unknown>, key = developer.privateKey): SignedPolicy =>
  signPolicy({ ...basePolicy(), ...extra } as Policy, key);

const request = (over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: SERVICE,
  amount: '1000000',
  asset: 'USDC',
  ...over,
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'rule-fields-'));
  const ledger = new Ledger(join(dir, 'test.ledger.jsonl'));
  const provider = new MockProvider();
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30, now: () => NOW });
  return { dir, ledger, provider, engine };
}

const reasonFor = (signed: SignedPolicy, key = developer.publicKey): string => {
  const decision = verifyPolicy(signed, key, NOW, 0);
  assert.equal(decision.allowed, false, 'the rule was accepted');
  return decision.allowed ? '' : decision.reason;
};

test('a rule with only the fields this code knows is used as before', async () => {
  const { engine, provider } = setup();
  assert.deepEqual(verifyPolicy(signedWith({}), developer.publicKey, NOW, 0), { allowed: true });
  const { payment } = await engine.pay(request(), signedWith({}));
  assert.equal(payment.state, 'completed');
  assert.equal(provider.submitCalls, 1);
});

test('the engine pays nothing under a rule with a field it does not know, and says which field', async () => {
  const { engine, provider, ledger } = setup();
  const rule = signedWith({ holdAbove: '500000' });
  const { payment, reason } = await engine.pay(request(), rule);
  assert.equal(payment.state, 'rejected');
  assert.match(reason!, /does not know/);
  assert.match(reason!, /holdAbove/);
  assert.equal(provider.submitCalls, 0);
  // Nothing was authorised under it, so it counts for nothing: not against a total, not as a version used.
  assert.equal(payment.policyId, undefined);
  assert.equal(ledger.highestPolicyVersion('pol_fields'), 0);
});

test('paying up to a maximum under such a rule is rejected the same way', async () => {
  const { engine, provider } = setup();
  provider.price = { amount: '1000000', destination: SERVICE };
  const result = await engine.payUpTo(
    { idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: 'https://seller.test/report', maxAmount: '2000000' },
    signedWith({ holdAbove: '500000' }),
  );
  assert.equal(result.payment?.state, 'rejected');
  assert.match(result.reason!, /does not know.*holdAbove/);
  assert.equal(provider.submitCalls, 0);
});

test('whatever the unknown field holds, the rule is not used: a limit, a flag, nothing at all', () => {
  for (const value of ['1', 0, false, null, [], {}, '']) {
    assert.match(reasonFor(signedWith({ somethingNew: value })), /does not know.*somethingNew/, JSON.stringify(value));
  }
});

test('a field is not known for sharing a name with something every object has', () => {
  for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.match(reasonFor(signedWith({ [name]: 1 })), new RegExp(`does not know.*${name}`), name);
  }
  // As a file would hold it: JSON gives an object a field of its own with this name.
  const parsed = JSON.parse('{"__proto__": "1"}') as Record<string, unknown>;
  assert.match(reasonFor(signedWith(parsed)), /does not know.*__proto__/);
});

test('every unknown field is named, in order, and a name is cut short and cleaned before it is shown', () => {
  const several = reasonFor(signedWith({ zebra: 1, alpha: 2 }));
  assert.match(several, /alpha.*zebra/);

  const long = 'x'.repeat(300);
  const shown = reasonFor(signedWith({ [long]: 1 }));
  assert.ok(!shown.includes('x'.repeat(41)), 'a long name was shown whole');
  assert.match(shown, /x{40}/);

  const odd = reasonFor(signedWith({ 'new\nline\u001b[31m': 1 }));
  assert.ok(!/[\n\u001b]/.test(odd), 'a control character was shown');
  assert.match(odd, /new\?line/);

  const many = reasonFor(signedWith(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field${String(i).padStart(2, '0')}`, 1]))));
  assert.match(many, /field00/);
  assert.ok(!many.includes('field29'), 'thirty names were listed');
  assert.match(many, /and \d+ more/);
});

test('the signature is checked first: an unknown field in a rule nobody signed is not what is reported', () => {
  assert.match(reasonFor(signedWith({ holdAbove: '1' }, stranger.privateKey)), /signature/);

  // Added after signing: the signature no longer covers the rule.
  const edited = signedWith({});
  (edited.policy as unknown as Record<string, unknown>).holdAbove = '1';
  assert.match(reasonFor(edited), /signature/);
});

test('a field that is known cannot be lost among unknown ones: an expired rule with one still says the field', () => {
  // Whichever is said, the rule is not used. This holds the order, so the message does not change by accident.
  const expired = signPolicy({ ...basePolicy(), expiresAt: '2026-06-01T00:00:00Z', holdAbove: '1' } as Policy, developer.privateKey);
  assert.match(reasonFor(expired), /does not know.*holdAbove/);
});

test('a rule file with a field this code does not know is not loaded, so a server does not start with it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rule-fields-file-'));
  const policyPath = join(dir, 'policy.json');
  const publicKeyPath = join(dir, 'public-key.pem');
  writeFileSync(publicKeyPath, developer.publicKey.export({ type: 'spki', format: 'pem' }));

  writeFileSync(policyPath, JSON.stringify(signedWith({})));
  assert.equal(readSignedPolicy(policyPath).policy.id, 'pol_fields');
  assert.equal(loadPolicyForStart({ policyPath, publicKeyPath, now: NOW }).signedPolicy.policy.version, 1);

  writeFileSync(policyPath, JSON.stringify(signedWith({ holdAbove: '500000' })));
  const refusal = (error: unknown) => error instanceof PolicyNotUsable && /does not know/.test(error.message) && /holdAbove/.test(error.message);
  assert.throws(() => readSignedPolicy(policyPath), refusal);
  assert.throws(() => loadPolicyForStart({ policyPath, publicKeyPath, now: NOW }), refusal);
});

test('what stands beside the rule in its file is not part of the rule, and is not signed: it changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rule-fields-file-'));
  const policyPath = join(dir, 'policy.json');
  writeFileSync(policyPath, JSON.stringify({ ...signedWith({}), comment: 'made on a Tuesday' }));
  const read = readSignedPolicy(policyPath);
  assert.deepEqual(verifyPolicy(read, developer.publicKey, NOW, 0), { allowed: true });
});
