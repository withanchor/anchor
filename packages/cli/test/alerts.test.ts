/**
 * Alerts, end to end: `withanchor fetch` paying from a project whose
 * settings name a webhook, and `withanchor alerts` and `alerts test`.
 *
 * The webhook is a listener on 127.0.0.1. The project is made by
 * `withanchor init`, the signer is started as `withanchor signer` starts it,
 * the seller is the official seller middleware on localhost, and the
 * facilitator and the chain are fakes. Nothing here touches a network.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CLI_USAGE, runCli } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();
const HOOK_PATH = '/hooks/made-up-token-for-this-test';

type Got = { event: string; text: string; content: string; payment?: Record<string, string>; budget?: Record<string, unknown>; approve_with?: string; real_funds: boolean };

let w: World;
let hook: Server;
let hookUrl: string;
let hookStatus = 200;
let got: Got[] = [];
const events = () => got.map((alert) => alert.event);

async function anchor(...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, w.io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}

before(async () => {
  w = await makeWorld([
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/dear', price: '$0.025', payTo: seller, body: { report: 'gold-plated' } },
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
  ]);
  hook = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      if (req.url === HOOK_PATH && hookStatus === 200) got.push(JSON.parse(text));
      res.writeHead(req.url === HOOK_PATH ? hookStatus : 404).end();
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => hook.once('listening', resolve));
  hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}${HOOK_PATH}`;

  process.chdir(w.project);
  // An old setup: the settings in the project, in the file named. Every test here runs on one.
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  // 0.03 a payment, 0.04 in total, and a person is asked above 0.02.
  const rule = await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '30000', '--max-total', '40000', '--approve-above', '20000', '--destination', seller, '--expires-in', '1h');
  assert.equal(rule.code, 0, w.said.join('\n'));
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
});

after(async () => {
  process.chdir(home);
  await w.close();
  hook.closeAllConnections();
  hook.close();
});

beforeEach(() => {
  got = [];
  hookStatus = 200;
  w.facilitator.mode = 'ok';
});

test('alerts is in the usage; with no webhook it says how to be sent them, and there is nothing to test', async () => {
  assert.match(CLI_USAGE, /^ {2}alerts \[test\]/m);
  const none = await anchor('alerts');
  assert.equal(none.code, 0);
  assert.match(none.out, /^alerts {5}none\./);
  assert.match(none.out, /ANCHOR_ALERT_WEBHOOK=https:\/\//);
  const nothing = await anchor('alerts', 'test');
  assert.equal(nothing.code, 1);
  assert.match(nothing.err, /there is no webhook to test/);
  assert.equal((await anchor('alerts', 'now')).code, 2);
  assert.equal((await anchor('alerts', '--no-such-option')).code, 2);

  // And with none set, a refusal tells nobody.
  assert.equal((await anchor('fetch', `${w.shop.origin}/pays-a-stranger`, '--max', '0.01')).code, 1);
  assert.deepEqual(got, []);
});

test('with a webhook: alerts says where they go without showing the URL, and alerts test sends one', async () => {
  w.io.env.ANCHOR_ALERT_WEBHOOK = hookUrl;
  const where = await anchor('alerts');
  assert.equal(where.code, 0);
  assert.match(where.out, /^alerts {5}sent to the webhook at 127\.0\.0\.1:\d+$/m);

  const sent = await anchor('alerts', 'test');
  assert.equal(sent.code, 0, sent.err);
  assert.match(sent.out, /^delivered {2}The webhook took the test alert/m);
  assert.deepEqual(events(), ['test']);
  assert.match(got[0]!.text, /^Anchor \(base-sepolia, test network\): this is a test alert/);
  assert.equal(got[0]!.content, got[0]!.text);

  hookStatus = 404;
  const lost = await anchor('alerts', 'test');
  assert.equal(lost.code, 1);
  assert.match(lost.err, /the test alert did not arrive \(HTTP 404\)/);

  w.io.env.ANCHOR_ALERT_WEBHOOK = 'http://example.com/hooks/made-up-token-for-this-test';
  const unusable = await anchor('alerts');
  assert.equal(unusable.code, 2);
  assert.match(unusable.err, /ANCHOR_ALERT_WEBHOOK cannot be used: it must be an https URL/);
  w.io.env.ANCHOR_ALERT_WEBHOOK = hookUrl;

  assert.ok(!w.said.some((line) => line.includes('made-up-token')), 'the webhook URL was printed');
});

test('a payment the rule refuses, and one that waits for a person, are told; a price above the caller own maximum is not', async () => {
  w.io.env.ANCHOR_ALERT_WEBHOOK = hookUrl;

  assert.equal((await anchor('fetch', `${w.shop.origin}/pays-a-stranger?key=private-to-the-caller`, '--max', '0.01')).code, 1);
  assert.deepEqual(events(), ['payment.refused']);
  const refused = got[0]!;
  assert.match(refused.text, /^Anchor \(base-sepolia, test network\): payment refused, nothing was paid\. 0\.01 USDC to 0x/);
  assert.equal(refused.payment!.state, 'rejected');
  assert.equal(refused.payment!.price, '0.01');
  assert.equal(refused.payment!.pay_to!.toLowerCase(), stranger.toLowerCase());
  assert.equal(refused.payment!.resource, `${w.shop.origin}/pays-a-stranger`);
  assert.ok(!JSON.stringify(refused).includes('private-to-the-caller'), 'the query string was sent to the webhook');

  got = [];
  assert.equal((await anchor('fetch', `${w.shop.origin}/dear`, '--max', '0.03')).code, 1);
  assert.deepEqual(events(), ['payment.approval_needed']);
  assert.match(got[0]!.text, /a payment is waiting for you\. 0\.025 USDC to .* approve it at a terminal with: npx @withanchor\/cli approve [0-9a-f-]{36}$/);
  assert.equal(got[0]!.approve_with, `npx @withanchor/cli approve ${got[0]!.payment!.reference}`);

  got = [];
  assert.equal((await anchor('fetch', `${w.shop.origin}/dear`, '--max', '0.01')).code, 1);
  assert.deepEqual(events(), [], 'the caller said no to itself');
});

test('a payment that fails is told, and so is one whose outcome is unknown and what the chain then said', async () => {
  w.io.env.ANCHOR_ALERT_WEBHOOK = hookUrl;

  // A wallet that holds nothing: seen before anything is signed, so it is certain no money moved.
  const held = w.chain.balance;
  w.chain.balance = 0n;
  const failed = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  w.chain.balance = held;
  assert.equal(failed.code, 1, failed.err);
  assert.deepEqual(events(), ['payment.failed']);
  assert.match(got[0]!.text, /payment failed, no money moved\. 0\.01 USDC to .* holds 0 USDC on base-sepolia, less than the price of 0\.01 USDC\. Nothing was signed/);
  assert.equal(got[0]!.payment!.state, 'failed');

  got = [];
  w.facilitator.mode = 'hang_after_execute';
  const open = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--intent', 'no-answer');
  assert.equal(open.code, 3, open.err);
  // Told while it was open, then told what the chain said. 0.01 of 0.04 is spent: no share of the total is passed yet.
  assert.deepEqual(events(), ['payment.unknown', 'payment.resolved']);
  assert.match(got[0]!.text, /outcome is not known yet.*do not pay for this again/);
  assert.match(got[1]!.text, /confirmed on the chain: it was paid\. 0\.01 USDC to /);
  assert.equal(got[1]!.payment!.reference, got[0]!.payment!.reference);
});

test('spending that passes half, then all, of the rule total is told once each; after that the rule refuses', async () => {
  w.io.env.ANCHOR_ALERT_WEBHOOK = hookUrl;
  const pay = async () => (await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01')).code;

  // 0.01 was spent by the test before this one. The second 0.01 is half of 0.04.
  assert.equal(await pay(), 0);
  assert.deepEqual(events(), ['budget.threshold']);
  assert.match(got[0]!.text, /spending under rule \S+ has reached 50% of its total: 0\.02 of 0\.04 USDC, 0\.02 left$/);
  assert.deepEqual(got[0]!.budget, { rule: got[0]!.budget!.rule, percent: 50, spent: '0.02', total: '0.04', left: '0.02', asset: 'USDC' });

  got = [];
  assert.equal(await pay(), 0); // 0.03: three quarters, and no line is crossed
  assert.deepEqual(events(), []);

  assert.equal(await pay(), 0); // 0.04: past 80% and 100% at once, and only the larger is said
  assert.deepEqual(events(), ['budget.threshold']);
  assert.match(got[0]!.text, /has reached 100% of its total: 0\.04 of 0\.04 USDC, 0 left\. Nothing more is paid under this rule/);

  got = [];
  assert.equal(await pay(), 1);
  assert.deepEqual(events(), ['payment.refused']);
});

test('a webhook that is down changes nothing about a payment', async () => {
  w.io.env.ANCHOR_ALERT_WEBHOOK = hookUrl;
  hookStatus = 500;
  const refused = await anchor('fetch', `${w.shop.origin}/pays-a-stranger`, '--max', '0.01');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /^fetch: not paid \(rejected\)/, 'it says what it always says');
  assert.deepEqual(got, []);
});

test('nothing the commands printed is a passphrase or the webhook URL', () => {
  for (const line of w.said) {
    assert.ok(!line.includes(RULE_PASSPHRASE) && !line.includes(WALLET_PASSPHRASE));
    assert.ok(!line.includes('made-up-token'));
  }
});
