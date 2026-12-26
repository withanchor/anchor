/**
 * The commands under a rule that may pay any seller.
 *
 * Such a rule opens purchases: `withanchor fetch` pays whatever address a paid
 * URL names. It does not open `withanchor send`. A transfer buys nothing and
 * has no seller, so `send` goes only to an address the rule lists, and it is
 * the command that holds that: the rule itself would allow the address.
 *
 * The project is made by `withanchor init` and `withanchor policy create`, the
 * signer is started as `withanchor signer` starts it, and the person is stood
 * in for. The seller, the facilitator and the chain are local fakes. Nothing
 * here touches a network or the default signer port.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, type Payment } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { startFacilitator, type FacilitatorServer } from '@withanchor/x402/testing';
import { INIT_LEDGER, runCli, type CliIo } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const friend = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
/** Who the paid URL names. It is on no list. */
const seller = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();
const TESTNET = networkNamed('base-sepolia');

let w: World;
let relay: FacilitatorServer;
const elsewhere: string[] = [];

const payments = (): Payment[] => Ledger.read(join(w.project, INIT_LEDGER), TESTNET);
const settles = () => relay.requests.length;

async function anchorAs(io: CliIo, ...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n'), all: [...w.out, ...w.err].join('\n') };
}
const anchor = (...args: string[]) => anchorAs(w.io, ...args);

/** Every file under the person's own state folder, with its size: the signer's record of what it signed is among them. */
function ownFiles(dir = w.own): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? ownFiles(path) : [`${path} ${statSync(path).size}`];
  });
}

