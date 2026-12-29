/**
 * `policy create`, `policy seal-key` and `policy show`, and what a payment
 * server does with the files they leave behind.
 *
 * The command is run in-process through `runPolicy`, with the person at the
 * terminal stood in for, and as a real process, where there is no terminal
 * and so nothing is signed. The server side is `loadPolicyForStart` from
 * `@withanchor/core`: what a payment server calls before it serves anything.
 *
 * The key that signs rules is sealed under a passphrase. Every passphrase
 * here is made up for the test and opens nothing else.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Engine, Ledger, loadPolicyForStart, MockProvider, PolicyNotUsable, readPublicKey, verifyPolicy, type SignedPolicy } from '@withanchor/core';
import { fingerprintOf, Interrupted, NOTHING_TYPED, openRuleKey, readSealed, RULE_KEY_FILE, spaced, stateDir } from '@withanchor/signer';
import { runPolicy } from '../src/policy.ts';

const DESTINATION = '0x5085249D9cf732f9B54cCd7991A5799Ef86F509e';
const T0 = new Date('2026-12-05T12:00:00Z');
const PASSPHRASE = 'a passphrase made up for this test';

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  return {
    dir,
    signingKey: join(dir, 'keys', 'rule-key.sealed.json'),
    publicKey: join(dir, 'server', 'public-key.pem'),
    policy: join(dir, 'server', 'policy.json'),
  };
}

/**
 * Run the command with its output captured and a person stood in for. The
 * person types `PASSPHRASE` at every prompt unless `typed` says otherwise.
 */
async function run(args: string[], now: Date = T0, person: { terminal?: boolean; typed?: string[]; answers?: string[]; env?: Record<string, string> } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const typed = person.typed ? [...person.typed] : undefined;
  const answers = [...(person.answers ?? [])];
  const code = await runPolicy(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    now: () => now,
    terminal: person.terminal ?? true,
    secret: async (question) => {
      asked.push(question);
      if (typed?.length === 0) throw new Interrupted('interrupted');
      return typed ? typed.shift()! : PASSPHRASE;
    },
    // A question whose answer may be shown. Unless the test gives answers, the person just presses Enter.
    line: async (question) => {
      asked.push(question);
      return answers.shift() ?? '';
    },
    env: person.env ?? {},
  });
  return { code, out: out.join('\n'), err: err.join('\n'), asked };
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

/** Everything that would give the signing key away if it appeared in an output: the key in every form, and the passphrase. */
function secretsOf(signingKeyPath: string, passphrase: string = PASSPHRASE): string[] {
  const key = openRuleKey(readSealed(signingKeyPath), passphrase);
  const pem = key.export({ type: 'pkcs8', format: 'pem' }) as string;
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const jwk = key.export({ format: 'jwk' }) as { d: string };
  const raw = Buffer.from(jwk.d, 'base64url');
  return [body, jwk.d, raw.toString('base64'), raw.toString('hex'), passphrase];
}
const assertNoSecret = (text: string, signingKeyPath: string) => {
  for (const secret of secretsOf(signingKeyPath)) assert.ok(!text.includes(secret), 'the signing key or its passphrase appears in the output');
  assert.ok(!text.includes('PRIVATE KEY'));
};

test('policy create: the rule it writes verifies against the public key it writes', async () => {
  const w = workspace();
  const result = await run(createArgs(w));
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

  // It says which key signed, as the signer says which key it obeys, so that a person can compare the two.
  assert.ok(result.out.includes(spaced(fingerprintOf(readPublicKey(w.publicKey)))), 'the fingerprint of the rule key is shown');
});

test('policy create: the signing key is sealed in its own file, made once, and opened by its passphrase only', async () => {
  const w = workspace();
  const first = await run(createArgs(w));
  assert.equal(first.code, 0, first.err);
  // Made now: a new passphrase, asked for twice.
  assert.equal(first.asked.length, 2);
  assert.match(first.asked[0]!, /New rule passphrase/);
  assert.match(first.out, /created now, sealed/);

  // On disk it is sealed. No form of the key is in the file, and nothing else is written beside it.
  const firstKey = readFileSync(w.signingKey, 'utf8');
  const firstPublic = readFileSync(w.publicKey, 'utf8');
  assert.equal((JSON.parse(firstKey) as { anchor: string }).anchor, 'sealed/v1');
  assert.ok(!firstKey.includes('PRIVATE KEY'));
  for (const secret of secretsOf(w.signingKey)) assert.ok(!firstKey.includes(secret), 'the sealed file holds the key or the passphrase in the clear');
  assert.match(firstPublic, /BEGIN PUBLIC KEY/);
  assert.deepEqual(readdirSync(join(w.dir, 'keys')), ['rule-key.sealed.json'], 'nothing else is written beside the signing key');
  assertNoSecret(first.out + first.err + first.asked.join('\n'), w.signingKey);

  // A second rule is signed with the same key, opened with the passphrase; the key file is never rewritten.
  const again = await run(createArgs(w, ['--max-total', '90000', '--replace']));
  assert.equal(again.code, 0, again.err);
  assert.equal(again.asked.length, 1);
  assert.match(again.asked[0]!, /^Rule passphrase/);
  assert.match(again.out, /already there/);
  assert.equal(readFileSync(w.signingKey, 'utf8'), firstKey);
  assert.equal(readFileSync(w.publicKey, 'utf8'), firstPublic);
  assert.equal((JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy).policy.version, 2, 'the version moves up by itself');

  // The wrong passphrase signs nothing and changes nothing.
  const ruleBefore = readFileSync(w.policy, 'utf8');
  const wrong = await run(createArgs(w, ['--max-total', '999999', '--replace']), T0, { typed: ['not the passphrase, at all'] });
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /the passphrase is wrong, or the file has been changed/);
  assert.equal(readFileSync(w.policy, 'utf8'), ruleBefore);
  assert.equal(readFileSync(w.signingKey, 'utf8'), firstKey);
  assert.ok(!(wrong.out + wrong.err).includes('not the passphrase, at all'), 'what was typed is shown');

  // A sealed file edited by one character opens for nobody.
  const edited = workspace();
  mkdirSync(join(edited.dir, 'keys'));
  const sealed = JSON.parse(firstKey) as { ciphertext: string };
  sealed.ciphertext = (sealed.ciphertext[0] === 'A' ? 'B' : 'A') + sealed.ciphertext.slice(1);
  writeFileSync(edited.signingKey, JSON.stringify(sealed));
  const tampered = await run(createArgs(edited));
  assert.equal(tampered.code, 1);
  assert.match(tampered.err, /the passphrase is wrong, or the file has been changed/);
  assert.ok(!existsSync(edited.policy));
});

