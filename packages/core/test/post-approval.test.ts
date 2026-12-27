/**
 * A person's approval of a POST.
 *
 * An approval used to name a URL, an amount and a recipient, and not a body,
 * so it was never used for a POST: a person could have approved one request
 * and another been sent. An approval for a POST says so, and names its body
 * by the SHA-256 the ledger records. Everything here is about what such an
 * approval does not cover, and about the approval for a GET staying what it
 * was, to the byte.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  Engine,
  evaluate,
  Ledger,
  MockProvider,
  signApproval,
  signPolicy,
  verifyApproval,
  type Approval,
  type ApprovedPayment,
  type IntentPaymentRequest,
  type PaymentRequest,
  type Policy,
  type SignedApproval,
} from '../src/index.ts';

const developer = generateKeyPairSync('ed25519');
const NET = { id: 'test:one', realFunds: false };
const SELLER = '0xServiceWallet';
const SEARCH = 'https://seller.example/search';
const NOW = new Date('2026-12-03T00:00:00Z');
const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const BODY = bytes('{"query":"what-an-approval-must-never-hold"}');
const ONE_BYTE_OFF = bytes('{"query":"what-an-approval-must-never-hole"}');
const NO_BODY = bytes('');

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_post_approval',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '2000000',
  maxTotal: '50000000',
  approveAbove: '500000',
  allowedDestinations: [SELLER],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  ...over,
});
const rule = signPolicy(policy(), developer.privateKey);

const getApproval = (over: Partial<Approval> = {}): Approval => ({
  id: 'apr_get',
  policyId: 'pol_post_approval',
  policyVersion: 1,
  network: NET.id,
  resource: SEARCH,
  destination: SELLER,
  amount: '1000000',
  asset: 'USDC',
  approvedAt: '2026-12-03T00:00:00.000Z',
  expiresAt: '2026-12-03T00:10:00.000Z',
  ...over,
});
const forGet = (over: Partial<Approval> = {}) => signApproval(getApproval(over), developer.privateKey);
const forPost = (over: Partial<Approval> = {}) => signApproval(getApproval({ id: 'apr_post', method: 'POST', bodySha256: sha256(BODY), ...over }), developer.privateKey);

const getPayment = (over: Partial<ApprovedPayment> = {}): ApprovedPayment => ({
  policy: policy(),
  network: NET.id,
  resource: SEARCH,
  method: undefined,
  bodySha256: undefined,
  destination: SELLER,
  amount: '1000000',
  asset: 'USDC',
  ...over,
});
const postPayment = (over: Partial<ApprovedPayment> = {}) => getPayment({ method: 'POST', bodySha256: sha256(BODY), ...over });
const check = (signed: SignedApproval, payment: ApprovedPayment, now = NOW) => verifyApproval(signed, developer.publicKey, now, payment);
const refused = (signed: SignedApproval, payment: ApprovedPayment, why: RegExp, now = NOW) => {
  const answer = check(signed, payment, now);
  assert.ok(!answer.allowed, `refused: ${why}`);
  assert.match(answer.reason, why);
};

function setup(path = join(mkdtempSync(join(tmpdir(), 'post-approval-')), 'test.ledger.jsonl')) {
  const ledger = new Ledger(path, NET);
  const provider = new MockProvider();
  provider.price = { amount: '1000000', destination: SELLER };
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30, now: () => NOW });
  const ask = (over: Partial<IntentPaymentRequest>) =>
    engine.payIntent({ agentId: 'agent_1', asset: 'USDC', resource: SEARCH, maxAmount: '1000000', ...over } as IntentPaymentRequest, rule);
  return { ledger, provider, path, get: (approvals?: SignedApproval[]) => ask({ ...(approvals ? { approvals } : {}) }), post: (body: Uint8Array | undefined, approvals?: SignedApproval[]) => ask({ method: 'POST', ...(body ? { body } : {}), ...(approvals ? { approvals } : {}) }) };
}

// ---------- what it pays ----------

test('post approval: above the amount a POST asks for a person, and with an approval for its body it is paid, once', async () => {
  const { ledger, provider, path, post } = setup();
  const first = await post(BODY);
  assert.equal(first.payment!.state, 'rejected');
  assert.equal(first.approvalNeeded, true, 'an approval would get it paid, so the answer asks for one');
  assert.match(first.reason!, /needs an approval for this one payment/);
  assert.equal(provider.submitCalls, 0);

  const paid = await post(BODY, [forPost()]);
  assert.equal(paid.payment!.state, 'completed');
  assert.equal(paid.payment!.approvalId, 'apr_post');
  assert.notEqual(paid.payment!.id, first.payment!.id, 'a new payment: the refused one stays refused');
  assert.equal(ledger.get(first.payment!.id)!.state, 'rejected');
  const events = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(events.filter((event) => event.approvalId !== undefined).map((event) => [event.to, event.approvalId]), [['authorized', 'apr_post']]);

  const again = await post(BODY, [forPost()]);
  assert.equal(again.payment!.state, 'rejected');
  assert.match(again.reason!, /already been used/);
  assert.equal(provider.submitCalls, 1);
  assert.ok(!readFileSync(path, 'utf8').includes('what-an-approval-must-never-hold'), 'the body is in no line of the ledger');
});

test('post approval: a POST with no body is approved by the hash of no bytes', async () => {
  const { post } = setup();
  const approval = forPost({ bodySha256: sha256(NO_BODY) });
  assert.equal((await post(BODY, [approval])).payment!.state, 'rejected');
  const paid = await post(undefined, [approval]);
  assert.equal(paid.payment!.state, 'completed');
  assert.equal(paid.payment!.approvalId, 'apr_post');
});

// ---------- what it does not pay ----------

test('post approval: another body, method, URL, amount, seller, asset, network, rule, version or time is refused, each with its reason', () => {
  assert.deepEqual(check(forPost(), postPayment()), { allowed: true });
  refused(forPost(), postPayment({ bodySha256: sha256(ONE_BYTE_OFF) }), /another request body/);
  refused(forPost(), postPayment({ bodySha256: sha256(NO_BODY) }), /another request body/);
  refused(forPost(), postPayment({ bodySha256: undefined }), /another request body/);
  refused(forPost(), getPayment(), /it is for a POST, and this is a GET/);
  refused(forPost(), postPayment({ resource: `${SEARCH}?page=2` }), /something else than what is being paid for/);
  refused(forPost(), postPayment({ amount: '1000001' }), /another amount/);
  refused(forPost(), postPayment({ destination: '0xOther' }), /another destination/);
  refused(forPost(), postPayment({ asset: 'EURC' }), /another asset/);
  refused(forPost(), postPayment({ network: 'test:two' }), /another network/);
  refused(forPost(), postPayment({ policy: policy({ id: 'pol_other' }) }), /under another rule/);
  refused(forPost(), postPayment({ policy: policy({ version: 2 }) }), /version 1 of the rule, and this is version 2/);
  refused(forPost(), postPayment(), /expired/, new Date('2026-12-03T00:10:00.000Z'));
});

test('post approval: an approval for a GET pays no POST, one for a POST pays no GET and no other body, and none of it uses them up', async () => {
  const { provider, get, post } = setup();
  for (const result of [await post(BODY, [forGet()]), await post(undefined, [forGet()]), await get([forPost()]), await post(ONE_BYTE_OFF, [forPost()])]) {
    assert.equal(result.payment!.state, 'rejected');
    assert.equal(result.approvalNeeded, true);
    assert.equal(result.payment!.request.approval, undefined, 'an approval for another request is not recorded with this one');
  }
  assert.equal(provider.submitCalls, 0);
  assert.equal((await post(BODY, [forGet(), forPost()])).payment!.approvalId, 'apr_post', 'of the two in hand, the one that fits');
  assert.equal((await get([forPost(), forGet()])).payment!.approvalId, 'apr_get');
});

test('post approval: the check of a rule holds an approval to the method and body the request states', () => {
  const request = (over: Partial<PaymentRequest>): PaymentRequest => ({ idempotencyKey: 'k', agentId: 'agent_1', destination: SELLER, amount: '1000000', asset: 'USDC', resource: SEARCH, ...over });
  const approvals = { developerPublicKey: developer.publicKey, now: NOW, network: NET.id };
  const ask = (over: Partial<PaymentRequest>) => evaluate(policy(), request(over), [], approvals).allowed;
  assert.equal(ask({ approval: forPost(), method: 'POST', bodySha256: sha256(BODY) }), true);
  assert.equal(ask({ approval: forPost(), method: 'POST', bodySha256: sha256(ONE_BYTE_OFF) }), false);
  assert.equal(ask({ approval: forPost() }), false);
  assert.equal(ask({ approval: forGet(), method: 'POST', bodySha256: sha256(BODY) }), false);
  assert.equal(ask({ approval: forGet() }), true);
});

// ---------- how it is written ----------

test('post approval: there is one way to write each, and anything else is not an approval', () => {
  const odd = (fields: Record<string, unknown>) => signApproval({ ...getApproval({ id: 'apr_odd' }), ...fields } as unknown as Approval, developer.privateKey);
  const whole = /does not say everything an approval says/;
  refused(odd({ method: 'GET' }), getPayment(), whole);
  refused(odd({ method: 'GET', bodySha256: sha256(NO_BODY) }), getPayment(), whole);
  refused(odd({ method: null }), getPayment(), whole);
  refused(odd({ method: 'post', bodySha256: sha256(BODY) }), postPayment(), whole);
  refused(odd({ method: 'POST' }), postPayment(), whole);
  refused(odd({ bodySha256: sha256(BODY) }), postPayment(), whole);
  refused(odd({ bodySha256: sha256(BODY) }), getPayment(), whole);
  refused(odd({ method: 'POST', bodySha256: sha256(BODY).toUpperCase() }), postPayment({ bodySha256: sha256(BODY).toUpperCase() }), whole);
  refused(odd({ method: 'POST', bodySha256: `${sha256(BODY)}\n` }), postPayment(), whole);
});

test('post approval: a method or a body put in after signing fails the signature', () => {
  const post = forPost();
  refused({ ...post, approval: { ...post.approval, bodySha256: sha256(ONE_BYTE_OFF) } }, postPayment({ bodySha256: sha256(ONE_BYTE_OFF) }), /signature is not valid/);
  const get = forGet();
  refused({ ...get, approval: { ...get.approval, method: 'POST', bodySha256: sha256(BODY) } }, postPayment(), /signature is not valid/);
  const { method: _method, bodySha256: _body, ...stripped } = post.approval;
  refused({ ...post, approval: stripped }, getPayment(), /signature is not valid/);
});

test('post approval: what is signed for a GET is what 0.1.0 signed, to the byte', () => {
  // Written out from the code as released. If these bytes move, every version before this one refuses a GET approval.
  const released =
    'anchor approval v1\n' +
    '{"amount":"1000000","approvedAt":"2026-12-03T00:00:00.000Z","asset":"USDC","destination":"0xServiceWallet","expiresAt":"2026-12-03T00:10:00.000Z",' +
    '"id":"apr_get","network":"test:one","policyId":"pol_post_approval","policyVersion":1,"resource":"https://seller.example/search"}';
  assert.ok(verify(null, Buffer.from(released), developer.publicKey, Buffer.from(forGet().signature, 'base64')));
  assert.deepEqual(check(forGet(), getPayment()), { allowed: true });
  assert.deepEqual(check(forGet(), getPayment({ method: 'GET' })), { allowed: true });
});
