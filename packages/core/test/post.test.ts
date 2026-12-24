/**
 * Paying for a request that has a method and a body: `Engine.payIntent`
 * with POST.
 *
 * The body is part of what is bought, so it is part of the purchase's id.
 * The engine hashes it, hands it to the adapter and writes only the hash.
 * Everything a payment for a GET is held to holds for a POST: one provider
 * call, `unknown` after a timeout, recovery that sends nothing.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  Engine,
  intentIdFor,
  Ledger,
  MockProvider,
  signApproval,
  signPolicy,
  type IntentPaymentRequest,
  type Policy,
  type QuoteResult,
  type SubmitRequest,
  type SubmitResult,
} from '../src/index.ts';

const developer = generateKeyPairSync('ed25519');
const SERVICE = '0xServiceWallet';
const URL_A = 'https://seller.example/report';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const NET = { id: 'test:one', realFunds: false };
const NOW = new Date('2026-12-03T00:00:00Z');

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
/** A body no other test uses, so that its text can be looked for in the ledger file. */
const QUESTION = bytes('{"query":"what-the-ledger-must-never-hold"}');
const OTHER_QUESTION = bytes('{"query":"another question"}');

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_post',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '2000000',
  maxTotal: '50000000',
  allowedDestinations: [SERVICE],
  notBefore: '2026-01-01T00:00:00Z',
  expiresAt: '2027-01-01T00:00:00Z',
  ...over,
});
const signed = (over: Partial<Policy> = {}) => signPolicy(policy(over), developer.privateKey);
const fresh = () => join(mkdtempSync(join(tmpdir(), 'post-')), 'test.ledger.jsonl');

type Call = { method: string; body?: Uint8Array; contentType?: string } | undefined;

/** A mock that writes down how it was told the resource is called, each time it is asked a price or paid. */
class Provider extends MockProvider {
  readonly quoted: Array<{ args: number; call: Call }> = [];
  readonly submitted: Call[] = [];
  override async quote(...args: [resource: string, call?: Call]): Promise<QuoteResult> {
    this.quoted.push({ args: args.length, call: args[1] });
    return super.quote(args[0]);
  }
  override async submit(request: SubmitRequest): Promise<SubmitResult> {
    this.submitted.push((request as SubmitRequest & { call?: Call }).call);
    return super.submit(request);
  }
}

function setup(path = fresh(), provider = new Provider()) {
  const ledger = new Ledger(path, NET);
  provider.price = { amount: '1000000', destination: SERVICE };
  const engine = new Engine({ ledger, provider, developerPublicKey: developer.publicKey, submitTimeoutMs: 30, now: () => NOW });
  return { ledger, provider, engine, path };
}

const post = (over: Record<string, unknown> = {}): IntentPaymentRequest =>
  ({ agentId: 'agent_1', asset: 'USDC', resource: URL_A, maxAmount: '1000000', method: 'POST', body: QUESTION, ...over }) as unknown as IntentPaymentRequest;
const get = (over: Record<string, unknown> = {}): IntentPaymentRequest =>
  ({ agentId: 'agent_1', asset: 'USDC', resource: URL_A, maxAmount: '1000000', ...over }) as unknown as IntentPaymentRequest;

// ---------- what a GET was, it still is ----------

test('post: a GET purchase made before POST existed keeps its intent id', async () => {
  // Written down from the code as it was before the change. If this id ever moves, a purchase already made would look like a new one.
  const before = 'derived:11b4500d85412537263fd828f673caf024040d0349154d4278c63c944578e751';
  assert.equal(intentIdFor({ destination: SERVICE, resource: URL_A, method: 'GET', bodySha256: EMPTY_SHA256, amount: '1000000', asset: 'USDC' }), before);
  const { engine } = setup();
  const paid = await engine.payIntent(get(), signed());
  assert.equal(paid.intentId, before);
});

test('post: a GET is recorded, and handed to the adapter, exactly as before', async () => {
  const { engine, provider, path } = setup();
  const paid = await engine.payIntent(get(), signed());
  assert.equal(paid.payment!.state, 'completed');
  assert.deepEqual(provider.quoted, [{ args: 1, call: undefined }], 'the adapter is asked the price with the resource alone');
  assert.deepEqual(provider.submitted, [undefined]);
  const created = JSON.parse(readFileSync(path, 'utf8').split('\n').find((line) => line.includes('"created"'))!);
  assert.deepEqual(Object.keys(created.request).sort(), ['agentId', 'amount', 'asset', 'destination', 'idempotencyKey', 'intentId', 'maxAmount', 'resource']);
});