test('policy create and seal-key: a new passphrase must be long enough and typed the same twice, and is asked for until it is', async () => {
  const w = workspace();
  const typed = ['short', '', 'one passphrase long enough', 'another passphrase long enough', PASSPHRASE, PASSPHRASE];
  const right = await run(createArgs(w), T0, { typed });
  assert.equal(right.code, 0, right.err);
  assert.equal(right.asked.length, typed.length);
  const [short, nothing, differ, ...more] = right.err.split('\n');
  assert.deepEqual([short, nothing, differ, more], ['That is too short: a passphrase must be at least 14 characters. Try again.', NOTHING_TYPED, 'The two passphrases are not the same. Type both again.', []]);
  assert.ok(!(right.out + right.err).includes('passphrase long enough'));
  openRuleKey(readSealed(w.signingKey), PASSPHRASE);

  const plain = join(w.dir, 'plain.pem');
  writeFileSync(plain, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const sealed = await run(['seal-key', '--from', plain, '--out', join(w.dir, 'other.json')], T0, { typed: ['short', PASSPHRASE, PASSPHRASE] });
  assert.equal(sealed.code, 0, sealed.err);

  // Several that are refused, then Ctrl-C.
  for (const answers of [['short', 'short'], ['one passphrase long enough', 'another passphrase long enough', 'short']]) {
    const left = workspace();
    await assert.rejects(run(createArgs(left), T0, { typed: answers }), Interrupted);
    assert.ok(!existsSync(left.signingKey) && !existsSync(left.policy) && !existsSync(left.publicKey), 'nothing was made');
  }
});

test('policy create needs a person at a terminal: without one nothing is asked, signed or written', async () => {
  // No key yet.
  const w = workspace();
  const none = await run(createArgs(w), T0, { terminal: false });
  assert.equal(none.code, 2);
  assert.match(none.err, /needs a person at a terminal/);
  assert.equal(none.asked.length, 0, 'a passphrase was asked for with nobody to ask');
  assert.ok(!existsSync(w.signingKey) && !existsSync(w.policy) && !existsSync(w.publicKey));

  // A sealed key already there: still nothing, and the rule in place is not replaced.
  assert.equal((await run(createArgs(w))).code, 0);
  const ruleBefore = readFileSync(w.policy, 'utf8');
  const again = await run(createArgs(w, ['--max-total', '999999']), T0, { terminal: false });
  assert.equal(again.code, 2);
  assert.equal(again.asked.length, 0);
  assert.equal(readFileSync(w.policy, 'utf8'), ruleBefore);

  // Reading a rule needs nobody.
  assert.equal((await run(['show', '--policy', w.policy, '--public-key', w.publicKey], T0, { terminal: false })).code, 0);
});

/** Every file in a folder with its content, so that any change shows. */
const contents = (dir: string) => new Map(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), 'utf8')]));

test('policy create over a rule still in force: refused without --replace, nothing asked and nothing changed', async () => {
  const w = workspace();
  assert.equal((await run(createArgs(w))).code, 0);
  const before = contents(join(w.dir, 'server'));
  const keyBefore = readFileSync(w.signingKey, 'utf8');

  // Half an hour later the rule still has half an hour to run.
  const second = await run(createArgs(w, ['--max-total', '90000']), new Date(T0.getTime() + 1_800_000));
  assert.equal(second.code, 1, second.out);
  assert.match(second.err, /already holds a rule.*in force until 2026-12-05T13:00:00.000Z/s);
  assert.match(second.err, /--replace/);
  assert.equal(second.asked.length, 0, 'a passphrase or a question was asked before the refusal');
  assert.deepEqual(contents(join(w.dir, 'server')), before, 'the rule or the public key was changed');
  assert.equal(readFileSync(w.signingKey, 'utf8'), keyBefore);

  // A rule that has not started yet is in force too, as far as replacing it goes.
  const early = workspace();
  assert.equal((await run(createArgs(early, ['--not-before', '2026-12-05T12:30:00Z']))).code, 0);
  const earlyBefore = contents(join(early.dir, 'server'));
  const refused = await run(createArgs(early));
  assert.equal(refused.code, 1);
  assert.deepEqual(contents(join(early.dir, 'server')), earlyBefore);
});

