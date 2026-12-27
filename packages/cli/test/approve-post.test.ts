/**
 * `withanchor approve` for a POST: the person is shown the body.
 *
 * The ledger holds the hash of a body and never the body, so the person
 * names a file. Only a file that is the body that was refused, to the byte,
 * is shown and approved, and the approval pays that body and no other.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, type Payment, type SignedApproval } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { bodyShown, INIT_LEDGER, runCli, type CliIo } from '../src/index.ts';
import { makeWorld, type World } from './world.ts';

const seller = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();
const BODY = '{"query":"a question only the person sees"}';
const SECRET = 'a question only the person sees';

let w: World;
const payments = (): Payment[] => Ledger.read(join(w.project, INIT_LEDGER), networkNamed('base-sepolia'));
const folder = () => join(w.project, '.anchor', 'approvals');
const approvals = () => (existsSync(folder()) ? readdirSync(folder()) : []);
const put = (name: string, body: string | Uint8Array) => writeFileSync(join(w.project, name), body);

async function anchorAs(io: CliIo, ...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}
const anchor = (...args: string[]) => anchorAs(w.io, ...args);
const ask = (...more: string[]) => anchor('fetch', `${w.shop.origin}/ask`, '--max', '0.05', ...more);
/** Whoever is asked for a passphrase here has been asked too soon. */
const never = (): CliIo => ({ ...w.io, secret: () => assert.fail('a passphrase was asked for') });
const idIn = (text: string) => /approve ([0-9a-f-]{36})/.exec(text)?.[1] ?? assert.fail(`no command to run:\n${text}`);

before(async () => {
  w = await makeWorld([
    { path: '/ask', method: 'POST', price: '$0.03', payTo: seller, body: {}, respond: (res, received) => res.json({ asked: received!.body.toString('utf8') }) },
    { path: '/dear', price: '$0.03', payTo: seller, body: {} },
  ]);
  process.chdir(w.project);
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  const made = await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '50000', '--max-total', '500000', '--approve-above', '10000', '--destination', seller, '--expires-in', '1h');
  assert.equal(made.code, 0, w.said.join('\n'));
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  put('body.json', BODY);
});
after(() => {
  process.chdir(home);
  void w.close();
});

let refusedId = '';

test('a POST above the amount: refused, and the command names the file with its body', async () => {
  const fromFile = await ask('--data-file', 'body.json');
  assert.equal(fromFile.code, 1, fromFile.err);
  assert.match(fromFile.err, /a person can approve this one payment at a terminal: npx @withanchor\/cli approve [0-9a-f-]{36} --data-file body\.json$/m, 'the file just used is in the command, so it runs as it stands');
  refusedId = idIn(fromFile.err);

  const named = await ask('--data-file', 'body.json', '--env', '.env');
  assert.match(named.err, /approve [0-9a-f-]{36} --data-file body\.json --env \.env$/m);

  // A body given on the command line is in no file yet. The person is told what to put in one.
  const typed = await ask('--data', BODY);
  assert.match(typed.err, /approve [0-9a-f-]{36} --data-file FILE$/m);
  assert.match(typed.err, /FILE is a file that holds exactly the body that was sent, with no line end added/);
  // A path that a shell would read is not put in a command.
  put('my body.json', BODY);
  const spaced = await ask('--data-file', 'my body.json');
  assert.match(spaced.err, /--data-file FILE$/m);
  for (const ran of [fromFile, named, typed, spaced]) assert.ok(!ran.err.includes(SECRET), 'the body is not printed by fetch');
  assert.equal(w.chain.transfers, 0);
});

test('status lists it as waiting, says it is a POST, and gives the command', async () => {
  const { out } = await anchor('status');
  assert.match(out, /WAITING FOR YOU: 0\.03 USDC to 0x[0-9a-fA-F]{40} for POST http/);
  assert.match(out, /approve it at a terminal with: npx @withanchor\/cli approve [0-9a-f-]{36} --data-file FILE/);
  assert.match(out, /FILE is a file that holds exactly the body that was sent/);
});

test('without the body, or with another one, nothing is shown of it, asked or signed', async () => {
  const none = await anchorAs(never(), 'approve', refusedId);
  assert.equal(none.code, 1);
  assert.match(none.err, /was for a POST with a body.*--data-file/s);

  put('newline.json', `${BODY}\n`);
  put('other.json', BODY.replace('sees', 'seen'));
  for (const file of ['newline.json', 'other.json']) {
    const wrong = await anchorAs(never(), 'approve', refusedId, '--data-file', file);
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /is not the body payment .* was refused for/);
    assert.ok(!(wrong.out + wrong.err).includes('a question only'), 'a file that is not the body is not shown');
    assert.equal(wrong.out, '');
  }
  const missing = await anchorAs(never(), 'approve', refusedId, '--data-file', 'no-such-file.json');
  assert.equal(missing.code, 1);
  assert.match(missing.err, /no-such-file\.json could not be read \(ENOENT\)/);

  // With nobody at a terminal the file is not even looked for.
  const nobody = await anchorAs({ ...never(), terminal: false }, 'approve', refusedId, '--data-file', 'no-such-file.json');
  assert.equal(nobody.code, 2);
  assert.match(nobody.err, /needs a person at a terminal/);
  assert.deepEqual(approvals(), []);
});