// ---------- the five cases, for a POST ----------

test('post, success: paid once, the adapter is handed the method and the exact body, and the ledger holds the hash and never the body', async () => {
  const { engine, provider, ledger, path } = setup();
  const paid = await engine.payIntent(post(), signed());
  assert.equal(paid.outcome, 'paid');
  assert.equal(paid.payment!.state, 'completed');
  assert.equal(provider.submitCalls, 1);
  assert.equal(provider.duplicatePayments(), 0);

  // The price is asked with the request that will be paid for, and the paid request is that same one.
  const expected = { method: 'POST', body: QUESTION, contentType: 'application/json' };
  assert.deepEqual(provider.quoted, [{ args: 2, call: expected }]);
  assert.deepEqual(provider.submitted, [expected]);

  const request = ledger.get(paid.payment!.id)!.request as unknown as Record<string, unknown>;
  assert.equal(request.method, 'POST');
  assert.equal(request.bodySha256, sha256(QUESTION));
  assert.equal(paid.intentId, intentIdFor({ destination: SERVICE, resource: URL_A, method: 'POST' as never, bodySha256: sha256(QUESTION), amount: '1000000', asset: 'USDC' }));
  const file = readFileSync(path, 'utf8');
  assert.ok(!file.includes('what-the-ledger-must-never-hold'), 'the body is not in the ledger');
  assert.ok(!file.includes(Buffer.from(QUESTION).toString('base64')), 'nor in base64');
  assert.ok(!file.includes('application/json'), 'nor its content type');
});

test('post, timeout AFTER the provider executed: unknown, then recovered as completed, and never sent again', async () => {
  const { engine, provider } = setup();
  provider.fault = 'timeout_after_execute';
  const first = await engine.payIntent(post(), signed());
  assert.equal(first.payment!.state, 'unknown');
  assert.equal(first.askAgain, 'check-status');

  provider.fault = 'none';
  const again = await engine.payIntent(post(), signed());
  assert.equal(again.outcome, 'in-progress', 'the same POST while its outcome is open sends nothing');
  assert.equal(again.payment!.id, first.payment!.id);
  await engine.recover();
  assert.equal(first.payment!.state, 'completed');
  assert.equal(first.payment!.history.at(-1)!.source, 'verified');
  assert.equal(provider.submitCalls, 1, 'recovery must not submit again');
  assert.equal(provider.duplicatePayments(), 0);
});

test('post, timeout BEFORE the provider received it: unknown, recovered as failed, and only then is the next call the retry', async () => {
  const { engine, provider, ledger } = setup();
  provider.fault = 'timeout_before_execute';
  const first = await engine.payIntent(post(), signed());
  assert.equal(first.payment!.state, 'unknown');
  await engine.recover();
  assert.equal(first.payment!.state, 'failed');
  assert.equal(provider.executions.size, 0);

  provider.fault = 'none';
  const retry = await engine.payIntent(post(), signed());
  assert.equal(retry.outcome, 'paid');
  assert.equal(retry.attempt, 2);
  assert.equal(retry.intentId, first.intentId);
  assert.notEqual(retry.payment!.id, first.payment!.id, 'a retry is a new payment with its own reference (I3)');
  assert.equal(retry.payment!.state, 'completed');
  assert.deepEqual(provider.submitted.at(-1), { method: 'POST', body: QUESTION, contentType: 'application/json' }, 'the retry sends the same request');
  assert.equal(ledger.all().length, 2);
});

test('post, duplicate request: ten calls at the same moment with the same body make one payment', async () => {
  const { engine, provider, ledger } = setup();
  const results = await Promise.all(Array.from({ length: 10 }, () => engine.payIntent(post({ body: bytes('{"query":"what-the-ledger-must-never-hold"}') }), signed())));
  assert.equal(results.filter((result) => result.outcome === 'paid').length, 1);
  assert.equal(results.filter((result) => result.outcome === 'in-progress').length, 9);
  assert.equal(provider.submitCalls, 1);
  assert.equal(ledger.all().length, 1);
  assert.equal(new Set(results.map((result) => result.intentId)).size, 1);
});