test('policy create --replace keeps the old rule beside the new one, under a dated name, and never deletes it', async () => {
  const w = workspace();
  assert.equal((await run(createArgs(w))).code, 0);
  const oldRule = readFileSync(w.policy, 'utf8');
  const oldPublic = readFileSync(w.publicKey, 'utf8');
  const at = new Date('2026-12-05T12:30:45Z');

  const replaced = await run(createArgs(w, ['--max-total', '20000', '--replace']), at);
  assert.equal(replaced.code, 0, replaced.err);
  const kept = join(w.dir, 'server', 'policy.json.replaced-2026-12-05T12-30-45Z');
  assert.equal(readFileSync(kept, 'utf8'), oldRule, 'the old rule is kept as it was');
  assert.ok(replaced.out.includes(kept), 'it says where the old rule is');
  const now = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  assert.equal(now.policy.maxTotal, '20000');
  assert.equal(now.policy.version, 2);
  // Same signing key: the public key is the same, is not copied, and nothing is said about the signer.
  assert.equal(readFileSync(w.publicKey, 'utf8'), oldPublic);
  assert.deepEqual([...contents(join(w.dir, 'server')).keys()], ['policy.json', 'policy.json.replaced-2026-12-05T12-30-45Z', 'public-key.pem']);
  assert.doesNotMatch(replaced.out, /pinned/);

  // A second replacement in the same second does not write over the first one kept.
  const again = await run(createArgs(w, ['--max-total', '30000', '--replace']), at);
  assert.equal(again.code, 0, again.err);
  assert.equal(readFileSync(kept, 'utf8'), oldRule);
  const names = [...contents(join(w.dir, 'server')).keys()].filter((name) => name.startsWith('policy.json.replaced-'));
  assert.equal(names.length, 2);
  assertNoSecret(replaced.out + replaced.err + again.out + again.err, w.signingKey);
});

test('policy create over an expired rule asks first, and replaces it only if the person types "replace"', async () => {
  const w = workspace();
  assert.equal((await run(createArgs(w))).code, 0); // good for one hour from T0
  const before = contents(join(w.dir, 'server'));
  const later = new Date(T0.getTime() + 2 * 3_600_000);

  for (const answer of ['', 'y', 'yes', 'Replace ']) {
    const declined = await run(createArgs(w), later, { answers: [answer] });
    assert.equal(declined.code, 1, `answer ${JSON.stringify(answer)}`);
    assert.match(declined.asked[0]!, /Type "replace"/);
    assert.match(declined.out, /expired at 2026-12-05T13:00:00.000Z/);
    assert.match(declined.err, /not replaced/);
    assert.equal(declined.asked.length, 1, 'a passphrase was asked for after the person said no');
    assert.deepEqual(contents(join(w.dir, 'server')), before);
  }

  const confirmed = await run(createArgs(w), later, { answers: ['replace'] });
  assert.equal(confirmed.code, 0, confirmed.err);
  assert.match(confirmed.asked[0]!, /Type "replace"/);
  assert.match(confirmed.asked[1]!, /^Rule passphrase/);
  assert.equal(readFileSync(join(w.dir, 'server', 'policy.json.replaced-2026-12-05T14-00-00Z'), 'utf8'), before.get('policy.json'));
  assert.equal((JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy).policy.version, 2);

  // With nobody to ask a question of, an expired rule is not replaced without --replace.
  const noQuestion = workspace();
  assert.equal((await run(createArgs(noQuestion))).code, 0);
  const keep = contents(join(noQuestion.dir, 'server'));
  const out: string[] = [];
  const code = await runPolicy(createArgs(noQuestion), { out: (line) => out.push(line), err: (line) => out.push(line), now: () => later, terminal: true, secret: async () => PASSPHRASE, env: {} });
  assert.equal(code, 1, out.join('\n'));
  assert.match(out.join('\n'), /--replace/);
  assert.deepEqual(contents(join(noQuestion.dir, 'server')), keep);
});

