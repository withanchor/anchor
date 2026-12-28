/**
 * The signer's first run for real funds: the rule's total is typed before
 * anything is made, and the passphrase once more, from where it was saved,
 * before the wallet's address is shown.
 *
 * Every folder is a scratch one, every port a free one and every passphrase
 * made up. The wallets made here hold nothing and are thrown away. Nothing
 * asks a network.
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { SignedPolicy } from '@withanchor/core';
import { JOURNAL_FILE, KEYSTORE_FILE, LIMITS_FILE, limitsUnread, NOTHING_TYPED, openKeystore, openRuleKey, passphraseSaved, readSealed, RULE_KEY_FILE, SAVED_FILE, signerControl } from '../src/index.ts';
import { filesIn, firstArgs, madeUp, place, type Place, refused, run, runProcess, stopAll, swapped } from './first-run-help.ts';

const SLOW = { timeout: 180_000 };
after(stopAll);

const realArgs = (at: Place, over: string[] = ['--any-seller']) => [...swapped(firstArgs(at, over), ['--network', 'base-mainnet']), '--real-funds'];
const start = (at: Place, ...more: string[]) => ['start', '--dir', at.dir, '--port', '0', ...more];
const addressIn = (at: Place) => String(readSealed(join(at.dir, KEYSTORE_FILE)).about.address);
/** Shown anywhere, whichever way its letters are written. */
const shows = (seen: string[], address: string) => seen.join('\n').toLowerCase().includes(address.toLowerCase());

test('real funds: the total, two typings, and the passphrase once more before the address is shown', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await run(realArgs(at), ['0.5', passphrase, passphrase, passphrase]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  assert.deepEqual(ran.asked.map((question) => question.replace(/until \S+Z/, 'until <time>')), [
    'This rule is for REAL FUNDS: up to 0.01 USDC a payment and 0.5 USDC in total, until <time>. Type the total, in USDC, to sign it: ',
    'New passphrase (at least 14 characters, nothing is shown): ',
    'The passphrase again: ',
    'The passphrase, from where you saved it (nothing is shown): ',
  ]);
  // Before the total: the rule, whole, and what can be lost.
  const [total, third] = [ran.seen.findIndex((line) => line.startsWith('ASKED This rule')), ran.seen.findIndex((line) => line.startsWith('ASKED The passphrase, from'))];
  assert.ok(ran.seen.indexOf('The rule your agent will pay under. Base Mainnet, REAL FUNDS.') < total);
  assert.equal(ran.seen[total - 1], 'All that your rules allow can be lost, up to all that the wallet holds.');
  assert.ok(!ran.seen.join('\n').includes('test money'));
  // Before the third typing: what it is for, and no address.
  assert.match(ran.seen.slice(0, third).join('\n'), /Without the passphrase, the money sent to this wallet cannot be\nrecovered by anyone\. Save it now/);
  assert.ok(!shows(ran.seen.slice(0, third), addressIn(at)), 'the address was shown before the passphrase was typed from where it was saved');
  assert.ok(ran.seen.slice(third).some((line) => line === `wallet     ${addressIn(at)}  REAL FUNDS`));

  const wallet = openKeystore(readSealed(join(at.dir, KEYSTORE_FILE)), passphrase);
  assert.equal(wallet.realFunds, true);
  openRuleKey(readSealed(join(at.dir, RULE_KEY_FILE)), passphrase);
  const { policy } = JSON.parse(readFileSync(at.rule, 'utf8')) as SignedPolicy;
  assert.deepEqual([policy.id, policy.asset, policy.maxPerPayment, policy.maxTotal], ['pol_base-mainnet-1', 'USDC', '10000', '500000']);
  const info = await signerControl({ url: ran.url }).info();
  assert.equal(info.realFunds, true);
  assert.ok(info.networks.includes('eip155:8453') && !info.networks.includes('eip155:84532'));

  // A new rule key signed nothing before, so the next start has no question about earlier limits.
  assert.ok(!limitsUnread(at.dir) && passphraseSaved(at.dir));
  for (const [name, text] of Object.entries(filesIn(at.root))) assert.ok(!Buffer.from(text, 'base64').includes(passphrase), `${name} holds the passphrase`);
  ran.stop();
  assert.equal(await ran.code, 0);
});

test('real funds: any other total makes nothing, and no passphrase is asked for', SLOW, async () => {
  const at = place();
  for (const wrong of ['', '0.05', '500000', '0.5 USDC', 'yes']) {
    const ran = await run(realArgs(at), [wrong]);
    await refused(ran, 1);
    assert.equal(ran.asked.length, 1);
    assert.equal(ran.seen.at(-1), "signer: that is not this rule's total. Nothing was signed and nothing was made");
    assert.deepEqual(filesIn(at.root), {});
  }
});