test('post, restart: a crash mid-submit is recovered from disk without a second payment, and the POST still blocks', async () => {
  const path = fresh();
  const provider = new Provider();
  const id = randomUUID();
  const intentId = intentIdFor({ destination: SERVICE, resource: URL_A, method: 'POST' as never, bodySha256: sha256(QUESTION), amount: '1000000', asset: 'USDC' });
  {
    // The on-disk state of a process that died while the provider call was in flight.
    const { ledger } = setup(path, provider);
    ledger.create(id, { idempotencyKey: intentId, agentId: 'agent_1', destination: SERVICE, amount: '1000000', asset: 'USDC', resource: URL_A, maxAmount: '1000000', intentId, method: 'POST', bodySha256: sha256(QUESTION) } as never);
    ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_post', policyVersion: 1 });
    ledger.transition(id, 'submitting', 'reported', { provider: 'mock' });
    ledger.close();
    provider.executions.set(id, 1); // ...and the provider did move the money
  }
  const { engine, ledger } = setup(path, provider);
  const blocked = await engine.payIntent(post(), signed());
  assert.equal(blocked.outcome, 'in-progress', 'the same POST after a restart finds the open attempt');
  assert.equal(blocked.payment!.id, id);
  await engine.recover();
  assert.equal(ledger.get(id)!.state, 'completed');
  assert.equal(provider.submitCalls, 0, 'the restarted engine must not submit');
  assert.equal(provider.duplicatePayments(), 0);
  // The body was never on disk: what came back is the hash, and it is enough to know the purchase.
  assert.equal((ledger.get(id)!.request as unknown as { bodySha256?: string }).bodySha256, sha256(QUESTION));
});

// ---------- which purchase a request is ----------

test('post: the same URL with another body is another purchase, and with another method too', async () => {
  const { engine, provider, ledger } = setup();
  provider.fault = 'timeout_after_execute';
  const first = await engine.payIntent(post(), signed());
  assert.equal(first.payment!.state, 'unknown');

  // The first is still open. Another body is not the same purchase, so it is not held back by it.
  provider.fault = 'none';
  const other = await engine.payIntent(post({ body: OTHER_QUESTION }), signed());
  assert.equal(other.outcome, 'paid');
  assert.equal(other.payment!.state, 'completed');
  assert.notEqual(other.intentId, first.intentId);

  const plain = await engine.payIntent(get(), signed());
  assert.equal(plain.outcome, 'paid');
  const empty = await engine.payIntent(post({ body: undefined }), signed());
  assert.equal(empty.outcome, 'paid');
  assert.equal(new Set([first.intentId, other.intentId, plain.intentId, empty.intentId]).size, 4, 'a POST with no body is not the GET');
  assert.equal(ledger.all().length, 4);
  assert.deepEqual(provider.submitted.at(-1), { method: 'POST' }, 'no body, and so no content type');
});

test('post: one byte of difference is another body, and the bytes are hashed as they are given', async () => {
  const { engine } = setup();
  const a = await engine.payIntent(post({ body: bytes('{"a":1}') }), signed());
  const b = await engine.payIntent(post({ body: bytes('{"a": 1}') }), signed());
  const c = await engine.payIntent(post({ body: Uint8Array.from([0xff, 0x00, 0xfe]) }), signed());
  assert.equal(new Set([a.intentId, b.intentId, c.intentId]).size, 3);
  assert.equal((c.payment!.request as unknown as { bodySha256: string }).bodySha256, sha256(Uint8Array.from([0xff, 0x00, 0xfe])));
});

test('post: the content type is sent and is not part of the purchase', async () => {
  const { engine, provider } = setup();
  const first = await engine.payIntent(post({ contentType: 'text/plain; charset=utf-8', intentId: 'order-1' }), signed());
  assert.equal(first.payment!.state, 'completed');
  assert.equal(provider.submitted[0]!.contentType, 'text/plain; charset=utf-8');
  assert.equal(
    intentIdFor({ destination: SERVICE, resource: URL_A, method: 'POST' as never, bodySha256: sha256(QUESTION), amount: '1000000', asset: 'USDC' }),
    (await engine.payIntent(post({ contentType: 'text/plain' }), signed())).intentId,
  );
});

// ---------- what is refused, before anyone is asked anything ----------

