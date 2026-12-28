/**
 * A rule that may pay any seller.
 *
 * A rule lists the addresses that may be paid. A rule may say instead
 * `anySeller: true`: then the address is not asked about, and the list may
 * be empty. Nothing else about the rule changes. So each limit a rule has is
 * tried here under an open rule: the agent, the asset, the most for one
 * payment, the most in all, the dates, the amount above which a person
 * approves, the assets paid where funds are real, and the version.
 *
 * A rule without the field, or with `anySeller: false`, means what a rule
 * meant before there was one.
 *
 * The networks are made up and the provider is the mock. Nothing is signed
 * for a real network by anything in this file.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_APPROVAL_SECONDS,
  Engine,
  evaluate,
  Ledger,
  loadPolicyForStart,
  MockProvider,
  PolicyNotUsable,
  readSignedPolicy,
  signApproval,
  signPolicy,
  verifyPolicy,
  type Approval,
  type Network,
  type Payment,
  type PaymentRequest,
  type Policy,
  type SignedPolicy,
} from '../src/index.ts';

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };
const LISTED = '0xServiceWallet';
const STRANGER = '0xNobodyNamedThis';
const ANOTHER = '0xNorThisOne';
const REPORT = 'https://seller.test/report';
const NOW = new Date('2026-12-26T12:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const developer = generateKeyPairSync('ed25519');
const somebodyElse = generateKeyPairSync('ed25519');

/** A rule that may pay any seller: 2.00 a payment, 5.00 in all, and nobody on its list. */
const open = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_open',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '2000000',
  maxTotal: '5000000',
  anySeller: true,
  allowedDestinations: [],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  ...over,
});
/** The same limits with a list of one, and no word about any seller. */
const closed = (over: Partial<Policy> = {}): Policy => {
  const { anySeller: _none, ...rest } = open({ id: 'pol_closed', allowedDestinations: [LISTED] });
  return { ...rest, ...over };
};
const signed = (policy: Policy, key = developer.privateKey): SignedPolicy => signPolicy(policy, key);

const request = (amount: string, over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: STRANGER,
  amount,
  asset: 'USDC',
  resource: REPORT,
  ...over,
});

function setup(options: { network?: Network; now?: () => Date } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'any-seller-'));
  const ledger = new Ledger(join(dir, 'test.ledger.jsonl'), options.network ?? TESTNET);
  const provider = new MockProvider();
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30, now: options.now ?? (() => NOW) });
  return { dir, ledger, provider, engine };
}

const refusal = (decision: ReturnType<typeof evaluate>): string => {
  assert.equal(decision.allowed, false, 'it was allowed');
  return decision.allowed ? '' : decision.reason;
};

// ---------- who may be paid ----------

test('an open rule pays an address that is on no list, and another, with nothing on its list at all', async () => {
  assert.deepEqual(verifyPolicy(signed(open()), developer.publicKey, NOW, 0), { allowed: true });
  assert.deepEqual(evaluate(open(), request('1000000'), []), { allowed: true });

  const { engine, provider } = setup();
  const first = await engine.pay(request('1000000'), signed(open()));
  assert.equal(first.payment.state, 'completed', first.reason);
  assert.equal(first.payment.request.destination, STRANGER);
  const second = await engine.pay(request('1000000', { destination: ANOTHER }), signed(open()));
  assert.equal(second.payment.state, 'completed', second.reason);
  assert.equal(provider.submitCalls, 2);
});

test('an open rule may keep a list: an address on it and one off it are both paid', () => {
  const withList = open({ allowedDestinations: [LISTED] });
  assert.deepEqual(evaluate(withList, request('1', { destination: LISTED }), []), { allowed: true });
  assert.deepEqual(evaluate(withList, request('1', { destination: STRANGER }), []), { allowed: true });
});

test('a rule with a list is unchanged: without the field, and with it false, only an address on the list is paid', async () => {
  for (const rule of [closed(), closed({ anySeller: false })]) {
    assert.deepEqual(verifyPolicy(signed(rule), developer.publicKey, NOW, 0), { allowed: true });
    assert.deepEqual(evaluate(rule, request('1000000', { destination: LISTED }), []), { allowed: true });
    assert.match(refusal(evaluate(rule, request('1000000'), [])), /destination 0xNobodyNamedThis is not on the allowed list/);

    const { engine, provider } = setup();
    const refused = await engine.pay(request('1000000'), signed(rule));
    assert.equal(refused.payment.state, 'rejected');
    assert.match(refused.reason!, /not on the allowed list/);
    assert.equal(provider.submitCalls, 0);
    assert.equal((await engine.pay(request('1000000', { destination: LISTED }), signed(rule))).payment.state, 'completed');
  }
});