test('a new rule key: the old public key is kept too, and it says a running signer still has the old one pinned', async () => {
  const w = workspace();
  assert.equal((await run(createArgs(w))).code, 0);
  const oldPublic = readFileSync(w.publicKey, 'utf8');
  const otherKey = join(w.dir, 'other-keys', 'rule-key.sealed.json');
  const withOtherKey = (extra: string[]) => [...createArgs(w, extra).filter((arg) => arg !== w.signingKey && arg !== '--signing-key'), '--signing-key', otherKey];

  // A new key behind a rule in force is refused like any replacement, and no key is made.
  const refused = await run(withOtherKey([]));
  assert.equal(refused.code, 1);
  assert.ok(!existsSync(otherKey), 'a signing key was made for a rule that was refused');
  assert.equal(readFileSync(w.publicKey, 'utf8'), oldPublic);

  const replaced = await run(withOtherKey(['--replace']));
  assert.equal(replaced.code, 0, replaced.err);
  assert.notEqual(readFileSync(w.publicKey, 'utf8'), oldPublic);
  assert.equal(readFileSync(join(w.dir, 'server', 'public-key.pem.replaced-2026-12-05T12-00-00Z'), 'utf8'), oldPublic, 'the old public key is kept');
  assert.ok(existsSync(join(w.dir, 'server', 'policy.json.replaced-2026-12-05T12-00-00Z')));
  assert.match(replaced.out, /rule key has changed/i);
  assert.match(replaced.out, /running signer still has the old public key pinned/);
  assert.match(replaced.out, /restart/i);
  assert.ok(replaced.out.includes(spaced(fingerprintOf(createPublicKey(oldPublic)))), 'the old key is named, so the person can tell which signer is meant');
});

test('a signing key in plain text is refused, and policy seal-key seals it without changing it', async () => {
  const w = workspace();
  const plain = join(w.dir, 'keys', 'signing-key.pem');
  const old = generateKeyPairSync('ed25519');
  mkdirSync(join(w.dir, 'keys'));
  writeFileSync(plain, old.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const plainText = readFileSync(plain, 'utf8');

  // The key as `policy create` used to leave it: refused, with the way out named. Nothing is asked.
  const refused = await run([...createArgs(w).filter((arg) => arg !== w.signingKey && arg !== '--signing-key'), '--signing-key', plain]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /is a signing key in plain text/);
  assert.match(refused.err, /policy seal-key --from/);
  assert.equal(refused.asked.length, 0);
  assert.ok(!existsSync(w.policy) && !existsSync(w.publicKey));
  assert.equal(readFileSync(plain, 'utf8'), plainText);

  // Sealing needs a person too.
  const nobody = await run(['seal-key', '--from', plain, '--out', w.signingKey], T0, { terminal: false });
  assert.equal(nobody.code, 2);
  assert.match(nobody.err, /needs a person at a terminal/);
  assert.ok(!existsSync(w.signingKey));

  // Seal it. The plain file is read and left exactly as it was; removing it is the person's to do.
  const sealed = await run(['seal-key', '--from', plain, '--out', w.signingKey]);
  assert.equal(sealed.code, 0, sealed.err);
  assert.equal(sealed.asked.length, 2);
  assert.match(sealed.asked[0]!, /New rule passphrase/);
  assert.equal(readFileSync(plain, 'utf8'), plainText);
  assert.match(sealed.out, /still there.*Delete it yourself/s);
  assert.ok(sealed.out.includes(spaced(fingerprintOf(old.publicKey))), 'the fingerprint of the key that was sealed is shown');
  assertNoSecret(sealed.out + sealed.err + readFileSync(w.signingKey, 'utf8'), w.signingKey);

  // What was sealed is that key: a rule signed with the sealed file verifies against the old public key.
  const made = await run(createArgs(w));
  assert.equal(made.code, 0, made.err);
  assert.equal(readFileSync(w.publicKey, 'utf8'), createPublicKey(old.privateKey).export({ type: 'spki', format: 'pem' }));
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  assert.deepEqual(verifyPolicy(signed, old.publicKey, T0, 0), { allowed: true });

  // It never replaces a sealed key, and it seals keys and nothing else.
  const twice = await run(['seal-key', '--from', plain, '--out', w.signingKey]);
  assert.equal(twice.code, 1);
  assert.match(twice.err, /already there/);
  const notAKey = join(w.dir, 'notes.txt');
  writeFileSync(notAKey, 'not a key');
  const wrongFile = await run(['seal-key', '--from', notAKey, '--out', join(w.dir, 'keys', 'other.sealed.json')]);
  assert.equal(wrongFile.code, 2);
  assert.match(wrongFile.err, /not a private key in PEM form/);
  assert.equal((await run(['seal-key', '--out', join(w.dir, 'x.sealed.json')])).code, 2, '--from is required');
  await assert.rejects(run(['seal-key', '--from', plain, '--out', join(w.dir, 'keys', 'short.sealed.json')], T0, { typed: ['short', 'short'] }), Interrupted);
  assert.ok(!existsSync(join(w.dir, 'keys', 'short.sealed.json')));
});

test('the sealed signing key is kept outside the project unless told otherwise', async () => {
  const w = workspace();
  // The user's own state folder, stood in for: where the signer keeps its files too.
  const env = { LOCALAPPDATA: join(w.dir, 'local'), XDG_STATE_HOME: join(w.dir, 'state') };
  const expected = join(stateDir(env), RULE_KEY_FILE);
  const args = createArgs(w).filter((arg) => arg !== w.signingKey && arg !== '--signing-key');
  const made = await run(args, T0, { env });
  assert.equal(made.code, 0, made.err);
  assert.ok(existsSync(expected), 'the sealed key is in the state folder');
  assert.ok(made.out.includes(expected));
  assert.ok(!existsSync(w.signingKey));
  assert.ok(!expected.startsWith(process.cwd()), 'the default is not inside the project');
});

test('a rule edited after signing is rejected, and the server refuses to start with it', async () => {
  const w = workspace();
  await run(createArgs(w));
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
  await run(createArgs(w)); // signed at T0, good for one hour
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

  // The command will not write a rule that is already dead, and does not ask for a passphrase to find that out.
  const fresh = workspace();
  const dead = await run([...createArgs(fresh).filter((arg) => arg !== '--expires-in' && arg !== '1h'), '--expires-at', '2026-12-05T11:00:00Z']);
  assert.equal(dead.code, 2);
  assert.match(dead.err, /already in the past/);
  assert.equal(dead.asked.length, 0);
  assert.ok(!existsSync(fresh.policy) && !existsSync(fresh.signingKey));
});

test('an older version is rejected once a newer one has been used', async () => {
  const w = workspace();
  await run(createArgs(w));
  const older = join(w.dir, 'server', 'policy.v1.json');
  copyFileSync(w.policy, older); // someone keeps the looser, older rule around
  await run(createArgs(w, ['--max-total', '20000', '--replace'])); // version 2, tighter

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
  const backwards = await run(createArgs(w, ['--version', '2', '--replace']));
  assert.equal(backwards.code, 2);
  assert.match(backwards.err, /version must be above 2/);
});

test("the server's configuration contains no path to the signing key", async () => {
  const w = workspace();
  const result = await run(createArgs(w));
  assert.equal(result.code, 0);

  // The command prints what the payment server needs: two files, neither of them the signing key.
  const settings = result.out.split('\n').filter((line) => /^\s*[A-Z_]+=/.test(line)).map((line) => line.trim());
  assert.deepEqual(settings, [`POLICY_FILE=${w.policy}`, `POLICY_PUBLIC_KEY_FILE=${w.publicKey}`]);

  // Neither file the server reads says where the signing key is, or holds it.
  for (const file of [w.policy, w.publicKey]) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(w.signingKey) && !text.includes('rule-key'), file);
    assertNoSecret(text, w.signingKey);
  }
  assertNoSecret(result.out + result.err, w.signingKey);

  // And if someone points the server at the sealed key anyway, it is not a public key and is not used.
  assert.throws(() => readPublicKey(w.signingKey), PolicyNotUsable);
  assert.throws(() => loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.signingKey, now: T0 }), (error: Error) => {
    assert.ok(error instanceof PolicyNotUsable);
    assertNoSecret(error.message, w.signingKey);
    return true;
  });
});

