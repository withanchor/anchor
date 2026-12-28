/**
 * The signer's first run: one passphrase typed twice makes both keys and
 * signs the one rule that was shown.
 *
 * The stops and what is reachable in memory afterwards are in files of
 * their own. Nothing here touches a network: the last test but one records
 * every try.
 */
import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { canonical, type Policy, type SignedPolicy } from '@withanchor/core';
import { firstRule, ruleLines, type FirstRunTerms } from '../src/first-run.ts';
import { fingerprintOf, Interrupted, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, nextSetupRuleId, NOT_ONE_LINE, NOTHING_TYPED, openKeystore, openRuleKey, readSealed, RULE_KEY_FILE, SealError, SETUP_NOTE_FILE, setupRuleId, signerControl, startOptions } from '../src/index.ts';
import { filesIn, firstArgs, madeUp, place, type Place, refused, run, runProcess, stopAll } from './first-run-help.ts';

const SLOW = { timeout: 90_000 };
const someone = () => privateKeyToAccount(generatePrivateKey()).address;
after(stopAll);

const ruleAt = (at: Place) => JSON.parse(readFileSync(at.rule, 'utf8')) as SignedPolicy;

async function sign(url: string, rule: SignedPolicy, value = '10000'): Promise<{ status: number; text: string }> {
  const { address } = await signerControl({ url }).info();
  const authorization = { from: address, to: rule.policy.allowedDestinations[0] ?? someone(), value, validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 60), nonce: `0x${randomBytes(32).toString('hex')}` };
  const answer = await fetch(`${url}/v1/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ network: 'eip155:84532', authorization, rule }) });
  return { status: answer.status, text: await answer.text() };
}

test('two typings and no more: both keys, one rule signed, and the same process signs under it', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await run(firstArgs(at), [passphrase, passphrase, 'a third answer nobody should ask for']);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  assert.equal(ran.asked.length, 2, ran.asked.join('\n'));

  // Everything it should have made, and nothing else: no note, no unfinished file.
  assert.deepEqual(Object.keys(filesIn(at.root)).filter((name) => !name.endsWith('.lock')).sort(), ['payments/policy.json', 'payments/public-key.pem', `signer/${RULE_KEY_FILE}`, `signer/${JOURNAL_FILE}`, `signer/${LOG_FILE}`, `signer/${KEYSTORE_FILE}`].sort());

  // The one passphrase opens both, each on its own.
  const wallet = openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), passphrase);
  const ruleKey = openRuleKey(readSealed(join(at.dir, RULE_KEY_FILE)), passphrase);
  assert.equal(wallet.realFunds, false);
  assert.equal(wallet.fingerprint, fingerprintOf(createPublicKey(ruleKey)), 'the wallet obeys another key than the one beside it');
  assert.equal(readFileSync(at.publicKey, 'utf8'), createPublicKey(ruleKey).export({ type: 'spki', format: 'pem' }));

  // The rule of design point 4, signed by that key.
  const signed = ruleAt(at);
  assert.ok(verify(null, canonical(signed.policy), createPublicKey(ruleKey), Buffer.from(signed.signature, 'base64')));
  const { notBefore, expiresAt, ...rest } = signed.policy;
  assert.deepEqual(rest, { id: 'pol_base-sepolia-1', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '10000', maxTotal: '500000', anySeller: true, allowedDestinations: [] });
  const lasts = Date.parse(expiresAt) - Date.parse(notBefore);
  assert.ok(lasts <= 7 * 86_400_000 && lasts > 7 * 86_400_000 - 60_000, 'seven days, down to the whole minute shown');

  // It is the signer, and counts.
  assert.equal((await signerControl({ url: ran.url }).info()).address, wallet.address);
  assert.equal((await sign(ran.url, signed)).status, 200);
  assert.equal((await sign(ran.url, signed, '10001')).status, 403);
  // The address is shown once everything is on disk, and not before the passphrase.
  const shown = ran.seen.findIndex((line) => line.includes(wallet.address));
  assert.ok(shown > ran.seen.findIndex((line) => line.startsWith('ASKED The passphrase again')));
  for (const text of [ran.seen.join('\n'), ...Object.values(filesIn(at.root)).map((data) => Buffer.from(data, 'base64').toString('latin1'))]) assert.ok(!text.includes(passphrase), 'the passphrase was shown or written');
  ran.stop();
  assert.equal(await ran.code, 0);

  // A later start is the ordinary one, with the same passphrase, once.
  const later = await run(['start', '--dir', at.dir, '--port', '0'], [passphrase]);
  assert.match(later.seen.join('\n'), /1 signature counted/);
  later.stop();
  assert.equal(await later.code, 0);
});

test('two passphrases, when asked for: each file opens with its own and not with the other', SLOW, async () => {
  const at = place();
  const [rule, wallet] = [madeUp(), madeUp()];
  const ran = await run(firstArgs(at, ['--any-seller', '--two-passphrases']), [rule, rule, wallet, wallet]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  assert.equal(ran.asked.length, 4);
  assert.deepEqual(ran.asked.map((question) => /rule|wallet/.exec(question)?.[0]), ['rule', 'rule', 'wallet', 'wallet']);
  openRuleKey(readSealed(join(at.dir, RULE_KEY_FILE)), rule);
  openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), wallet);
  assert.throws(() => openRuleKey(readSealed(join(at.dir, RULE_KEY_FILE)), wallet), SealError);
  assert.throws(() => openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), rule), SealError);
  ran.stop();
  assert.equal(await ran.code, 0);

  // One passphrase for both is not taken, however often it is typed.
  const same = place();
  const separate = await run(firstArgs(same, ['--any-seller', '--two-passphrases']), [rule, rule, rule, rule, rule, rule]);
  await refused(separate, 1);
  assert.equal(separate.seen.at(-1), 'signer: stopped. Nothing was made');
  assert.deepEqual(filesIn(same.root), {});
});

test('the rule that is signed is the rule that was shown, whole, above the prompt', SLOW, async () => {
  const [one, two] = [someone(), someone()];
  for (const [over, expected] of [
    [['--any-seller'], ['up to 0.01 USDC', 'up to 0.50 USDC', 'never asked', 'any seller']],
    // An address typed in lower case is signed, and shown, the way the signer writes it.
    [['--destination', one.toLowerCase(), '--destination', two, '--approve-above', '2500', '--rule-number', '12'], ['asked for each payment above 0.0025 USDC', one, two, 'pol_base-sepolia-12']],
    [['--any-seller', '--destination', one], ['any seller', one]],
  ] as Array<[string[], string[]]>) {
    const at = place();
    const passphrase = madeUp();
    const ran = await run(firstArgs(at, over), [passphrase, passphrase]);
    assert.notEqual(ran.url, '', ran.seen.join('\n'));
    const above = ran.seen.slice(0, ran.seen.findIndex((line) => line.startsWith('ASKED')));
    const { policy } = ruleAt(at);
    const lines = ruleLines(policy, 'base-sepolia');
    assert.equal(above[0], 'The rule your agent will pay under. Base Sepolia, test money.');
    assert.deepEqual(above.slice(0, lines.length), lines, 'what was signed is not what was shown');
    for (const text of expected) assert.ok(above.join('\n').includes(text), `not shown: ${text}`);
    assert.match(above.join('\n'), /Typing your passphrase makes your wallet, signs this rule and starts\nthe signer\. Nothing is made before that\. Nobody can recover it\./);
    // The time shown is the time signed, to the second.
    const until = /until +(\d+ \w+ \d{4}, \d\d:\d\d) UTC\S* +\(7 days\)/.exec(above.join('\n'))![1]!;
    assert.equal(new Date(until.replace(',', '')).toISOString(), policy.expiresAt);
    if (over.includes('--destination') && !over.includes('--any-seller')) assert.equal((await sign(ran.url, ruleAt(at), '2500')).status, 200, 'the rule does not allow the address it lists');
    ran.stop();
    await ran.code;
  }
});

const TERMS: FirstRunTerms = { network: 'base-sepolia', maxPerPayment: '10000', maxTotal: '500000', lastsMs: 7 * 86_400_000, anySeller: true, destinations: [], number: 1, rulePath: 'a', publicKeyPath: 'b', twoPassphrases: false };

test('every field of a rule is in what is shown: change any one, and what is shown changes', () => {
  const policy = firstRule({ ...TERMS, destinations: [someone()], approveAbove: '5000' }, new Date());
  const shown = ruleLines(policy, 'base-sepolia').join('\n');
  const changes: Record<keyof Policy, unknown> = {
    id: 'pol_base-sepolia-2',
    version: 2,
    agentId: 'another',
    asset: 'EURC',
    maxPerPayment: '10001',
    maxTotal: '500001',
    approveAbove: '5001',
    approvalLastsSeconds: undefined, // never in a first rule: checked below
    anySeller: undefined,
    allowedDestinations: [someone()],
    notBefore: new Date(Date.parse(policy.notBefore) + 3_600_000).toISOString(),
    expiresAt: new Date(Date.parse(policy.expiresAt) + 60_000).toISOString(),
  };
  assert.ok(!('approvalLastsSeconds' in policy));
  for (const [field, value] of Object.entries(changes)) {
    if (field === 'approvalLastsSeconds') continue;
    assert.notEqual(ruleLines({ ...policy, [field]: value } as Policy, 'base-sepolia').join('\n'), shown, `${field} can change unseen`);
  }
});

test('the other test network: its own token, and an id of its own', () => {
  const policy = firstRule({ ...TERMS, network: 'tempo-moderato' }, new Date());
  assert.deepEqual([policy.id, policy.asset], ['pol_tempo-moderato-1', 'OUSD']);
  assert.equal(ruleLines(policy, 'tempo-moderato')[0], 'The rule your agent will pay under. Tempo Moderato, test money.');
});

test('rule ids count up, for each network by itself', () => {
  assert.equal(setupRuleId('base-sepolia', 1), 'pol_base-sepolia-1');
  assert.equal(nextSetupRuleId('base-sepolia', []), 'pol_base-sepolia-1');
  assert.equal(nextSetupRuleId('base-sepolia', ['pol_base-sepolia-1', 'pol_base-sepolia-10', 'pol_base-sepolia-9', 'pol_agent', 'pol_tempo-moderato-44', 'pol_base-sepolia-x', 'pol_base-sepolia-011']), 'pol_base-sepolia-11');
});

const SHORT = 'That is too short: a passphrase must be at least 14 characters. Try again.';
const DIFFER = 'The two passphrases are not the same. Type both again.';
const NEW = 'ASKED New passphrase (at least 14 characters, nothing is shown): ';
const AGAIN = 'ASKED The passphrase again: ';

test('a passphrase too short, two that differ, or nothing typed: it says so and asks again, and says nothing of what was typed', SLOW, async () => {
  const [right, other] = [madeUp(), madeUp()];
  for (const [answers, asked] of [
    [['short', right, right], [NEW, SHORT, NEW, AGAIN]],
    [[right, other, right, right], [NEW, AGAIN, DIFFER, NEW, AGAIN]],
    // Nothing typed is not called too short, and at the second question only that one is asked again.
    [['', right, '', right], [NEW, NOTHING_TYPED, NEW, AGAIN, NOTHING_TYPED, AGAIN]],
    [['thirteen char', 'thirteen char', right, 'short', other, right, right, right], [NEW, SHORT, NEW, SHORT, NEW, AGAIN, DIFFER, NEW, AGAIN, DIFFER, NEW, AGAIN]],
  ] as Array<[string[], string[]]>) {
    const at = place();
    const ran = await run(firstArgs(at), answers);
    assert.notEqual(ran.url, '', ran.seen.join('\n'));
    ran.stop();
    assert.equal(await ran.code, 0);
    const first = ran.seen.indexOf(NEW);
    assert.deepEqual(ran.seen.slice(first, first + asked.length), asked);
    assert.equal(ran.asked.length, answers.length);
    for (const typed of [right, other, 'thirteen char']) assert.ok(!ran.seen.join('\n').includes(typed));
    openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), right);
  }
  assert.doesNotMatch(NOTHING_TYPED, /short|\d/);
});

test('two passphrases: each is asked again by itself, and the wallet\'s again when it is the rule\'s', SLOW, async () => {
  const at = place();
  const [rule, wallet] = [madeUp(), madeUp()];
  const ran = await run([...firstArgs(at), '--two-passphrases'], [rule, rule, 'short', rule, rule, wallet, wallet]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  ran.stop();
  await ran.code;
  assert.deepEqual(ran.asked.map((question) => /^New (rule|wallet)/.exec(question)?.[1] ?? 'again'), ['rule', 'again', 'wallet', 'wallet', 'again', 'wallet', 'again']);
  assert.ok(ran.seen.includes('That is the rule passphrase, and the wallet has one of its own here. Try again.'));
  openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), wallet);
});

test('Ctrl-C at either prompt, at once or after several that were refused: nothing was made', SLOW, async () => {
  for (const answers of [[], [madeUp()], ['short', '', madeUp(), madeUp(), 'short'], ['short', madeUp()]]) {
    const at = place();
    const ran = await run(firstArgs(at), answers);
    await refused(ran, 1);
    assert.equal(ran.asked.length, answers.length + 1);
    assert.equal(ran.seen.at(-1), 'signer: stopped. Nothing was made');
    assert.deepEqual(filesIn(at.root), {});
    assert.equal(existsSync(at.dir) || existsSync(dirname(at.rule)), false, 'a folder was made');
  }
});

test('as a process, with keys: refused twice, a paste of two lines, then the right one twice', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await runProcess(firstArgs(at), ['short', '', `${madeUp()}\n${madeUp()}`, passphrase, passphrase]);
  assert.notEqual(ran.url, '', ran.shown);
  assert.equal(ran.typings, 5);
  for (const said of [SHORT, NOTHING_TYPED, NOT_ONE_LINE]) assert.equal(ran.shown.split(said).length - 1, 1, said);
  await ran.end();
  openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), passphrase);

  // Several refused, then the terminal goes away.
  const other = place();
  const left = await runProcess(firstArgs(other), ['short', '', 'short']);
  assert.equal(left.url, '');
  assert.equal(left.code, 1);
  assert.deepEqual(filesIn(other.root), {});
});

test('behind the same checks as start: a terminal, no debugger, and the option that shuts one out', SLOW, async () => {
  for (const [over, why] of [
    [{ terminal: false }, /needs a person at a terminal/],
    [{ debugger: true }, /not started under a debugger/],
    [{ execArgv: ['--disable-sigusr1', '--inspect=0'] }, /not started under a debugger/],
    [{ env: { NODE_OPTIONS: '--inspect-brk' } }, /not started under a debugger/],
    [{ execArgv: [] }, /Node was started without --disable-sigusr1[\s\S]*starts it with that option/],
    [{ execArgv: ['--disable-sigusr1', '--no-disable-sigusr1'] }, /Node was started without/],
  ] as Array<[Parameters<typeof run>[2], RegExp]>) {
    const at = place();
    const ran = await run(firstArgs(at), [madeUp()], over);
    await refused(ran, 2);
    assert.equal(ran.asked.length, 0);
    assert.match(ran.seen.join('\n'), why);
    assert.deepEqual(filesIn(at.root), {});
  }
});

test('no network with real funds unless --real-funds is given, and terms that are not a rule are refused before anything is asked', SLOW, async () => {
  const at = place();
  const base = firstArgs(at);
  const swap = (name: string, value: string) => base.map((arg, i) => (base[i - 1] === name ? value : arg));
  const without = (name: string) => base.filter((arg, i) => arg !== name && base[i - 1] !== name);
  for (const [args, why] of [
    [swap('--network', 'base-mainnet'), /must be a test network: base-sepolia or tempo-moderato/],
    [swap('--network', 'ethereum'), /must be a test network/],
    [swap('--network', '__proto__'), /must be a test network/],
    [[...base, '--real-funds'], /--network must be base-mainnet with --real-funds/],
    [[...base, '--import'], /no option --import/],
    [[...base, '--passphrase', 'x'], /no option --passphrase/],
    [[...base, '--id', 'pol_agent'], /no option --id/],
    [without('--any-seller'), /who may be paid is never assumed/],
    [[...without('--any-seller'), '--destination', '0xRECIPIENT'], /must be an address/],
    [without('--max-total'), /missing --max-total/],
    [without('--rule'), /missing --rule/],
    [swap('--max-per-payment', '0.01'), /whole number of the token's smallest unit/],
    [swap('--max-per-payment', '0'), /above zero/],
    [swap('--max-per-payment', '500001'), /above --max-total/],
    [[...base, '--approve-above', '10000'], /below --max-per-payment/],
    [swap('--expires-in', '1m'), /5 minutes or more/],
    [swap('--expires-in', 'forever'), /number of minutes, hours or days/],
    [[...base, '--rule-number', '0'], /above zero/],
    [[...base, '--max-total', '9'], /given twice/],
    [swap('--rule', at.publicKey), /two files of their own/],
    [swap('--rule', join(at.dir, KEYSTORE_FILE)), /two files of their own/],
  ] as Array<[string[], RegExp]>) {
    const ran = await run(args, []);
    await refused(ran, 2, args.join(' '));
    assert.equal(ran.asked.length, 0);
    assert.match(ran.seen.join('\n'), why);
  }
  assert.deepEqual(filesIn(at.root), {});
  // The command that starts signers leaves this one to be run where it is.
  assert.equal(startOptions(base, {}), undefined);
});

test('a whole keystore is byte for byte the same after any run, and no second rule is signed', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const first = await run(firstArgs(at), [passphrase, passphrase]);
  const { policy } = ruleAt(at);
  const kept = [KEYSTORE_FILE, RULE_KEY_FILE].map((name) => join(at.dir, name));
  const bytes = () => [...kept, at.rule, at.publicKey].map((path) => createHash('sha256').update(readFileSync(path)).digest('hex'));
  const before = bytes();
  const elsewhere = { ...at, rule: join(at.root, 'other', 'policy.json'), publicKey: join(at.root, 'other', 'key.pem') };

  // While it runs. It has no request that signs a rule, by any name.
  for (const path of ['/v1/rule', '/v1/policy', '/v1/first-run', '/v1/sign/rule', '/v1/approve']) {
    const answer = await fetch(`${first.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ policy }) });
    assert.equal(answer.status, 404);
  }
  const during = await run(firstArgs(elsewhere), [passphrase, passphrase]);
  await refused(during, 1);
  assert.match(during.seen.at(-1)!, /a signer runs on this keystore already/);
  first.stop();
  assert.equal(await first.code, 0);

  // Afterwards, with every kind of run there is, and a person who answers whatever they are asked.
  const says = ['start again', passphrase, passphrase, passphrase, passphrase];
  for (const args of [firstArgs(at), firstArgs(elsewhere), firstArgs(elsewhere, ['--any-seller', '--two-passphrases', '--rule-number', '2']), ['init', '--dir', at.dir], ['init', '--dir', at.dir, '--import']]) {
    const ran = await run(args, says);
    await refused(ran, 1, args.join(' '));
    assert.equal(ran.asked.length, 0);
    assert.match(ran.seen.at(-1)!, /wallet\.keystore\.json is already there/);
  }
  // With a note of a setup that never was, planted beside it, naming this very keystore as its own.
  const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  writeFileSync(join(at.dir, SETUP_NOTE_FILE), JSON.stringify({ setup: 'setup-under-way/v1', started: new Date().toISOString(), files: { ruleKey: hash(kept[1]!), keystore: hash(kept[0]!), rule: hash(at.rule), publicKey: hash(at.publicKey) } }));
  const planted = await run(firstArgs(at), says);
  await refused(planted, 1);
  assert.equal(planted.asked.length, 0, 'a person was asked to give up a keystore that has worked');
  // And its signer still starts.
  const start = await run(['start', '--dir', at.dir, '--port', '0'], [passphrase]);
  assert.notEqual(start.url, '', start.seen.join('\n'));
  start.stop();
  await start.code;

  assert.deepEqual(bytes(), before);
  assert.equal(existsSync(dirname(elsewhere.rule)), false, 'a second rule was written');
});

