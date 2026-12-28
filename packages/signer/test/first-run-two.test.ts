/**
 * A first run for two networks: both rules are shown whole, with their sum,
 * and one new passphrase makes both keys and signs both.
 *
 * What is the same as with one rule is held by first-run.test.ts, and what a
 * run that stops leaves by first-run-two-stops.test.ts. Nothing here touches
 * a network.
 */
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes, randomInt, verify } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { canonical, signPolicy, type SignedPolicy } from '@withanchor/core';
import { firstRules, firstRunPaths, makeFirst, ruleLines, togetherLine, writeFirst, type FirstRunTerms } from '../src/first-run.ts';
import { fingerprintOf, halfMadeSetup, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, openKeystore, openRuleKey, PAUSE_FILE, readSealed, RULE_KEY_FILE, SETUP_NOTE_FILE, signerControl } from '../src/index.ts';
import { filesIn, firstArgs, madeUp, place, type Place, refused, run, runProcess, stopAll, swapped, twoArgs } from './first-run-help.ts';

const SLOW = { timeout: 180_000 };
const someone = () => privateKeyToAccount(generatePrivateKey()).address;
after(stopAll);

const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as SignedPolicy;
const names = (at: Place) => Object.keys(filesIn(at.root)).filter((name) => !name.endsWith('.lock')).sort();
const WHOLE = ['payments/policy.json', 'payments/policy.tempo-moderato.json', 'payments/public-key.pem', `signer/${RULE_KEY_FILE}`, `signer/${JOURNAL_FILE}`, `signer/${LOG_FILE}`, `signer/${KEYSTORE_FILE}`].sort();

type Ask = (url: string, rule: SignedPolicy, value?: string) => Promise<{ status: number; text: string }>;
const post = async (url: string, path: string, body: unknown) => {
  const answer = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: answer.status, text: await answer.text() };
};
const seconds = () => Math.floor(Date.now() / 1000);
const hex = (bytes: number) => `0x${randomBytes(bytes).toString('hex')}`;
/** Ask for a payment on Base Sepolia, as the payment server does. */
const onBase: Ask = async (url, rule, value = '10000') => {
  const { address } = await signerControl({ url }).info();
  return post(url, '/v1/sign', { network: 'eip155:84532', rule, authorization: { from: address, to: rule.policy.allowedDestinations[0] ?? someone(), value, validAfter: '0', validBefore: String(seconds() + 60), nonce: hex(32) } });
};
/** The same on Tempo Moderato. */
const onTempo: Ask = async (url, rule, value = '10000') => {
  const { address } = await signerControl({ url }).info();
  const transfer = { from: address, to: rule.policy.allowedDestinations[0] ?? someone(), value, memo: hex(32), nonce: String(randomInt(1, 2 ** 48)), validAfter: String(seconds() - 600), validBefore: String(seconds() + 60) };
  return post(url, '/v1/sign/tempo', { network: 'tempo:42431', transfer, rule });
};

