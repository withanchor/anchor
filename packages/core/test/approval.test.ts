/**
 * Approval above a set amount.
 *
 * A rule may say `approveAbove`. A payment above it is not paid on the rule
 * alone: it needs an approval, which is a small document for that one
 * payment, signed with the key the rule is signed with. The first ask ends
 * `rejected` like any payment the rule does not allow. A person approves at
 * a terminal, and the next ask, which is a new payment, carries the
 * approval. An approval pays once.
 *
 * There is no new state. Every payment here moves along the transitions
 * that were there before, and the last test holds the table itself.
 *
 * The networks are made up and the provider is the mock, as in the hard-cap
 * tests. Nothing is signed for a real network by anything in this file.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkLedger,
  COUNTS_AS_SPENT,
  DEFAULT_APPROVAL_SECONDS,
  Engine,
  evaluate,
  HARD_CAPS,
  Ledger,
  MockProvider,
  signApproval,
  signPolicy,
  TERMINAL,
  TRANSITIONS,
  verifyApproval,
  verifyPolicy,
  type Approval,
  type LedgerEvent,
  type Network,
  type PaymentRequest,
  type Policy,
  type SignedApproval,
  type SignedPolicy,
} from '../src/index.ts';

const TESTNET: Network = { id: 'test:practice', realFunds: false };
const MAINNET: Network = { id: 'test:real', realFunds: true };
const SERVICE = '0xServiceWallet';
const OTHER_SERVICE = '0xOtherServiceWallet';
const REPORT = 'https://seller.test/report';
const NOW = new Date('2026-12-07T12:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const developer = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_approval',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '2000000', // 2.00
  maxTotal: '5000000', //      5.00
  approveAbove: '500000', //   0.50
  allowedDestinations: [SERVICE, OTHER_SERVICE],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  ...over,
});
const rule = (over: Partial<Policy> = {}): SignedPolicy => signPolicy(policy(over), developer.privateKey);

const request = (amount: string, over: Partial<PaymentRequest> = {}): PaymentRequest => ({
  idempotencyKey: randomUUID(),
  agentId: 'agent_1',
  destination: SERVICE,
  amount,
  asset: 'USDC',
  resource: REPORT,
  ...over,
});

/** What a person approved: one payment of 1.00 to the service for the report, good for the default time. */
const approvalOf = (over: Partial<Approval> = {}): Approval => ({
  id: `apr_${randomUUID()}`,
  policyId: 'pol_approval',
  policyVersion: 1,
  network: TESTNET.id,
  resource: REPORT,
  destination: SERVICE,
  amount: '1000000',
  asset: 'USDC',
  approvedAt: NOW.toISOString(),
  expiresAt: later(DEFAULT_APPROVAL_SECONDS).toISOString(),
  ...over,
});
const approved = (over: Partial<Approval> = {}, key = developer.privateKey): SignedApproval => signApproval(approvalOf(over), key);

function setup(options: { network?: Network; now?: () => Date; path?: string } = {}) {
  const path = options.path ?? join(mkdtempSync(join(tmpdir(), 'approval-')), 'test.ledger.jsonl');
  const ledger = new Ledger(path, options.network ?? TESTNET);
  const provider = new MockProvider();
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30, now: options.now ?? (() => NOW) });
  return { path, ledger, provider, engine };
}

const eventsOf = (path: string): LedgerEvent[] =>
  readFileSync(path, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as LedgerEvent)
    .filter((event) => event.paymentId !== undefined);

// ---------- the field ----------

test('a rule without approveAbove needs no approval, whatever the amount', async () => {
  const { engine, provider } = setup();
  const { approveAbove: _none, ...plain } = policy();
  const result = await engine.pay(request('2000000'), signPolicy(plain, developer.privateKey));
  assert.equal(result.payment.state, 'completed');
  assert.equal(result.approvalNeeded, undefined);
  assert.equal(provider.submitCalls, 1);
});