test('the person sees the body before the passphrase, and the approval holds its hash and not the body', async () => {
  let before = '';
  const person: CliIo = { ...w.io, secret: async (question) => ((before = w.err.join('\n')), w.io.secret(question)) };
  const ran = await anchorAs(person, 'approve', refusedId, '--data-file', 'body.json');
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, /for\s+POST http\S+\/ask/);
  assert.match(ran.out, new RegExp(`body\\s+${BODY.length} bytes, from body\\.json\\. It is the body that was refused`));
  assert.ok(before.includes(`| ${BODY}`), 'shown before the passphrase was asked for');
  assert.ok(!ran.out.includes(SECRET), 'on the terminal only, and never on an output that may be a file');

  const [file, ...more] = approvals();
  assert.equal(more.length, 0);
  const text = readFileSync(join(folder(), file!), 'utf8');
  const { approval } = JSON.parse(text) as SignedApproval;
  assert.equal(approval.method, 'POST');
  assert.equal(approval.bodySha256, createHash('sha256').update(BODY).digest('hex'));
  assert.ok(!text.includes(SECRET));
});

test('the approval pays that body, once, and no other', async () => {
  const other = await ask('--data', BODY.replace('sees', 'seen'));
  assert.equal(other.code, 1, other.err);
  assert.match(other.err, /approve [0-9a-f-]{36}/);
  assert.equal(w.chain.transfers, 0);

  const paid = await ask('--data-file', 'body.json');
  assert.equal(paid.code, 0, paid.err);
  assert.deepEqual(JSON.parse(paid.out), { asked: BODY });
  assert.equal(w.chain.transfers, 1);
  assert.equal(payments().filter((payment) => payment.approvalId !== undefined).length, 1);

  const again = await ask('--data-file', 'body.json');
  assert.equal(again.code, 1);
  assert.match(again.err, /already been used/);
  assert.equal(w.chain.transfers, 1);
  assert.ok(!readFileSync(join(w.project, INIT_LEDGER), 'utf8').includes(SECRET), 'the body is in no line of the ledger');
});

test('status: a refused POST stops waiting when that body is paid for, and not when another is', async () => {
  const { out } = await anchor('status');
  // Asked again after it was paid, so that body waits once more; and the other body, never paid, waits too.
  assert.equal(out.match(/WAITING FOR YOU/g)?.length, 2, out);
});

test('a POST with no body needs no file, and a GET takes none', async () => {
  const empty = await ask('--method', 'POST');
  assert.equal(empty.code, 1, empty.err);
  assert.match(empty.err, /approve [0-9a-f-]{36}$/m, 'no file is asked for');
  const ran = await anchor('approve', idIn(empty.err));
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, /body\s+none/);
  assert.equal((await ask('--method', 'POST')).code, 0);

  const get = await anchor('fetch', `${w.shop.origin}/dear`, '--max', '0.05');
  const withFile = await anchorAs(never(), 'approve', idIn(get.err), '--data-file', 'body.json');
  assert.equal(withFile.code, 1);
  assert.match(withFile.err, /was for a GET, which has no body\. Leave out --data-file/);
});

test('the body as it is shown: marked line by line, with nothing a terminal would act on, and cut where it is long', () => {
  const lines = (text: string | Uint8Array) => bodyShown(typeof text === 'string' ? new TextEncoder().encode(text) : text);
  assert.deepEqual(lines('one\r\ntwo'), ['| one', '| two']);
  assert.deepEqual(lines('ሰላም é'), ['| ሰላም é'], 'letters are shown as they are');
  // An escape sequence, a character that reorders the line, and one that is not seen: each is spelled out.
  assert.deepEqual(lines('a\u001b[2Jb\u202ec\u200bd\re'), ['| a\\u{1b}[2Jb\\u{202e}c\\u{200b}d\\u{d}e']);
  // A long line is broken, so that no part of a body stands at the start of a line and passes for one of the command's own.
  // Short enough that a terminal of 80 columns, with the margin in front, does not wrap it either: a wrapped row has no mark.
  assert.ok(lines('x'.repeat(500)).every((line) => line.startsWith('| ') && line.length <= 62));
  assert.ok(lines('漢'.repeat(500)).every((line) => line.length <= 32), 'a wide letter takes two columns');
  assert.deepEqual(lines('a\tb'), ['| a\\u{9}b'], 'a tab can take a row to its end, so it is spelled out too');
  const long = lines('y'.repeat(5000));
  assert.match(long.at(-1)!, /3000 more bytes are not shown\. Read the file before you approve/);
  const tall = lines('\n'.repeat(1000));
  assert.ok(tall.length <= 41, 'a body of empty lines does not push the rest off the screen');
  assert.match(tall.at(-1)!, /more bytes are not shown/);
  assert.deepEqual(lines(new Uint8Array([0xff, 0xfe, 0x00])), ['It is not text, so only its size is shown.']);
});
