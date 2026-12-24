/**
 * `withanchor fetch <url> --max <amount>`: the command around `@withanchor/fetch`.
 *
 * The project is made by `withanchor init` and `withanchor policy create`, the signer
 * is started as `withanchor signer` starts it, and the person is stood in for.
 * The seller is the official seller middleware on localhost; the facilitator
 * and the chain are fakes. Nothing here touches a network.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { CLI_USAGE, INIT_LEDGER, runCli } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();

let w: World;
let plain: Server;
let plainOrigin: string;
let sellerRequests = 0;

const payments = () => Ledger.read(join(w.project, INIT_LEDGER), networkNamed('base-sepolia'));
const kept = () => (existsSync(join(w.project, '.anchor', 'responses')) ? readdirSync(join(w.project, '.anchor', 'responses')) : []);
/** Run `withanchor <args>` and say what it printed. */
async function anchor(...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, w.io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}

before(async () => {
  w = await makeWorld([
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/pricey', price: '$0.05', payTo: seller, body: { report: 'gold-plated' } },
    { path: '/pays-a-stranger', price: '$0.01', payTo: stranger, body: {} },
    { path: '/picture', price: '$0.01', payTo: seller, body: null, respond: (res) => res.type('image/png').send(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])) },
    // Priced and served for a POST only, and answers with what it was sent.
    { path: '/ask', method: 'POST', price: '$0.01', payTo: seller, body: {}, respond: (res, received) => res.json({ asked: received!.body.toString('utf8'), type: received!.contentType }) },
  ]);
  w.shop.server.on('request', () => (sellerRequests += 1));
  plain = createServer((req, res) => {
    if (req.url === '/free') res.writeHead(200, { 'content-type': 'text/plain' }).end('free words');
    else res.writeHead(404, { 'content-type': 'text/plain' }).end('nothing here');
  }).listen(0);
  await new Promise((resolve) => plain.once('listening', resolve));
  plainOrigin = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;

  // The commands name files as a person does, from the folder they are in.
  process.chdir(w.project);
  // An old setup: the settings in the project, in the file named. Every test here runs on one.
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  const rule = await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '100000', '--destination', seller, '--expires-in', '1h');
  assert.equal(rule.code, 0, w.said.join('\n'));
});

after(async () => {
  process.chdir(home);
  await w.close();
  plain.closeAllConnections();
  plain.close();
});

beforeEach(() => {
  w.facilitator.mode = 'ok';
  sellerRequests = 0;
});

test('fetch is in the usage, and what it is given is checked before anything is asked of anyone', async () => {
  assert.match(CLI_USAGE, /^ {2}fetch <url> --max <amount>/m);
  const url = `${w.shop.origin}/report`;
  for (const args of [
    ['fetch'],
    ['fetch', url],
    ['fetch', '--max', '0.01'],
    ['fetch', url, '--max'],
    ['fetch', url, '--max', '0.01', '--nope', 'x'],
    ['fetch', url, 'another', '--max', '0.01'],
    ['fetch', url, '--max', '1e3'],
    ['fetch', url, '--max', '-1'],
    ['fetch', url, '--max', '0'],
    ['fetch', url, '--max', '0.0000001'],
    ['fetch', 'ftp://example.com/x', '--max', '0.01'],
    ['fetch', url, '--max', '0.01', '--intent', 'has a space'],
    ['fetch', url, '--max', '0.01', '--method', 'PUT'],
    ['fetch', url, '--max', '0.01', '--method', 'GET', '--data', 'x'],
    ['fetch', url, '--max', '0.01', '--data', 'x', '--data-file', 'body.json'],
    ['fetch', url, '--max', '0.01', '--data-file', 'no-such-body.json'],
    ['fetch', url, '--max', '0.01', '--content-type', 'application/json'],
    ['fetch', url, '--max', '0.01', '--data', 'x'.repeat(65_537)],
  ]) {
    const ran = await anchor(...args);
    assert.equal(ran.code, 2, `${args.join(' ')}\n${ran.err}`);
    assert.match(ran.err, /^fetch: /, args.join(' '));
    assert.match(ran.err, /usage: withanchor fetch/);
    assert.equal(ran.out, '');
  }
  assert.equal(sellerRequests, 0);
  assert.equal(w.chain.transfers, 0);
  assert.deepEqual(payments(), []);

  // What is missing is said by name, before the settings are even read.
  assert.match((await anchor('fetch', url, '--env', 'no-such-file.env')).err, /^fetch: missing --max/);
  assert.match((await anchor('fetch', '--max', '0.01', '--env', 'no-such-file.env')).err, /^fetch: missing the URL/);
});