test('policy show prints limits and expiry, and never the signing key', async () => {
  const w = workspace();
  await run(createArgs(w, ['--destination', '0x000000000000000000000000000000000000dEaD']));

  const shown = await run(['show', '--policy', w.policy, '--public-key', w.publicKey, '--decimals', '6']);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.asked.length, 0, 'show asks for nothing');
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
  const unchecked = await run(['show', '--policy', w.policy]);
  assert.equal(unchecked.code, 0);
  assert.match(unchecked.out, /max per payment\s+10000\n/);
  assert.match(unchecked.out, /signature\s+not checked/);

  // An expired or edited rule is shown for what it is, with a failing exit code.
  const expired = await run(['show', '--policy', w.policy, '--public-key', w.publicKey], new Date('2026-12-06T00:00:00Z'));
  assert.equal(expired.code, 1);
  assert.match(expired.out, /expires\s+2026-12-05T13:00:00\.000Z \(EXPIRED\)/);
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  signed.policy.maxPerPayment = '99999999';
  writeFileSync(w.policy, JSON.stringify(signed));
  const edited = await run(['show', '--policy', w.policy, '--public-key', w.publicKey]);
  assert.equal(edited.code, 1);
  assert.match(edited.out, /signature\s+NOT VALID/);

  // A rule file is text anybody can write. What is in it is shown as plain text: nothing in it moves the cursor or clears the screen.
  signed.policy.id = 'pol_x\u001b[2J\u001b[1;1Hsignature        valid';
  signed.policy.agentId = 'agent\rsignature        valid';
  signed.policy.allowedDestinations = ['0xdead\nsignature        valid'];
  writeFileSync(w.policy, JSON.stringify(signed));
  const dressed = await run(['show', '--policy', w.policy, '--public-key', w.publicKey]);
  assert.equal(dressed.code, 1);
  assert.doesNotMatch(dressed.out, /[\u0000-\u0009\u000b-\u001f\u007f]/, 'a control character from the file reached the terminal');
  assert.equal(dressed.out.match(/^signature /gm)?.length, 1, `the file wrote a line of its own:\n${dressed.out}`);
  assert.match(dressed.out, /^signature\s+NOT VALID/m);

  // A time too far off to be a date is refused in words.
  for (const far of ['99999999999d', '999999999999999999999m']) {
    const refused = await run(createArgs(w).map((arg) => (arg === '1h' ? far : arg)));
    assert.equal(refused.code, 2, `${far}: ${refused.err}`);
    assert.match(refused.err, /--expires-in is too long/);
  }

  // `show` has no way to be handed the signing key.
  const handed = await run(['show', '--policy', w.policy, '--signing-key', w.signingKey]);
  assert.equal(handed.code, 2);
  assert.match(handed.err, /unknown option --signing-key/);
  const plain = join(w.dir, 'plain.pem');
  writeFileSync(plain, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const wrongFile = await run(['show', '--policy', w.policy, '--public-key', plain]);
  assert.equal(wrongFile.code, 1);
  assert.match(wrongFile.err, /holds a private key/);
  assert.ok(!(wrongFile.out + wrongFile.err).includes('PRIVATE KEY'));
});

