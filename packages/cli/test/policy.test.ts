/**
 * `policy create` and `policy show`, and what a payment server does with the
 * files they leave behind.
 *
 * The command is run in-process through `runPolicy`, and once as a real
 * process. The server side is `loadPolicyForStart` from `@withanchor/core`:
 * what a payment server calls before it serves anything.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPrivateKey, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Engine, Ledger, loadPolicyForStart, MockProvider, PolicyNotUsable, readPublicKey, verifyPolicy, type SignedPolicy } from '@withanchor/core';
import { runPolicy } from '../src/policy.ts';

const DESTINATION = '0x5085249D9cf732f9B54cCd7991A5799Ef86F509e';
const T0 = new Date('2026-12-05T12:00:00Z');

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  return {
    dir,
    signingKey: join(dir, 'keys', 'signing-key.pem'),
    publicKey: join(dir, 'server', 'public-key.pem'),
    policy: join(dir, 'server', 'policy.json'),
  };
}

/** Run the command with its output captured. */
function run(args: string[], now: Date = T0) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runPolicy(args, { out: (line) => out.push(line), err: (line) => err.push(line), now: () => now });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const createArgs = (w: ReturnType<typeof workspace>, extra: string[] = []) => [
  'create',
  '--signing-key', w.signingKey,
  '--public-key', w.publicKey,
  '--out', w.policy,
  '--agent', 'research-agent',
  '--asset', 'USDC',
  '--max-per-payment', '10000',
  '--max-total', '50000',
  '--destination', DESTINATION,
  '--expires-in', '1h',
  ...extra,
];

/** Everything that would give the signing key away if it appeared in an output. */
function secretsOf(signingKeyPath: string): string[] {
  const pem = readFileSync(signingKeyPath, 'utf8');
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const jwk = createPrivateKey(pem).export({ format: 'jwk' }) as { d: string };
  const raw = Buffer.from(jwk.d, 'base64url');
  return [body, jwk.d, raw.toString('base64'), raw.toString('hex')];
}
const assertNoSecret = (text: string, signingKeyPath: string) => {
  for (const secret of secretsOf(signingKeyPath)) assert.ok(!text.includes(secret), 'the signing key appears in the output');
  assert.ok(!text.includes('PRIVATE KEY'));
};

test('policy create: the rule it writes verifies against the public key it writes', () => {
  const w = workspace();
  const result = run(createArgs(w));
  assert.equal(result.code, 0, result.err);

  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  assert.deepEqual(signed.policy, {
    id: 'pol_research-agent',
    version: 1,
    agentId: 'research-agent',
    asset: 'USDC',
    maxPerPayment: '10000',
    maxTotal: '50000',
    allowedDestinations: [DESTINATION],
    notBefore: '2026-12-05T12:00:00.000Z',
    expiresAt: '2026-12-05T13:00:00.000Z',
  });
  assert.deepEqual(verifyPolicy(signed, readPublicKey(w.publicKey), T0, 0), { allowed: true });

  // And it is what a payment server accepts on start.
  const loaded = loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey, now: T0 });
  assert.deepEqual(loaded.signedPolicy, signed);
  assert.equal(loaded.publicKey.asymmetricKeyType, 'ed25519');
});

test('policy create: the signing key lives in its own file and is made once', () => {
  const w = workspace();
  assert.equal(run(createArgs(w)).code, 0);
  const firstKey = readFileSync(w.signingKey, 'utf8');
  const firstPublic = readFileSync(w.publicKey, 'utf8');
  assert.match(firstKey, /BEGIN PRIVATE KEY/);
  assert.match(firstPublic, /BEGIN PUBLIC KEY/);
  assert.deepEqual(readdirSync(join(w.dir, 'keys')), ['signing-key.pem'], 'nothing else is written beside the signing key');

  // A second rule is signed with the same key; the key file is never rewritten.
  const again = run(createArgs(w, ['--max-total', '90000']));
  assert.equal(again.code, 0, again.err);
  assert.equal(readFileSync(w.signingKey, 'utf8'), firstKey);
  assert.equal(readFileSync(w.publicKey, 'utf8'), firstPublic);
  assert.equal((JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy).policy.version, 2, 'the version moves up by itself');
});