test('with no settings file it says to run init, and with a wallet key in the settings it does not start', async () => {
  const missing = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--env', 'nope.env');
  assert.equal(missing.code, 2);
  assert.match(missing.err, /nope\.env is not there/);
  assert.match(missing.err, /Run "npx @withanchor\/cli init"/);

  // A made-up key, in a settings file of its own. The value is never printed.
  const key = generatePrivateKey();
  writeFileSync(join(w.project, 'with-key.env'), `${readFileSync(join(w.project, '.env'), 'utf8')}\nEVM_PRIVATE_KEY=${key}\n`);
  const withKey = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--env', 'with-key.env');
  assert.equal(withKey.code, 2);
  assert.match(withKey.err, /EVM_PRIVATE_KEY/);
  assert.ok(!w.said.join('\n').includes(key) && !w.said.join('\n').includes(key.slice(2)));

  // Where funds are real it does not pay at all.
  writeFileSync(join(w.project, 'real.env'), readFileSync(join(w.project, '.env'), 'utf8').replace('ANCHOR_NETWORK=base-sepolia', 'ANCHOR_NETWORK=base'));
  const real = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--env', 'real.env');
  assert.equal(real.code, 2, real.err);
  assert.match(real.err, /^fetch: /);

  assert.equal(sellerRequests, 0);
  assert.equal(w.chain.transfers, 0);
});

test('with no signer running, nothing is paid and it says so', async () => {
  assert.equal(w.signersStarted(), 0);
  const ran = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(ran.code, 1, ran.err);
  assert.match(ran.err, /not paid/);
  assert.match(ran.err, /signer/);
  assert.equal(ran.out, '');
  assert.equal(w.chain.transfers, 0);
  assert.deepEqual(payments(), [], 'nothing was recorded');

  // A URL that asks for nothing needs no signer.
  const free = await anchor('fetch', `${plainOrigin}/free`, '--max', '0.01');
  assert.equal(free.code, 0, free.err);
  assert.equal(free.out, 'free words');
  assert.match(free.err, /asked for no payment/);
});

test('while another writer has the ledger, fetch pays nothing and says who has it', async () => {
  // A payment server, or another script, on the same settings.
  const other = new Ledger(join(w.project, INIT_LEDGER), networkNamed('base-sepolia'));
  try {
    const ran = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
    assert.equal(ran.code, 2, ran.err);
    assert.match(ran.err, /^fetch: ledger .* has another writer/);
    assert.match(ran.err, new RegExp(`process ${process.pid}\\b`));
    assert.doesNotMatch(ran.err, /\n\s+at /, 'a stack trace was printed');
    assert.equal(ran.out, '');
    assert.equal(w.chain.transfers, 0);
    assert.equal(sellerRequests, 0, 'the seller was asked before the ledger was had');
  } finally {
    other.close();
  }
  assert.deepEqual(payments(), [], 'nothing was recorded');
});