test('a rule with an empty list and no word about any seller pays nobody', () => {
  for (const rule of [closed({ allowedDestinations: [] }), closed({ allowedDestinations: [], anySeller: false })]) {
    assert.match(refusal(evaluate(rule, request('1'), [])), /not on the allowed list/);
    assert.match(refusal(evaluate(rule, request('1', { destination: LISTED }), [])), /not on the allowed list/);
  }
});

test('only the word true opens a rule: anything else in its place is refused, and never read as true', async () => {
  for (const value of ['true', 'yes', 1, 0, null, [], {}, '']) {
    const odd = { ...closed(), anySeller: value } as unknown as Policy;
    const shown = JSON.stringify(value);

    // The rule is not used at all, by the check every payment starts with.
    const usable = verifyPolicy(signed(odd), developer.publicKey, NOW, 0);
    assert.equal(usable.allowed, false, shown);
    assert.match(usable.allowed ? '' : usable.reason, /anySeller is not true or false/, shown);

    // And the recipient check, asked on its own, does not take it for true.
    assert.match(refusal(evaluate(odd, request('1'), [])), /not on the allowed list/, shown);

    const { engine, provider } = setup();
    const result = await engine.pay(request('1'), signed(odd));
    assert.equal(result.payment.state, 'rejected', shown);
    assert.match(result.reason!, /anySeller is not true or false/, shown);
    assert.equal(provider.submitCalls, 0, shown);
  }
});

test('the rule file is read the same way: true and false are a rule, anything else is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'any-seller-file-'));
  const policyPath = join(dir, 'policy.json');
  const publicKeyPath = join(dir, 'public-key.pem');
  writeFileSync(publicKeyPath, developer.publicKey.export({ type: 'spki', format: 'pem' }));

  for (const rule of [open(), open({ allowedDestinations: [LISTED] }), closed({ anySeller: false })]) {
    writeFileSync(policyPath, JSON.stringify(signed(rule)));
    assert.equal(readSignedPolicy(policyPath).policy.anySeller, rule.anySeller);
    assert.equal(loadPolicyForStart({ policyPath, publicKeyPath, now: NOW }).signedPolicy.policy.id, rule.id);
  }
  for (const value of ['true', 1, null, []]) {
    writeFileSync(policyPath, JSON.stringify(signed({ ...closed(), anySeller: value } as unknown as Policy)));
    const notARule = (error: unknown) => error instanceof PolicyNotUsable && /is not a signed policy/.test(error.message);
    assert.throws(() => readSignedPolicy(policyPath), notARule, JSON.stringify(value));
    assert.throws(() => loadPolicyForStart({ policyPath, publicKeyPath, now: NOW }), notARule, JSON.stringify(value));
  }
});

test('the signature covers the word: a rule with a list cannot be opened after it was signed, by anyone but the developer', async () => {
  // Added to a signed rule: the signature no longer stands.
  const edited = signed(closed());
  (edited.policy as Policy).anySeller = true;
  const afterEdit = verifyPolicy(edited, developer.publicKey, NOW, 0);
  assert.match(afterEdit.allowed ? '' : afterEdit.reason, /signature is not valid/);

  // Signed again by somebody else: not the developer's rule.
  const resigned = signed(closed({ anySeller: true }), somebodyElse.privateKey);
  const afterResign = verifyPolicy(resigned, developer.publicKey, NOW, 0);
  assert.match(afterResign.allowed ? '' : afterResign.reason, /signature is not valid/);

  const { engine, provider } = setup();
  for (const rule of [edited, resigned]) {
    const result = await engine.pay(request('1'), rule);
    assert.equal(result.payment.state, 'rejected');
    assert.match(result.reason!, /signature is not valid/);
  }
  assert.equal(provider.submitCalls, 0);

  // Taken out of an open rule, or turned to false: that does not stand either.
  for (const change of [(p: Policy) => delete p.anySeller, (p: Policy) => (p.anySeller = false)]) {
    const narrowed = signed(open());
    change(narrowed.policy);
    assert.equal(verifyPolicy(narrowed, developer.publicKey, NOW, 0).allowed, false);
  }
});

test('an older open rule cannot be brought back once a newer rule with a list was used', async () => {
  const { engine, provider } = setup();
  const was = signed(open({ id: 'pol_one', version: 1 }));
  const is = signed(closed({ id: 'pol_one', version: 2 }));
  assert.equal((await engine.pay(request('1'), was)).payment.state, 'completed');
  assert.equal((await engine.pay(request('1', { destination: LISTED }), is)).payment.state, 'completed');

  const back = await engine.pay(request('1'), was);
  assert.equal(back.payment.state, 'rejected');
  assert.match(back.reason!, /older than version 2 already used/);
  assert.equal((await engine.pay(request('1'), is)).payment.state, 'rejected', 'the newer rule paid an address off its list');
  assert.equal(provider.submitCalls, 2);
});