test('at the threshold: an amount equal to approveAbove is paid, and one unit above it is not', async () => {
  const { engine, provider, ledger } = setup();
  const at = await engine.pay(request('500000'), rule());
  assert.equal(at.payment.state, 'completed');
  assert.equal(at.payment.approvalId, undefined);

  const above = await engine.pay(request('500001'), rule());
  assert.equal(above.payment.state, 'rejected');
  assert.equal(above.approvalNeeded, true);
  assert.match(above.reason!, /500001.*above 500000/);
  assert.match(above.reason!, /approv/);
  assert.equal(provider.submitCalls, 1, 'the provider was asked to pay something that needed an approval');
  // A refusal is not money that may have moved.
  assert.ok(!COUNTS_AS_SPENT.has(ledger.get(above.payment.id)!.state));
});

test('approveAbove of zero: every payment needs an approval', async () => {
  const { engine, provider } = setup();
  const result = await engine.pay(request('1'), rule({ approveAbove: '0' }));
  assert.equal(result.payment.state, 'rejected');
  assert.equal(result.approvalNeeded, true);
  assert.equal(provider.submitCalls, 0);
});

test('a rule whose approval fields are not what they should be is not used at all', () => {
  const refused = (over: Record<string, unknown>, why: RegExp) => {
    const decision = verifyPolicy(signPolicy({ ...policy(), ...over } as Policy, developer.privateKey), developer.publicKey, NOW, 0);
    assert.equal(decision.allowed, false, JSON.stringify(over));
    assert.match(decision.allowed ? '' : decision.reason, why, JSON.stringify(over));
  };
  for (const value of ['0.5', '-1', '', 'half', 500000, null, '1e6']) refused({ approveAbove: value }, /approveAbove/);
  for (const value of [0, -1, 1.5, '900', null, Number.MAX_SAFE_INTEGER + 2]) refused({ approvalLastsSeconds: value }, /approvalLastsSeconds/);
  assert.deepEqual(verifyPolicy(rule({ approvalLastsSeconds: 60 }), developer.publicKey, NOW, 0), { allowed: true });
});

// ---------- the first ask ----------

test('above the amount with no approval: nothing is sent, and the record says what was asked', async () => {
  const { engine, provider, path } = setup();
  const asked = request('1000000');
  const result = await engine.pay(asked, rule());
  assert.equal(result.payment.state, 'rejected');
  assert.equal(result.approvalNeeded, true);
  assert.equal(provider.submitCalls, 0);
  // What a person needs in order to approve it is in the ledger, under the payment's id.
  assert.deepEqual(result.payment.request, asked);
  assert.deepEqual(
    eventsOf(path).map((event) => [event.from, event.to]),
    [
      [null, 'created'],
      ['created', 'rejected'],
    ],
  );
});

test('a refusal for another reason does not ask for an approval', async () => {
  const { engine } = setup();
  const tooMuch = await engine.pay(request('2000001'), rule());
  assert.equal(tooMuch.payment.state, 'rejected');
  assert.equal(tooMuch.approvalNeeded, undefined);
  const elsewhere = await engine.pay(request('1000000', { destination: '0xAttacker' }), rule());
  assert.equal(elsewhere.approvalNeeded, undefined);
  const expired = await engine.pay(request('1000000'), rule({ expiresAt: '2026-06-01T00:00:00Z' }));
  assert.equal(expired.approvalNeeded, undefined);
});

// ---------- an approval pays once ----------

test('a valid approval: the payment is paid, and the approval is recorded with it', async () => {
  const { engine, provider, path, ledger } = setup();
  const approval = approved();
  const result = await engine.pay(request('1000000', { approval }), rule());
  assert.equal(result.payment.state, 'completed');
  assert.equal(result.approvalNeeded, undefined);
  assert.equal(result.payment.approvalId, approval.approval.id);
  assert.equal(provider.submitCalls, 1);
  assert.equal(provider.executions.size, 1);

  // On disk: the id with the event that authorised the payment, and the approval itself with what was asked.
  const events = eventsOf(path);
  const authorised = events.find((event) => event.to === 'authorized')!;
  assert.equal(authorised.approvalId, approval.approval.id);
  assert.deepEqual(events[0]!.request!.approval, approval);
  // The same path as any payment. (A line with a `kind` is a fact, such as the delivery, and moves nothing.)
  assert.deepEqual(
    events.filter((event) => event.kind === undefined).map((event) => event.to),
    ['created', 'authorized', 'submitting', 'completed'],
  );
  ledger.close();
  assert.equal(Ledger.read(path, TESTNET)[0]!.approvalId, approval.approval.id);
});