test('a keystore from before, with two passphrases, is kept as it is', SLOW, async () => {
  const at = place();
  const made = await run(['init', '--dir', at.dir], ['the rule of an old keystore', 'the rule of an old keystore', 'the wallet of an old keystore', 'the wallet of an old keystore']);
  assert.equal(await made.code, 0);
  const before = filesIn(at.root);
  const ran = await run(firstArgs(at), ['start again']);
  await refused(ran, 1);
  assert.equal(ran.asked.length, 0);
  assert.deepEqual(filesIn(at.root), before);
});

test('a sealed rule key with no keystore: its passphrase once, and the wallet is sealed under the same', SLOW, async () => {
  const source = place();
  const passphrase = madeUp();
  assert.equal(await (await run(['init', '--dir', source.dir], [passphrase, passphrase, passphrase, passphrase])).code, 0);
  const only = () => {
    const at = place();
    mkdirSync(at.dir);
    cpSync(join(source.dir, RULE_KEY_FILE), join(at.dir, RULE_KEY_FILE));
    return at;
  };
  const at = only();
  const before = readFileSync(join(at.dir, RULE_KEY_FILE));
  // A wrong one is said at once, and makes nothing.
  const wrong = await run(firstArgs(at), [madeUp()]);
  await refused(wrong, 1);
  assert.match(wrong.seen.at(-1)!, /the passphrase is wrong/);
  assert.deepEqual(Object.keys(filesIn(at.root)), [`signer/${RULE_KEY_FILE}`]);

  const ran = await run(firstArgs(at), [passphrase]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  assert.equal(ran.asked.length, 1);
  openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), passphrase);
  assert.equal((await sign(ran.url, ruleAt(at))).status, 200, 'the wallet obeys the rule that was signed with the key that was there');
  assert.deepEqual(readFileSync(join(at.dir, RULE_KEY_FILE)), before);
  ran.stop();
  await ran.code;
});