test('post: a body that is too large, a body with GET, a content type that is not one, and a hash that is not the body\'s are refused with nothing asked or recorded', async () => {
  const { engine, provider, ledger } = setup();
  const refused: Array<[Record<string, unknown>, RegExp]> = [
    [{ body: new Uint8Array(65_537) }, /65,?536 bytes/],
    [{ method: 'GET' }, /GET.*body/],
    [{ method: 'GET', body: undefined, contentType: 'application/json' }, /GET.*content type/i],
    [{ method: 'PUT' }, /GET.*POST/],
    [{ method: 'post' }, /GET.*POST/],
    [{ body: 'a string' }, /bytes/],
    [{ contentType: 'application/json\r\nX-Injected: 1' }, /content type/i],
    [{ contentType: 'not a media type' }, /content type/i],
    [{ contentType: `application/${'x'.repeat(100)}` }, /content type/i],
    [{ contentType: '' }, /content type/i],
    [{ bodySha256: sha256(OTHER_QUESTION) }, /bodySha256/],
    [{ body: undefined, bodySha256: sha256(QUESTION) }, /bodySha256/],
  ];
  for (const [over, why] of refused) {
    await assert.rejects(engine.payIntent(post(over), signed()), (error: Error) => error instanceof TypeError && why.test(error.message), JSON.stringify(Object.keys(over)));
  }
  assert.equal(provider.quoted.length, 0);
  assert.equal(provider.submitCalls, 0);
  assert.equal(ledger.all().length, 0);

  // At the limit, and with the hash that is the body's, it is paid.
  const most = await engine.payIntent(post({ body: new Uint8Array(65_536), bodySha256: sha256(new Uint8Array(65_536)) }), signed());
  assert.equal(most.payment!.state, 'completed');
});

test('post: the bytes the caller handed over are the ones sent, even if the caller changes its buffer while the price is asked', async () => {
  const { engine, provider } = setup();
  const mine = bytes('{"query":"first"}');
  const paying = engine.payIntent(post({ body: mine }), signed());
  mine.fill(0x20); // the caller reuses its buffer
  const paid = await paying;
  assert.equal(paid.payment!.state, 'completed');
  assert.equal(Buffer.from(provider.submitted[0]!.body!).toString(), '{"query":"first"}');
  assert.equal((paid.payment!.request as unknown as { bodySha256: string }).bodySha256, sha256(bytes('{"query":"first"}')), 'what was hashed is what was sent');
});

// ---------- a person's approval ----------

test('post: a POST the rule asks an approval for is refused with the reason, and an approval for the URL does not pay it', async () => {
  const { engine, provider, ledger } = setup();
  const rule = signed({ approveAbove: '500000' });
  const approval = signApproval(
    { id: 'apr_for_the_url', policyId: 'pol_post', policyVersion: 1, network: NET.id, resource: URL_A, destination: SERVICE, amount: '1000000', asset: 'USDC', approvedAt: NOW.toISOString(), expiresAt: '2026-12-03T00:10:00Z' },
    developer.privateKey,
  );

  for (const approvals of [undefined, [approval]]) {
    const result = await engine.payIntent(post(approvals ? { approvals } : {}), rule);
    assert.equal(result.outcome, 'paid');
    assert.equal(result.payment!.state, 'rejected');
    assert.match(result.reason!, /above 500000/);
    assert.match(result.reason!, /approval names a URL and not a request body/);
    assert.equal(result.approvalNeeded, undefined, 'approving it would change nothing, so the answer does not ask for it');
    assert.equal(result.payment!.approvalId, undefined);
    assert.equal(result.payment!.request.approval, undefined, 'the approval is not recorded with a payment it cannot pay');
  }
  assert.equal(provider.submitCalls, 0, 'nothing was signed or sent');

  // The approval is not used up: the GET it was made for is still paid on it.
  const plain = await engine.payIntent(get({ approvals: [approval] }), rule);
  assert.equal(plain.payment!.state, 'completed');
  assert.equal(plain.payment!.approvalId, 'apr_for_the_url');

  // At or under the amount the rule pays without a person, a POST is paid.
  provider.price = { amount: '500000', destination: SERVICE };
  const small = await engine.payIntent(post(), rule);
  assert.equal(small.payment!.state, 'completed');
  assert.equal(ledger.all().filter((payment) => payment.state === 'completed').length, 2);
});

// ---------- the other ways in ----------

test('post: pay, which takes no body, refuses a request that names POST or a body hash, and records nothing', async () => {
  const { engine, provider, ledger } = setup();
  const request = { idempotencyKey: 'k1', agentId: 'agent_1', destination: SERVICE, amount: '1000000', asset: 'USDC', resource: URL_A };
  await assert.rejects(engine.pay({ ...request, method: 'POST' } as never, signed()), TypeError);
  await assert.rejects(engine.pay({ ...request, bodySha256: sha256(QUESTION) } as never, signed()), TypeError);
  assert.equal(ledger.all().length, 0);
  assert.equal(provider.submitCalls, 0);
});
