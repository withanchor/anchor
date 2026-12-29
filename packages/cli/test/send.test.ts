/**
 * `withanchor send <address> <amount>`: a transfer under the signed rule,
 * through the signer.
 *
 * The project is made by `withanchor init` and `withanchor policy create`, the
 * signer is started as `withanchor signer` starts it, and the person is stood
 * in for. The facilitator is a local server with the fake facilitator and
 * the fake chain behind it. Nothing here touches a network: a request to any
 * other address fails the test, and one to the default facilitator's address
 * is counted and answered by the local one.
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, type Payment } from '@withanchor/core';
import { toolDefinitions } from '@withanchor/mcp';
import { networkNamed, nonceFor } from '@withanchor/x402';

/** x402.org's facilitator, the default on Base Sepolia (the network decides the default). */
const X402ORG = 'https://x402.org/facilitator';
import { startFacilitator, type FacilitatorServer } from '@withanchor/x402/testing';
import { CLI_USAGE, INIT_LEDGER, runCli, type CliIo } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const friend = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();
const TESTNET = networkNamed('base-sepolia');

let w: World;
let relay: FacilitatorServer;
/** Requests the command made to the default facilitator's address. They are answered by the local one. */
let defaultAsked = 0;
/** Requests the command made to any address a test did not set up. */
const elsewhere: string[] = [];

const payments = (): Payment[] => Ledger.read(join(w.project, INIT_LEDGER), TESTNET);
const settles = () => relay.requests.length;
/** Run `withanchor <args>` and say what it printed. */
async function anchorAs(io: CliIo, ...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n'), all: [...w.out, ...w.err].join('\n') };
}
const anchor = (...args: string[]) => anchorAs(w.io, ...args);
/** The transaction the chain made for a payment. */
const onChain = (payment: Payment) => w.chain.settlements.get(`${String(payment.providerContext!.payer).toLowerCase()}:${nonceFor(payment.id)}`)?.hash;

before(async () => {
  w = await makeWorld([{ path: '/report', price: '$0.01', payTo: friend, body: { report: 'the answer is 42' } }]);
  relay = await startFacilitator(w.facilitator);
  const through = w.io.reach!.fetch!;
  w.io.reach = {
    ...w.io.reach,
    fetch: (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(relay.url) || url.startsWith(w.shop.origin)) return through(url, init);
      if (url.startsWith(`${X402ORG}/`)) {
        defaultAsked += 1;
        return through(relay.url + url.slice(X402ORG.length), init);
      }
      elsewhere.push(url);
      return Promise.reject(new Error('a test reached for the network'));
    },
  };
  // The facilitator these settings name. The environment wins over the settings file.
  w.io.env.ANCHOR_FACILITATOR_URL = relay.url;

  // The commands name files as a person does, from the folder they are in.
  process.chdir(w.project);
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  // 0.02 a payment, 0.50 in total, a person above 0.015, and one address. The total has room for every
  // signature these tests ask for: the signer counts each one it gives, whatever became of the payment.
  const rule = await anchor(
    'policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '500000', '--approve-above', '15000',
    '--destination', friend, '--expires-in', '1h',
  );
  assert.equal(rule.code, 0, w.said.join('\n'));
});

after(async () => {
  process.chdir(home);
  relay.close();
  await w.close();
});

beforeEach(() => {
  w.facilitator.mode = 'ok';
  delete relay.answer;
});