test('the same approval again: refused, and nothing is sent', async () => {
  const { engine, provider } = setup();
  const approval = approved();
  assert.equal((await engine.pay(request('1000000', { approval }), rule())).payment.state, 'completed');
  const again = await engine.pay(request('1000000', { approval }), rule());
  assert.equal(again.payment.state, 'rejected');
  assert.match(again.reason!, /already been used/);
  assert.equal(again.approvalNeeded, true);
  assert.equal(again.payment.approvalId, undefined);
  assert.equal(provider.submitCalls, 1);
});

test('used is on disk: after a restart the approval is still used', async () => {
  const first = setup();
  const approval = approved();
  assert.equal((await first.engine.pay(request('1000000', { approval }), rule())).payment.state, 'completed');
  first.ledger.close();

  const second = setup({ path: first.path });
  const again = await second.engine.pay(request('1000000', { approval }), rule());
  assert.equal(again.payment.state, 'rejected');
  assert.match(again.reason!, /already been used/);
  assert.equal(second.provider.submitCalls, 0);
});

test('an approval is used up by the payment it authorised, whatever became of that payment', async () => {
  // Declined: certain that no money moved. The approval was for one attempt, and that was it.
  const declined = setup();
  declined.provider.fault = 'decline';
  const first = approved();
  assert.equal((await declined.engine.pay(request('1000000', { approval: first }), rule())).payment.state, 'failed');
  declined.provider.fault = 'none';
  const afterDecline = await declined.engine.pay(request('1000000', { approval: first }), rule());
  assert.equal(afterDecline.payment.state, 'rejected');
  assert.match(afterDecline.reason!, /already been used/);

  // Unknown: the money may have moved. Asking again must not pay again.
  const lost = setup();
  lost.provider.fault = 'timeout_after_execute';
  const second = approved();
  assert.equal((await lost.engine.pay(request('1000000', { approval: second }), rule())).payment.state, 'unknown');
  lost.provider.fault = 'none';
  const afterUnknown = await lost.engine.pay(request('1000000', { approval: second }), rule());
  assert.equal(afterUnknown.payment.state, 'rejected');
  assert.equal(lost.provider.executions.size, 1);
});

test('an approval given for a payment that needs none is not looked at and not used up', async () => {
  const { engine } = setup();
  const approval = approved({ amount: '400000' });
  const small = await engine.pay(request('400000', { approval }), rule());
  assert.equal(small.payment.state, 'completed');
  assert.equal(small.payment.approvalId, undefined);
});

