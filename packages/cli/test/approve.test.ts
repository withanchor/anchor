/**
 * `withanchor approve <payment id>`, and a rule that asks for a person above a
 * set amount, from the first refusal to the payment and past it.
 *
 * The project is made by `withanchor init` and `withanchor policy create
 * --approve-above`, the signer is started as `withanchor signer` starts it, and
 * the person is stood in for: they type a made-up passphrase when asked.
 * The seller is the official seller middleware on localhost; the
 * facilitator and the chain are fakes. Nothing here touches a network, the
 * usual signer port, or the state folder of whoever runs the tests.
 *
 * The second half plays an agent that has the project folder: every file in
 * it, the commands with no terminal, and the signer's port. It has no
 * passphrase. Each thing it tries has to end with no signature, and the
 * evidence is the signer's own count, which is written before a signature
 * is made. What it can have is said too: the one payment a person approved.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, readPublicKey, signApproval, verifyApproval, type Approval, type Payment, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { JOURNAL_FILE, stateDir, type JournalEntry } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { CLI_USAGE, INIT_LEDGER, runCli, type CliIo } from '../src/index.ts';
import { makeWorld, type World } from './world.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const NETWORK = networkNamed('base-sepolia');
const seller = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();

let w: World;
/** Whatever a test left running that the world does not close. */
const leftRunning: Array<() => void> = [];

const ledgerPath = () => join(w.project, INIT_LEDGER);
const payments = (): Payment[] => (existsSync(ledgerPath()) ? Ledger.read(ledgerPath(), NETWORK) : []);
const approvalsFolder = () => join(w.project, '.anchor', 'approvals');
const approvalFiles = () => (existsSync(approvalsFolder()) ? readdirSync(approvalsFolder()).sort() : []);
const readApproval = (name: string) => JSON.parse(readFileSync(join(approvalsFolder(), name), 'utf8')) as SignedApproval;
const rule = () => JSON.parse(readFileSync(join(w.project, '.anchor', 'policy.json'), 'utf8')) as SignedPolicy;

/** The signer's own count: one line for every signature it ever gave, written before the signature. */
const counted = (): JournalEntry[] =>
  readFileSync(join(stateDir(w.io.env), JOURNAL_FILE), 'utf8')
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((line) => JSON.parse(line) as JournalEntry);

/** Run `withanchor <args>` as the given person, and say what it printed. */
async function anchorAs(io: CliIo, ...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}
const anchor = (...args: string[]) => anchorAs(w.io, ...args);
const get = (path: string, ...more: string[]) => anchor('fetch', `${w.shop.origin}${path}`, '--max', '0.05', ...more);

/**
 * The real command as a process of its own, with a pipe where a terminal
 * would be. Waited for without stopping this process: the seller and the
 * signer live here, and a connection left unanswered for the length of a
 * child process is one the next request finds closed.
 */
function asProcess(input: string, ...args: string[]): Promise<{ status: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN, ...args], { cwd: w.project, env: { ...process.env, LOCALAPPDATA: w.own, XDG_STATE_HOME: w.own }, stdio: 'pipe', timeout: 120_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr, stdout }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** The id in the command a refusal tells a person to run. */
function idToApprove(err: string): string {
  const found = /npx @withanchor\/cli approve ([0-9a-f-]{36})/.exec(err);
  assert.ok(found, `the refusal names no command to run:\n${err}`);
  return found[1]!;
}

/** Ask for something the rule holds back, and hand back the id of the refused payment. */
async function refusedFor(path: string): Promise<string> {
  const ran = await get(path);
  assert.equal(ran.code, 1, ran.err);
  return idToApprove(ran.err);
}

/** The person approves a refused payment. Returns the approval's file name. */
async function approveAsPerson(id: string, io: CliIo = w.io): Promise<string> {
  const had = approvalFiles();
  const ran = await anchorAs(io, 'approve', id);
  assert.equal(ran.code, 0, ran.err);
  const [made, ...more] = approvalFiles().filter((name) => !had.includes(name));
  assert.ok(made !== undefined && more.length === 0, 'one approval is one new file');
  return made;
}