test('send is in the usage, and what it is given is checked before anything is asked of anyone', async () => {
  assert.match(CLI_USAGE, /^ {2}send <address> <amount>/m);
  // One letter of the address in the other case, so that its checksum no longer fits. The letter is chosen so that
  // small letters and capitals are both left: an address all in small letters, or all in capitals, carries no
  // checksum and is a valid way to write it, and the command would go on to the signer. The address is random, and
  // with its one capital made small that happened by chance twice in CI.
  const mixed = (text: string) => /[a-f]/.test(text) && /[A-F]/.test(text);
  const slip = (address: string) => {
    for (let at = 2; at < address.length; at++) {
      const letter = address[at]!;
      if (!/[a-fA-F]/.test(letter)) continue;
      const other = address.slice(0, at) + (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) + address.slice(at + 1);
      if (mixed(other.slice(2))) return other;
    }
    return undefined;
  };
  // An address with fewer than three letters may have no such letter: then another address is slipped, which serves as well.
  let slipped = slip(friend);
  while (slipped === undefined) slipped = slip(privateKeyToAccount(generatePrivateKey()).address);
  for (const args of [
    ['send'],
    ['send', friend],
    ['send', '0.01'],
    ['send', friend, '0.01', 'more'],
    ['send', 'somebody.eth', '0.01'],
    ['send', friend.slice(0, -1), '0.01'],
    ['send', slipped, '0.01'],
    ['send', friend, '1e3'],
    ['send', friend, '-1'],
    ['send', friend, '0'],
    ['send', friend, '0.0000001'],
    ['send', friend, '0.01', '--nope', 'x'],
    ['send', friend, '0.01', '--label'],
    ['send', friend, '0.01', '--label', 'has a space'],
    ['send', friend, '0.01', '--intent', 'has a space'],
    ['send', friend, '0.01', '--wait', 'long'],
    ['send', friend, '0.01', '--wait', '601'],
  ]) {
    const ran = await anchor(...args);
    assert.equal(ran.code, 2, `${args.join(' ')}\n${ran.err}`);
    assert.match(ran.err, /^send: /, args.join(' '));
    assert.match(ran.err, /usage: withanchor send/);
    assert.equal(ran.out, '');
  }
  assert.match((await anchor('send', slipped, '0.01')).err, /checksum/);
  // What is missing is said by name, before the settings are even read.
  assert.match((await anchor('send', friend, '--env', 'no-such-file.env')).err, /^send: missing the amount/);
  assert.match((await anchor('send', '--env', 'no-such-file.env')).err, /^send: missing the address/);

  assert.equal(settles(), 0);
  assert.equal(w.chain.transfers, 0);
  assert.deepEqual(payments(), []);
});

test('with no settings it says to run init; beside a wallet key it does not start; a test cannot reach the real ledgers', async () => {
  const missing = await anchor('send', friend, '0.01', '--env', 'nope.env');
  assert.equal(missing.code, 2);
  assert.match(missing.err, /nope\.env is not there/);
  assert.match(missing.err, /"npx @withanchor\/cli init --env nope\.env" writes settings there/);

  // A made-up key, in a settings file of its own. The value is never printed.
  const key = generatePrivateKey();
  writeFileSync(join(w.project, 'with-key.env'), `${readFileSync(join(w.project, '.env'), 'utf8')}\nEVM_PRIVATE_KEY=${key}\n`);
  const withKey = await anchor('send', friend, '0.01', '--env', 'with-key.env');
  assert.equal(withKey.code, 2);
  assert.match(withKey.err, /EVM_PRIVATE_KEY/);
  assert.ok(!w.said.join('\n').includes(key) && !w.said.join('\n').includes(key.slice(2)));

  // Settings for a network where funds are real, as docs/mainnet.md has them. What `send` does there
  // is in send-real-funds.test.ts, with a folder of its own for the ledgers. Here no such folder is
  // named, and a test that names none is stopped before it can write a made-up payment into the
  // ledgers this copy of the repository keeps.
  const realSettings = readFileSync(join(w.project, '.env'), 'utf8').replace('ANCHOR_NETWORK=base-sepolia', 'ANCHOR_NETWORK=base-mainnet');
  assert.notEqual(realSettings, readFileSync(join(w.project, '.env'), 'utf8'));
  writeFileSync(join(w.project, 'real.env'), realSettings.split('\n').filter((line) => !line.startsWith('LEDGER_PATH=')).join('\n'));
  assert.equal(w.io.fundsHome, undefined);
  await assert.rejects(runCli(['send', friend, '0.01', '--intent', 'never', '--env', 'real.env'], w.io), /a test on a network with real funds must name its own folder for the ledgers/);
  assert.equal(w.signersStarted(), 0, 'and no signer is running that could have been asked');

  assert.equal(settles(), 0);
  assert.equal(w.chain.transfers, 0);
  assert.deepEqual(payments(), []);
});