test('a priced URL is paid once and its content is printed', async () => {
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  const ran = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01');
  assert.equal(ran.code, 0, ran.err);
  // The content on standard output and nothing else there, so that it can be piped.
  assert.deepEqual(JSON.parse(ran.out), { report: 'the answer is 42' });
  // What was paid, on standard error.
  assert.match(ran.err, /paid 0\.01 USDC to 0x[0-9a-fA-F]{40}/);
  assert.ok(ran.err.includes(seller));
  assert.equal(w.chain.transfers, 1);
  assert.equal(w.facilitator.settleCalls, 1);

  const [payment, ...others] = payments();
  assert.deepEqual(others, []);
  assert.ok(ran.err.includes(payment!.id), 'it names the payment');
  assert.equal(payment!.request.amount, '10000');
  assert.equal(payment!.request.destination, seller);
  assert.equal(payment!.submissions, 1);
  // Before it ended, the command asked the chain, and the chain confirmed.
  assert.equal(payment!.state, 'completed');
  // And what it says is the state after that, not the one the payment had when the seller answered.
  assert.ok(ran.err.includes(`payment ${payment!.id} (completed)`), ran.err);
  assert.doesNotMatch(ran.err, /\(submitted\)/);
  assert.match(ran.err, /confirmed on the chain/);
  assert.doesNotMatch(ran.err, /the money may have moved/, 'a confirmed payment is not one whose outcome is open');
  // The whole response is kept beside the ledger, and the command says where.
  const [file] = kept();
  assert.ok(file && ran.err.includes(join(w.project, '.anchor', 'responses', file)));
});

test('a POST is paid for with its body: --data or --data-file, and the same --intent with another body is refused', async () => {
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  const url = `${w.shop.origin}/ask`;
  const before = payments().length;
  const transfers = w.chain.transfers;

  const ran = await anchor('fetch', url, '--max', '0.01', '--data', '{"query":"the weather"}', '--intent', 'question-1');
  assert.equal(ran.code, 0, ran.err);
  assert.deepEqual(JSON.parse(ran.out), { asked: '{"query":"the weather"}', type: 'application/json' });
  assert.match(ran.err, /paid 0\.01 USDC to 0x[0-9a-fA-F]{40}/);
  assert.ok(!ran.err.includes('the weather'), 'the body is not printed back');
  const payment = payments().at(-1)!;
  assert.equal(payment.request.method, 'POST');
  assert.equal(payments().length, before + 1);

  // The same purchase again: nothing is paid, and what it bought is printed.
  const again = await anchor('fetch', url, '--max', '0.01', '--method', 'POST', '--data', '{"query":"the weather"}', '--intent', 'question-1');
  assert.equal(again.code, 0, again.err);
  assert.match(again.err, /already paid for this purchase/);
  // Another body under the same name is another request: refused, unpaid.
  const other = await anchor('fetch', url, '--max', '0.01', '--data', '{"query":"something else"}', '--intent', 'question-1');
  assert.equal(other.code, 1, other.err);
  assert.match(other.err, /another request to this URL/);
  assert.equal(w.chain.transfers, transfers + 1);

  // From a file, with another content type: sent as the file's bytes.
  writeFileSync(join(w.project, 'body.txt'), 'plain words');
  const fromFile = await anchor('fetch', url, '--max', '0.01', '--data-file', 'body.txt', '--content-type', 'text/plain');
  assert.equal(fromFile.code, 0, fromFile.err);
  assert.deepEqual(JSON.parse(fromFile.out), { asked: 'plain words', type: 'text/plain' });
  assert.equal(w.chain.transfers, transfers + 2);
});

test('a price above --max, or a recipient the rule does not name, is not paid', async () => {
  const before = w.chain.transfers;
  const dear = await anchor('fetch', `${w.shop.origin}/pricey`, '--max', '0.01');
  assert.equal(dear.code, 1);
  assert.match(dear.err, /not paid/);
  assert.match(dear.err, /above your maximum/);
  assert.equal(dear.out, '');

  const elsewhere = await anchor('fetch', `${w.shop.origin}/pays-a-stranger`, '--max', '0.01');
  assert.equal(elsewhere.code, 1);
  assert.match(elsewhere.err, /not paid/);

  // More than the rule allows for one payment, however high --max is.
  const overRule = await anchor('fetch', `${w.shop.origin}/pricey`, '--max', '5');
  assert.equal(overRule.code, 1);
  assert.match(overRule.err, /not paid/);
  assert.equal(w.chain.transfers, before);
});