test('a rule edited after signing is rejected, and the server refuses to start with it', async () => {
  const w = workspace();
  run(createArgs(w));
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  signed.policy.maxTotal = '999999999';
  writeFileSync(w.policy, JSON.stringify(signed, null, 2));

  assert.throws(() => loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey, now: T0 }), (error: Error) => {
    assert.ok(error instanceof PolicyNotUsable);
    assert.match(error.message, /signature is not valid/);
    return true;
  });

  // The engine says the same if it is handed the edited rule anyway.
  const provider = new MockProvider();
  const ledger = new Ledger(join(w.dir, 'edited.ledger.jsonl'));
  const engine = new Engine({ ledger, provider, developerPublicKey: readPublicKey(w.publicKey), now: () => T0 });
  const { payment } = await engine.pay(
    { idempotencyKey: randomUUID(), agentId: 'research-agent', destination: DESTINATION, amount: '10000', asset: 'USDC' },
    signed,
  );
  assert.equal(payment.state, 'rejected');
  assert.equal(provider.submitCalls, 0);
  ledger.close();
});

test('an expired rule is rejected, and the server refuses to start with one', async () => {
  const w = workspace();
  run(createArgs(w)); // signed at T0, good for one hour
  const later = new Date(T0.getTime() + 2 * 3_600_000);

  assert.doesNotThrow(() => loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey, now: new Date(T0.getTime() + 3_599_000) }));
  assert.throws(() => loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey, now: later }), /policy has expired/);

  const provider = new MockProvider();
  const ledger = new Ledger(join(w.dir, 'expired.ledger.jsonl'));
  const engine = new Engine({ ledger, provider, developerPublicKey: readPublicKey(w.publicKey), now: () => later });
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  const { payment, reason } = await engine.pay(
    { idempotencyKey: randomUUID(), agentId: 'research-agent', destination: DESTINATION, amount: '10000', asset: 'USDC' },
    signed,
  );
  assert.equal(payment.state, 'rejected');
  assert.match(reason!, /expired/);
  ledger.close();

  // The command will not write a rule that is already dead.
  const fresh = workspace();
  const dead = run([...createArgs(fresh).filter((arg) => arg !== '--expires-in' && arg !== '1h'), '--expires-at', '2026-12-05T11:00:00Z']);
  assert.equal(dead.code, 2);
  assert.match(dead.err, /already in the past/);
  assert.ok(!existsSync(fresh.policy) && !existsSync(fresh.signingKey));
});

test('an older version is rejected once a newer one has been used', async () => {
  const w = workspace();
  run(createArgs(w));
  const older = join(w.dir, 'server', 'policy.v1.json');
  copyFileSync(w.policy, older); // someone keeps the looser, older rule around
  run(createArgs(w, ['--max-total', '20000'])); // version 2, tighter

  const provider = new MockProvider();
  const ledger = new Ledger(join(w.dir, 'versions.ledger.jsonl'));
  const engine = new Engine({ ledger, provider, developerPublicKey: readPublicKey(w.publicKey), now: () => T0 });
  const pay = (signed: SignedPolicy) =>
    engine.pay({ idempotencyKey: randomUUID(), agentId: 'research-agent', destination: DESTINATION, amount: '10000', asset: 'USDC' }, signed);

  // Before version 2 has been used, version 1 is still a valid rule.
  assert.doesNotThrow(() => loadPolicyForStart({ policyPath: older, publicKeyPath: w.publicKey, now: T0, ledger }));

  const newer = loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey, now: T0, ledger }).signedPolicy;
  assert.equal(newer.policy.version, 2);
  assert.equal((await pay(newer)).payment.state, 'completed');

  // Now it has. The server will not start on version 1, and the engine will not pay under it.
  assert.throws(() => loadPolicyForStart({ policyPath: older, publicKeyPath: w.publicKey, now: T0, ledger }), /older than version 2 already used/);
  const replay = await pay(JSON.parse(readFileSync(older, 'utf8')) as SignedPolicy);
  assert.equal(replay.payment.state, 'rejected');
  assert.match(replay.reason!, /older/);
  assert.equal(provider.submitCalls, 1);
  ledger.close();

  // The command refuses to write a version that is not above the one in the file.
  const backwards = run(createArgs(w, ['--version', '2']));
  assert.equal(backwards.code, 2);
  assert.match(backwards.err, /version must be above 2/);
});

test("the server's configuration contains no path to the signing key", () => {
  const w = workspace();
  const result = run(createArgs(w));
  assert.equal(result.code, 0);

  // The command prints what the payment server needs: two files, neither of them the signing key.
  const settings = result.out.split('\n').filter((line) => /^\s*[A-Z_]+=/.test(line)).map((line) => line.trim());
  assert.deepEqual(settings, [`POLICY_FILE=${w.policy}`, `POLICY_PUBLIC_KEY_FILE=${w.publicKey}`]);

  // Neither file the server reads says where the signing key is, or holds it.
  for (const file of [w.policy, w.publicKey]) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(w.signingKey) && !text.includes('signing-key'), file);
    assertNoSecret(text, w.signingKey);
  }
  assertNoSecret(result.out + result.err, w.signingKey);

  // And if someone points the server at the signing key anyway, it refuses to use it.
  assert.throws(() => readPublicKey(w.signingKey), /private key/);
  assert.throws(() => loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.signingKey, now: T0 }), (error: Error) => {
    assert.ok(error instanceof PolicyNotUsable);
    assertNoSecret(error.message, w.signingKey);
    return true;
  });
});