test('a facilitator address that cannot be used stops the command, and is not printed', async () => {
  for (const bad of ['http://example.com', 'https://user:secret-token@example.com', 'facilitator.payai.network']) {
    const ran = await anchorAs({ ...w.io, env: { ...w.io.env, ANCHOR_FACILITATOR_URL: bad } }, 'send', friend, '0.01');
    assert.equal(ran.code, 2, ran.err);
    assert.match(ran.err, /^send: ANCHOR_FACILITATOR_URL cannot be used: /);
    assert.ok(!ran.all.includes('secret-token') && !ran.all.includes('example.com'), 'the value may hold a credential and is never printed');
  }
  assert.equal(settles(), 0);
  assert.deepEqual(payments(), []);
});

test('with no signer running, nothing is sent and it says so', async () => {
  assert.equal(w.signersStarted(), 0);
  const ran = await anchor('send', friend, '0.01');
  assert.equal(ran.code, 1, ran.err);
  assert.match(ran.err, /^send: nothing was sent/);
  assert.match(ran.err, /signer/);
  assert.equal(ran.out, '');
  assert.equal(settles(), 0);
  assert.deepEqual(payments(), [], 'nothing was recorded');
});

test('while another writer has the ledger, send sends nothing and says who has it', async () => {
  // A payment server, or another script, on the same settings.
  const other = new Ledger(join(w.project, INIT_LEDGER), TESTNET);
  try {
    const ran = await anchor('send', friend, '0.01');
    assert.equal(ran.code, 2, ran.err);
    assert.match(ran.err, /^send: ledger .* has another writer/);
    assert.match(ran.err, new RegExp(`process ${process.pid}\\b`));
    assert.doesNotMatch(ran.err, /\n\s+at /, 'a stack trace was printed');
    assert.equal(ran.out, '');
    assert.equal(settles(), 0);
  } finally {
    other.close();
  }
  assert.deepEqual(payments(), [], 'nothing was recorded');
});

test('the rule decides: an address it does not list, an amount over its limit, and a rule that has expired send nothing', async () => {
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));

  const unlisted = await anchor('send', stranger, '0.01');
  assert.equal(unlisted.code, 1, unlisted.err);
  assert.match(unlisted.err, /^send: nothing was sent: the rule refused it/);
  assert.match(unlisted.err, /destination/);
  assert.equal(unlisted.out, '');
  // A transfer has no URL for `allow` to read an address from: status names `rule`, where one is typed.
  assert.match((await anchor('status')).out, new RegExp(`The rule does not name ${stranger}.*:\\n +npx @withanchor/cli rule$`, 'm'));

  const over = await anchor('send', friend, '0.03');
  assert.equal(over.code, 1, over.err);
  assert.match(over.err, /^send: nothing was sent: the rule refused it/);
  assert.match(over.err, /per-payment limit/);

  // Both are in the ledger as refused, with what was asked, and neither counts against the rule's total.
  assert.deepEqual(payments().map((payment) => [payment.state, payment.request.destination, payment.request.amount, payment.request.resource]), [
    ['rejected', stranger, '10000', 'transfer'],
    ['rejected', friend, '30000', 'transfer'],
  ]);

  // Two hours on, the rule has run out. The command does not start on it.
  const later: CliIo = { ...w.io, now: () => new Date(Date.now() + 2 * 3_600_000) };
  const expired = await anchorAs(later, 'send', friend, '0.01');
  assert.equal(expired.code, 2, expired.err);
  assert.match(expired.err, /^send: .*expired/);
  assert.match(expired.err, /policy create/);

  assert.equal(settles(), 0, 'the facilitator was asked nothing');
  assert.equal(w.chain.transfers, 0);
  assert.equal(payments().length, 2);
});

test('a transfer to a listed address is sent once, through the facilitator the settings name, and confirmed on the chain', async () => {
  const ran = await anchor('send', friend, '0.01');
  assert.equal(ran.code, 0, ran.all);
  assert.equal(ran.err, '');
  assert.match(ran.out, new RegExp(`^send: sent 0\\.01 USDC to ${friend} on base-sepolia$`, 'm'));

  const payment = payments().at(-1)!;
  assert.deepEqual([payment.state, payment.provider, payment.request.resource, payment.request.destination, payment.request.amount], ['completed', 'x402-transfer', 'transfer', friend, '10000']);
  assert.equal(payment.submissions, 1);
  assert.equal(payment.verifiedRef, onChain(payment), "the transaction recorded as verified is the chain's");
  assert.ok(ran.out.includes(`payment ${payment.id} (completed), transaction ${payment.verifiedRef}`), ran.out);
  assert.match(ran.out, /Confirmed on the chain/);
  // A transfer buys nothing: nothing is said of content or of a seller.
  assert.doesNotMatch(ran.all, /content|seller|did not arrive|deliver/i);

  assert.equal(w.chain.transfers, 1);
  assert.deepEqual(relay.requests.map((request) => [request.method, request.path]), [['POST', '/settle']]);
  assert.equal(relay.requests[0]!.body.paymentRequirements.payTo, friend);
  assert.equal(relay.requests[0]!.body.paymentRequirements.amount, '10000');
  assert.equal(defaultAsked, 0, 'the settings name a facilitator, and no other was asked');
});

