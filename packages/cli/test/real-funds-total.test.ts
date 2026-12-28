/**
 * `status` and `approve` where funds are real: what they say is left of a
 * rule is counted over the ledgers of every network with real funds, by the
 * rule's id, as the engine counts it. With one of them missing or damaged
 * no figure is said and nothing is approved.
 *
 * The ledgers are in a temporary folder the test names, and hold payments
 * written by hand. The chain is a fake, no signer runs, and no passphrase
 * is ever asked for: `approve` stops before that or fails the test.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger, signPolicy, type Policy, type State } from '@withanchor/core';
import { ledgerNameFor } from '@withanchor/mcp';
import { networkNamed } from '@withanchor/x402';
import { FakeChain } from '@withanchor/x402/testing';
import { runCli, type CliIo } from '../src/index.ts';

const BASE = networkNamed('base-mainnet');
const POLYGON = networkNamed('polygon');
const seller = '0x2222222222222222222222222222222222222222';

/** 0.10 in all; a person is asked above 0.01. */
const RULE: Policy = {
  id: 'pol_agent', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '50000', maxTotal: '100000', approveAbove: '10000',
  allowedDestinations: [seller], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z',
};

function record(ledger: Ledger, amount: string, state: State, policyId = RULE.id, note?: string, asset = RULE.asset): string {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent', destination: seller, amount, asset, resource: 'https://seller.test/report' });
  if (state === 'rejected') {
    ledger.transition(id, 'rejected', 'reported', { note: note ?? 'no' });
    return id;
  }
  ledger.transition(id, 'authorized', 'reported', { policyId, policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  if (state === 'failed') ledger.transition(id, 'unknown', 'reported');
  ledger.transition(id, state, state === 'failed' ? 'verified' : 'reported', state === 'completed' ? { providerRef: '0xearlier' } : {});
  return id;
}

function world(rule = RULE) {
  const project = mkdtempSync(join(tmpdir(), 'real-total-project-'));
  const home = mkdtempSync(join(tmpdir(), 'real-total-ledgers-'));
  const own = mkdtempSync(join(tmpdir(), 'real-total-own-'));
  const developer = generateKeyPairSync('ed25519');
  writeFileSync(join(project, 'policy.json'), JSON.stringify(signPolicy(rule, developer.privateKey)));
  writeFileSync(join(project, 'public-key.pem'), developer.publicKey.export({ type: 'spki', format: 'pem' }) as string);
  const slash = (path: string) => path.replaceAll('\\', '/');
  writeFileSync(join(project, 'settings'), `ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=${slash(join(project, 'policy.json'))}\nPOLICY_PUBLIC_KEY_FILE=${slash(join(project, 'public-key.pem'))}\nANCHOR_SIGNER_URL=http://127.0.0.1:9\n`);
  const lines: string[] = [];
  const io = {
    out: (line: string) => void lines.push(line),
    err: (line: string) => void lines.push(line),
    terminal: true,
    secret: async () => assert.fail('a passphrase was asked for'),
    line: async () => assert.fail('a line was asked for'),
    env: { LOCALAPPDATA: own, XDG_STATE_HOME: own },
    cwd: project,
    reach: { chain: new FakeChain() },
    fundsHome: home,
    signer: async () => assert.fail('the signer was started'),
  } as unknown as CliIo;
  const run = async (...args: string[]) => {
    lines.length = 0;
    const code = await runCli([...args, '--env', 'settings'], io);
    return { code, out: lines.join('\n') };
  };
  return { here: new Ledger(join(home, ledgerNameFor(BASE)), BASE), there: new Ledger(join(home, ledgerNameFor(POLYGON)), POLYGON), run };
}

test("status: what is spent and left is counted over every network's ledger, by the rule's id", async () => {
  const w = world();
  record(w.here, '20000', 'completed');
  assert.match((await w.run('status')).out, /^spent {6}0\.02 USDC of 0\.1 USDC under this rule; 0\.08 USDC left$/m);

  record(w.there, '30000', 'completed');
  record(w.there, '900000', 'completed', 'pol_other');
  const both = await w.run('status');
  assert.equal(both.code, 0, both.out);
  assert.match(both.out, /^spent {6}0\.05 USDC of 0\.1 USDC under this rule; 0\.05 USDC left$/m);
  assert.match(both.out, /limits: the rule below, and no other\. Its total is counted across every network with real funds$/m);
  assert.match(both.out, /0\.03 USDC of it was spent on other networks with real funds\. One rule id has one total over all of them\./);
  assert.match(both.out, /That is the ledgers' count\. The signer keeps its own/);

  // One that failed over there after it was signed for: the signer counts it for good.
  record(w.there, '10000', 'failed');
  assert.match((await w.run('status')).out, /1 payment under this rule failed after the signer may have signed for it: 0\.01 USDC in all\. Counting it, 0\.04 USDC is left, not 0\.05 USDC\./);

  // All of it spent, most of it elsewhere.
  record(w.there, '50000', 'completed');
  const full = await w.run('status');
  assert.match(full.out, /^spent {6}0\.1 USDC of 0\.1 USDC under this rule; 0 USDC left\. Nothing more is paid under it$/m);
  assert.match(full.out, /The rule's total is used up, so a person has to sign a rule with a new total/);
});

test('status: with another ledger that cannot be counted, nothing is said to be left', async () => {
  const w = world();
  record(w.here, '20000', 'completed');
  record(w.here, '10000', 'failed');
  record(w.here, '45000', 'rejected', RULE.id, 'amount would exceed the total budget');
  record(w.there, '30000', 'completed');
  const whole = readFileSync(w.there.path, 'utf8');
  w.there.close();
  writeFileSync(w.there.path, `${'#'.repeat(40)}\n${whole}`);
  const { code, out } = await w.run('status');
  assert.equal(code, 0, out);
  assert.match(out, /^spent {6}0\.02 USDC or more of 0\.1 USDC under this rule\. What is left is not known$/m);
  assert.match(out, /Not all that is spent could be counted, over the ledgers of all networks with real funds, and nothing is paid under this rule until it can be: /);
  assert.match(out, /The rule has too little left of its total for a payment of 0\.045 USDC, so a person/);
  assert.doesNotMatch(out, /USDC left|USDC is left|0\.08|0\.07/);
});

test('status: an amount that is no whole number, in either ledger, gives no figure for what is left', async () => {
  for (const which of ['here', 'there'] as const) {
    for (const amount of ['-90000', '', '0x1', 'x']) {
      const w = world();
      record(w.here, '20000', 'completed');
      record(w[which], amount, 'completed');
      const { code, out } = await w.run('status');
      assert.equal(code, 0, `${which} ${JSON.stringify(amount)}\n${out}`);
      assert.match(out, /or more of 0\.1 USDC under this rule\. What is left is not known$/m, `${which} ${JSON.stringify(amount)}`);
      assert.doesNotMatch(out, /USDC left|USDC is left/);
    }
  }
});

test('approve: a payment the rule has no room for over all the ledgers is not approved', async () => {
  const w = world();
  const waiting = record(w.here, '40000', 'rejected', RULE.id, 'it needs an approval');
  record(w.there, '70000', 'completed');
  const refused = await w.run('approve', waiting);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, new RegExp(`an approval would not get payment ${waiting} paid: amount would exceed the total budget`));

  const whole = readFileSync(w.there.path, 'utf8');
  w.there.close();
  writeFileSync(w.there.path, `${'#'.repeat(40)}\n${whole}`);
  const unread = await w.run('approve', waiting);
  assert.equal(unread.code, 1, unread.out);
  assert.match(unread.out, /what the rule has left is not known, so nothing was approved: the ledgers of the networks with real funds could not be counted/);
});

test('approve: a payment in an asset that is not paid with real funds is not approved, whatever the rule says', async () => {
  const w = world({ ...RULE, asset: 'OUSD' });
  const waiting = record(w.here, '40000', 'rejected', RULE.id, 'it needs an approval', 'OUSD');
  const refused = await w.run('approve', waiting);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, new RegExp(`an approval would not get payment ${waiting} paid: OUSD is not an asset Anchor pays in where funds are real`));
});
