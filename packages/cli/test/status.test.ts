/**
 * `withanchor status`, from a project made by `withanchor init`, as it
 * fills in: no rule, a rule, a signer, a payment, a payment that waits for a
 * person, a pause, a payment left open.
 *
 * The person is stood in for, with made-up passphrases. The seller is the
 * official seller middleware on localhost; the facilitator and the chain are
 * fakes. Nothing here touches a network or the default signer port.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CLI_USAGE, INIT_LEDGER, runCli } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const seller = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();

let w: World;

async function anchor(...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, w.io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}

/** The line of the status that begins with this word. */
const line = (out: string, word: string): string => out.split('\n').find((text) => text.startsWith(word)) ?? assert.fail(`no "${word}" line in:\n${out}`);

before(async () => {
  w = await makeWorld([
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/dear', price: '$0.025', payTo: seller, body: { report: 'gold-plated' } },
  ]);
  w.chain.balance = 5_000_000n; // 5 USDC
  process.chdir(w.project);
});

after(async () => {
  process.chdir(home);
  await w.close();
});

test('status is in the usage, and with no settings file it says to run init', async () => {
  assert.match(CLI_USAGE, /^ {2}status /m);
  const nowhere = await runCli(['status'], { ...w.io, cwd: mkdtempSync(join(tmpdir(), 'cli-empty-')) });
  assert.equal(nowhere, 2);
  assert.match(w.err.join('\n'), /status: no settings were found: .*\.env is not there, and .*settings\.env is not there either\. Run "npx @withanchor\/cli init"/);
  assert.equal((await anchor('status', 'extra')).code, 2);
  assert.equal((await anchor('status', '--no-such-option')).code, 2);
});

test('a project with no rule and no signer: each part says what is missing, and the rest is shown', async () => {
  // An old setup: the settings in the project, in the file named. Every test here runs on one.
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  assert.match(line(out, 'network'), /^network {4}base-sepolia \(eip155:84532\), a test network$/);
  assert.match(line(out, 'rule'), /^rule {7}none that can be read/);
  assert.match(out, /Sign one with: npx @withanchor\/cli policy create/);
  assert.match(line(out, 'payments'), /^payments {3}none yet in /);
  assert.match(line(out, 'signer'), /^signer {5}does not answer at http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(out, /^ {11}The signer is not running, so a person has to start it, in a terminal of its own:\n {13}npx @withanchor\/cli signer$/m);
  assert.match(line(out, 'wallet'), /^wallet {5}not known/);
  assert.match(line(out, 'alerts'), /^alerts {5}none\./);
  assert.ok(!out.includes('spent'), 'with no rule there is no total to be spent of');
});

test('with a rule and a signer: the limits, nothing spent, the wallet and what it holds', async () => {
  const rule = await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '30000', '--max-total', '100000', '--approve-above', '20000', '--destination', seller, '--expires-in', '2h');
  assert.equal(rule.code, 0, w.said.join('\n'));
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));

  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  assert.match(line(out, 'rule'), /^rule {7}\S+, version 1$/);
  assert.match(out, new RegExp(`up to 0\\.03 USDC a payment, 0\\.1 USDC in total, to ${seller}`, 'i'));
  assert.match(out, /above 0\.02 USDC it asks for your approval/);
  assert.match(out, /until \S+, 1(19|20) min from now/);
  assert.match(line(out, 'spent'), /^spent {6}0 USDC of 0\.1 USDC under this rule; 0\.1 USDC left$/);
  assert.match(line(out, 'signer'), /^signer {5}at http:\/\/127\.0\.0\.1:\d+, signs as 0x[0-9a-fA-F]{40} \(a test wallet\)$/);
  assert.match(line(out, 'wallet'), /^wallet {5}0x[0-9a-fA-F]{40} holds 5 USDC on base-sepolia$/);
  assert.ok(!/PAUSED|ANOTHER RULE KEY|signs nothing here/.test(out), out);
});