test('a URL that asks for nothing is fetched and nothing is paid; an error status is exit code 1', async () => {
  const count = payments().length;
  const free = await anchor('fetch', `${plainOrigin}/free`, '--max', '0.01');
  assert.equal(free.code, 0);
  assert.equal(free.out, 'free words');
  const missing = await anchor('fetch', `${plainOrigin}/nope`, '--max', '0.01');
  assert.equal(missing.code, 1);
  assert.equal(missing.out, 'nothing here');
  assert.match(missing.err, /answered 404/);
  assert.equal(payments().length, count, 'nothing was recorded');
});

test('the same --intent does not pay again, and a paid response that is gone is exit code 3', async () => {
  const before = w.chain.transfers;
  const url = `${w.shop.origin}/report`;
  const first = await anchor('fetch', url, '--max', '0.01', '--intent', 'order-7');
  assert.equal(first.code, 0, first.err);
  assert.equal(w.chain.transfers, before + 1);
  const asked = sellerRequests;

  const again = await anchor('fetch', url, '--max', '0.01', '--intent', 'order-7');
  assert.equal(again.code, 0, again.err);
  assert.equal(again.out, first.out);
  assert.match(again.err, /already paid/);
  assert.match(again.err, /[Nn]othing was paid now/);
  assert.equal(w.chain.transfers, before + 1);
  assert.equal(sellerRequests, asked, 'the seller was not asked');

  // The kept file is gone: the money moved and the content is not here.
  const payment = payments().find((p) => p.request.intentId === 'order-7')!;
  const file = kept().find((name) => name.startsWith(payment.id))!;
  rmSync(join(w.project, '.anchor', 'responses', file));
  const gone = await anchor('fetch', url, '--max', '0.01', '--intent', 'order-7');
  assert.equal(gone.code, 3, gone.err);
  assert.match(gone.err, /would pay twice/);
  assert.equal(gone.out, '');
  assert.equal(w.chain.transfers, before + 1);
});

test('content that is not text is kept, not printed', async () => {
  const ran = await anchor('fetch', `${w.shop.origin}/picture`, '--max', '0.01');
  assert.equal(ran.code, 0, ran.err);
  assert.equal(ran.out, '');
  assert.match(ran.err, /image\/png/);
  assert.match(ran.err, /not printed/);
  assert.match(ran.err, /kept in/);
});

test('an outcome that is not known is exit code 3, and is not paid again', async () => {
  const before = w.chain.transfers;
  w.facilitator.mode = 'hang_after_execute';
  const ran = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--intent', 'no-answer');
  // The seller never answered. The money moved; the command cannot know that yet, or has just found out from the chain.
  assert.equal(ran.code, 3, ran.err);
  assert.match(ran.err, /[Dd]o not pay again|would pay twice/);
  assert.equal(w.chain.transfers, before + 1);
  w.facilitator.mode = 'ok';
  const again = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--intent', 'no-answer');
  assert.equal(again.code, 3, again.err);
  assert.equal(w.chain.transfers, before + 1, 'not paid a second time');
});

test('the command does not end before the chain has been asked about what it paid', async () => {
  // A chain that answers only when let: every read waits at a gate.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let asked = 0;
  const slow = new Proxy(w.chain, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        asked += 1;
        await gate;
        return (value as (...given: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const reach = w.io.reach;
  w.io.reach = { ...reach, chain: slow };
  try {
    let ended = false;
    const running = anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01', '--intent', 'slow-chain').then((ran) => {
      ended = true;
      return ran;
    });
    // Long enough for the payment itself, which does not wait for the chain.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(ended, false, 'the command is still waiting for the chain');
    assert.ok(asked > 0);
    assert.equal(payments().find((p) => p.request.intentId === 'slow-chain')!.state, 'submitted');
    open();
    const ran = await running;
    assert.equal(ran.code, 0, ran.err);
    assert.equal(payments().find((p) => p.request.intentId === 'slow-chain')!.state, 'completed');
  } finally {
    open();
    w.io.reach = reach;
  }
});

test('nothing the commands printed is a passphrase', () => {
  const all = w.said.join('\n');
  assert.ok(!all.includes(RULE_PASSPHRASE));
  assert.ok(!all.includes(WALLET_PASSPHRASE));
});