test('two typings make both keys and sign both rules, and each rule has a count of its own', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await run(swapped(twoArgs(at), ['--max-total', '20000']), [passphrase, passphrase, 'a third answer nobody should ask for']);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  assert.equal(ran.asked.length, 2, ran.asked.join('\n'));
  assert.deepEqual(names(at), WHOLE);

  const wallet = openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), passphrase);
  const publicKey = createPublicKey(openRuleKey(readSealed(join(at.dir, RULE_KEY_FILE)), passphrase));
  assert.equal(wallet.fingerprint, fingerprintOf(publicKey));
  const [base, tempo] = [read(at.rule), read(at.secondRule)];
  for (const { policy, signature } of [base, tempo]) assert.ok(verify(null, canonical(policy), publicKey, Buffer.from(signature, 'base64')));
  // The same terms for both, from one reading of the clock. Only the network's own differ.
  assert.deepEqual([base.policy.id, base.policy.asset], ['pol_base-sepolia-1', 'USDC']);
  assert.deepEqual(tempo.policy, { ...base.policy, id: 'pol_tempo-moderato-1', asset: 'OUSD' });

  // One signer, and a total of 0.02 for each rule by itself.
  for (const [ask, rule] of [[onBase, base], [onTempo, tempo]] as const) {
    assert.equal((await ask(ran.url, rule, '10001')).status, 403);
    for (let n = 0; n < 2; n++) {
      const answer = await ask(ran.url, rule);
      assert.equal(answer.status, 200, answer.text);
    }
    assert.equal((await ask(ran.url, rule)).status, 403, 'more was signed for than the rule allows');
  }
  // A rule is for its own network, and another key's rule is for none.
  assert.equal((await onTempo(ran.url, base)).status, 403);
  assert.equal((await onBase(ran.url, tempo)).status, 403);
  const other = generateKeyPairSync('ed25519').privateKey;
  for (const [ask, { policy }] of [[onBase, base], [onTempo, tempo]] as const) {
    const answer = await ask(ran.url, signPolicy({ ...policy, id: `${policy.id}1` }, other));
    assert.equal(answer.status, 403);
    assert.match(answer.text, /signature|signed/);
  }

  assert.ok(ran.seen.some((line) => line === `signed     ${at.rule}`) && ran.seen.some((line) => line === `signed     ${at.secondRule}`));
  assert.ok(readFileSync(join(at.dir, LOG_FILE), 'utf8').includes(`and the rules in ${at.rule} and ${at.secondRule} were made`));
  const ruleKey = openRuleKey(readSealed(join(at.dir, RULE_KEY_FILE)), passphrase).export({ type: 'pkcs8', format: 'der' });
  for (const text of [ran.seen.join('\n'), ...Object.values(filesIn(at.root)).map((data) => Buffer.from(data, 'base64').toString('latin1'))]) {
    assert.ok(!text.includes(passphrase), 'the passphrase was shown or written');
    // The last 32 bytes are the key; the ones before say what kind it is.
    for (const form of ['base64', 'hex', 'latin1'] as const) for (const key of [ruleKey, ruleKey.subarray(-32)]) assert.ok(!text.includes(key.toString(form)), 'the key that signs rules was shown or written');
  }
  ran.stop();
  assert.equal(await ran.code, 0);

  const later = await run(['start', '--dir', at.dir, '--port', '0'], [passphrase]);
  assert.match(later.seen.join('\n'), /4 signatures counted[\s\S]*pol_base-sepolia-1 \(USDC\): 20000[\s\S]*pol_tempo-moderato-1 \(OUSD\): 20000/);
  later.stop();
  assert.equal(await later.code, 0);
});

test('both rules are shown whole above the prompt, then their sum, then what typing does; and they are the rules that are signed', SLOW, async () => {
  const [one, two] = [someone(), someone()];
  const elsewhere = (at: Place) => ({ ...at, secondRule: join(at.root, 'tempo', 'rule.json') });
  for (const { args, networks, sum, expected, answers } of [
    { args: twoArgs, networks: ['base-sepolia', 'tempo-moderato'], answers: 1, expected: ['pol_base-sepolia-1', 'pol_tempo-moderato-1'], sum: 'Two wallets, two rules. Together they allow up to 1.00: 0.50 USDC on Base Sepolia and 0.50 OUSD on Tempo Moderato.' },
    {
      // Tempo first, sellers by name, an approval, numbers of their own, and a passphrase for each key.
      args: (at: Place) => [...swapped(twoArgs(elsewhere(at), ['--destination', one.toLowerCase(), '--destination', two, '--approve-above', '2500', '--rule-number', '3', '--two-passphrases']), ['--network', 'tempo-moderato'], ['--second-network', 'base-sepolia'], ['--max-total', '125000']), '--second-rule-number', '12'],
      networks: ['tempo-moderato', 'base-sepolia'], answers: 2, expected: ['pol_tempo-moderato-3', 'pol_base-sepolia-12', one, two, 'above 0.0025 USDC', 'above 0.0025 OUSD'],
      sum: 'Two wallets, two rules. Together they allow up to 0.25: 0.125 OUSD on Tempo Moderato and 0.125 USDC on Base Sepolia.',
    },
  ]) {
    const at = place();
    const typed = Array.from({ length: answers }, madeUp).flatMap((passphrase) => [passphrase, passphrase]);
    const ran = await run(args(at), typed);
    assert.notEqual(ran.url, '', ran.seen.join('\n'));
    assert.equal(ran.asked.length, typed.length);
    const above = ran.seen.slice(0, ran.seen.findIndex((line) => line.startsWith('ASKED')));
    const signed = [at.rule, answers === 1 ? at.secondRule : elsewhere(at).secondRule].map((path) => read(path).policy);
    const shown = signed.flatMap((policy, i) => ruleLines(policy, networks[i]!));
    assert.deepEqual(above.slice(0, shown.length + 3), [...shown, sum, '', `Typing your passphrase${answers === 1 ? '' : 's'} makes your wallet, signs both rules and starts`]);
    assert.equal(above[shown.length + 3], 'the signer. Nothing is made before that. Nobody can recover it.');
    for (const text of expected) assert.ok(above.join('\n').includes(text), `not shown: ${text}`);
    if (answers === 2) assert.deepEqual(ran.asked.map((question) => /rule|wallet/.exec(question)?.[0]), ['rule', 'rule', 'wallet', 'wallet']);
    ran.stop();
    await ran.code;
  }
});