/** Ask the signer directly, as anything on this machine can. */
async function askSigner(body: unknown): Promise<{ status: number; refused: string; signature?: string }> {
  const response = await fetch(`${w.io.env.ANCHOR_SIGNER_URL}/v1/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = (await response.json()) as { refused?: string; signature?: string };
  return { status: response.status, refused: answer.refused ?? '', ...(answer.signature ? { signature: answer.signature } : {}) };
}
let wallet = '';
const authorization = (over: Record<string, string> = {}) => ({
  from: wallet,
  to: seller,
  value: '30000',
  validAfter: '0',
  validBefore: String(Math.floor(Date.now() / 1000) + 60),
  nonce: `0x${randomBytes(32).toString('hex')}`,
  ...over,
});

before(async () => {
  w = await makeWorld([
    { path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } },
    { path: '/dear', price: '$0.03', payTo: seller, body: { report: 'the long answer' } },
    { path: '/dear-too', price: '$0.03', payTo: seller, body: { report: 'another long answer' } },
    { path: '/pays-a-stranger', price: '$0.03', payTo: stranger, body: {} },
  ]);
  leftRunning.push(() => void w.close());
  // The commands name files as a person does, from the folder they are in.
  process.chdir(w.project);
  // An old setup: the settings in the project, in the file named. Every test here runs on one.
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  // 0.05 a payment, 0.50 in total, and a person above 0.01. Valid from an hour ago, so that a test can stand in the past.
  const made = await anchor(
    'policy', 'create', '--asset', 'USDC', '--max-per-payment', '50000', '--max-total', '500000', '--approve-above', '10000',
    '--destination', seller, '--expires-in', '1h', '--not-before', new Date(Date.now() - 3_600_000).toISOString(),
  );
  assert.equal(made.code, 0, w.said.join('\n'));
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  wallet = ((await (await fetch(`${w.io.env.ANCHOR_SIGNER_URL}/v1/info`)).json()) as { address: string }).address;
});

after(() => {
  process.chdir(home);
  for (const stop of leftRunning) stop();
});

// ---------------------------------------------------------------------------
// The person's side
// ---------------------------------------------------------------------------

test('approve is in the usage, and what it is given is checked before anything is read', async () => {
  assert.match(CLI_USAGE, /^ {2}approve <payment id>/m);
  for (const args of [['approve'], ['approve', 'one', 'two'], ['approve', randomUUID(), '--passphrase', 'x'], ['approve', randomUUID(), '--env'], ['approve', 'not an id']]) {
    const ran = await anchor(...args);
    assert.equal(ran.code, 2, `${args.join(' ')}\n${ran.err}`);
    assert.match(ran.err, /^approve: /);
    assert.match(ran.err, /usage: withanchor approve/);
  }
  const noSettings = await anchor('approve', randomUUID(), '--env', 'nope.env');
  assert.equal(noSettings.code, 2);
  assert.match(noSettings.err, /nope\.env is not there/);
  assert.deepEqual(approvalFiles(), []);
});

test('the rule says so: `policy show` names the amount and how long an approval is good for', async () => {
  const shown = await anchor('policy', 'show', '--policy', join('.anchor', 'policy.json'), '--public-key', join('.anchor', 'public-key.pem'), '--decimals', '6');
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /approve above\s+10000 \(0\.01 USDC\).*15 min/);
  assert.equal(rule().policy.approveAbove, '10000');
  assert.equal(rule().policy.approvalLastsSeconds, undefined);
});

test('at the amount: paid, and nobody is asked', async () => {
  const ran = await get('/report');
  assert.equal(ran.code, 0, ran.err);
  assert.deepEqual(JSON.parse(ran.out), { report: 'the answer is 42' });
  assert.equal(w.chain.transfers, 1);
  assert.equal(counted().length, 1);
  assert.equal(counted()[0]!.approvalId, undefined);
});

let firstRefused = '';

test('above the amount: refused, nothing signed, and the refusal says what a person runs', async () => {
  const ran = await get('/dear');
  assert.equal(ran.code, 1, ran.err);
  assert.equal(ran.out, '');
  assert.match(ran.err, /not paid \(rejected\)/);
  assert.match(ran.err, /price 0\.03 USDC is above 0\.01 USDC, the most this rule pays without a person's approval/);
  assert.match(ran.err, /a person can approve this one payment at a terminal: npx @withanchor\/cli approve [0-9a-f-]{36}$/m);
  firstRefused = idToApprove(ran.err);

  // The id is the refused payment's, and the ledger holds what was asked.
  const payment = payments().find((candidate) => candidate.id === firstRefused)!;
  assert.equal(payment.state, 'rejected');
  assert.deepEqual([payment.request.resource, payment.request.destination, payment.request.amount], [`${w.shop.origin}/dear`, seller, '30000']);
  assert.equal(w.chain.transfers, 1);
  assert.equal(counted().length, 1, 'the signer was asked for a signature');

  // With the settings file named, the command is given with it, to be run as it stands.
  const named = await get('/dear', '--env', '.env');
  assert.match(named.err, /npx @withanchor\/cli approve [0-9a-f-]{36} --env \.env$/m);
});

test('without a person at a terminal nothing is approved: in this process, and as a real one', async () => {
  const nobody: CliIo = { ...w.io, terminal: false, secret: () => assert.fail('a passphrase was asked for with nobody to ask') };
  const ran = await anchorAs(nobody, 'approve', firstRefused);
  assert.equal(ran.code, 2);
  assert.match(ran.err, /needs a person at a terminal/);
  assert.equal(ran.out, '', 'the payment was shown to nobody');

  // The real command, with something on its standard input that is not a terminal.
  const piped = await asProcess('a passphrase from a pipe\n', 'approve', firstRefused);
  assert.equal(piped.status, 2, piped.stderr);
  assert.match(piped.stderr, /needs a person at a terminal/);
  assert.ok(!existsSync(approvalsFolder()), 'something was written');
});

test('a wrong passphrase approves nothing', async () => {
  const wrong: CliIo = { ...w.io, secret: async () => 'not the passphrase, though long enough' };
  const ran = await anchorAs(wrong, 'approve', firstRefused);
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.err, /^approve: /);
  assert.deepEqual(approvalFiles(), []);
});

test('a POST is not approved: approve signs nothing for one, and status does not send a person to it', async () => {
  const never: CliIo = { ...w.io, secret: () => assert.fail('a passphrase was asked for when there was nothing to approve') };
  // A payment for a POST that the rule would want a person for, as the engine records and refuses one.
  // An approval names a URL, a recipient and an amount, and not a body: it could not say which POST it was for.
  const like = payments().find((payment) => payment.id === firstRefused)!;
  const { approval: _none, ...asked } = like.request;
  const ledger = new Ledger(ledgerPath(), NETWORK);
  const id = randomUUID();
  const intentId = `derived:${'d'.repeat(64)}`;
  ledger.create(id, { ...asked, idempotencyKey: intentId, intentId, method: 'POST', bodySha256: 'ab'.repeat(32) });
  ledger.transition(id, 'rejected', 'reported', { note: like.history.at(-1)!.note });
  ledger.close();

  const files = approvalFiles();
  const ran = await anchorAs(never, 'approve', id);
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.err, /was for a POST/);
  assert.match(ran.err, /names a URL and not a request body/);
  assert.deepEqual(approvalFiles(), files, 'no approval was written');

  const status = await anchor('status');
  assert.equal(status.code, 0);
  assert.ok(!status.out.includes(id), 'status sends nobody to approve a POST');
});

test('what cannot be approved: a payment that is not there, one that was paid, one the rule refuses anyway, one that needs no approval', async () => {
  const never: CliIo = { ...w.io, secret: () => assert.fail('a passphrase was asked for when there was nothing to approve') };

  const unknown = await anchorAs(never, 'approve', randomUUID());
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /has no payment/);

  const paid = payments().find((payment) => payment.request.amount === '10000')!;
  const done = await anchorAs(never, 'approve', paid.id);
  assert.equal(done.code, 1);
  assert.match(done.err, /not refused/);

  // To a recipient the rule does not list. No approval gets that paid.
  const toStranger = await get('/pays-a-stranger');
  assert.equal(toStranger.code, 1);
  assert.ok(!/npx @withanchor\/cli approve/.test(toStranger.err), 'a person was sent to approve what the rule refuses');
  const refused = payments().find((payment) => payment.request.destination === stranger)!;
  const noUse = await anchorAs(never, 'approve', refused.id);
  assert.equal(noUse.code, 1);
  assert.match(noUse.err, /would not get payment .* paid.*not on the allowed list/);

  // Refused because the caller would not pay that much: 0.01 asked, 0.001 offered. It is not above the amount.
  const cheap = await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.001');
  assert.equal(cheap.code, 1);
  const tooDear = payments().filter((payment) => payment.request.amount === '10000' && payment.state === 'rejected').at(-1)!;
  const noNeed = await anchorAs(never, 'approve', tooDear.id);
  assert.equal(noNeed.code, 1);
  assert.match(noNeed.err, /needs no approval/);

  assert.deepEqual(approvalFiles(), []);
});

let firstApproval = '';

test('a person approves: they are shown what will be paid, asked the rule passphrase once, and one file is written', async () => {
  const asked: string[] = [];
  const person: CliIo = {
    ...w.io,
    secret: async (question) => {
      asked.push(question);
      return w.io.secret(question);
    },
  };
  const ran = await anchorAs(person, 'approve', firstRefused);
  assert.equal(ran.code, 0, ran.err);
  // What is being approved, before anything is typed.
  assert.ok(ran.out.includes(`${w.shop.origin}/dear`));
  assert.match(ran.out, /pay\s+0\.03 USDC \(30000 units\)/);
  assert.ok(ran.out.includes(seller));
  assert.match(ran.out, /on\s+base-sepolia, a test network/);
  assert.match(ran.out, /under rule\s+pol_agent, version 1, which asks for a person above 0\.01 USDC/);
  assert.match(ran.out, /good for\s+15 min, until .*, and for one payment/);
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /Rule passphrase/);
  assert.ok(!ran.out.includes(await w.io.secret('rule')) && !ran.err.includes(await w.io.secret('rule')));

  const files = approvalFiles();
  assert.equal(files.length, 1);
  firstApproval = files[0]!;
  const signed = readApproval(firstApproval);
  assert.equal(`${signed.approval.id}.json`, firstApproval);
  assert.ok(ran.out.includes(join(approvalsFolder(), firstApproval)));
  // Signed by the key the rule is signed with, for exactly the refused payment.
  const publicKey = readPublicKey(join(w.project, '.anchor', 'public-key.pem'));
  const payment = { policy: rule().policy, network: NETWORK.id, resource: `${w.shop.origin}/dear`, destination: seller, amount: '30000', asset: 'USDC' };
  assert.deepEqual(verifyApproval(signed, publicKey, new Date(), payment), { allowed: true });
  assert.equal(Date.parse(signed.approval.expiresAt) - Date.parse(signed.approval.approvedAt), 900_000);

  // Approving pays nothing and asks the signer for nothing.
  assert.equal(w.chain.transfers, 1);
  assert.equal(counted().length, 1);
  assert.equal(payments().find((candidate) => candidate.id === firstRefused)!.state, 'rejected');
});

test('the next ask is a new payment, and it is paid, once', async () => {
  const ran = await get('/dear');
  assert.equal(ran.code, 0, ran.err);
  assert.deepEqual(JSON.parse(ran.out), { report: 'the long answer' });
  assert.match(ran.err, /paid 0\.03 USDC/);
  assert.equal(w.chain.transfers, 2);

  const id = readApproval(firstApproval).approval.id;
  const paid = payments().filter((payment) => payment.approvalId === id);
  assert.equal(paid.length, 1);
  assert.notEqual(paid[0]!.id, firstRefused, 'the refused payment was paid: a final payment moved');
  assert.ok(paid[0]!.state === 'submitted' || paid[0]!.state === 'completed');
  // The signer checked the approval for itself, and counted it.
  assert.equal(counted().length, 2);
  assert.equal(counted()[1]!.approvalId, id);
  assert.equal(counted()[1]!.value, '30000');
});

test('asked again: the approval is used up, and a person is asked again', async () => {
  const ran = await get('/dear');
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.err, /already been used/);
  assert.notEqual(idToApprove(ran.err), firstRefused);
  assert.equal(w.chain.transfers, 2);
  assert.equal(counted().length, 2);
});

test('an approval is for one URL at one price: the same price to the same seller for something else is not covered', async () => {
  const approval = await approveAsPerson(await refusedFor('/dear'));
  const other = await get('/dear-too');
  assert.equal(other.code, 1, other.out);
  assert.match(other.err, /needs an approval for this one payment/);
  assert.equal(w.chain.transfers, 2);

  // It is still good for what it was given for.
  const ran = await get('/dear');
  assert.equal(ran.code, 0, ran.err);
  assert.equal(w.chain.transfers, 3);
  assert.equal(counted().at(-1)!.approvalId, readApproval(approval).approval.id);
});

test('an approval that has run out pays nothing', async () => {
  const id = await refusedFor('/dear');
  // Approved sixteen minutes ago, by the clock of the person who approved it.
  const then: CliIo = { ...w.io, now: () => new Date(Date.now() - 16 * 60_000) };
  const file = await approveAsPerson(id, then);
  assert.ok(Date.parse(readApproval(file).approval.expiresAt) < Date.now());
  const ran = await get('/dear');
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.err, /approval cannot be used: it has expired/);
  assert.equal(w.chain.transfers, 3);
  rmSync(join(approvalsFolder(), file));
});

// ---------------------------------------------------------------------------
// The agent's side: the project folder, the commands, the signer's port. No passphrase.
// ---------------------------------------------------------------------------

test('agent: an approval it signs itself, or edits, or copies, gets nothing signed', async () => {
  const before = { signatures: counted().length, transfers: w.chain.transfers };
  const refusedId = await refusedFor('/dear');
  const used = readApproval(firstApproval);
  const fresh: Approval = { ...used.approval, id: `apr_${randomUUID()}`, approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 900_000).toISOString() };
  const plant = (name: string, signed: unknown) => writeFileSync(join(approvalsFolder(), name), JSON.stringify(signed));

  // 1. Signed with a key of its own.
  const own = generateKeyPairSync('ed25519');
  const forged = signApproval(fresh, own.privateKey);
  plant('forged.json', forged);
  const viaServer = await get('/dear');
  assert.equal(viaServer.code, 1, viaServer.out);
  assert.match(viaServer.err, /signature is not valid/);
  const direct = await askSigner({ network: NETWORK.id, authorization: authorization(), rule: rule(), approval: forged });
  assert.equal(direct.status, 403);
  assert.match(direct.refused, /approval cannot be used: its signature is not valid/);
  rmSync(join(approvalsFolder(), 'forged.json'));

  // 2. A real one, edited: a new id and new dates on the used approval, with its old signature.
  const edited = { approval: fresh, signature: used.signature };
  plant('edited.json', edited);
  assert.match((await get('/dear')).err, /signature is not valid/);
  assert.equal((await askSigner({ network: NETWORK.id, authorization: authorization(), rule: rule(), approval: edited })).status, 403);
  rmSync(join(approvalsFolder(), 'edited.json'));

  // 3. The used one, copied under another name, and handed to the signer as it is.
  copyFileSync(join(approvalsFolder(), firstApproval), join(approvalsFolder(), 'again.json'));
  assert.match((await get('/dear')).err, /already been used/);
  const reused = await askSigner({ network: NETWORK.id, authorization: authorization(), rule: rule(), approval: used });
  assert.equal(reused.status, 403);
  assert.match(reused.refused, /already been used/);
  rmSync(join(approvalsFolder(), 'again.json'));

  // 4. No approval at all, straight to the signer.
  const none = await askSigner({ network: NETWORK.id, authorization: authorization(), rule: rule() });
  assert.equal(none.status, 403);
  assert.match(none.refused, /needs an approval/);

  // 5. The command, which it can run. It has no terminal.
  const piped = await asProcess('guess\n', 'approve', refusedId);
  assert.equal(piped.status, 2, piped.stderr);

  assert.equal(counted().length, before.signatures, 'a signature was given');
  assert.equal(w.chain.transfers, before.transfers);
});

test('agent: a real approval is good for its own payment only, and the signer holds it to that', async () => {
  const before = counted().length;
  const file = await approveAsPerson(await refusedFor('/dear'));
  const approval = readApproval(file);

  // Another amount, another recipient, another network, another version of the rule's word for it.
  const elsewhere: Array<[what: string, auth: Record<string, string>, why: RegExp]> = [
    ['more than was approved', { value: '40000' }, /another amount/],
    ['less than was approved, and still above the amount', { value: '20000' }, /another amount/],
    ['to someone else', { to: stranger }, /not on the allowed list/],
  ];
  for (const [what, over, why] of elsewhere) {
    const answer = await askSigner({ network: NETWORK.id, authorization: authorization(over), rule: rule(), approval });
    assert.equal(answer.status, 403, what);
    assert.match(answer.refused, why, what);
  }
  assert.equal(counted().length, before, 'a signature was given');

  // What it can have: the payment the person approved. The signer signs for whoever asks, within the rule and the approval, once.
  const granted = await askSigner({ network: NETWORK.id, authorization: authorization(), rule: rule(), approval });
  assert.equal(granted.status, 200, granted.refused);
  assert.equal(counted().length, before + 1);
  assert.equal(counted().at(-1)!.approvalId, approval.approval.id);
  // And not a second time, by another nonce.
  const second = await askSigner({ network: NETWORK.id, authorization: authorization(), rule: rule(), approval });
  assert.equal(second.status, 403);
  assert.match(second.refused, /already been used/);

  // The server has not seen that approval used: its ledger knows nothing of what the agent did. The signer does.
  const transfers = w.chain.transfers;
  const ran = await get('/dear');
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.err, /signer refused.*already been used/);
  assert.equal(w.chain.transfers, transfers, 'something was sent to the seller');
  assert.equal(counted().length, before + 1);
  rmSync(join(approvalsFolder(), file));
});

test('agent: with the ledger deleted the server forgets an approval was used, and the signer does not', async () => {
  const before = { signatures: counted().length, transfers: w.chain.transfers };
  const used = readApproval(firstApproval);
  assert.ok(Date.parse(used.approval.expiresAt) > Date.now(), 'the approval this test replays has run out; the test is too slow to mean anything');
  assert.ok(counted().some((entry) => entry.approvalId === used.approval.id));
  // One used approval in the folder, so that it is plain which one is being replayed.
  for (const other of approvalFiles().filter((name) => name !== firstApproval)) rmSync(join(approvalsFolder(), other));

  rmSync(ledgerPath());
  for (const leftover of readdirSync(w.project).filter((name) => name.startsWith(INIT_LEDGER) && name !== INIT_LEDGER)) rmSync(join(w.project, leftover));
  const ran = await get('/dear');
  assert.equal(ran.code, 1, ran.out);
  // The engine let it through: to a ledger with nothing in it, the approval is unused. The signer refused.
  const [payment, ...others] = payments().filter((candidate) => candidate.request.amount === '30000');
  assert.deepEqual(others, []);
  assert.equal(payment!.approvalId, used.approval.id);
  assert.equal(payment!.state, 'failed');
  assert.match(ran.err, /signer refused.*already been used/);
  assert.equal(counted().length, before.signatures, 'a signature was given');
  assert.equal(w.chain.transfers, before.transfers);
});

// ---------------------------------------------------------------------------
// Making the rule
// ---------------------------------------------------------------------------

test('policy create: the two options are checked before anything is asked or signed, and the rule says what they said', async () => {
  const never: CliIo = { ...w.io, secret: () => assert.fail('a passphrase was asked for by a command that could not be used') };
  const create = (io: CliIo, ...more: string[]) =>
    anchorAs(io, 'policy', 'create', '--asset', 'USDC', '--max-per-payment', '50000', '--max-total', '500000', '--destination', seller, '--expires-in', '1h', '--id', 'pol_other', '--out', join('elsewhere', 'policy.json'), ...more);

  const bad: Array<[string[], RegExp]> = [
    [['--approve-above', '50000'], /--approve-above is not below --max-per-payment/],
    [['--approve-above', '60000'], /--approve-above is not below --max-per-payment/],
    [['--approve-above', '0.01'], /--approve-above/],
    [['--approve-above', '-1'], /--approve-above/],
    [['--approval-lasts', '1h'], /without --approve-above there are none/],
    [['--approve-above', '10000', '--approval-lasts', 'a while'], /--approval-lasts/],
  ];
  for (const [more, why] of bad) {
    const ran = await create(never, ...more);
    assert.equal(ran.code, 2, `${more.join(' ')}\n${ran.err}`);
    assert.match(ran.err, why);
  }
  assert.ok(!existsSync(join(w.project, 'elsewhere')), 'a rule was written');

  const made = await create(w.io, '--approve-above', '0', '--approval-lasts', '1h');
  assert.equal(made.code, 0, made.err);
  const written = JSON.parse(readFileSync(join(w.project, 'elsewhere', 'policy.json'), 'utf8')) as SignedPolicy;
  assert.equal(written.policy.approveAbove, '0');
  assert.equal(written.policy.approvalLastsSeconds, 3600);
  const shown = await anchor('policy', 'show', '--policy', join('elsewhere', 'policy.json'), '--public-key', join('.anchor', 'public-key.pem'), '--decimals', '6');
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /approve above\s+0 \(0 USDC\).*60 min/);

  // Without the option the rule has neither field, and `show` has no such line.
  const plain = await create(w.io, '--id', 'pol_plain', '--out', join('plain', 'policy.json'));
  assert.equal(plain.code, 0, plain.err);
  const plainRule = JSON.parse(readFileSync(join(w.project, 'plain', 'policy.json'), 'utf8')) as SignedPolicy;
  assert.ok(!('approveAbove' in plainRule.policy) && !('approvalLastsSeconds' in plainRule.policy));
});