test('the address may be typed in small letters: it is the address the rule lists', async () => {
  const before = settles();
  const ran = await anchor('send', friend.toLowerCase(), '0.01', '--intent', 'small-letters');
  assert.equal(ran.code, 0, ran.all);
  assert.equal(settles(), before + 1);
  assert.equal(payments().at(-1)!.request.destination, friend, 'recorded as the rule writes it');
});

test('with no facilitator set it is the network\'s, x402.org on Base Sepolia, and a facilitator that fails is not replaced by another', async () => {
  const unset: CliIo = { ...w.io, env: { ...w.io.env, ANCHOR_FACILITATOR_URL: undefined } };
  const ran = await anchorAs(unset, 'send', friend, '0.01', '--intent', 'by-default');
  assert.equal(ran.code, 0, ran.all);
  assert.equal(defaultAsked, 1, `the one request went to ${X402ORG}`);

  // The facilitator the settings name refuses, as PayAI did on 2026-12-12. Nobody else is asked.
  const [asked, transfers] = [settles(), w.chain.transfers];
  w.facilitator.mode = 'refuse';
  w.facilitator.refuseReason = 'batch_send_failed:stale_pending_nonce';
  const refused = await anchor('send', friend, '0.01', '--intent', 'refused-by-facilitator', '--wait', '0');
  assert.equal(refused.code, 3, refused.all);
  assert.match(refused.err, /batch_send_failed:stale_pending_nonce/);
  assert.equal(settles(), asked + 1, 'one request, to the one facilitator');
  assert.equal(defaultAsked, 1, 'the default was not fallen back on');
  assert.equal(w.chain.transfers, transfers);
  assert.equal(payments().at(-1)!.state, 'unknown', 'a refusal that is only reported is not taken for a failure');
  assert.deepEqual(elsewhere, []);
});

test('an outcome that is not known is exit code 3; asking again sends nothing; and once the chain shows it failed, it is sent again as a new payment', async () => {
  const [asked, transfers] = [settles(), w.chain.transfers];
  relay.answer = { status: 500, body: '{"error":"internal"}' };
  const first = await anchor('send', friend, '0.01', '--intent', 'rent-march', '--wait', '0');
  assert.equal(first.code, 3, first.all);
  assert.equal(first.out, '');
  assert.match(first.err, /^send: the outcome is not known/);
  assert.match(first.err, /may have moved/);
  assert.match(first.err, /Do not send this again any other way/);
  const open = payments().at(-1)!;
  assert.equal(open.state, 'unknown');
  assert.ok(first.err.includes(`payment ${open.id} (unknown)`));

  delete relay.answer;
  const again = await anchor('send', friend, '0.01', '--intent', 'rent-march', '--wait', '0');
  assert.equal(again.code, 3, again.all);
  assert.match(again.err, /still open/);
  assert.equal(settles(), asked + 1, 'asking again sent nothing');
  assert.equal(payments().at(-1)!.id, open.id);

  // The authorisation runs out unused. The chain says so, and only then is it failed and made again.
  // Waiting is the fake chain's clock moved on. The new authorisation is signed by this machine's
  // clock, so the chain's is put back as the facilitator takes the request, before it settles.
  w.chain.now += 600;
  relay.at = (point) => {
    if (point !== 'received') return;
    delete relay.at;
    w.chain.now -= 600;
  };
  const retried = await anchor('send', friend, '0.01', '--intent', 'rent-march');
  assert.equal(retried.code, 0, retried.all);
  assert.match(retried.out, /attempt 2/);
  const [failed, made] = payments().slice(-2);
  assert.deepEqual([failed!.id, failed!.state, made!.state], [open.id, 'failed', 'completed']);
  assert.equal(settles(), asked + 2);
  assert.equal(w.chain.transfers, transfers + 1);

  // And asked for once more by the same name: it is done, and nothing is sent.
  const done = await anchor('send', friend, '0.01', '--intent', 'rent-march');
  assert.equal(done.code, 0, done.all);
  assert.match(done.out, /already sent/);
  assert.match(done.out, /Nothing was sent now/);
  assert.equal(settles(), asked + 2);
  assert.equal(w.chain.transfers, transfers + 1);
});