test('the same idempotency key never acts twice, with or without an approval (I6)', async () => {
  const { engine, provider } = setup();
  const asked = request('1000000');
  assert.equal((await engine.pay(asked, rule())).payment.state, 'rejected');
  // Approved since. The key already has a payment, and that payment is final (I2).
  const again = await engine.pay({ ...asked, approval: approved() }, rule());
  assert.equal(again.replayed, true);
  assert.equal(again.payment.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
});

// ---------- an approval is for one payment ----------

test('an approval for anything other than this payment is refused, and the reason says what differs', async () => {
  const cases: Array<[what: string, over: Partial<Approval>, why: RegExp]> = [
    ['another amount', { amount: '999999' }, /amount/],
    ['a larger amount', { amount: '1000001' }, /amount/],
    ['another destination', { destination: OTHER_SERVICE }, /destination/],
    ['another URL', { resource: 'https://seller.test/other' }, /what is being paid for|resource/],
    ['another version of the rule', { policyVersion: 2 }, /version/],
    ['another rule', { policyId: 'pol_other' }, /rule/],
    ['another network', { network: 'test:elsewhere' }, /network/],
    ['another asset', { asset: 'DAI' }, /asset/],
  ];
  for (const [what, over, why] of cases) {
    const { engine, provider } = setup();
    const result = await engine.pay(request('1000000', { approval: approved(over) }), rule());
    assert.equal(result.payment.state, 'rejected', what);
    assert.match(result.reason!, /approval/, what);
    assert.match(result.reason!, why, what);
    assert.equal(result.approvalNeeded, true, what);
    assert.equal(result.payment.approvalId, undefined, what);
    assert.equal(provider.submitCalls, 0, what);
  }
});

test('a payment with no stated resource cannot use an approval, which always names one', async () => {
  const { engine, provider } = setup();
  const asked = request('1000000', { approval: approved() });
  delete asked.resource;
  const result = await engine.pay(asked, rule());
  assert.equal(result.payment.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
});

test('an approval is good for a set time: 900 seconds unless the rule says otherwise', async () => {
  assert.equal(DEFAULT_APPROVAL_SECONDS, 900);
  const at = (when: Date, approval: SignedApproval, signed = rule()) => setup({ now: () => when }).engine.pay(request('1000000', { approval }), signed);

  // To the last millisecond, and not at the moment it ends.
  const usual = approved();
  assert.equal((await at(new Date(later(900).getTime() - 1), usual)).payment.state, 'completed');
  const ended = await at(later(900), approved());
  assert.equal(ended.payment.state, 'rejected');
  assert.match(ended.reason!, /expired/);
  assert.equal(ended.approvalNeeded, true);

  // Not before it was made.
  const early = await at(new Date(NOW.getTime() - 1000), approved());
  assert.equal(early.payment.state, 'rejected');
  assert.match(early.reason!, /not valid yet/);

  // An approval that would last longer than the rule allows is not an approval under this rule.
  const long = await at(NOW, approved({ expiresAt: later(901).toISOString() }));
  assert.equal(long.payment.state, 'rejected');
  assert.match(long.reason!, /longer than the 900 seconds/);

  // The rule decides: a shorter time, or a longer one.
  const short = rule({ approvalLastsSeconds: 60 });
  assert.match((await at(NOW, approved(), short)).reason!, /longer than the 60 seconds/);
  assert.equal((await at(later(59), approved({ expiresAt: later(60).toISOString() }), short)).payment.state, 'completed');
  const hour = rule({ approvalLastsSeconds: 3600 });
  assert.equal((await at(later(3599), approved({ expiresAt: later(3600).toISOString() }), hour)).payment.state, 'completed');

  // Dates that are not dates.
  for (const over of [{ expiresAt: 'tomorrow' }, { approvedAt: 'just now' }, { approvedAt: later(10).toISOString(), expiresAt: later(5).toISOString() }]) {
    assert.equal((await at(later(6), approved(over))).payment.state, 'rejected', JSON.stringify(over));
  }
});

test('an approval signed by another key, edited after signing, or with no signature is refused', async () => {
  const pay = (approval: SignedApproval) => {
    const { engine, provider } = setup();
    return engine.pay(request('1000000', { approval }), rule()).then((result) => ({ result, provider }));
  };

  const forged = await pay(approved({}, stranger.privateKey));
  assert.equal(forged.result.payment.state, 'rejected');
  assert.match(forged.result.reason!, /approval.*signature/);
  assert.equal(forged.provider.submitCalls, 0);

  // Signed for 0.60, then the amount written up to what is being asked.
  const edited = approved({ amount: '600000' });
  edited.approval.amount = '1000000';
  assert.match((await pay(edited)).result.reason!, /signature/);

  const unsigned = { approval: approvalOf(), signature: '' };
  assert.equal((await pay(unsigned)).result.payment.state, 'rejected');
  const moved = { approval: approvalOf(), signature: approved().signature };
  assert.match((await pay(moved)).result.reason!, /signature/);
});

test('a rule is not an approval and an approval is not a rule, though one key signs both', () => {
  const payment = { policy: policy(), network: TESTNET.id, resource: REPORT, method: undefined, bodySha256: undefined, destination: SERVICE, amount: '1000000', asset: 'USDC' };

  // The rule's own signature, put on an approval-shaped copy of the rule and on a real approval.
  const signedRule = rule();
  const asApproval = { approval: signedRule.policy as unknown as Approval, signature: signedRule.signature };
  assert.equal(verifyApproval(asApproval, developer.publicKey, NOW, payment).allowed, false);
  assert.equal(verifyApproval({ approval: approvalOf(), signature: signedRule.signature }, developer.publicKey, NOW, payment).allowed, false);

  // An approval, handed in where a rule goes: with its own signature, and re-signed the way a rule is.
  const approval = approved();
  const asRule = { policy: approval.approval as unknown as Policy, signature: approval.signature };
  assert.equal(verifyPolicy(asRule, developer.publicKey, NOW, 0).allowed, false);

  // The bytes signed are not the same even for the same fields: an approval's signature never fits as a rule's.
  const sameFields = signPolicy(approval.approval as unknown as Policy, developer.privateKey);
  assert.notEqual(sameFields.signature, approval.signature);
  assert.equal(verifyApproval({ approval: approval.approval, signature: sameFields.signature }, developer.publicKey, NOW, payment).allowed, false);
});

test('an approval that is not one: a missing field, a field of the wrong kind, a field this code does not know', async () => {
  const payment = { policy: policy(), network: TESTNET.id, resource: REPORT, method: undefined, bodySha256: undefined, destination: SERVICE, amount: '1000000', asset: 'USDC' };
  const check = (approval: unknown) => verifyApproval(approval as SignedApproval, developer.publicKey, NOW, payment);
  assert.deepEqual(check(approved()), { allowed: true });

  for (const field of Object.keys(approvalOf()) as Array<keyof Approval>) {
    const without = { ...approvalOf() } as Record<string, unknown>;
    delete without[field];
    const signed = signApproval(without as unknown as Approval, developer.privateKey);
    assert.equal(check(signed).allowed, false, `without ${field}`);
  }
  for (const over of [{ amount: 1000000 }, { amount: '1.0' }, { policyVersion: '1' }, { id: '' }, { id: 'x'.repeat(300) }, { resource: 7 }]) {
    assert.equal(check(signApproval({ ...approvalOf(), ...over } as unknown as Approval, developer.privateKey)).allowed, false, JSON.stringify(over));
  }

  // Signed by the right key and understood only in part: not used, as with a rule.
  const more = check(signApproval({ ...approvalOf(), uses: 10 } as unknown as Approval, developer.privateKey));
  assert.equal(more.allowed, false);
  assert.match(more.allowed ? '' : more.reason, /does not know.*uses/);

  for (const notOne of [undefined, null, 'approved', 7, [], {}, { approval: null, signature: 'x' }, { approval: approvalOf() }]) {
    assert.equal(check(notOne).allowed, false, JSON.stringify(notOne));
  }
  // The engine, handed the same: a refusal, never an error.
  const { engine, provider } = setup();
  const result = await engine.pay(request('1000000', { approval: 'approved' as unknown as SignedApproval }), rule());
  assert.equal(result.payment.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
});

// ---------- the other limits stand ----------

test('an approval does not lift the per-payment limit or the total', async () => {
  const { engine, provider } = setup();
  const over = await engine.pay(request('2000001', { approval: approved({ amount: '2000001' }) }), rule());
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /per-payment/);
  assert.equal(provider.submitCalls, 0);

  // 4.50 of 5.00 spent in payments that needed no approval.
  for (let i = 0; i < 9; i++) assert.equal((await engine.pay(request('500000'), rule())).payment.state, 'completed');
  const approval = approved();
  const past = await engine.pay(request('1000000', { approval }), rule());
  assert.equal(past.payment.state, 'rejected');
  assert.match(past.reason!, /budget/);
  // It was not what stood in the way, and it was not used up.
  assert.equal(past.approvalNeeded, undefined);
  assert.equal(past.payment.approvalId, undefined);
});

test('approved payments count against the total like any other', async () => {
  const { engine } = setup();
  for (let i = 0; i < 2; i++) assert.equal((await engine.pay(request('2000000', { approval: approved({ amount: '2000000' }) }), rule())).payment.state, 'completed');
  assert.equal((await engine.pay(request('1000000', { approval: approved() }), rule())).payment.state, 'completed'); // 5.00
  const more = await engine.pay(request('1'), rule());
  assert.equal(more.payment.state, 'rejected');
  assert.match(more.reason!, /budget/);
});

test('an approval does not lift the hard caps where funds are real', async () => {
  // A made-up network marked as having real funds, and the mock provider: nothing real is signed or sent.
  const { engine, provider } = setup({ network: MAINNET });
  const generous = rule({ approveAbove: '50000', maxPerPayment: '50000000', maxTotal: '1000000000' });
  const aboveCap = (BigInt(HARD_CAPS.USDC!.maxPerPayment) + 1n).toString();
  const capped = await engine.pay(request(aboveCap, { approval: approved({ network: MAINNET.id, amount: aboveCap }) }), generous);
  assert.equal(capped.payment.state, 'rejected');
  assert.match(capped.reason!, /hard cap/i);
  assert.equal(provider.submitCalls, 0);

  // Within the cap and above the rule's amount: the approval is what it takes, there too.
  const within = HARD_CAPS.USDC!.maxPerPayment;
  assert.equal((await engine.pay(request(within), generous)).approvalNeeded, true);
  assert.equal((await engine.pay(request(within, { approval: approved({ network: MAINNET.id, amount: within }) }), generous)).payment.state, 'completed');
});

// ---------- paying up to a maximum ----------

test('pay up to a maximum: the approval that fits the quoted price is the one used', async () => {
  const { engine, provider } = setup();
  provider.price = { amount: '1000000', destination: SERVICE };
  const ask = (approvals?: SignedApproval[]) =>
    engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: REPORT, maxAmount: '2000000', ...(approvals ? { approvals } : {}) }, rule());

  const none = await ask();
  assert.equal(none.payment!.state, 'rejected');
  assert.equal(none.approvalNeeded, true);
  assert.deepEqual([none.payment!.request.resource, none.payment!.request.destination, none.payment!.request.amount], [REPORT, SERVICE, '1000000']);

  const right = approved();
  const paid = await ask([approved({ amount: '900000' }), approved({ resource: 'https://seller.test/other' }), approved({}, stranger.privateKey), right]);
  assert.equal(paid.payment!.state, 'completed');
  assert.equal(paid.payment!.approvalId, right.approval.id);
  assert.equal(provider.submitCalls, 1);

  // Used now. With nothing else that fits, the answer says so.
  const again = await ask([right]);
  assert.equal(again.payment!.state, 'rejected');
  assert.match(again.reason!, /already been used/);
  assert.equal(again.approvalNeeded, true);

  // Several that name this payment and none that can pay: the reason given is the first one's.
  const firstOf = await ask([approved({}, stranger.privateKey), right]);
  assert.equal(firstOf.payment!.state, 'rejected');
  assert.match(firstOf.reason!, /signature is not valid/);
  assert.match((await ask([right, approved({}, stranger.privateKey)])).reason!, /already been used/);

  // A used one beside a fresh one: the fresh one pays.
  const fresh = approved();
  const second = await ask([right, fresh]);
  assert.equal(second.payment!.state, 'completed');
  assert.equal(second.payment!.approvalId, fresh.approval.id);
  assert.equal(provider.submitCalls, 2);
});