const TERMS: FirstRunTerms = { network: 'base-sepolia', maxPerPayment: '10000', maxTotal: '500000', lastsMs: 7 * 86_400_000, anySeller: true, destinations: [], number: 1, rulePath: 'a', publicKeyPath: 'b', twoPassphrases: false, second: { network: 'tempo-moderato', rulePath: 'c', number: 1 } };

test('both rules are dated from the one moment they are given', () => {
  const now = new Date('2026-12-27T10:20:30.400Z');
  assert.deepEqual(firstRules(TERMS, now).map(({ policy }) => [policy.notBefore, policy.expiresAt]), Array(2).fill([now.toISOString(), '2027-01-03T10:20:00.000Z']));
});

test('what is signed is the very rule that was shown: one made again a line later would end a minute later', SLOW, async (t) => {
  const at = place();
  const passphrase = madeUp();
  // A clock that goes on by a minute with each line shown and each thing typed.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const goOn = () => t.mock.timers.setTime(Date.now() + 61_000);
  const shown: string[] = [];
  const ran = await run(twoArgs(at), [], {
    out: (line) => {
      shown.push(line);
      goOn();
    },
    secret: async () => {
      goOn();
      return passphrase;
    },
  });
  assert.notEqual(ran.url, '', shown.join('\n'));
  const lines = [...ruleLines(read(at.rule).policy, 'base-sepolia'), ...ruleLines(read(at.secondRule).policy, 'tempo-moderato')];
  assert.deepEqual(shown.slice(0, lines.length), lines);
  ran.stop();
  await ran.code;
});

test('neither rule may be over by the time it is signed, and each has a file', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const [base, tempo] = firstRules(TERMS, new Date()).map(({ policy }) => policy) as [SignedPolicy['policy'], SignedPolicy['policy']];
  const over = { notBefore: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z' };
  const make = (policies: SignedPolicy['policy'][]) => makeFirst(async () => passphrase, () => {}, policies, { ruleKeyPath: 'none', twoPassphrases: false, realFunds: false });
  await assert.rejects(make([base, { ...tempo, ...over }]), /cannot be used any more.*Nothing was made/);
  await assert.rejects(make([{ ...base, ...over }, tempo]), /cannot be used any more.*Nothing was made/);
  const paths = firstRunPaths(at.dir, { rulePath: at.rule, publicKeyPath: at.publicKey, second: { network: 'tempo-moderato', rulePath: at.secondRule, number: 1 } });
  const one = await make([base]);
  assert.throws(() => writeFirst(paths, one), /a file for each rule/);
  assert.deepEqual(filesIn(at.root), {});
});

test('two tokens that count in other smallest units are refused: one amount would be two different sums', () => {
  const token = (label: string, decimals: number) => ({ label, decimals });
  const networks = (decimals: number) => [{ name: 'base-sepolia', token: token('USDC', 6) }, { name: 'tempo-moderato', token: token('OUSD', decimals) }];
  assert.equal(firstRules(TERMS, new Date(), networks(6)).length, 2);
  for (const decimals of [2, 18]) assert.throws(() => firstRules(TERMS, new Date(), networks(decimals)), /USDC on Base Sepolia and OUSD on Tempo Moderato do not have the same smallest unit/);
  // With one network there is nothing to compare.
  const { second: _, ...alone } = TERMS;
  assert.equal(firstRules(alone, new Date(), networks(18)).length, 1);
});