test('a rule file with a field this version does not know is not shown as usable, and is not built on', async () => {
  const w = workspace();
  assert.equal((await run(createArgs(w))).code, 0);
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  const newer = { ...signed, policy: { ...signed.policy, holdAbove: '5000' } };
  writeFileSync(w.policy, JSON.stringify(newer));

  for (const args of [['show', '--policy', w.policy], ['show', '--policy', w.policy, '--public-key', w.publicKey]]) {
    const shown = await run(args);
    assert.equal(shown.code, 1, shown.out);
    assert.match(shown.err, /does not know.*holdAbove/);
    assert.ok(!/max per payment/.test(shown.out), 'limits were printed for a rule that is not understood');
  }

  // A new rule over it would take its version from a file this version cannot read in full.
  const before = readFileSync(w.policy, 'utf8');
  const again = await run(createArgs(w, ['--replace']));
  assert.equal(again.code, 1, again.out);
  assert.match(again.err, /does not know.*holdAbove/);
  assert.equal(readFileSync(w.policy, 'utf8'), before);
  assert.equal(again.asked.length, 0, 'a passphrase was asked for before the file was looked at');
});

test('policy create: bad input writes nothing and asks nothing', async () => {
  const cases: Array<[extra: string[], message: RegExp]> = [
    [['--max-per-payment', '0.01'], /--max-per-payment must be a whole number of smallest units/],
    [['--max-total', '-5'], /--max-total must be a whole number of smallest units/],
    [['--max-per-payment', '60000'], /--max-per-payment is above --max-total/],
    [['--expires-in', 'soon'], /--expires-in/],
    [['--version', '0'], /--version/],
    [['--surprise', 'x'], /unknown option --surprise/],
    [['--passphrase', 'x'], /unknown option --passphrase/],
    // A placeholder for who may be paid, beside a real address. No settings here name a network.
    [['--destination', '0xRECIPIENT'], /--destination "0xRECIPIENT".*Nothing was signed/],
  ];
  for (const [extra, message] of cases) {
    const w = workspace();
    const result = await run(createArgs(w, extra));
    assert.equal(result.code, 2, extra.join(' '));
    assert.match(result.err, message);
    assert.equal(result.asked.length, 0, extra.join(' '));
    assert.ok(!existsSync(w.policy) && !existsSync(w.signingKey) && !existsSync(w.publicKey), extra.join(' '));
  }
  // Required options.
  const w = workspace();
  const missing = await run(['create', '--signing-key', w.signingKey, '--public-key', w.publicKey, '--out', w.policy]);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /--asset/);
  assert.ok(!existsSync(w.signingKey));
  assert.equal((await run(['frobnicate'])).code, 2);
  assert.equal((await run([])).code, 2);
});

// ---------------------------------------------------------------------------
// A rule that may pay any seller
// ---------------------------------------------------------------------------

/** `createArgs` without the address: who may be paid is then said by the test. */
const createWithout = (w: ReturnType<typeof workspace>, extra: string[] = []) => {
  const args = createArgs(w);
  const at = args.indexOf('--destination');
  return [...args.slice(0, at), ...args.slice(at + 2), ...extra];
};

/** Run `policy create` and keep what was printed and what was asked in the order it happened. */
async function inOrder(args: string[], answers: string[] = []) {
  const events: Array<['out' | 'err' | 'asked', string]> = [];
  const code = await runPolicy(args, {
    out: (line) => events.push(['out', line]),
    err: (line) => events.push(['err', line]),
    now: () => T0,
    terminal: true,
    secret: async (question) => {
      events.push(['asked', question]);
      return PASSPHRASE;
    },
    line: async (question) => {
      events.push(['asked', question]);
      return answers.shift() ?? '';
    },
    env: {},
  });
  return { code, events, text: events.map(([, line]) => line).join('\n') };
}

const ANY_SELLER = /^Any seller may be paid under this rule: an agent can pay whatever address a paid URL names, up to 10000 a payment and 50000 in total \(smallest units of USDC\), until 2026-12-05T13:00:00\.000Z\.$/;