test('pay up to a maximum: what is handed in as approvals may be anything, and the price moving makes an approval useless', async () => {
  const { engine, provider } = setup();
  provider.price = { amount: '1000000', destination: SERVICE };
  const junk = ['approved', null, 7, {}, { approval: {}, signature: 'x' }] as unknown as SignedApproval[];
  const result = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: REPORT, maxAmount: '2000000', approvals: junk }, rule());
  assert.equal(result.payment!.state, 'rejected');
  assert.equal(result.approvalNeeded, true);

  // Approved at 1.00. The seller now asks 1.20.
  provider.price = { amount: '1200000', destination: SERVICE };
  const moved = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: REPORT, maxAmount: '2000000', approvals: [approved()] }, rule());
  assert.equal(moved.payment!.state, 'rejected');
  assert.equal(moved.approvalNeeded, true);
  assert.equal(provider.submitCalls, 0);
});

test('pay up to a maximum: an approval for this very payment that cannot be used is the reason given', async () => {
  const { engine, provider } = setup({ now: () => later(1000) });
  provider.price = { amount: '1000000', destination: SERVICE };
  const result = await engine.payUpTo({ idempotencyKey: randomUUID(), agentId: 'agent_1', asset: 'USDC', resource: REPORT, maxAmount: '2000000', approvals: [approved()] }, rule());
  assert.equal(result.payment!.state, 'rejected');
  assert.match(result.reason!, /expired/);
});

