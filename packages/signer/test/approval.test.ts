/**
 * The signer and a person's approval.
 *
 * A rule may say `approveAbove`. Above that amount the signer gives no
 * signature without an approval signed by the pinned key for exactly this
 * payment, and it gives one signature on each approval, ever. It checks
 * that for itself: what the payment server decided is not taken on trust,
 * and the count of used approvals is the signer's own, kept in its journal.
 *
 * Real when these run: the listener on 127.0.0.1, the checks, the journal
 * on disk, and EIP-712 signing with a throwaway key. Every key, address and
 * approval is made up when the tests run. Nothing touches a network, and
 * nothing here names a network with real funds.
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signApproval, signPolicy, type Approval, type Policy, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { Journal, listen, parseRequest, Signer } from '../src/index.ts';

type Hex = `0x${string}`;

const NETWORK = 'eip155:84532'; // Base Sepolia
const OTHER_NETWORK = 'eip155:8453'; // Named inside an approval only. Nothing is asked for on it.
const WHAT = 'https://seller.example/report';

const recipient = privateKeyToAccount(generatePrivateKey()).address;
const second = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;

const seconds = () => Math.floor(Date.now() / 1000);

interface World {
  address: Hex;
  developer: { publicKey: KeyObject; privateKey: KeyObject };
  journalPath: string;
  journal: Journal;
  logs: string[];
  signatures: () => number;
  url: string;
  close: () => void;
  /** Stop, and start again on the journal as it is on disk. */
  restart: () => Promise<void>;
}

async function world(now?: () => Date): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), 'signer-approval-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const developer = generateKeyPairSync('ed25519');
  const journalOptions = { key: randomBytes(32), keystoreId: 'keystore-under-test' };
  const journalPath = join(dir, 'signatures.journal.jsonl');
  const logs: string[] = [];
  let signatures = 0;
  const w = { address: account.address, developer, journalPath, logs, signatures: () => signatures } as World;
  const start = async (journal: Journal) => {
    const signer = new Signer({
      address: account.address,
      signTypedData: (args) => {
        signatures += 1;
        return account.signTypedData(args);
      },
      pinned: developer.publicKey,
      realFunds: false,
      journal,
      log: (line) => logs.push(line),
      ...(now ? { now } : {}),
    });
    const listening = await listen(signer, { port: 0 });
    w.journal = journal;
    w.url = listening.url;
    w.close = () => {
      listening.close();
      journal.close();
    };
  };
  await start(Journal.create(journalPath, journalOptions));
  w.restart = async () => {
    w.close();
    await start(Journal.open(journalPath, journalOptions));
  };
  return w;
}

/** 0.05 a payment, 0.10 in total, and a person above 0.01. */
const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_signer',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '50000',
  maxTotal: '100000',
  approveAbove: '10000',
  allowedDestinations: [recipient, second],
  notBefore: new Date(Date.now() - 3_600_000).toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});
const rule = (w: World, over: Partial<Policy> = {}): SignedPolicy => signPolicy(policy(over), w.developer.privateKey);

/** An approval of 0.03 to the recipient, given now, as `withanchor approve` would write it. */
const approval = (w: World, over: Partial<Approval> = {}, key: KeyObject = w.developer.privateKey, now = Date.now()): SignedApproval =>
  signApproval(
    {
      id: `apr_${randomUUID()}`,
      policyId: 'pol_signer',
      policyVersion: 1,
      network: NETWORK,
      resource: WHAT,
      destination: recipient,
      amount: '30000',
      asset: 'USDC',
      // One reading of the clock for both: two could differ by a millisecond, and 900 001 ms is more than the rule allows.
      approvedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 899_000).toISOString(),
      ...over,
    },
    key,
  );

const authorization = (w: World, over: Record<string, string> = {}) => ({
  from: w.address,
  to: recipient,
  value: '30000',
  validAfter: String(seconds() - 600),
  validBefore: String(seconds() + 60),
  nonce: `0x${randomBytes(32).toString('hex')}`,
  ...over,
});