test('run again to find out, with no --intent: a transfer that turns out to have gone through is reported, and is not sent a second time', async () => {
  const [asked, transfers] = [settles(), w.chain.transfers];
  // The facilitator answers with an error and settles the transfer afterwards.
  relay.answer = { status: 502, body: 'bad gateway' };
  const first = await anchor('send', friend, '0.012', '--wait', '0');
  assert.equal(first.code, 3, first.all);
  delete relay.answer;
  const open = payments().at(-1)!;
  assert.equal(open.state, 'unknown');
  // Its warning for a transfer with no name: finding out is safe, once.
  assert.match(first.err, /Running this command again as it stands sends nothing while this payment is open/);
  w.chain.execute(relay.requests.at(-1)!.body.paymentPayload.payload.authorization);
  assert.equal(w.chain.transfers, transfers + 1);

  const again = await anchor('send', friend, '0.012');
  assert.equal(again.code, 0, again.all);
  assert.match(again.out, /already sent/);
  assert.match(again.out, /Nothing was sent now/);
  assert.ok(again.out.includes(`payment ${open.id} (completed)`));
  assert.equal(settles(), asked + 1, 'nothing was sent the second time');
  assert.equal(w.chain.transfers, transfers + 1);
  assert.equal(payments().at(-1)!.id, open.id);

  // Run a third time, with nothing open, it is a new transfer: that is what the command is for.
  const third = await anchor('send', friend, '0.012');
  assert.equal(third.code, 0, third.all);
  assert.match(third.out, /^send: sent 0\.012 USDC/m);
  assert.equal(w.chain.transfers, transfers + 2);
});

test('--label says what a transfer is for, and --intent names it: one name is one transfer', async () => {
  const [asked, transfers] = [settles(), w.chain.transfers];
  const refund = await anchor('send', friend, '0.01', '--label', 'refund-17', '--intent', 'refund-17');
  assert.equal(refund.code, 0, refund.all);
  assert.equal(payments().at(-1)!.request.resource, 'transfer:refund-17');
  assert.ok(refund.out.includes('refund-17'));

  // The same name for another transfer is a mistake, and is told so before anything is asked.
  for (const other of [
    ['send', friend, '0.011', '--label', 'refund-17', '--intent', 'refund-17'],
    ['send', friend, '0.01', '--label', 'refund-18', '--intent', 'refund-17'],
    ['send', friend, '0.01', '--intent', 'refund-17'],
  ]) {
    const ran = await anchor(...other);
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err, /^send: the intent refund-17 is already the name of another/);
  }
  assert.equal(settles(), asked + 1);
  assert.equal(w.chain.transfers, transfers + 1);
});

test('--json prints one line for a program, whatever happened', async () => {
  const sent = await anchor('send', friend, '0.01', '--intent', 'for-a-program', '--json');
  assert.equal(sent.code, 0, sent.all);
  const payment = payments().at(-1)!;
  assert.deepEqual(JSON.parse(sent.out), {
    state: 'completed',
    sent_now: true,
    reference: payment.id,
    intent_id: 'for-a-program',
    attempt: 1,
    amount: '0.01',
    asset: 'USDC',
    amount_units: '10000',
    to: friend,
    network: 'base-sepolia',
    what_for: 'transfer',
    transaction: payment.verifiedRef,
    transaction_verified: true,
    ask_again: 'done',
  });
  assert.equal(sent.out.split('\n').length, 1);
  // What a person reads is still said, on the other stream.
  assert.match(sent.err, /^send: sent 0\.01 USDC/m);

  const again = JSON.parse((await anchor('send', friend, '0.01', '--intent', 'for-a-program', '--json')).out);
  assert.deepEqual([again.state, again.sent_now, again.reference, again.ask_again], ['completed', false, payment.id, 'done']);

  const refused = await anchor('send', stranger, '0.01', '--json');
  assert.equal(refused.code, 1);
  const said = JSON.parse(refused.out);
  assert.deepEqual([said.state, said.sent_now, said.to, said.ask_again], ['rejected', false, stranger, 'safe']);
  assert.match(said.reason, /destination/);
  assert.equal(said.transaction, undefined);
});