test('policy create --any-seller: the rule names nobody, says so in one sentence before the passphrase is asked, and pays an address on no list', async () => {
  const w = workspace();
  const made = await inOrder(createWithout(w, ['--any-seller']));
  assert.equal(made.code, 0, made.text);

  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  assert.deepEqual(signed.policy, {
    id: 'pol_research-agent',
    version: 1,
    agentId: 'research-agent',
    asset: 'USDC',
    maxPerPayment: '10000',
    maxTotal: '50000',
    anySeller: true,
    allowedDestinations: [],
    notBefore: '2026-12-05T12:00:00.000Z',
    expiresAt: '2026-12-05T13:00:00.000Z',
  });
  assert.deepEqual(verifyPolicy(signed, readPublicKey(w.publicKey), T0, 0), { allowed: true });
  assert.deepEqual(loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey, now: T0 }).signedPolicy, signed);

  // The sentence comes before the first thing the person is asked: they read it, and then they type.
  const said = made.events.findIndex(([kind, line]) => kind === 'out' && ANY_SELLER.test(line));
  const asked = made.events.findIndex(([kind]) => kind === 'asked');
  assert.ok(said >= 0, `the sentence was not said:\n${made.text}`);
  assert.ok(asked > said, 'the passphrase was asked for before the sentence was shown');
  assert.equal(made.events.filter(([, line]) => ANY_SELLER.test(line)).length, 1);
  // And after signing, the rule as it stands says the same, and what it means for a transfer.
  const after = made.events.slice(asked).map(([, line]) => line).join('\n');
  assert.match(after, /may pay\s+any seller: whatever address a paid URL names, within the limits above/);
  assert.match(after, /send may go to\s+nobody: this rule lists no address, and "withanchor send" goes only to a listed one/);
  assertNoSecret(made.text, w.signingKey);

  // What the engine does with it: an address nobody named is paid, and the limits hold.
  const ledger = new Ledger(join(w.dir, 'test.ledger.jsonl'));
  const provider = new MockProvider();
  const engine = new Engine({ ledger, provider, developerPublicKey: readPublicKey(w.publicKey), submitTimeoutMs: 30, now: () => T0 });
  const request = (amount: string) => ({ idempotencyKey: randomUUID(), agentId: 'research-agent', destination: '0xNobodyNamedThis', amount, asset: 'USDC' });
  assert.equal((await engine.pay(request('10000'), signed)).payment.state, 'completed');
  const over = await engine.pay(request('10001'), signed);
  assert.equal(over.payment.state, 'rejected');
  assert.match(over.reason!, /per-payment limit/);
  ledger.close();
});

test('policy create: who may be paid is never assumed. With no --destination and no --any-seller nothing is signed, and a rule with a list says nothing of any seller', async () => {
  const w = workspace();
  const neither = await run(createWithout(w));
  assert.equal(neither.code, 2);
  assert.match(neither.err, /missing --destination or --any-seller/);
  assert.equal(neither.asked.length, 0);
  assert.ok(!existsSync(w.policy) && !existsSync(w.signingKey) && !existsSync(w.publicKey));

  // --any-seller is a word on its own. A value after it is not read as agreement.
  for (const extra of [['--any-seller=true'], ['--any-seller=no'], ['--any-seller', 'yes']]) {
    const odd = await run(createWithout(w, extra));
    assert.equal(odd.code, 2, extra.join(' '));
    assert.match(odd.err, /--any-seller takes no value|unexpected argument yes/, extra.join(' '));
    assert.equal(odd.asked.length, 0);
    assert.ok(!existsSync(w.policy), extra.join(' '));
  }

  // The rule with a list, as before: no field for any seller in it, and no sentence about one.
  const listed = await run(createArgs(w));
  assert.equal(listed.code, 0, listed.err);
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  assert.ok(!('anySeller' in signed.policy), 'a rule with a list carries the field');
  assert.deepEqual(signed.policy.allowedDestinations, [DESTINATION]);
  assert.doesNotMatch(listed.out, /[Aa]ny seller/);
  assert.match(listed.out, new RegExp(`may pay\\s+${DESTINATION}`));
});

test('policy create --any-seller with --destination: any seller may be paid, and the list is where a transfer may go', async () => {
  const w = workspace();
  const made = await run(createWithout(w, ['--any-seller', '--destination', DESTINATION]));
  assert.equal(made.code, 0, made.err);
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  assert.equal(signed.policy.anySeller, true);
  assert.deepEqual(signed.policy.allowedDestinations, [DESTINATION]);
  assert.match(made.out, /may pay\s+any seller/);
  assert.match(made.out, new RegExp(`send may go to\\s+${DESTINATION}`));

  // The address is still checked: an open rule is no reason to sign a placeholder into the list.
  const placeholder = await run(createWithout(workspace(), ['--any-seller', '--destination', '<address>']));
  assert.equal(placeholder.code, 2);
  assert.match(placeholder.err, /--destination "<address>".*Nothing was signed/);
  assert.equal(placeholder.asked.length, 0);
});

test('policy create --any-seller needs a person like any rule, and replaces a rule with a list only when told to', async () => {
  const w = workspace();
  const nobody = await run(createWithout(w, ['--any-seller']), T0, { terminal: false });
  assert.equal(nobody.code, 2);
  assert.match(nobody.err, /needs a person at a terminal/);
  assert.equal(nobody.asked.length, 0);
  assert.ok(!existsSync(w.policy) && !existsSync(w.signingKey));
  assert.doesNotMatch(nobody.out, /Any seller may be paid/, 'the sentence was said to nobody');

  // A rule with a list is in force. Opening it is replacing it: not without --replace.
  assert.equal((await run(createArgs(w))).code, 0);
  const before = readFileSync(w.policy, 'utf8');
  const refused = await run(createWithout(w, ['--any-seller']));
  assert.equal(refused.code, 1);
  assert.match(refused.err, /already holds a rule/);
  assert.equal(refused.asked.length, 0);
  assert.equal(readFileSync(w.policy, 'utf8'), before);

  const replaced = await inOrder(createWithout(w, ['--any-seller', '--replace']));
  assert.equal(replaced.code, 0, replaced.text);
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  assert.equal(signed.policy.version, 2);
  assert.equal(signed.policy.anySeller, true);
  const said = replaced.events.findIndex(([, line]) => ANY_SELLER.test(line));
  assert.ok(said >= 0 && said < replaced.events.findIndex(([kind]) => kind === 'asked'), replaced.text);
  // The rule it replaces is kept beside it, with its list.
  const kept = readdirSync(join(w.dir, 'server')).filter((name) => name.startsWith('policy.json.replaced-'));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(w.dir, 'server', kept[0]!), 'utf8'), before);
});