type Answer = { status: number; body: { signature?: Hex; refused?: string }; text: string };

async function ask(w: World, auth: Record<string, string>, signed: SignedPolicy, given?: unknown): Promise<Answer> {
  const response = await fetch(`${w.url}/v1/sign`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ network: NETWORK, authorization: auth, rule: signed, ...(given === undefined ? {} : { approval: given }) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {}, text };
}

function refused(answer: Answer, why: RegExp): void {
  assert.equal(answer.status, 403, answer.text);
  assert.equal(answer.body.signature, undefined, 'a signature was given');
  assert.match(answer.body.refused ?? '', why);
}

test('at the amount the rule names, a signature needs nobody; above it, none is given without an approval', async () => {
  const w = await world();
  try {
    assert.equal((await ask(w, authorization(w, { value: '10000' }), rule(w))).status, 200);
    assert.equal(w.journal.entries[0]!.approvalId, undefined);

    refused(await ask(w, authorization(w, { value: '10001' }), rule(w)), /amount 10001 is above 10000, the most this rule pays without a person's approval\. It needs an approval for this one payment/);
    refused(await ask(w, authorization(w), rule(w)), /needs an approval/);
    assert.equal(w.signatures(), 1);
    assert.equal(w.journal.entries.length, 1);
  } finally {
    w.close();
  }
});

test('with an approval signed by the pinned key for this payment: signed, and the approval is counted before the key is used', async () => {
  const w = await world();
  try {
    const given = approval(w);
    const answer = await ask(w, authorization(w), rule(w), given);
    assert.equal(answer.status, 200, answer.text);
    assert.match(answer.body.signature ?? '', /^0x[0-9a-f]{130}$/);
    assert.equal(w.signatures(), 1);
    const [entry] = w.journal.entries;
    assert.equal(entry!.approvalId, given.approval.id);
    assert.equal(entry!.value, '30000');
    assert.ok(readFileSync(w.journalPath, 'utf8').includes(given.approval.id), 'the approval is not in the journal on disk');
    assert.ok(w.logs.some((line) => line.startsWith('signed: ') && line.includes(given.approval.id)), w.logs.join('\n'));
  } finally {
    w.close();
  }
});

test('an approval is signed under once: another nonce, another ask, and a restart all get nothing', async () => {
  const w = await world();
  try {
    const given = approval(w);
    assert.equal((await ask(w, authorization(w), rule(w), given)).status, 200);
    refused(await ask(w, authorization(w), rule(w), given), /approval cannot be used: it has already been used for a payment, and an approval pays once/);

    // The count is the journal's. A signer started again on it has not forgotten.
    await w.restart();
    assert.equal(w.journal.entries[0]!.approvalId, given.approval.id);
    refused(await ask(w, authorization(w), rule(w), given), /already been used/);
    assert.equal(w.signatures(), 1);
    assert.equal(w.journal.entries.length, 1);

    // A second approval, for the same payment, is a second yes.
    assert.equal((await ask(w, authorization(w), rule(w), approval(w))).status, 200);
    assert.equal(w.signatures(), 2);
  } finally {
    w.close();
  }
});

test('an approval is for one payment: any other amount, recipient, network, rule or asset gets no signature', async () => {
  const w = await world();
  try {
    const cases: Array<[what: string, auth: Record<string, string>, given: SignedApproval, why: RegExp]> = [
      ['more than was approved', { value: '40000' }, approval(w), /another amount/],
      ['less than was approved', { value: '20000' }, approval(w), /another amount/],
      ['another recipient the rule allows', { to: second }, approval(w), /another destination/],
      ['a recipient the rule does not allow', { to: stranger }, approval(w, { destination: stranger }), /not on the allowed list/],
      ['an approval given for another network', {}, approval(w, { network: OTHER_NETWORK }), /another network/],
      ['an approval under another rule', {}, approval(w, { policyId: 'pol_other' }), /another rule/],
      ['an approval under another version of the rule', {}, approval(w, { policyVersion: 2 }), /version/],
      ['an approval for another asset', {}, approval(w, { asset: 'DAI' }), /asset/],
    ];
    for (const [what, over, given, why] of cases) {
      const answer = await ask(w, authorization(w, over), rule(w), given);
      assert.equal(answer.status, 403, `${what}: ${answer.text}`);
      assert.match(answer.body.refused ?? '', why, what);
    }
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});

test('an approval for a POST is signed under, once, and is held to everything the signer can see', async () => {
  const w = await world();
  try {
    const post = { method: 'POST', bodySha256: createHash('sha256').update('{"query":"weather"}').digest('hex') } as const;
    // The signer sees a transfer and no request: which body is bought is the engine's to hold, like which URL.
    refused(await ask(w, authorization(w, { value: '40000' }), rule(w), approval(w, post)), /another amount/);
    refused(await ask(w, authorization(w, { to: second }), rule(w), approval(w, post)), /another destination/);
    // What does not say both, or was changed after signing, is not an approval.
    refused(await ask(w, authorization(w), rule(w), approval(w, { method: 'POST' })), /does not say everything an approval says/);
    refused(await ask(w, authorization(w), rule(w), approval(w, { bodySha256: post.bodySha256 })), /does not say everything an approval says/);
    refused(await ask(w, authorization(w), rule(w), approval(w, { ...post, method: 'GET' as never })), /does not say everything an approval says/);
    const edited = approval(w, post);
    edited.approval.bodySha256 = createHash('sha256').update('{"query":"weathes"}').digest('hex');
    refused(await ask(w, authorization(w), rule(w), edited), /signature is not valid/);
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);

    const given = approval(w, post);
    const answer = await ask(w, authorization(w), rule(w), given);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(w.journal.entries[0]!.approvalId, given.approval.id);
    refused(await ask(w, authorization(w), rule(w), given), /already been used/);
    assert.equal(w.signatures(), 1);
  } finally {
    w.close();
  }
});

test('an approval the pinned key did not sign, or that was changed after signing, gets no signature', async () => {
  const w = await world();
  try {
    const other = generateKeyPairSync('ed25519');
    refused(await ask(w, authorization(w), rule(w), approval(w, {}, other.privateKey)), /approval cannot be used: its signature is not valid/);

    const real = approval(w, { amount: '20000' });
    const raised = { approval: { ...real.approval, amount: '30000' }, signature: real.signature };
    refused(await ask(w, authorization(w), rule(w), raised), /signature is not valid/);

    // The rule's own signature is not an approval's, though one key made both.
    const signedRule = rule(w);
    refused(await ask(w, authorization(w), signedRule, { approval: approval(w).approval, signature: signedRule.signature }), /signature is not valid/);

    // A field this signer does not know may be a condition. It is not guessed at.
    const extra = signApproval({ ...approval(w).approval, anyAmount: true } as unknown as Approval, w.developer.privateKey);
    refused(await ask(w, authorization(w), rule(w), extra), /The approval has a field this version does not know: anyAmount/);

    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});

test('an approval is good for its time and no longer, by the signer\'s own clock', async () => {
  let at = Date.now();
  const w = await world(() => new Date(at));
  try {
    const signed = rule(w);
    const ago = (ms: number) => new Date(at - ms).toISOString();
    const ahead = (ms: number) => new Date(at + ms).toISOString();

    refused(await ask(w, authorization(w), signed, approval(w, { approvedAt: ago(901_000), expiresAt: ago(1000) })), /approval cannot be used: it has expired/);
    refused(await ask(w, authorization(w), signed, approval(w, { approvedAt: ahead(60_000), expiresAt: ahead(960_000) })), /not valid yet/);
    // Fifteen minutes unless the rule says otherwise. An approval that claims an hour is not one this rule allows.
    refused(await ask(w, authorization(w), signed, approval(w, { approvedAt: ago(1000), expiresAt: ahead(3_599_000) })), /longer than the 900 seconds this rule allows/);
    // A rule that allows a minute.
    refused(await ask(w, authorization(w), rule(w, { approvalLastsSeconds: 60 }), approval(w)), /longer than the 60 seconds this rule allows/);
    assert.equal(w.signatures(), 0);

    // Good now, and not once its time has passed: the same approval, unused, a quarter of an hour on.
    const given = approval(w, { approvedAt: ago(0), expiresAt: ahead(900_000) });
    at += 901_000;
    const later = { validAfter: '0', validBefore: String(Math.floor(at / 1000) + 60) };
    refused(await ask(w, authorization(w, later), signed, given), /it has expired/);
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});

test('an approval lifts no other limit: the most a payment may be, and the total, hold with one in hand', async () => {
  const w = await world();
  try {
    // 0.06 with a person's yes to 0.06, under a rule that pays 0.05 at most.
    const answer = await ask(w, authorization(w, { value: '60000' }), rule(w), approval(w, { amount: '60000' }));
    refused(answer, /per-payment|maxPerPayment|above the .*per payment|exceeds/i);
    assert.ok(!/approval/.test(answer.body.refused ?? ''), 'a refusal no approval could lift sent someone to approve');

    // The total: 0.05 and 0.05 are signed, each on its own approval. A third 0.03 is over 0.10, approval or not.
    for (let i = 0; i < 2; i++) assert.equal((await ask(w, authorization(w, { value: '50000' }), rule(w), approval(w, { amount: '50000' }))).status, 200);
    const third = await ask(w, authorization(w), rule(w), approval(w));
    refused(third, /total|budget/i);
    assert.ok(!/approval/.test(third.body.refused ?? ''));
    assert.equal(w.signatures(), 2);
  } finally {
    w.close();
  }
});

test('an approval that was not needed is not used up, and one sent with a rule that asks for none changes nothing', async () => {
  const w = await world();
  try {
    // 0.01 is at the amount, not above it. The approval sent along is left alone.
    const given = approval(w, { amount: '10000' });
    assert.equal((await ask(w, authorization(w, { value: '10000' }), rule(w), given)).status, 200);
    assert.equal(w.journal.entries[0]!.approvalId, undefined);

    // A rule without the field pays within its limits, whatever is sent along with it.
    const plain = rule(w, { approveAbove: undefined });
    assert.equal((await ask(w, authorization(w), plain, approval(w, {}, generateKeyPairSync('ed25519').privateKey))).status, 200);
    assert.equal(w.journal.entries[1]!.approvalId, undefined);
  } finally {
    w.close();
  }
});

test('what is sent as an approval has to be one: anything else is not a signing request', async () => {
  const w = await world();
  try {
    const good = { network: NETWORK, authorization: authorization(w), rule: rule(w) };
    for (const bad of [null, 'yes', true, 1, [], {}, { approval: {} }, { signature: 'x' }, { approval: [], signature: 'x' }, { approval: 'yes', signature: 'x' }, { approval: {}, signature: 7 }]) {
      const parsed = parseRequest({ ...good, approval: bad });
      assert.ok('problem' in parsed, JSON.stringify(bad));
      assert.match(parsed.problem, /approval is not a signed approval/);
      const answer = await ask(w, authorization(w), rule(w), bad);
      assert.equal(answer.status, 400, JSON.stringify(bad));
      assert.equal(answer.body.signature, undefined);
    }
    // The shape of one, with nothing true in it, is a request, and is refused as one.
    const empty = await ask(w, authorization(w), rule(w), { approval: {}, signature: 'x' });
    refused(empty, /approval cannot be used/);
    // The rule's two fields are checked for shape too.
    for (const over of [{ approveAbove: 10000 }, { approveAbove: '0.01' }, { approvalLastsSeconds: '900' }, { approvalLastsSeconds: 0 }]) {
      const body = { ...good, rule: { policy: { ...good.rule.policy, ...over }, signature: good.rule.signature } };
      assert.ok('problem' in parseRequest(body), JSON.stringify(over));
    }
    assert.equal(w.signatures(), 0);
    assert.equal(w.journal.entries.length, 0);
  } finally {
    w.close();
  }
});