test('after a payment, and one that waits for a person: what is spent and left, and the command that approves it', async () => {
  assert.equal((await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01')).code, 0, w.said.join('\n'));
  assert.equal((await anchor('fetch', `${w.shop.origin}/dear`, '--max', '0.03')).code, 1);

  const ledger = join(w.project, INIT_LEDGER);
  const before = { bytes: readFileSync(ledger), changed: statSync(ledger).mtimeMs };
  const signatures = w.chain.transfers;
  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  assert.match(line(out, 'spent'), /^spent {6}0\.01 USDC of 0\.1 USDC under this rule; 0\.09 USDC left$/);
  assert.match(line(out, 'payments'), /^payments {3}2 in .*: 1 paid, 1 refused$/);
  assert.match(out, new RegExp(`WAITING FOR YOU: 0\\.025 USDC to ${seller} for ${w.shop.origin}/dear`, 'i'));
  assert.match(out, /approve it at a terminal with: npx @withanchor\/cli approve [0-9a-f-]{36}/);
  assert.ok(!out.includes('OPEN:'));

  // It only read.
  assert.deepEqual(readFileSync(ledger), before.bytes);
  assert.equal(statSync(ledger).mtimeMs, before.changed);
  assert.equal(w.chain.transfers, signatures);
});

test('a paused signer, a signer that is gone, and alerts that are set are each said', async () => {
  assert.equal((await anchor('pause')).code, 0);
  const paused = await anchor('status');
  assert.match(paused.out, /PAUSED since \S+: it signs nothing\.\n {11}Payments are paused, so a person has to lift the pause at a terminal:\n {13}npx @withanchor\/cli resume$/m);
  assert.equal((await anchor('resume')).code, 0);
  assert.ok(!(await anchor('status')).out.includes('PAUSED'));

  // No signer answers: the wallet is the one the ledger says last paid.
  w.out.length = 0;
  const gone = await runCli(['status'], { ...w.io, env: { ...w.io.env, ANCHOR_SIGNER_URL: 'http://127.0.0.1:9', ANCHOR_ALERT_WEBHOOK: 'https://hooks.example.com/made-up-token-for-this-test' } });
  assert.equal(gone, 0);
  const out = w.out.join('\n');
  assert.match(line(out, 'signer'), /^signer {5}does not answer at http:\/\/127\.0\.0\.1:9$/);
  assert.match(line(out, 'wallet'), /^wallet {5}0x[0-9a-fA-F]{40} holds 5 USDC on base-sepolia$/);
  assert.equal(line(out, 'alerts'), 'alerts     sent to the webhook at hooks.example.com');
  assert.ok(!out.includes('made-up-token'), 'the webhook URL was printed');
});

test('a chain that does not answer is said in its own line, and the rest is shown', async () => {
  w.chain.balanceRead = 'fails';
  const { code, out } = await anchor('status');
  w.chain.balanceRead = 'ok';
  assert.equal(code, 0);
  assert.match(line(out, 'wallet'), /what it holds could not be read from the chain just now$/);
  assert.match(line(out, 'spent'), /0\.01 USDC of 0\.1 USDC/);
});

test('a payment whose outcome is open is shown as open, and counts as spent', async () => {
  // The seller's side hangs before anything is settled: the money has not moved, and nothing here can know that yet.
  w.facilitator.mode = 'hang_before_execute';
  const open = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--intent', 'left-open');
  w.facilitator.mode = 'ok';
  assert.equal(open.code, 3, open.err);

  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  assert.match(out, new RegExp(`OPEN: [0-9a-f-]{36}, 0\\.01 USDC to ${seller}, unknown since `, 'i'));
  assert.match(out, /Its money may have moved\. Do not pay for it again/);
  assert.match(line(out, 'spent'), /^spent {6}0\.02 USDC of 0\.1 USDC under this rule; 0\.08 USDC left$/);
  assert.match(line(out, 'payments'), /1 unknown/);
});

test('an expired rule is said to be expired, and what was spent under it is still shown', async () => {
  w.out.length = 0;
  const later = await runCli(['status'], { ...w.io, now: () => new Date(Date.now() + 3 * 3_600_000) });
  assert.equal(later, 0);
  const out = w.out.join('\n');
  assert.match(line(out, 'rule'), /IT CANNOT BE USED: /);
  assert.match(out, /The rule ended at \S+Z, so a person has to sign a new one at a terminal:\n {13}npx @withanchor\/cli policy create .* --expires-in 2h --id pol_agent --replace$/m);
  assert.match(line(out, 'spent'), /0\.02 USDC of 0\.1 USDC/);
});

test('nothing status printed is a passphrase', () => {
  for (const said of w.said) assert.ok(!said.includes(RULE_PASSPHRASE) && !said.includes(WALLET_PASSPHRASE));
});