// ---------- the check alone, and the ledger ----------

test('the check alone refuses above the amount when it is not given what it needs to check an approval', () => {
  const asked = request('1000000', { approval: approved() });
  const without = evaluate(policy(), asked, []);
  assert.equal(without.allowed, false);
  const withIt = evaluate(policy(), asked, [], { developerPublicKey: developer.publicKey, now: NOW, network: TESTNET.id });
  assert.deepEqual(withIt, { allowed: true, approvalId: asked.approval!.approval.id });
  // No network to hold the approval to: not allowed.
  assert.equal(evaluate(policy(), asked, [], { developerPublicKey: developer.publicKey, now: NOW, network: undefined }).allowed, false);
  // Below the amount nothing more is needed, as before.
  assert.deepEqual(evaluate(policy(), request('500000'), []), { allowed: true });
});

test('ledger: a log in which one approval authorised two payments is refused', async () => {
  const { engine, ledger, path } = setup();
  const approval = approved();
  const first = await engine.pay(request('1000000', { approval }), rule());
  assert.equal(first.payment.state, 'completed');

  // Through the ledger's own door: a second payment cannot be authorised with it.
  const second = ledger.create(randomUUID(), request('1000000'));
  assert.throws(() => ledger.transition(second.id, 'authorized', 'reported', { policyId: 'pol_approval', policyVersion: 1, approvalId: approval.approval.id }), /approval.*already/);
  ledger.close();

  // Written into the file by hand: the ledger does not open.
  const seq = eventsOf(path).at(-1)!.seq;
  appendFileSync(path, JSON.stringify({ seq: seq + 1, at: NOW.toISOString(), paymentId: second.id, from: 'created', to: 'authorized', source: 'reported', policyId: 'pol_approval', policyVersion: 1, approvalId: approval.approval.id }) + '\n');
  assert.throws(() => new Ledger(path, TESTNET), /approval.*already/);
});

