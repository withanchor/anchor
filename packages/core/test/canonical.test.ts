/**
 * The bytes a rule and an approval are signed over.
 *
 * They are the fields as JSON with the keys in order, so the order is part
 * of every signature. It must be the same on every computer: a rule signed
 * on one and checked on another is the ordinary case (a laptop and a
 * server). Sorting by the language of the computer is not that. Under
 * Oromo, "anySeller" comes after "asset"; under Hawaiian, "bodySha256"
 * comes after "id".
 *
 * The key here is made for the test and signs nothing else.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonical, signApproval, signPolicy, verifyPolicy, type Approval, type Policy } from '../src/index.ts';

const POLICY: Policy = {
  id: 'pol_1',
  version: 1,
  agentId: 'agent',
  asset: 'USDC',
  maxPerPayment: '20000',
  maxTotal: '100000',
  approveAbove: '10000',
  approvalLastsSeconds: 600,
  anySeller: true,
  allowedDestinations: ['0x000000000000000000000000000000000000dEaD'],
  notBefore: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-08T00:00:00.000Z',
};

const APPROVAL: Approval = {
  id: 'apr_1',
  policyId: 'pol_1',
  policyVersion: 1,
  network: 'eip155:84532',
  resource: 'https://seller.example/report',
  method: 'POST',
  bodySha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  destination: '0x000000000000000000000000000000000000dEaD',
  amount: '15000',
  asset: 'USDC',
  approvedAt: '2026-12-02T00:00:00.000Z',
  expiresAt: '2026-12-02T00:10:00.000Z',
};

/** The bytes every rule with these fields has been signed over, in every release. */
const POLICY_BYTES =
  '{"agentId":"agent","allowedDestinations":["0x000000000000000000000000000000000000dEaD"],"anySeller":true,"approvalLastsSeconds":600,"approveAbove":"10000","asset":"USDC",' +
  '"expiresAt":"2026-12-08T00:00:00.000Z","id":"pol_1","maxPerPayment":"20000","maxTotal":"100000","notBefore":"2026-12-01T00:00:00.000Z","version":1}';

test('a rule is signed over these bytes, whatever order its fields were written in', () => {
  assert.equal(canonical(POLICY).toString('utf8'), POLICY_BYTES);
  const backwards = Object.fromEntries(Object.entries(POLICY).reverse()) as unknown as Policy;
  assert.equal(canonical(backwards).toString('utf8'), POLICY_BYTES);
});

test('keys are put in order by their characters, not by a language: capitals first, then small letters', () => {
  const odd = { b: 1, a: 2, B: 3, _: 4, aa: 5, Z: 6, '1': 7 } as unknown as Policy;
  // JSON.stringify writes a key that is a whole number first, whatever came before it. Every key of a rule or an approval is a word.
  assert.equal(canonical(odd).toString('utf8'), '{"1":7,"B":3,"Z":6,"_":4,"a":2,"aa":5,"b":1}');
});

test('a rule and an approval signed on a computer set to another language are the same, signature for signature', (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const here = { policy: signPolicy(POLICY, privateKey).signature, approval: signApproval(APPROVAL, privateKey).signature };

  const child = `
    import { createPrivateKey } from 'node:crypto';
    import { readFileSync } from 'node:fs';
    import { signApproval, signPolicy } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
    const { pem, policy, approval } = JSON.parse(readFileSync(0, 'utf8'));
    const key = createPrivateKey(pem);
    console.log(JSON.stringify({ locale: new Intl.Collator().resolvedOptions().locale, policy: signPolicy(policy, key).signature, approval: signApproval(approval, key).signature }));
  `;
  for (const language of ['om_ET.UTF-8', 'haw_US.UTF-8']) {
    const ran = spawnSync(process.execPath, ['--input-type=module', '-e', child], {
      input: JSON.stringify({ pem, policy: POLICY, approval: APPROVAL }),
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: language, LANG: language, LANGUAGE: language },
      cwd: fileURLToPath(new URL('..', import.meta.url)),
    });
    assert.equal(ran.status, 0, ran.stderr);
    const there = JSON.parse(ran.stdout) as { locale: string; policy: string; approval: string };
    // Where the system and not the environment sets the language (Windows), the other process has this one's language, and this says so.
    t.diagnostic(`asked for ${language}, the other process sorts as ${there.locale}`);
    assert.equal(there.policy, here.policy, `a rule signed under ${there.locale} is not the rule signed here`);
    assert.equal(there.approval, here.approval, `an approval signed under ${there.locale} is not the approval signed here`);
  }
  assert.deepEqual(verifyPolicy({ policy: POLICY, signature: here.policy }, publicKey, new Date('2026-12-02T00:00:00Z'), 0), { allowed: true });
});