test('the sum counts a dollar of one token as a dollar of the other, whatever their smallest units', () => {
  const [base, tempo] = firstRules(TERMS, new Date());
  const fine = { network: { ...tempo!.network, token: { ...tempo!.network.token, decimals: 8 } }, policy: { ...tempo!.policy, maxTotal: '12500000' } };
  assert.equal(togetherLine([base!, fine]), 'Two wallets, two rules. Together they allow up to 0.625: 0.50 USDC on Base Sepolia and 0.125 OUSD on Tempo Moderato.');
});

test('what cannot be two rules is refused before anything is asked, and nothing is made', SLOW, async () => {
  const at = place();
  const base = twoArgs(at);
  const without = (name: string) => base.filter((arg, i) => arg !== name && base[i - 1] !== name);
  const second = (path: string) => swapped(base, ['--second-rule', path]);
  for (const [args, why] of [
    [swapped(base, ['--second-network', 'base-sepolia']), /--second-network is the same network as --network/],
    [swapped(base, ['--second-network', 'base-mainnet']), /--second-network must be a test network: base-sepolia or tempo-moderato/],
    [swapped(base, ['--network', 'base-mainnet']), /--network must be a test network/],
    [swapped(base, ['--second-network', '__proto__']), /--second-network must be a test network/],
    [without('--second-rule'), /missing --second-rule/],
    [without('--second-network'), /name it with --second-network/],
    [[...firstArgs(at), '--second-rule-number', '2'], /name it with --second-network/],
    [[...base, '--second-rule-number', '0'], /--second-rule-number must be a whole number above zero/],
    [[...base, '--second-network', 'tempo-moderato'], /--second-network was given twice/],
    [second(at.rule), /three files of their own/],
    [second(at.publicKey), /three files of their own/],
    [second(join(at.dir, '..', 'payments', '.', 'policy.json')), /three files of their own/],
    // The files of the signer's folder, those a first run writes and those it writes later.
    ...[SETUP_NOTE_FILE, RULE_KEY_FILE, KEYSTORE_FILE, JOURNAL_FILE, LOG_FILE, PAUSE_FILE, '.'].map((name) => [second(join(at.dir, name)), /three files of their own/] as [string[], RegExp]),
    [swapped(base, ['--rule', join(at.dir, LOG_FILE)]), /three files of their own/],
    // A folder cannot have the name of a file.
    [second(join(at.rule, 'tempo.json')), /three files of their own/],
    [second(dirname(at.rule)), /three files of their own/],
    ...(process.platform === 'linux' ? [] : [[second(join(dirname(at.rule), 'POLICY.json')), /three files of their own/] as [string[], RegExp]]),
  ] as Array<[string[], RegExp]>) {
    const ran = await run(args, []);
    await refused(ran, 2, args.join(' '));
    assert.equal(ran.asked.length, 0);
    assert.match(ran.seen.join('\n'), why);
  }
  assert.deepEqual(filesIn(at.root), {});
});

test('one file by two names, through a link to its folder, is refused before anything is asked', SLOW, async () => {
  const { symlinkSync } = await import('node:fs');
  const at = place();
  mkdirSync(dirname(at.rule));
  symlinkSync(dirname(at.rule), join(at.root, 'link'), 'junction');
  const ran = await run(swapped(twoArgs(at), ['--second-rule', join(at.root, 'link', 'policy.json')]), []);
  await refused(ran, 2);
  assert.equal(ran.asked.length, 0);
  assert.match(ran.seen[0]!, /three files of their own/);
});

test('a second rule file that is there is never written over, also when it turns up while the passphrase is typed', SLOW, async () => {
  const at = place();
  mkdirSync(dirname(at.secondRule), { recursive: true });
  writeFileSync(at.secondRule, 'mine');
  const before = filesIn(at.root);
  const ran = await run(twoArgs(at), []);
  await refused(ran, 1);
  assert.equal(ran.asked.length, 0);
  assert.ok(ran.seen.at(-1)!.startsWith(`signer: ${at.secondRule} is already there. A first run never replaces a rule`));
  assert.match(ran.seen.at(-1)!, /Nothing was made$/);
  assert.deepEqual(filesIn(at.root), before);

  const late = place();
  const passphrase = madeUp();
  const raced = await run(twoArgs(late), [], {
    secret: async () => {
      mkdirSync(dirname(late.secondRule), { recursive: true });
      writeFileSync(late.secondRule, 'mine');
      return passphrase;
    },
  });
  await refused(raced, 1);
  assert.match(raced.seen.at(-1)!, /is already there.*Nothing was made$/);
  assert.deepEqual(Object.keys(filesIn(late.root)), ['payments/policy.tempo-moderato.json']);
});