test('the ledger check: a ledger with an approved payment is clean, and whatever the ledger refuses about approvals the check reports', async () => {
  const { engine, ledger, path } = setup();
  const approval = approved();
  await engine.pay(request('1000000', { approval }), rule());
  const other = ledger.create(randomUUID(), request('1000000'));
  ledger.close();
  assert.deepEqual(checkLedger(path).findings, []);

  const sound = readFileSync(path, 'utf8');
  const seq = eventsOf(path).at(-1)!.seq;
  const line = (fields: Record<string, unknown>) => JSON.stringify({ seq: seq + 1, at: NOW.toISOString(), paymentId: other.id, source: 'reported', ...fields }) + '\n';
  const broken: Array<[what: string, line: string, why: RegExp]> = [
    ['a second payment authorised with it', line({ from: 'created', to: 'authorized', approvalId: approval.approval.id }), /already used/],
    ['an approval on a refusal', line({ from: 'created', to: 'rejected', approvalId: 'apr_other' }), /event that authorises/],
    ['an approval that is no id', line({ from: 'created', to: 'authorized', approvalId: 7 }), /event that authorises/],
    ['an approval on a fact', line({ from: 'created', to: 'created', kind: 'delivery', approvalId: 'apr_other' }), /event that authorises/],
  ];
  for (const [what, added, why] of broken) {
    writeFileSync(path, sound + added);
    assert.throws(() => Ledger.read(path, TESTNET), what);
    const findings = checkLedger(path).findings;
    assert.equal(findings.length, 1, what);
    assert.equal(findings[0]!.kind, 'illegal-event', what);
    assert.match(findings[0]!.message, why, what);
  }
});

test('no new state: the transitions are the ones that were there before', () => {
  assert.deepEqual(TRANSITIONS, {
    created: ['authorized', 'rejected'],
    authorized: ['submitting'],
    rejected: [],
    submitting: ['submitted', 'completed', 'failed', 'unknown'],
    submitted: ['completed', 'failed', 'unknown'],
    unknown: ['submitted', 'completed', 'failed'],
    completed: [],
    failed: [],
  });
  assert.deepEqual([...TERMINAL].sort(), ['completed', 'failed', 'rejected']);
});