const RULE = ['policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '500000', '--expires-in', '1h'];

before(async () => {
  w = await makeWorld([{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  w.chain.balance = 5_000_000n;
  relay = await startFacilitator(w.facilitator);
  const through = w.io.reach!.fetch!;
  w.io.reach = {
    ...w.io.reach,
    fetch: (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(relay.url) || url.startsWith(w.shop.origin)) return through(url, init);
      elsewhere.push(url);
      return Promise.reject(new Error('a test reached for the network'));
    },
  };
  w.io.env.ANCHOR_FACILITATOR_URL = relay.url;

  process.chdir(w.project);
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  // Any seller may be paid, and one address is listed.
  assert.equal((await anchor(...RULE, '--any-seller', '--destination', friend)).code, 0, w.said.join('\n'));
});

after(async () => {
  process.chdir(home);
  relay.close();
  await w.close();
});

test('send to an address the open rule does not list is refused by the command itself, with no signer to ask', async () => {
  // No signer is running. A command that got as far as the signer would say that it does not answer.
  const refused = await anchor('send', stranger, '0.01');
  assert.equal(refused.code, 1, refused.all);
  assert.match(refused.err, new RegExp(`^send: nothing was sent: ${stranger} is not on the rule's list`));
  assert.match(refused.err, /may pay any seller.*a transfer has no seller/s);
  assert.match(refused.err, /Nothing was signed or recorded/);
  assert.doesNotMatch(refused.err, /signer/i);
  assert.equal(refused.out, '');
  assert.deepEqual(payments(), [], 'nothing was recorded');
  assert.equal(settles(), 0);

  // The listed address, with the same nobody to ask, gets as far as the signer.
  const listed = await anchor('send', friend, '0.01');
  assert.equal(listed.code, 1, listed.all);
  assert.match(listed.err, /^send: nothing was sent: the signer at \S+ does not answer/);
  assert.equal(settles(), 0);
});

test('with the signer running: the unlisted address is still refused and nothing is asked of the signer; the listed one is sent', async () => {
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  const before = { files: ownFiles(), recorded: payments().length, settles: settles() };

  const refused = await anchor('send', stranger, '0.01');
  assert.equal(refused.code, 1, refused.all);
  assert.match(refused.err, new RegExp(`^send: nothing was sent: ${stranger} is not on the rule's list`));
  assert.equal(payments().length, before.recorded, 'nothing was recorded');
  assert.equal(settles(), before.settles);
  assert.deepEqual(ownFiles(), before.files, 'the signer recorded nothing: it was not asked');

  // An amount over the rule is refused by the list first: the address is the first thing wrong.
  const over = await anchor('send', stranger, '0.03');
  assert.equal(over.code, 1);
  assert.match(over.err, /is not on the rule's list/);
  assert.deepEqual(ownFiles(), before.files);

  // For a program: one line, and the address is safe to ask about again because nothing happened.
  const json = await anchor('send', stranger, '0.01', '--json');
  assert.equal(json.code, 1);
  const said = JSON.parse(json.out);
  assert.deepEqual([said.state, said.sent_now, said.to, said.ask_again, said.reference], ['not_sent', false, stranger, 'safe', undefined]);
  assert.match(said.reason, /is not on the rule's list/);
  assert.deepEqual(ownFiles(), before.files);

  // The listed address is sent, typed in small letters or as the rule writes it.
  const sent = await anchor('send', friend.toLowerCase(), '0.01');
  assert.equal(sent.code, 0, sent.all);
  const payment = payments().at(-1)!;
  assert.deepEqual([payment.state, payment.request.destination, payment.request.amount], ['completed', friend, '10000']);
  assert.equal(settles(), before.settles + 1);
  assert.notDeepEqual(ownFiles(), before.files, 'the signer recorded the signature it gave');

  // The other limits hold for the listed address as under any rule.
  const tooMuch = await anchor('send', friend, '0.03');
  assert.equal(tooMuch.code, 1);
  assert.match(tooMuch.err, /the rule refused it/);
  assert.match(tooMuch.err, /per-payment limit/);
});

test('a purchase is what the open rule opens: fetch pays the address the paid URL names, which is on no list', async () => {
  const bought = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(bought.code, 0, bought.all);
  assert.match(bought.out, /the answer is 42/);
  const payment = payments().at(-1)!;
  assert.deepEqual([payment.state, payment.request.destination, payment.request.amount], ['completed', seller, '10000']);

  // And the same address is still not one `send` goes to.
  const refused = await anchor('send', seller, '0.01');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /is not on the rule's list/);
});

test('status says who the open rule may pay and where send may go', async () => {
  const { code, out } = await anchor('status');
  assert.equal(code, 0);
  assert.match(out, /up to 0\.02 USDC a payment, 0\.5 USDC in total, to any seller$/m);
  assert.match(out, new RegExp(`^ +"withanchor send" goes only to ${friend}$`, 'm'));
  assert.match(out, /^spent {6}0\.02 USDC of 0\.5 USDC under this rule; 0\.48 USDC left$/m);
});

test('an open rule that lists no address: send goes nowhere, and a purchase is still paid', async () => {
  assert.equal((await anchor(...RULE, '--any-seller', '--id', 'open-and-empty', '--replace')).code, 0, w.said.join('\n'));
  const recorded = payments().length;

  for (const to of [friend, stranger, seller]) {
    const refused = await anchor('send', to, '0.01');
    assert.equal(refused.code, 1, refused.all);
    assert.match(refused.err, new RegExp(`^send: nothing was sent: ${to} is not on the rule's list: the rule lists no address`));
    assert.match(refused.err, /policy create/);
  }
  assert.equal(payments().length, recorded, 'nothing was recorded');

  const { out } = await anchor('status');
  assert.match(out, /in total, to any seller$/m);
  assert.match(out, /^ +"withanchor send" goes nowhere: this rule lists no address$/m);

  const bought = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(bought.code, 0, bought.all);
  assert.equal(payments().at(-1)!.request.destination, seller);
});

test('above the amount an open rule sets, a person is asked: they are shown the address, and that one payment is paid', async () => {
  // 0.005 without a person; the report costs 0.01.
  assert.equal((await anchor(...RULE, '--any-seller', '--approve-above', '5000', '--id', 'open-and-asks', '--replace')).code, 0, w.said.join('\n'));
  const settled = settles();

  const waits = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(waits.code, 1, waits.all);
  assert.match(waits.err, /above 0\.005 USDC, the most this rule pays without a person's approval/);
  const id = /approve ([0-9a-f-]{36})/.exec(waits.err)![1]!;
  assert.equal(settles(), settled, 'nothing was paid');

  const approved = await anchor('approve', id);
  assert.equal(approved.code, 0, approved.all);
  assert.match(approved.out, new RegExp(`^  to {11}${seller}$`, 'm'));
  assert.match(approved.out, /pay\s+0\.01 USDC \(10000 units\)/);
  assert.equal(settles(), settled, 'approving pays nothing');

  const bought = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(bought.code, 0, bought.all);
  const payment = payments().at(-1)!;
  assert.deepEqual([payment.request.destination, payment.request.amount], [seller, '10000']);
  assert.ok(payment.approvalId !== undefined, 'paid with the approval');

  // The approval was for one payment. The next one waits for a person again.
  const again = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(again.code, 1, again.all);
  assert.match(again.err, /approve [0-9a-f-]{36}/);
});

test('a rule that lists its sellers is as it was: the rule refuses the unlisted address, and the refusal is recorded', async () => {
  assert.equal((await anchor(...RULE, '--destination', friend, '--id', 'listed-only', '--replace')).code, 0, w.said.join('\n'));
  const recorded = payments().length;

  const refused = await anchor('send', stranger, '0.01');
  assert.equal(refused.code, 1, refused.all);
  assert.match(refused.err, /^send: nothing was sent: the rule refused it/);
  assert.match(refused.err, /destination/);
  assert.deepEqual(payments().slice(recorded).map((payment) => [payment.state, payment.request.destination]), [['rejected', stranger]]);

  // The seller is not on this rule's list, so the purchase is refused too.
  const bought = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(bought.code, 1, bought.all);

  const { out } = await anchor('status');
  assert.match(out, new RegExp(`in total, to ${friend}$`, 'm'));
  assert.doesNotMatch(out, /any seller|"withanchor send" goes/);
});

test('nothing the commands printed is a passphrase, and nothing reached for the network', () => {
  const everything = w.said.join('\n') + readFileSync(join(w.project, '.env'), 'utf8');
  assert.ok(!everything.includes(RULE_PASSPHRASE));
  assert.ok(!everything.includes(WALLET_PASSPHRASE));
  assert.deepEqual(elsewhere, []);
});