test('a folder for the second rule that cannot be had: nothing is made, or what is made is marked and begun again', SLOW, async () => {
  // A file is where the folder would be, from the start.
  const at = { ...place() };
  at.secondRule = join(at.root, 'tempo', 'policy.json');
  writeFileSync(join(at.root, 'tempo'), 'a file where the folder would be');
  const passphrase = madeUp();
  const ran = await run(twoArgs(at), [passphrase, passphrase]);
  await refused(ran, 1);
  assert.match(ran.seen.at(-1)!, /could not be written \(E[A-Z]+\)\. Nothing was made/);
  assert.deepEqual(names(at), ['tempo']);

  // The folder goes once the first rule is written: the first rule alone is not a setup.
  rmSync(join(at.root, 'tempo'));
  const cut = await run(twoArgs(at), [passphrase, passphrase], {
    wrote: (what) => {
      if (what !== 'policy.json' || !existsSync(join(at.root, 'tempo'))) return;
      renameSync(join(at.root, 'tempo'), join(at.root, 'gone'));
      writeFileSync(join(at.root, 'tempo'), 'a file where the folder would be');
    },
  });
  await refused(cut, 1);
  assert.match(cut.seen.at(-1)!, /could not be written \(E[A-Z]+\)\. The setup stopped part-way, and nothing was signed for/);
  assert.ok(existsSync(at.rule) && !existsSync(at.publicKey));
  assert.equal(halfMadeSetup(at.dir), true);
  rmSync(join(at.root, 'tempo'));
  const again = await run(twoArgs(at), ['start again', passphrase, passphrase]);
  assert.notEqual(again.url, '', again.seen.join('\n'));
  assert.equal(halfMadeSetup(at.dir), false);
  assert.equal((await onTempo(again.url, read(at.secondRule))).status, 200);
  again.stop();
  await again.code;
});

test('a passphrase too short, two that differ, or leaving at either prompt: nothing was made', SLOW, async () => {
  // The first two are asked for again. Nobody has more to type, which is Ctrl-C.
  for (const answers of [['short', 'short'], [madeUp(), madeUp()], [], [madeUp()]]) {
    const at = place();
    const ran = await run(twoArgs(at), answers);
    await refused(ran, 1);
    assert.match(ran.seen.at(-1)!, /Nothing was made$/);
    assert.deepEqual(filesIn(at.root), {});
  }
});

test('a sealed rule key that is there signs both, for its one passphrase', SLOW, async () => {
  const [source, at] = [place(), place()];
  const passphrase = madeUp();
  assert.equal(await (await run(['init', '--dir', source.dir], [passphrase, passphrase, passphrase, passphrase])).code, 0);
  mkdirSync(at.dir);
  cpSync(join(source.dir, RULE_KEY_FILE), join(at.dir, RULE_KEY_FILE));
  const ran = await run(twoArgs(at), [passphrase]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  assert.equal(ran.asked.length, 1);
  assert.equal((await onBase(ran.url, read(at.rule))).status, 200);
  assert.equal((await onTempo(ran.url, read(at.secondRule))).status, 200);
  ran.stop();
  await ran.code;
});

test('as a process: two typings, nowhere on the network, and nothing typed is shown', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await runProcess(twoArgs(at), [passphrase, passphrase]);
  assert.notEqual(ran.url, '', ran.shown);
  assert.equal((await onBase(ran.url, read(at.rule))).status, 200);
  assert.equal((await onTempo(ran.url, read(at.secondRule))).status, 200);
  await ran.end();
  assert.equal(ran.code, 0, ran.shown);
  assert.equal(ran.typings, 2);
  assert.match(ran.said, /^dialled \[\]$/m, 'it tried to reach the network');
  assert.ok(!ran.shown.includes(passphrase) && !ran.said.includes(passphrase));
});