// ---------- every other limit, under an open rule ----------

test('under an open rule: another agent and another asset are refused', () => {
  assert.match(refusal(evaluate(open(), request('1', { agentId: 'agent_2' }), [])), /different agent/);
  assert.match(refusal(evaluate(open(), request('1', { asset: 'OUSD' }), [])), /asset OUSD is not allowed/);
});

test('under an open rule: the most for one payment holds, to the unit', async () => {
  assert.deepEqual(evaluate(open(), request('2000000'), []), { allowed: true });
  assert.match(refusal(evaluate(open(), request('2000001'), [])), /above the per-payment limit/);
  assert.match(refusal(evaluate(open(), request('0'), [])), /greater than zero/);
  assert.match(refusal(evaluate(open(), request('1.5'), [])), /non-negative integer/);

  const { engine, provider } = setup();
  const over = await engine.pay(request('2000001'), signed(open()));
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /above the per-payment limit/);
  assert.equal(provider.submitCalls, 0);
});

test('under an open rule: the most in all holds, counted across every address paid', async () => {
  const { engine, provider, ledger } = setup();
  // 2.00 to one stranger, 2.00 to another, 1.00 to a third: 5.00, the whole of it.
  for (const [amount, destination] of [['2000000', STRANGER], ['2000000', ANOTHER], ['1000000', '0xAThird']] as const) {
    assert.equal((await engine.pay(request(amount, { destination }), signed(open()))).payment.state, 'completed');
  }
  for (const destination of [STRANGER, '0xAFourth']) {
    const over = await engine.pay(request('1', { destination }), signed(open()));
    assert.equal(over.payment.state, 'rejected');
    assert.match(over.reason!, /would exceed the total budget/);
  }
  assert.equal(provider.submitCalls, 3);

  // A payment whose money may have moved counts, to whoever it was.
  const maybe: Payment = { ...ledger.all()[0]!, state: 'unknown' };
  assert.match(refusal(evaluate(open({ maxTotal: '2000000' }), request('1', { destination: ANOTHER }), [maybe])), /would exceed the total budget/);
});

test('under an open rule: the dates hold', async () => {
  const before = verifyPolicy(signed(open({ notBefore: '2026-12-27T00:00:00Z' })), developer.publicKey, NOW, 0);
  assert.match(before.allowed ? '' : before.reason, /not valid yet/);
  const after = verifyPolicy(signed(open({ expiresAt: '2026-12-26T12:00:00.000Z' })), developer.publicKey, NOW, 0);
  assert.match(after.allowed ? '' : after.reason, /has expired/);

  const { engine, provider } = setup();
  const late = await engine.pay(request('1'), signed(open({ expiresAt: '2026-12-26T11:59:59Z' })));
  assert.equal(late.payment.state, 'rejected');
  assert.match(late.reason!, /has expired/);
  const early = await engine.pay(request('1'), signed(open({ notBefore: '2026-12-26T12:00:01Z' })));
  assert.equal(early.payment.state, 'rejected');
  assert.match(early.reason!, /not valid yet/);
  assert.equal(provider.submitCalls, 0);
});

test('under an open rule: above the approval amount a person approves, for that one address and amount, once', async () => {
  const rule = open({ approveAbove: '500000' });
  const approvalFor = (over: Partial<Approval> = {}) =>
    signApproval(
      {
        id: `apr_${randomUUID()}`,
        policyId: rule.id,
        policyVersion: rule.version,
        network: TESTNET.id,
        resource: REPORT,
        destination: STRANGER,
        amount: '1000000',
        asset: 'USDC',
        approvedAt: NOW.toISOString(),
        expiresAt: later(DEFAULT_APPROVAL_SECONDS).toISOString(),
        ...over,
      },
      developer.privateKey,
    );
  const { engine, provider } = setup();

  // At the amount: paid. One unit above: a person is needed.
  assert.equal((await engine.pay(request('500000'), signed(rule))).payment.state, 'completed');
  const held = await engine.pay(request('1000000'), signed(rule));
  assert.equal(held.payment.state, 'rejected');
  assert.equal(held.approvalNeeded, true);
  assert.equal(provider.submitCalls, 1);

  // An approval for another address, or another amount, is not one for this payment.
  for (const wrong of [approvalFor({ destination: ANOTHER }), approvalFor({ amount: '999999' }), approvalFor({ resource: 'https://seller.test/other' })]) {
    const still = await engine.pay(request('1000000', { approval: wrong }), signed(rule));
    assert.equal(still.payment.state, 'rejected');
    assert.equal(still.approvalNeeded, true);
  }
  assert.equal(provider.submitCalls, 1);

  // The approval for this payment pays it once.
  const yes = approvalFor();
  const paid = await engine.pay(request('1000000', { approval: yes }), signed(rule));
  assert.equal(paid.payment.state, 'completed', paid.reason);
  assert.equal(paid.payment.approvalId, yes.approval.id);
  const again = await engine.pay(request('1000000', { approval: yes }), signed(rule));
  assert.equal(again.payment.state, 'rejected');
  assert.match(again.reason!, /already been used/);
  assert.equal(provider.submitCalls, 2);

  // And an approval never lifts another limit of an open rule.
  const big = approvalFor({ amount: '2000001' });
  const over = await engine.pay(request('2000001', { approval: big }), signed(rule));
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /above the per-payment limit/);
});