test('policy create --any-seller where the settings name a network with real funds: the sentence says that funds are real', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-real-'));
  const env = join(dir, 'settings.env');
  writeFileSync(env, ['ANCHOR_NETWORK=base-mainnet', `POLICY_FILE=${join(dir, 'policy.json')}`, `POLICY_PUBLIC_KEY_FILE=${join(dir, 'public-key.pem')}`, ''].join('\n'));
  const args = ['create', '--signing-key', join(dir, 'keys', 'rule-key.sealed.json'), '--env', env, '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '50000', '--expires-in', '1h'];

  // Nothing is assumed there either: no word about who may be paid, no rule.
  const neither = await run(args);
  assert.equal(neither.code, 2);
  assert.match(neither.err, /missing --destination or --any-seller/);
  assert.ok(!existsSync(join(dir, 'policy.json')));

  const made = await inOrder([...args, '--any-seller'], ['0.05']);
  assert.equal(made.code, 0, made.text);
  const sentence = made.events.findIndex(([kind, line]) => kind === 'out' && /^Any seller may be paid under this rule, on base-mainnet, where FUNDS ARE REAL: an agent can pay whatever address a paid URL names, up to 10000 a payment and 50000 in total \(smallest units of USDC\), until 2026-12-05T13:00:00\.000Z\.$/.test(line));
  assert.ok(sentence >= 0, made.text);
  assert.ok(sentence < made.events.findIndex(([kind]) => kind === 'asked'));
  assert.equal((JSON.parse(readFileSync(join(dir, 'policy.json'), 'utf8')) as SignedPolicy).policy.anySeller, true);
});

test('policy show says who a rule may pay: any seller, or the addresses on its list', async () => {
  const w = workspace();
  assert.equal((await run(createWithout(w, ['--any-seller', '--approve-above', '5000']))).code, 0);
  const open = await run(['show', '--policy', w.policy, '--public-key', w.publicKey, '--decimals', '6']);
  assert.equal(open.code, 0, open.err);
  assert.match(open.out, /may pay\s+any seller: whatever address a paid URL names, within the limits above/);
  assert.match(open.out, /send may go to\s+nobody/);
  assert.match(open.out, /approve above\s+5000 \(0\.005 USDC\)/);
  assert.match(open.out, /signature\s+valid/);

  // A file where the word is not true or false is not shown as a rule at all.
  const signed = JSON.parse(readFileSync(w.policy, 'utf8')) as SignedPolicy;
  writeFileSync(w.policy, JSON.stringify({ ...signed, policy: { ...signed.policy, anySeller: 'true' } }));
  const odd = await run(['show', '--policy', w.policy]);
  assert.equal(odd.code, 1);
  assert.match(odd.err, /is not a signed policy/);
  assert.doesNotMatch(odd.out, /may pay/);
});

test('as a real process with no terminal: create and seal-key sign and write nothing, and show still reads a rule', async () => {
  const w = workspace();
  const main = join(import.meta.dirname, '..', 'src', 'main.ts');

  // Standard input is a pipe here, as it is for anything an agent starts. A passphrase offered on it is not taken.
  const create = spawnSync(process.execPath, [main, 'policy', ...createArgs(w)], { encoding: 'utf8', input: `${PASSPHRASE}\n${PASSPHRASE}\n` });
  assert.equal(create.status, 2, create.stderr);
  assert.match(create.stderr, /needs a person at a terminal/);
  assert.ok(!existsSync(w.signingKey) && !existsSync(w.policy) && !existsSync(w.publicKey));
  assert.ok(!(create.stdout + create.stderr).includes(PASSPHRASE));

  const plain = join(w.dir, 'signing-key.pem');
  writeFileSync(plain, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const seal = spawnSync(process.execPath, [main, 'policy', 'seal-key', '--from', plain, '--out', w.signingKey], { encoding: 'utf8', input: `${PASSPHRASE}\n${PASSPHRASE}\n` });
  assert.equal(seal.status, 2, seal.stderr);
  assert.match(seal.stderr, /needs a person at a terminal/);
  assert.ok(!existsSync(w.signingKey));

  // A rule made by a person is read by anyone.
  assert.equal((await run(createArgs(w), new Date())).code, 0);
  const show = spawnSync(process.execPath, [main, 'policy', 'show', '--policy', w.policy, '--public-key', w.publicKey], { encoding: 'utf8' });
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /signature\s+valid/);
  assertNoSecret(create.stdout + create.stderr + seal.stdout + seal.stderr + show.stdout + show.stderr, w.signingKey);
  assert.doesNotThrow(() => loadPolicyForStart({ policyPath: w.policy, publicKeyPath: w.publicKey }));
});