test('policy show prints limits and expiry, and never the signing key', () => {
  const w = workspace();
  run(createArgs(w, ['--destination', '0x000000000000000000000000000000000000dEaD']));

  const shown = run(['show', '--policy', w.policy, '--public-key', w.publicKey, '--decimals', '6']);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /id\s+pol_research-agent/);
  assert.match(shown.out, /version\s+1/);
  assert.match(shown.out, /agent\s+research-agent/);
  assert.match(shown.out, /max per payment\s+10000 \(0\.01 USDC\)/);
  assert.match(shown.out, /max in total\s+50000 \(0\.05 USDC\)/);
  assert.ok(shown.out.includes(DESTINATION) && shown.out.includes('0x000000000000000000000000000000000000dEaD'));
  assert.match(shown.out, /expires\s+2026-12-05T13:00:00\.000Z \(in 1 h 0 min\)/);
  assert.match(shown.out, /signature\s+valid/);
  assertNoSecret(shown.out + shown.err, w.signingKey);
  assert.ok(!shown.out.includes(w.signingKey));

  // Without the public key it still prints the limits, and says the signature was not checked.
  const unchecked = run(['show', '--policy', w.policy]);
  assert.equal(unchecked.code, 0);
  assert.match(unchecked.out, /max per payment\s+10000\n/);
  assert.match(unchecked.out, /signature\s+not checked/);

  // An expired or edited rule is shown for what it is, with a failing exit code.
  const expired = run(['show', '--policy', w.policy, '--public-key', w.publicKey], new Date('2026-12-06T00:00:00Z'));
  assert.equal(expired.code, 1);
  assert.match(expired.out, /expires\s+2026-12-05T13:00:00\.000Z \(EXPIRED\)/);
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  signed.policy.maxPerPayment = '99999999';
  writeFileSync(w.policy, JSON.stringify(signed));
  const edited = run(['show', '--policy', w.policy, '--public-key', w.publicKey]);
  assert.equal(edited.code, 1);
  assert.match(edited.out, /signature\s+NOT VALID/);

  // `show` has no way to be handed the signing key.
  const handed = run(['show', '--policy', w.policy, '--signing-key', w.signingKey]);
  assert.equal(handed.code, 2);
  assert.match(handed.err, /unknown option --signing-key/);
  const wrongFile = run(['show', '--policy', w.policy, '--public-key', w.signingKey]);
  assert.equal(wrongFile.code, 1);
  assert.match(wrongFile.err, /holds a private key/);
  assertNoSecret(wrongFile.out + wrongFile.err, w.signingKey);
});

test('policy create: bad input writes nothing', () => {
  const cases: Array<[extra: string[], message: RegExp]> = [
    [['--max-per-payment', '0.01'], /--max-per-payment must be a whole number of smallest units/],
    [['--max-total', '-5'], /--max-total must be a whole number of smallest units/],
    [['--max-per-payment', '60000'], /--max-per-payment is above --max-total/],
    [['--expires-in', 'soon'], /--expires-in/],
    [['--version', '0'], /--version/],
    [['--surprise', 'x'], /unknown option --surprise/],
  ];
  for (const [extra, message] of cases) {
    const w = workspace();
    const result = run(createArgs(w, extra));
    assert.equal(result.code, 2, extra.join(' '));
    assert.match(result.err, message);
    assert.ok(!existsSync(w.policy) && !existsSync(w.signingKey) && !existsSync(w.publicKey), extra.join(' '));
  }
  // Required options.
  const w = workspace();
  const missing = run(['create', '--signing-key', w.signingKey, '--public-key', w.publicKey, '--out', w.policy]);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /--asset/);
  assert.ok(!existsSync(w.signingKey));
  assert.equal(run(['frobnicate']).code, 2);
  assert.equal(run([]).code, 2);
});

test('policy create and show as a real process: the key reaches no output', () => {
  const w = workspace();
  const main = join(import.meta.dirname, '..', 'src', 'main.ts');
  const create = spawnSync(process.execPath, [main, 'policy', ...createArgs(w)], { encoding: 'utf8' });
  assert.equal(create.status, 0, create.stderr);
  const show = spawnSync(process.execPath, [main, 'policy', 'show', '--policy', w.policy, '--public-key', w.publicKey], { encoding: 'utf8' });
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /signature\s+valid/);
  assertNoSecret(create.stdout + create.stderr + show.stdout + show.stderr, w.signingKey);
  assert.doesNotThrow(() => loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey }));
});