test('under an open rule, where funds are real: its own limits hold to the unit, for one payment and in all, and no other limit does', async () => {
  // 5 USDC a payment and 100 in all. Anybody may be paid, so what the rule states is all there is.
  const [maxPerPayment, maxTotal] = ['5000000', '100000000'];
  const wide = signed(open({ maxPerPayment, maxTotal }));
  const { engine, provider } = setup({ network: MAINNET });

  const over = await engine.pay(request('5000001'), wide);
  assert.equal(over.payment.state, 'rejected');
  assert.equal(over.reason, 'amount is above the per-payment limit');
  assert.equal(provider.submitCalls, 0);

  // Up to the total, each to an address of its own. Then nothing more, to anyone.
  const payments = 20;
  for (let i = 0; i < payments; i++) {
    const paid = await engine.pay(request(maxPerPayment, { destination: `0xSeller${i}` }), wide);
    assert.equal(paid.payment.state, 'completed', `payment ${i + 1}: ${paid.reason}`);
  }
  const past = await engine.pay(request('1', { destination: '0xOneMore' }), wide);
  assert.equal(past.payment.state, 'rejected');
  assert.equal(past.reason, 'amount would exceed the total budget');
  assert.equal(provider.submitCalls, payments);
});

test('paying up to a maximum under an open rule: whoever the seller names is paid, within the limits', async () => {
  const { engine, provider } = setup();
  provider.price = { amount: '1000000', destination: STRANGER };
  const ask = { idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: REPORT, maxAmount: '2000000' };
  const paid = await engine.payUpTo(ask, signed(open()));
  assert.equal(paid.payment?.state, 'completed', paid.reason);
  assert.equal(paid.payment?.request.destination, STRANGER);

  // The same seller, the same price, under a rule with a list it is not on: refused, as before.
  const refused = await engine.payUpTo({ ...ask, idempotencyKey: randomUUID() }, signed(closed()));
  assert.equal(refused.payment?.state, 'rejected');
  assert.match(refused.reason!, /not on the allowed list/);

  // And a price above the rule's most for one payment is refused under the open rule too.
  provider.price = { amount: '2000001', destination: STRANGER };
  const dear = await engine.payUpTo({ ...ask, idempotencyKey: randomUUID(), maxAmount: '3000000' }, signed(open()));
  assert.equal(dear.payment?.state, 'rejected');
  assert.match(dear.reason!, /above the per-payment limit/);
  assert.equal(provider.submitCalls, 1);
});

test('a version from before this field does not use such a rule: the field is one it does not know', async () => {
  const { RULE_FIELDS, unknownFieldsProblem } = await import('../src/rulefields.ts');
  // The fields of a rule as 0.1.0 and 0.2.0-beta.1 list them. A rule is refused by the check below in both.
  const BEFORE = {
    id: true,
    version: true,
    agentId: true,
    asset: true,
    maxPerPayment: true,
    maxTotal: true,
    approveAbove: true,
    approvalLastsSeconds: true,
    allowedDestinations: true,
    notBefore: true,
    expiresAt: true,
  } as const;
  for (const rule of [open(), open({ allowedDestinations: [LISTED] }), closed({ anySeller: false })]) {
    assert.equal(unknownFieldsProblem(rule), undefined, 'this version knows every field');
    assert.equal(
      unknownFieldsProblem(rule, 'the rule', BEFORE),
      'the rule has a field this version does not know: anySeller. A field that is not understood may be a limit, so the rule is not used.',
    );
  }
  // A rule that lists its sellers and says nothing more is read by both.
  assert.equal(unknownFieldsProblem(closed(), 'the rule', BEFORE), undefined);
  // And the one name is all this version added.
  assert.deepEqual(Object.keys(RULE_FIELDS).filter((name) => !Object.hasOwn(BEFORE, name)), ['anySeller']);
});