test('real funds: a passphrase that does not open the wallet leaves the address unshown, and the next start asks again', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await run(realArgs(at), ['0.5', passphrase, passphrase, madeUp(), '', madeUp(), madeUp()]);
  await refused(ran, 1);
  // Enter alone is no try, and is not called a wrong passphrase.
  assert.equal(ran.asked.length, 7);
  assert.equal(ran.seen.filter((line) => line === NOTHING_TYPED).length, 1);
  const address = addressIn(at);
  assert.ok(!shows(ran.seen, address));
  assert.match(ran.seen.at(-1)!, /^signer: that does not open your wallet, so its address is not shown\. Send nothing to it\. If you find the passphrase, run this and type it then: npx @withanchor\/cli setup --real-funds --dir ".*"\. To start over with a new wallet, move that folder away yourself/);
  assert.ok(!passphraseSaved(at.dir));

  // The next start, as setup makes it. Ctrl-C there, a wrong one, then the right one at the second try.
  const left = await run(start(at, '--saved-passphrase'), []);
  await refused(left, 1);
  assert.ok(!shows(left.seen, address) && !passphraseSaved(at.dir));
  const again = await run(start(at, '--saved-passphrase'), [madeUp(), passphrase]);
  assert.notEqual(again.url, '', again.seen.join('\n'));
  assert.deepEqual(again.asked, Array(2).fill('The wallet passphrase, from where you saved it (nothing is shown): '));
  assert.ok(!shows(again.seen.slice(0, again.seen.lastIndexOf(`ASKED ${again.asked[0]}`)), address));
  assert.ok(passphraseSaved(at.dir));
  again.stop();
  await again.code;
});

test('real funds: killed before the passphrase is typed once more, the wallet is not taken for one whose passphrase was saved', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  // Everything is written, and nobody answers the third question: its keyboard is closed.
  const ran = await runProcess(realArgs(at), ['0.5', passphrase, passphrase]);
  assert.equal(ran.url, '');
  assert.ok(existsSync(join(at.dir, KEYSTORE_FILE)) && !existsSync(join(at.dir, SAVED_FILE)), ran.shown);
  assert.ok(!passphraseSaved(at.dir));
  assert.ok(!shows([ran.shown], addressIn(at)));
});

test('the note that it was typed is for one keystore file, and anything else is no note', SLOW, async () => {
  const at = place();
  const passphrase = madeUp();
  const ran = await run(realArgs(at), ['0.5', passphrase, passphrase, passphrase]);
  ran.stop();
  await ran.code;
  const [note, keystore] = [join(at.dir, SAVED_FILE), join(at.dir, KEYSTORE_FILE)];
  const text = readFileSync(note, 'utf8');
  assert.ok(passphraseSaved(at.dir));
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['at', 'keystore', 'ruleKey', 'version', 'wallet']);
  for (const other of ['', 'null', '[]', '{}', text.replace('"version":1', '"version":2')]) {
    writeFileSync(note, other);
    assert.equal(passphraseSaved(at.dir), false, other);
  }
  writeFileSync(note, text);
  appendFileSync(keystore, '\n');
  assert.equal(passphraseSaved(at.dir), false, 'another file is there than the one it was checked against');
  rmSync(keystore);
  assert.equal(passphraseSaved(at.dir), false);
});

test('real funds: two passphrases, and the one typed once more is the wallet\'s', SLOW, async () => {
  const at = place();
  const [rule, wallet] = [madeUp(), madeUp()];
  const ran = await run([...realArgs(at), '--two-passphrases'], ['0.5', rule, rule, wallet, wallet, rule, wallet]);
  assert.notEqual(ran.url, '', ran.seen.join('\n'));
  assert.equal(ran.asked.at(-1), 'The wallet passphrase, from where you saved it (nothing is shown): ');
  ran.stop();
  await ran.code;
});

test('real funds: Base alone, one network, and never over a rule key that is there', SLOW, async () => {
  const at = place();
  for (const [args, why] of [
    ...['base-sepolia', 'tempo-moderato', 'arbitrum-one', 'ethereum', '__proto__'].map((name) => [swapped(realArgs(at), ['--network', name]), /--network must be base-mainnet with --real-funds/]),
    [[...realArgs(at), '--second-network', 'tempo-moderato', '--second-rule', at.secondRule], /--real-funds is for one network/],
    [[...realArgs(at), '--second-network', 'base-mainnet', '--second-rule', at.secondRule], /--real-funds is for one network/],
    [[...realArgs(at), '--saved-passphrase'], /no option --saved-passphrase/],
  ] as Array<[string[], RegExp]>) {
    const ran = await run(args, []);
    await refused(ran, 2, args.join(' '));
    assert.match(ran.seen.join('\n'), why);
  }
  assert.deepEqual(filesIn(at.root), {});
  await refused(await run(['init', '--dir', at.dir, '--saved-passphrase'], []), 2);

  // A key made for a wallet that is gone may have signed rules. This run makes no wallet that obeys them.
  const passphrase = madeUp();
  const made = await run(realArgs(at), ['0.5', passphrase, passphrase, passphrase]);
  made.stop();
  await made.code;
  for (const name of [KEYSTORE_FILE, JOURNAL_FILE, LIMITS_FILE]) rmSync(join(at.dir, name));
  for (const path of [at.rule, at.publicKey]) rmSync(path);
  const before = filesIn(at.root);
  const kept = await run(realArgs(at), []);
  await refused(kept, 1);
  assert.match(kept.seen.at(-1)!, new RegExp(`${RULE_KEY_FILE.replaceAll('.', '\\.')} is there already, with no wallet beside it\\..*Nothing was made\\..*signer init --real-funds --dir`));
  assert.deepEqual(filesIn(at.root), before);
});