test('files that are in the way are never written over', SLOW, async () => {
  for (const name of ['rule', 'publicKey', 'count'] as const) {
    const at = place();
    const path = name === 'count' ? join(at.dir, JOURNAL_FILE) : at[name];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'mine');
    const ran = await run(firstArgs(at), []);
    await refused(ran, 1);
    assert.equal(ran.asked.length, 0);
    assert.match(ran.seen.at(-1)!, /is already there.*Nothing was made/);

    // Or that turn up while the passphrase is typed.
    const late = place();
    const latePath = name === 'count' ? join(late.dir, JOURNAL_FILE) : late[name];
    const passphrase = madeUp();
    const raced = await run(firstArgs(late), [], {
      secret: async () => {
        mkdirSync(dirname(latePath), { recursive: true });
        writeFileSync(latePath, 'mine');
        return passphrase;
      },
    });
    await refused(raced, 1);
    assert.deepEqual(filesIn(late.root), { [latePath.slice(late.root.length + 1).replaceAll('\\', '/')]: Buffer.from('mine').toString('base64') });
  }
});

test('the port is taken before the rule is shown, and one that cannot be had is said first', SLOW, async () => {
  const at = place();
  let during = 0;
  const { createServer } = await import('node:http');
  const other = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => other.once('listening', resolve));
  const { port } = other.address() as { port: number };
  const args = firstArgs(at).map((arg, i, all) => (all[i - 1] === '--port' ? String(port) : arg));
  const taken = await run(args, []);
  await refused(taken, 1);
  assert.match(taken.seen.at(-1)!, /something listens at/);
  assert.equal(taken.seen.length, 1);
  await new Promise((resolve) => other.close(resolve));
  // Held while the person types, and what asks there is told so.
  const held = await run(args, [], {
    secret: async () => {
      during = (await fetch(`http://127.0.0.1:${port}/v1/info`)).status;
      throw new Interrupted('interrupted');
    },
  });
  await refused(held, 1);
  assert.equal(during, 503);
});

test('as a process: it goes nowhere on the network, and types nothing back', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await runProcess(firstArgs(at), [passphrase, passphrase]);
  assert.notEqual(ran.url, '', ran.shown);
  assert.equal((await sign(ran.url, ruleAt(at))).status, 200);
  await ran.end();
  assert.equal(ran.code, 0, ran.shown);
  assert.equal(ran.typings, 2);
  assert.match(ran.said, /^dialled \[\]$/m, 'it tried to reach the network');
  assert.ok(!ran.shown.includes(passphrase) && !ran.said.includes(passphrase));
});

test('in a window of its own it says who opened it, and when to close it', SLOW, async () => {
  const at = place();
  const ran = await run([...firstArgs(at), '--lasting'], [], { lasting: { window: true, leave: () => {} } });
  await refused(ran, 1);
  assert.equal(ran.seen[1], 'If you did not just run "withanchor setup" yourself, close this window.');
});