test('above the amount the rule sets, a person is asked: refused, approved at a terminal, then sent once', async () => {
  const [asked, transfers] = [settles(), w.chain.transfers];
  const held = await anchor('send', friend, '0.02', '--label', 'deposit', '--env', '.env');
  assert.equal(held.code, 1, held.all);
  assert.match(held.err, /^send: nothing was sent: the rule refused it/);
  assert.match(held.err, /0\.02 USDC is above 0\.015 USDC, the most this rule pays without a person's approval/);
  const told = /a person can approve this one transfer at a terminal: npx @withanchor\/cli approve ([0-9a-f-]{36}) --env \.env$/m.exec(held.err);
  assert.ok(told, held.err);
  assert.equal(settles(), asked);

  const approved = await anchor('approve', told[1]!, '--env', '.env');
  assert.equal(approved.code, 0, approved.all);
  assert.match(approved.out, /for\s+transfer:deposit/);
  assert.match(approved.out, /pay\s+0\.02 USDC \(20000 units\)/);
  // It is a transfer: nothing is said of a seller's price.
  assert.doesNotMatch(approved.out, /seller/);
  assert.match(approved.out, /This is a transfer: nothing is bought/);

  const sent = await anchor('send', friend, '0.02', '--label', 'deposit', '--env', '.env');
  assert.equal(sent.code, 0, sent.all);
  assert.equal(settles(), asked + 1);
  assert.equal(w.chain.transfers, transfers + 1);
  assert.notEqual(payments().at(-1)!.approvalId, undefined, 'the payment names the approval it used');

  // The approval is used up: the same transfer again waits for a person again.
  const once = await anchor('send', friend, '0.02', '--label', 'deposit', '--env', '.env');
  assert.equal(once.code, 1, once.all);
  assert.equal(settles(), asked + 1);
});

test('a purchase and a transfer share one ledger: each command recovers what the other left', async () => {
  // A transfer left open, then a purchase: `fetch` starts by asking the chain about the transfer.
  relay.answer = { status: 500, body: '{}' };
  const open = await anchor('send', friend, '0.001', '--intent', 'left-open', '--wait', '0');
  assert.equal(open.code, 3, open.all);
  delete relay.answer;
  const left = payments().at(-1)!;
  w.chain.execute(relay.requests.at(-1)!.body.paymentPayload.payload.authorization);

  const bought = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(bought.code, 0, bought.all);
  const after = payments();
  assert.equal(after.find((payment) => payment.id === left.id)!.state, 'completed', 'the purchase command recovered the transfer');
  assert.deepEqual([after.at(-1)!.provider, after.at(-1)!.state], ['x402', 'completed']);

  // And the transfer command, asked by the same name, says it is done and sends nothing.
  const asked = settles();
  const done = await anchor('send', friend, '0.001', '--intent', 'left-open');
  assert.equal(done.code, 0, done.all);
  assert.match(done.out, /already sent/);
  assert.equal(settles(), asked);
  // Every transfer on the chain is one completed payment in the ledger, and the other way about.
  assert.equal(payments().filter((payment) => payment.state === 'completed').length, w.chain.transfers);
});

test('the payment server offers an agent no tool that sends a transfer', () => {
  const names = toolDefinitions({ unit: { label: 'USDC', decimals: 6 } } as Parameters<typeof toolDefinitions>[0]).map((tool) => tool.name);
  assert.ok(names.length > 0);
  for (const name of names) assert.doesNotMatch(name, /send|transfer/i);
});

test('nothing the commands printed is a passphrase, and nothing reached for the network', () => {
  const everything = w.said.join('\n');
  assert.ok(!everything.includes(RULE_PASSPHRASE) && !everything.includes(WALLET_PASSPHRASE));
  assert.deepEqual(elsewhere, []);
});
