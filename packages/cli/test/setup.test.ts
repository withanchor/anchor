/**
 * `withanchor setup`: a whole first run, and every way of running it again.
 *
 * Real: the command, the signer's first run and the signer it goes on as,
 * the sealed files, the port, the settings, the ledger, the payment, the
 * official seller middleware. Stood in for: the person and the terminal, how
 * the signer is started (it runs in this process), the facilitator and the
 * chain. Every state folder, home folder and project is a scratch one, every
 * port a free one, every passphrase made up. Nothing touches a network.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { intentStatus, Ledger, signPolicy, type SignedPolicy } from '@withanchor/core';
import { Interrupted, JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, openKeystore, openRuleKey, portTaken, readSealed, RULE_KEY_FILE, runSigner, SETUP_NOTE_FILE, signerControl, stateDir } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { FIRST_PAYMENT, IGNORE_LINES, runCli, TEST_SELLER_URL, type CliIo } from '../src/index.ts';
import type { Started } from '../src/signer-process.ts';
import { freePort as nextPort } from './ports.ts';
import { makeWorld, type World } from './world.ts';

/** One network. A setup for both, which a bare `setup` makes, is tested where both networks' chains are: packages/mcp/test/setup-both.test.ts and setup-add.test.ts. */
const BASE = ['--network', 'base-sepolia'];
const SLOW = { timeout: 90_000 };
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const ONE = 'heron lantern otter gravel, made up';
const RULE = 'made up for the rule key alone';
const WALLET = 'made up for the wallet alone';
const seller = privateKeyToAccount(generatePrivateKey()).address;

let w: World;
before(async () => {
  w = await makeWorld([
    { path: '/hello', price: '$0.005', payTo: seller, body: '', respond: (res) => void res.type('text/plain').send('It worked.\u001b[2J You paid with test money.\nA second line.\n') },
    { path: '/dear', price: '$0.02', payTo: seller, body: {} },
  ]);
});
after(() => w.close());

const ports: number[] = [];
async function freePort(): Promise<number> {
  const port = await nextPort();
  ports.push(port);
  return port;
}
async function endSigner(port: number): Promise<void> {
  await signerControl({ url: `http://127.0.0.1:${port}` }).stop();
  for (let i = 0; i < 200 && (await portTaken(port)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}
afterEach(async () => {
  for (const port of ports.splice(0)) await endSigner(port).catch(() => {});
});
beforeEach(() => {
  w.facilitator.mode = 'ok';
  w.facilitator.settleCalls = 0;
  w.chain.transfers = 0;
  w.chain.balance = 20_000_000n;
});

/** Every file under a folder with what it holds. */
function filesIn(dir: string): Record<string, string> {
  const all: Record<string, string> = {};
  for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true, recursive: true }) : []) {
    if (entry.isFile()) all[relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/')] = readFileSync(join(entry.parentPath, entry.name)).toString('base64');
  }
  return all;
}

/** One person's computer: a state folder, a home folder and a project, all empty. */
async function computer() {
  const root = mkdtempSync(join(tmpdir(), 'cli-setup-'));
  const [own, home, project] = ['own', 'home', 'project'].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [own, home, project]) mkdirSync(dir);
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming') };
  const dir = stateDir(env);
  const payments = join(dir, '..', 'payments', 'test');
  const port = await freePort();

  interface Said {
    code: number;
    out: string;
    err: string;
    /** Each question answered with a line. */
    questions: string[];
    /** Each passphrase typed, and into which program. */
    typings: Array<{ into: 'signer' | 'command'; question: string }>;
    /** The arguments of each signer that was started. */
    started: string[][];
  }
  /** Run the command as this person. A question with no answer left fails the test, as does a passphrase nobody knows. */
  const run = async (args: string[], answers: string[] = [], over: Partial<CliIo> & { secret?: (question: string) => Promise<string>; launch?: (args: string[]) => Promise<number>; platform?: string } = {}): Promise<Said> => {
    const said: Said = { code: -1, out: '', err: '', questions: [], typings: [], started: [] };
    const left = [...answers];
    const { secret = async () => ONE, launch, ...rest } = over;
    const typed = (into: 'signer' | 'command') => async (question: string) => {
      said.typings.push({ into, question });
      return secret(question);
    };
    const line = async (question: string) => {
      said.questions.push(question);
      const answer = left.shift();
      if (answer === undefined) assert.fail(`nobody expected to be asked: ${question}\n${said.out}\n${said.err}`);
      if (answer === '^C') throw new Interrupted('interrupted');
      return answer;
    };
    const out = (text: string) => void (said.out += `${text}\n`);
    const io: CliIo = {
      ...w.io,
      out,
      err: (text) => void (said.err += `${text}\n`),
      terminal: true,
      env,
      cwd: project,
      secret: typed('command'),
      line,
      signer: async () => assert.fail('the signer is started as a process of its own'),
      pause: async () => {},
      signerProcess: {
        platform: over.platform ?? 'linux',
        here: async () => assert.fail('a signer in this terminal'),
        lasting: (given, cwd): Started => {
          said.started.push(given);
          assert.ok(existsSync(cwd), 'the folder its window is opened from is not there');
          let end = () => {};
          const ended = launch
            ? launch(given)
            : runSigner(given, { out, secret: typed('signer'), line, terminal: true, execArgv: ['--disable-sigusr1'], lasting: { window: false, leave: () => {} }, env, serving: () => new Promise<void>((stop) => (end = stop)) });
          return { ended, letGo: () => {}, end: () => end() };
        },
      },
      ...rest,
    };
    said.code = await runCli(args, io);
    assert.equal(left.length, 0, `never asked for: ${left.join(', ')}\n${said.out}`);
    for (const passphrase of [ONE, RULE, WALLET]) {
      assert.ok(!said.out.includes(passphrase) && !said.err.includes(passphrase), 'a passphrase was shown');
      assert.ok(!JSON.stringify(said.started).includes(passphrase), 'a passphrase was handed to a process');
    }
    return said;
  };
  const setup = (args: string[] = [], ...more: [string[]?, Parameters<typeof run>[2]?]) => run(['setup', '--port', String(port), ...(args.includes('--network') ? [] : BASE), ...args], ...more);
  const hello = `${w.shop.origin}/hello`;
  return {
    root, own, home, project, env, dir, payments, port, run, setup, hello,
    /** The options that answer every question. */
    ALL: ['--accept-rule', '--tool', 'skip', '--pay-url', hello],
    settings: join(payments, 'settings.env'),
    rule: () => JSON.parse(readFileSync(join(payments, 'policy.json'), 'utf8')) as SignedPolicy,
    ledger: () => Ledger.read(join(payments, 'anchor.ledger.jsonl'), networkNamed('base-sepolia')),
  };
}

test('a first run: one command, three questions and two typings, from nothing to a payment and an agent tool', SLOW, async () => {
  const c = await computer();
  // Enter for the rule, a tool, Enter to write it.
  const ran = await c.setup(['--pay-url', c.hello], ['', '4', '']);
  assert.equal(ran.code, 0, ran.err);
  // What release 0.2.0 promises a first run costs. A change that adds a question or a typing is seen here.
  assert.deepEqual({ commands: 1, questions: ran.questions.length, typings: ran.typings.length }, { commands: 1, questions: 3, typings: 2 }, JSON.stringify([ran.questions, ran.typings]));
  assert.ok(ran.typings.every((typing) => typing.into === 'signer'), 'a passphrase was typed into the command');
  assert.equal(ran.started.length, 1);
  assert.equal(ran.started[0]![0], 'first-run');

  // Both keys, one passphrase; the rule of the design, under the first id; and no note.
  const wallet = openKeystore(readSealed(join(c.dir, KEYSTORE_FILE)), ONE);
  openRuleKey(readSealed(join(c.dir, RULE_KEY_FILE)), ONE);
  assert.ok(!existsSync(join(c.dir, SETUP_NOTE_FILE)));
  const { notBefore, expiresAt, ...rule } = c.rule().policy;
  assert.deepEqual(rule, { id: 'pol_base-sepolia-1', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '10000', maxTotal: '500000', anySeller: true, allowedDestinations: [] });
  assert.ok(Math.abs(Date.parse(expiresAt) - Date.parse(notBefore) - 7 * 86_400_000) < 120_000);

  // One payment, of what the seller asked, under its fixed name, seen by the chain.
  assert.equal(w.chain.transfers, 1);
  const [payment, ...others] = c.ledger();
  assert.equal(others.length, 0);
  assert.deepEqual([payment!.state, payment!.request.amount, payment!.request.intentId], ['completed', '5000', FIRST_PAYMENT]);

  // The agent tool: Cursor's file in this project, and nothing else in the project or at home.
  assert.deepEqual(Object.keys(filesIn(c.project)), ['.cursor/mcp.json']);
  assert.deepEqual(filesIn(c.home), {});
  const entry = JSON.parse(readFileSync(join(c.project, '.cursor', 'mcp.json'), 'utf8')) as { mcpServers: { anchor: { args: string[] } } };
  assert.equal(entry.mcpServers.anchor.args.at(-1), c.settings);

  // The last screen.
  const end = ran.out.slice(ran.out.indexOf('\nThe files:\n'));
  assert.ok(end.includes(`  wallet   ${wallet.address}  Base Sepolia, test money. Holds 20.00 USDC\n`), end);
  assert.match(end, /\n {2}rule {5}0\.01 a payment, 0\.50 in all, any seller, until \d{1,2} [A-Z][a-z]+ \d{4}\n/);
  assert.ok(end.includes(`  signer   running until you restart this computer. Stop: npx @withanchor/cli signer stop --port ${c.port}\n`), end);
  // The first line of the answer, as text: nothing in it reaches the terminal as a control character.
  assert.match(end, /\n {2}paid {5}0\.005 USDC to 127\.0\.0\.1:\d+\. It answered: "It worked\.\?\[2J You paid with test money\."\n/);
  assert.ok(!ran.out.includes('\u001b') && !ran.out.includes('A second line'));
  assert.match(end, /\n {2}agent {4}Cursor: restart it, and it lists quote, pay and read\n/);
  assert.ok(end.includes(`a copy of ${join(c.dir, KEYSTORE_FILE)}`));
  for (const path of [join(c.dir, KEYSTORE_FILE), join(c.dir, RULE_KEY_FILE), join(c.dir, JOURNAL_FILE), join(c.dir, LOG_FILE), c.settings, join(c.payments, 'policy.json'), join(c.payments, 'public-key.pem'), join(c.payments, 'anchor.ledger.jsonl'), join(c.project, '.cursor', 'mcp.json')]) {
    assert.ok(end.includes(`\n  ${path}\n`), `the last screen does not name ${path}`);
  }
  for (const command of ['init', 'policy create', 'signer', 'mcp install', 'wallet --wait', 'fetch', 'status']) assert.ok(end.includes(`npx @withanchor/cli ${command}`), command);
  assert.equal((await signerControl({ url: `http://127.0.0.1:${c.port}` }).info()).address, wallet.address);

  // Every command finds what it made.
  const status = await c.run(['status']);
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /1 paid/);

  // ---- Again: nothing is asked, started, written or paid.
  const [own, project] = [filesIn(c.own), filesIn(c.project)];
  const again = await c.run(['setup']);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual([again.questions, again.typings, again.started], [[], [], []]);
  assert.match(again.out, /Everything is set up already\. Nothing was changed\./);
  assert.match(again.out, /\n {2}paid {5}0\.005 USDC to 127\.0\.0\.1:\d+\. That was on /);
  assert.deepEqual([filesIn(c.own), filesIn(c.project), filesIn(c.home)], [own, project, {}]);
  assert.equal(w.chain.transfers, 1);
});

test('every answer given as an option: only the passphrase is asked for', SLOW, async () => {
  const c = await computer();
  const to = privateKeyToAccount(generatePrivateKey()).address;
  const ran = await c.setup(['--accept-rule', '--max-per-payment', '0.02', '--max-total=1', '--expires-in', '12h', '--approve-above', '0.015', '--any-seller', '--destination', to.toLowerCase(), '--tool', 'cursor', '--pay-url', c.hello, '--wait', '1', '--network', 'base-sepolia']);
  assert.equal(ran.code, 0, ran.err);
  assert.deepEqual([ran.questions, ran.typings.length], [[], 2]);
  const { policy } = c.rule();
  assert.deepEqual([policy.maxPerPayment, policy.maxTotal, policy.approveAbove, policy.anySeller, policy.allowedDestinations], ['20000', '1000000', '15000', true, [to]]);
  assert.equal(w.chain.transfers, 1);
  assert.ok(existsSync(join(c.project, '.cursor', 'mcp.json')));

  const two = await computer();
  const each = await two.setup([...two.ALL, '--two-passphrases'], [], { secret: async (question) => (/rule/i.test(question) ? RULE : WALLET) });
  assert.equal(each.code, 0, each.err);
  assert.deepEqual([each.questions, each.typings.length], [[], 4]);
  openKeystore(readSealed(join(two.dir, KEYSTORE_FILE)), WALLET);
  openRuleKey(readSealed(join(two.dir, RULE_KEY_FILE)), RULE);
  // Skipped: nothing in the project, and the way to add one later is said.
  assert.deepEqual(filesIn(two.project), {});
  assert.match(each.out, /agent {4}none\. Add one with: npx @withanchor\/cli mcp install <tool> --profile test/);
});

test('changing the rule: five questions, and what is signed is what was last shown', SLOW, async () => {
  const c = await computer();
  const answers = ['what?', 'c', '0.05', '0.01', '', '', '', 'c', '0.05', '2', '30d', '0.02', `any`, ''];
  const ran = await c.setup(['--tool', 'skip', '--pay-url', `${w.shop.origin}/dear`], answers);
  assert.equal(ran.code, 0, ran.err);
  // The first change was no rule, since one payment was above the total: said, and nothing taken from it.
  assert.match(ran.out, /That is not a rule: --max-per-payment is above --max-total\. The rule is as it was\./);
  const { policy } = c.rule();
  assert.deepEqual([policy.maxPerPayment, policy.maxTotal, policy.approveAbove, policy.anySeller], ['50000', '2000000', '20000', true]);
  // The test payment is held to its own limit, whatever the rule allows.
  assert.match(ran.out, /payment {2}NOT MADE\. /);
  assert.equal(w.facilitator.settleCalls, 0, 'it paid 0.02, and never pays more than 0.01');
});

test('no terminal, a wrong option, or settings in the way: exit code, one reason, and nothing made', SLOW, async () => {
  const c = await computer();
  const nobody = await c.setup(c.ALL, [], { terminal: false });
  assert.equal(nobody.code, 2);
  assert.match(nobody.err, /^setup: this needs a person at a terminal/);
  for (const args of [
    ['--passphrase', 'x'], ['--passphrase-file', 'x'], ['now'], ['--port', '0'], ['--port'], ['--network', 'base-mainnet'], ['--tool', 'notepad'], ['--wait', '-1'], ['--pay-url', 'file:///x'], ['--accept-rule=yes'],
    ['--max-per-payment', '1e3'], ['--max-per-payment', '0.0000001'], ['--max-per-payment', '1'], ['--expires-in', 'never'], ['--expires-in', '1m'], ['--approve-above', '0.01'], ['--destination', 'alice'],
  ]) {
    const wrong = await c.run(['setup', '--port', String(c.port), ...BASE, ...args]);
    assert.equal(wrong.code, 2, args.join(' '));
    assert.match(wrong.err, /^setup: .+\nusage: withanchor setup/s, args.join(' '));
  }
  for (const [name, value] of [['ANCHOR_NETWORK', 'base-mainnet'], ['POLICY_FILE', 'x'], ['ANCHOR_SIGNER_URL', 'http://127.0.0.1:9'], ['EVM_PRIVATE_KEY', 'not a key, made up']] as const) {
    const set = await c.setup(c.ALL, [], { env: { ...c.env, [name]: value } });
    assert.equal(set.code, 1);
    assert.match(set.err, new RegExp(`^setup: ${name} is set in this terminal's environment`));
    assert.ok(!set.err.includes(value), 'a value was shown');
  }
  assert.deepEqual(filesIn(c.root), {});
  assert.deepEqual(readdirSync(c.own), [], 'not a folder either');

  // As the real program, with a pipe for a terminal.
  const real = spawnSync(process.execPath, [MAIN, 'setup', '--port', String(c.port), ...BASE, ...c.ALL], { cwd: c.project, env: { ...process.env, ...c.env } as Record<string, string>, input: `\n${ONE}\n${ONE}\n`, encoding: 'utf8' });
  assert.equal(real.status, 2, real.stderr);
  assert.match(real.stderr, /this needs a person at a terminal/);
  assert.deepEqual(readdirSync(c.own), []);
});

test('leaving: at the rule nothing is made; at the passphrase nothing is made, and an old rule is back in its place; at the tool what was made stays', SLOW, async () => {
  const c = await computer();
  await assert.rejects(c.setup([], ['^C']), Interrupted);
  assert.deepEqual(readdirSync(c.own), []);

  // A rule with no keystore, as one whose signer's folder was lost leaves it.
  mkdirSync(c.payments, { recursive: true });
  const other = generateKeyPairSync('ed25519');
  const old = JSON.stringify(signPolicy({ id: 'pol_base-sepolia-4', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '1', maxTotal: '1', allowedDestinations: [seller], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' }, other.privateKey));
  writeFileSync(join(c.payments, 'policy.json'), old);
  writeFileSync(join(c.payments, 'public-key.pem'), other.publicKey.export({ type: 'spki', format: 'pem' }));
  const before = filesIn(c.own);
  const left = await c.setup(c.ALL, [], { secret: async () => { throw new Interrupted('interrupted'); } });
  assert.equal(left.code, 1);
  assert.match(left.err, /Nothing was made/);
  assert.deepEqual(filesIn(c.own), before);

  // Taken to the end of the keys, it is kept under another name, and its id is not used again.
  const ran = await c.setup(['--pay-url', c.hello], ['', '^C']);
  assert.equal(ran.code, 1);
  assert.match(ran.err, /What was made stays, and the signer goes on/);
  assert.equal(c.rule().policy.id, 'pol_base-sepolia-5');
  const kept = readdirSync(c.payments).find((name) => name.startsWith('policy.json.replaced-'));
  assert.equal(readFileSync(join(c.payments, kept!), 'utf8'), old);
  assert.match(ran.out, /moved {6}.*policy\.json, which no signer here obeys, to .*policy\.json\.replaced-/);

  // The next run goes on from there: no passphrase, no question, and the payment that was not made.
  const next = await c.setup(['--pay-url', c.hello]);
  assert.equal(next.code, 0, next.err);
  assert.deepEqual([next.typings.length, next.started.length, next.questions.length], [0, 0, 0]);
  assert.equal(w.chain.transfers, 1);
});

test('a first run that stopped part-way is the signer\'s to explain, and is moved aside only on its words', SLOW, async () => {
  const c = await computer();
  const args = ['first-run', '--network', 'base-sepolia', '--max-per-payment', '10000', '--max-total', '500000', '--expires-in', '7d', '--any-seller', '--dir', c.dir, '--port', String(c.port), '--rule', join(c.payments, 'policy.json'), '--public-key', join(c.payments, 'public-key.pem')];
  // Stopped after the keystore was written: the note, the rule key and the keystore are there.
  await runSigner(args, { out: () => {}, secret: async () => ONE, line: async () => '', terminal: true, execArgv: ['--disable-sigusr1'], env: c.env, serving: async () => {}, wrote: (what) => { if (what === KEYSTORE_FILE) throw new Error('killed'); } });
  const left = filesIn(c.own);
  assert.ok(existsSync(join(c.dir, SETUP_NOTE_FILE)) && existsSync(join(c.dir, KEYSTORE_FILE)));

  const no = await c.setup(c.ALL, ['no']);
  assert.equal(no.code, 1);
  assert.deepEqual(filesIn(c.own), left);
  assert.match(no.questions[0]!, /start again/);

  const yes = await c.setup(c.ALL, ['start again']);
  assert.equal(yes.code, 0, yes.err);
  assert.equal(yes.typings.length, 2);
  const aside = readdirSync(c.dir).find((name) => name.startsWith('setup-set-aside-'))!;
  assert.ok(existsSync(join(c.dir, aside, KEYSTORE_FILE)), 'the half-made keystore is kept');
  assert.equal(w.chain.transfers, 1);
});

/** A keystore as version 0.1.0 and the beta made it: `init`, with a passphrase for each key. */
async function earlier(c: Awaited<ReturnType<typeof computer>>) {
  const secret = async (question: string) => (/rule/i.test(question) ? RULE : WALLET);
  const made = await c.run(['init'], [], { secret });
  assert.equal(made.code, 0, made.err);
  // Its settings name the default port, which may be a real signer's: here they name this test's.
  writeFileSync(c.settings, readFileSync(c.settings, 'utf8').replace(':4025', `:${c.port}`));
  const keystore = readFileSync(join(c.dir, KEYSTORE_FILE), 'utf8');
  return { secret, keystore, address: String(readSealed(join(c.dir, KEYSTORE_FILE)).about.address) };
}

test('the keystore of an earlier version, with two passphrases: kept, a missing rule signed as "policy create" does, the signer started', SLOW, async () => {
  const c = await computer();
  const old = await earlier(c);
  const settings = readFileSync(c.settings, 'utf8');
  const ran = await c.setup(['--tool', 'skip', '--pay-url', c.hello], [''], { secret: old.secret });
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, new RegExp(`Your wallet ${old.address} is there already, and is kept\\.`));
  // The rule passphrase into the command, as `policy create` asks for it; the wallet's into the signer. Each once.
  assert.deepEqual(ran.typings.map(({ into, question }) => [into, /^(Rule|Wallet) passphrase/.exec(question)?.[1]]), [['command', 'Rule'], ['signer', 'Wallet']]);
  assert.deepEqual(ran.started.map((args) => args.slice(0, 2)), [['start', '--lasting']]);
  assert.equal(readFileSync(join(c.dir, KEYSTORE_FILE), 'utf8'), old.keystore);
  assert.equal(readFileSync(c.settings, 'utf8'), settings, 'a settings file that is there is left as it is');
  assert.equal(c.rule().policy.id, 'pol_base-sepolia-1');
  assert.equal(w.chain.transfers, 1);

  // Everything there and no signer: one typing, and no payment.
  await endSigner(c.port);
  const later = await c.run(['setup'], [], { secret: old.secret });
  assert.equal(later.code, 0, later.err);
  assert.deepEqual([later.typings.map((typing) => typing.into), later.questions], [['signer'], []]);
  assert.equal(w.chain.transfers, 1);

  // The rule ends: the next has the next id, and never a new version of the old one.
  const inTwoWeeks = () => new Date(Date.now() + 14 * 86_400_000);
  const ended = await c.setup(['--accept-rule'], [], { secret: old.secret, now: inTwoWeeks });
  assert.match(ended.out, /Its rule pol_base-sepolia-1 ended on /);
  assert.deepEqual([c.rule().policy.id, c.rule().policy.version], ['pol_base-sepolia-2', 1]);

  // Asked for while one is in force: said to be a total of its own, and until when the old one runs.
  const more = await c.setup(['--accept-rule', '--new-rule', '--max-total', '1'], [], { secret: old.secret, now: inTwoWeeks });
  assert.equal(more.code, 0, more.err);
  assert.match(more.out, /This is a new rule, with a total of its own: 1\.00 USDC, on top of what pol_base-sepolia-2 has left\.\nThe signer obeys both until \d+ \w+ \d{4}, when pol_base-sepolia-2 ends\./);
  assert.equal(c.rule().policy.id, 'pol_base-sepolia-3');
  // Terms without the word for a new rule sign nothing, and that is said.
  const ignored = await c.setup(['--max-total', '3'], [], { now: inTwoWeeks });
  assert.match(ignored.out, /To sign another, add --new-rule/);
  assert.equal(c.rule().policy.id, 'pol_base-sepolia-3');
  assert.equal(readFileSync(join(c.dir, KEYSTORE_FILE), 'utf8'), old.keystore);
});

test('a keystore with no settings gets them exactly as "init" writes them; a rule signed with another key is not taken for one', SLOW, async () => {
  const c = await computer();
  const old = await earlier(c);
  const asInit = readFileSync(c.settings, 'utf8');
  rmSync(c.settings);
  // Planted: a wide rule, whole and signed, with the public key it is signed by beside it.
  const agent = generateKeyPairSync('ed25519');
  const wide = signPolicy({ id: 'pol_base-sepolia-1', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '20000000', maxTotal: '20000000', anySeller: true, allowedDestinations: [], notBefore: '2026-01-01T00:00:00Z', expiresAt: '2100-01-01T00:00:00Z' }, agent.privateKey);
  writeFileSync(join(c.payments, 'policy.json'), JSON.stringify(wide));
  writeFileSync(join(c.payments, 'public-key.pem'), agent.publicKey.export({ type: 'spki', format: 'pem' }));

  const ran = await c.setup([...c.ALL, '--wait', '0'], [], { secret: old.secret });
  assert.equal(ran.code, 0, ran.err);
  assert.equal(readFileSync(c.settings, 'utf8'), asInit);
  assert.match(ran.out, /cannot be used: it is signed with a key that your signer does not obey/);
  assert.deepEqual([c.rule().policy.id, c.rule().policy.maxPerPayment], ['pol_base-sepolia-2', '10000']);
  for (const line of IGNORE_LINES) assert.ok(!ran.out.includes(`ignored    ${line}`));
  assert.ok(!existsSync(join(c.project, '.gitignore')), 'no ignore lines: nothing was made in the project');
});

test('a keystore whose rule key is gone, or is another: nothing is signed, and no new key is made beside it', SLOW, async () => {
  const c = await computer();
  const old = await earlier(c);
  const key = join(c.dir, RULE_KEY_FILE);
  renameSync(key, `${key}.away`);
  const before = filesIn(c.own);
  const gone = await c.setup(c.ALL, [], { secret: old.secret });
  assert.equal(gone.code, 1);
  assert.match(gone.err, /a rule has to be signed, and .*rule-key\.sealed\.json is not there.*is left as it is, and nothing was made/);
  assert.deepEqual([filesIn(c.own), gone.typings], [before, []]);
});

test('a sealed rule key with no keystore: its passphrase once, and that key is kept', SLOW, async () => {
  const c = await computer();
  await earlier(c);
  const key = readFileSync(join(c.dir, RULE_KEY_FILE), 'utf8');
  for (const name of [KEYSTORE_FILE, JOURNAL_FILE]) rmSync(join(c.dir, name));
  const ran = await c.setup(c.ALL, [], { secret: async () => RULE });
  assert.equal(ran.code, 0, ran.err);
  assert.equal(ran.typings.length, 1);
  assert.equal(readFileSync(join(c.dir, RULE_KEY_FILE), 'utf8'), key);
  openKeystore(readSealed(join(c.dir, KEYSTORE_FILE)), RULE);
});

test('what it will not go on beside: a count with no keystore, a wallet for real funds, a file that is no keystore', SLOW, async () => {
  const c = await computer();
  await earlier(c);
  renameSync(join(c.dir, KEYSTORE_FILE), join(c.root, 'keystore'));
  const before = filesIn(c.own);
  const count = await c.setup(c.ALL);
  assert.match(count.err, /signatures\.journal\.jsonl is: the count of a keystore that is gone/);
  writeFileSync(join(c.dir, KEYSTORE_FILE), '{}');
  const broken = await c.setup(c.ALL);
  assert.match(broken.err, /cannot be read as a keystore/);
  const text = JSON.parse(readFileSync(join(c.root, 'keystore'), 'utf8')) as { about: { realFunds: boolean } };
  // Only what is in the clear says so here. A keystore for real funds is not made by a test.
  text.about.realFunds = true;
  writeFileSync(join(c.dir, KEYSTORE_FILE), JSON.stringify(text));
  const real = await c.setup(c.ALL);
  assert.match(real.err, /is a wallet for REAL FUNDS, 0x[0-9a-fA-F]{40}, and this command is for test networks only/);
  rmSync(join(c.dir, KEYSTORE_FILE));
  assert.deepEqual([count.code, broken.code, real.code], [1, 1, 1]);
  assert.deepEqual(filesIn(c.own), before);
});

test('another signer on the port: which one is said, --port is asked for, it goes on running, and nothing is made', SLOW, async () => {
  const [theirs, mine] = [await computer(), await computer()];
  assert.equal((await theirs.setup([...theirs.ALL, '--wait', '0'])).code, 0);
  const { address } = await signerControl({ url: `http://127.0.0.1:${theirs.port}` }).info();
  const ran = await mine.run(['setup', '--port', String(theirs.port), ...BASE, ...mine.ALL]);
  assert.equal(ran.code, 1);
  assert.match(ran.err, new RegExp(`another signer is at http://127\\.0\\.0\\.1:${theirs.port}: it signs as ${address} \\(a test wallet\\)\\. It is left running, and nothing was made\\. Give this one another port with --port <n>`));
  assert.deepEqual(readdirSync(mine.own), []);

  // One that says it holds real funds, stood in for: no such keystore is made here. Then a program that is no signer.
  for (const [body, message] of [
    [JSON.stringify({ address, networks: ['eip155:8453'], ruleKey: 'a'.repeat(64), realFunds: true }), /\(a wallet for REAL FUNDS\)\. It is left running, and nothing was made/],
    ['{}', /something listens at .*Nothing was made/],
  ] as const) {
    const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(body)).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const taken = await mine.run(['setup', '--port', String((server.address() as AddressInfo).port), ...BASE, ...mine.ALL]);
    server.closeAllConnections();
    server.close();
    assert.equal(taken.code, 1);
    assert.match(taken.err, message);
    assert.deepEqual(readdirSync(mine.own), []);
  }

  // On this keystore already, at another port: said, and no second one is started.
  const moved = await theirs.run(['setup', '--port', String(await freePort())]);
  assert.equal(moved.code, 1);
  assert.match(moved.err, new RegExp(`say that the signer is at port ${theirs.port}, and that file is left as it is`));
  assert.equal((await signerControl({ url: `http://127.0.0.1:${theirs.port}` }).info()).address, address);
});

test("the first payment, with no URL given: Anchor's own test seller, once", SLOW, async () => {
  // The one the command has: asked for by its address, and nothing is paid where it does not sell.
  const asked: string[] = [];
  const c = await computer();
  const closed = await c.setup(['--accept-rule', '--tool', 'skip'], [], {
    testSeller: undefined,
    reach: { ...w.io.reach, fetch: async (input: string | URL | Request) => (asked.push(input instanceof Request ? input.url : String(input)), new Response('closed today')) },
  });
  assert.equal(closed.code, 0, closed.err);
  assert.equal(TEST_SELLER_URL, 'https://test.withanchor.dev/hello');
  assert.ok(asked.includes(TEST_SELLER_URL), JSON.stringify(asked));
  assert.match(closed.out, /payment {2}NOT MADE\. /);
  assert.equal(w.chain.transfers, 0);

  // One that sells, in its place: paid, and called by its name. Run again, it is not paid again.
  const d = await computer();
  const paid = await d.setup(['--accept-rule', '--tool', 'skip'], [], { testSeller: d.hello });
  assert.match(paid.out, /\n {2}paid {5}0\.005 USDC to Anchor's test seller\. It answered: "/, paid.out + paid.err);
  const again = await d.setup([], [], { testSeller: d.hello });
  assert.match(again.out, /\nEverything is set up already\. Nothing was changed\.\n[^]*Anchor's test seller\. That was on .*, and it is made once\n/);
  assert.equal(w.chain.transfers, 1);
});

test('no seller, one that does not answer, one that asks too much or nothing: set up all the same, not paid, and the one command for later', SLOW, async () => {
  const c = await computer();
  const none = await c.setup(['--accept-rule', '--tool', 'skip']);
  assert.equal(none.code, 0, none.err);
  assert.match(none.out, /\nDone\.\n/);
  assert.match(none.out, /payment {2}NOT MADE\. There is no test seller to pay yet\.\n +Make it later with: npx @withanchor\/cli setup --pay-url <url>\n/);
  assert.equal(w.chain.transfers, 0);

  const dead = `http://127.0.0.1:${await freePort()}/hello`;
  for (const [url, why] of [[dead, /could not get an answer from the URL/], [`${w.shop.origin}/nothing-here`, /asked for no payment/], [`${w.shop.origin}/dear`, /0\.02/]] as const) {
    const ran = await c.setup(['--pay-url', url]);
    assert.equal(ran.code, 0, ran.err);
    const said = /payment {2}NOT MADE\. (.*)\n(.*)\n/.exec(ran.out);
    assert.ok(said, ran.out);
    assert.match(said[1]! + ran.err, why);
    assert.ok(said[2]!.includes(`npx @withanchor/cli setup --pay-url "${url}"`), said[2]);
  }
  assert.equal(w.facilitator.settleCalls, 0);

  // The dear one was put on record under the one name there is. Another URL gets no second name: it is paid for by itself, with the command that is given.
  const other = await c.setup(['--pay-url', c.hello]);
  assert.equal(other.code, 0, other.err);
  assert.match(other.out, /NOT MADE\. This command makes one payment, and an earlier run tried it at http:\S+\/dear, which was not paid\./);
  const byHand = /Pay for something by itself with: npx @withanchor\/cli fetch "(\S+)" --max 0\.01\n/.exec(other.out);
  assert.equal(byHand?.[1], c.hello);
  const fetched = await c.run(['fetch', byHand![1]!, '--max', '0.01']);
  assert.equal(fetched.code, 0, fetched.err);
  assert.equal(w.chain.transfers, 1);

  // Where the seller only did not answer, the command given is this one, and it pays.
  const d = await computer();
  assert.equal((await d.setup(['--accept-rule', '--tool', 'skip', '--pay-url', dead])).code, 0);
  const later = await d.setup(['--pay-url', d.hello]);
  assert.match(later.out, /paid {5}0\.005 USDC/, later.out + later.err);
  assert.equal(w.chain.transfers, 2);
});

test('money that never comes, and Ctrl-C while waiting: done without the payment, which the next run makes', SLOW, async () => {
  const c = await computer();
  w.chain.balance = 0n;
  let looks = 0;
  const ran = await c.setup(c.ALL, [], { pause: async (ms) => { assert.equal(ms, 5000); looks += 1; } });
  assert.equal(ran.code, 0, ran.err);
  assert.equal(looks, 180, 'every five seconds, for 15 minutes');
  const { address } = await signerControl({ url: `http://127.0.0.1:${c.port}` }).info();
  assert.ok(ran.out.includes(`  1  open    https://faucet.circle.com\n  2  choose  Base Sepolia, and USDC\n  3  paste   ${address}\n`), ran.out);
  assert.match(ran.out, /payment {2}NOT MADE\. There is no test money in the wallet yet\.\n +Make it later with: npx @withanchor\/cli setup --pay-url "/);
  assert.match(ran.out, /Holds 0\.00 USDC/);

  // Ctrl-C ends the wait and nothing else.
  const left = await c.setup(['--pay-url', c.hello], [], { pause: async () => { process.emit('SIGINT'); await new Promise(() => {}); } });
  assert.equal(left.code, 0, left.err);
  assert.match(left.out, /NOT MADE\. There is no test money/);
  assert.equal(process.listenerCount('SIGINT'), 0);

  // A chain that cannot be read is not an empty wallet.
  w.chain.balanceRead = 'fails';
  const unread = await c.setup(['--pay-url', c.hello, '--wait', '0']);
  w.chain.balanceRead = 'ok';
  assert.match(unread.out, /could not be read from the chain/);
  assert.ok(!existsSync(join(c.payments, 'anchor.ledger.jsonl')), 'nothing was asked of a seller');

  // It comes during the wait.
  const lines: Array<string | undefined> = [];
  const came = await c.setup(['--pay-url', c.hello], [], { pause: async () => { if (lines.length === 2) w.chain.balance = 20_000_000n; }, progress: (line) => lines.push(line) });
  assert.equal(came.code, 0, came.err);
  assert.match(lines[0]!, /the wallet holds 0\.00 USDC/);
  assert.equal(lines.at(-1), undefined, 'the changing line is ended');
  assert.equal(w.chain.transfers, 1);
});

test('killed while it pays: the next run sends nothing again, whether the money moved or not', SLOW, async () => {
  for (const [mode, moved] of [['hang_after_execute', 1], ['hang_before_execute', 0]] as const) {
    const c = await computer();
    w.chain.transfers = 0;
    w.facilitator.settleCalls = 0;
    assert.equal((await c.setup(['--accept-rule', '--tool', 'skip'], [], { reach: { ...w.io.reach, fetch: async () => assert.fail('no seller was named') } })).code, 0);

    w.facilitator.mode = mode;
    const child = spawn(process.execPath, [join(import.meta.dirname, 'setup-process.ts'), '--pay-url', c.hello], { cwd: c.project, env: { ...process.env, ...c.env } as Record<string, string>, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (said += chunk));
    const gone = new Promise((resolve) => child.once('exit', resolve));
    for (let i = 0; i < 1500 && w.facilitator.settleCalls === 0 && child.exitCode === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(w.facilitator.settleCalls, 1, said);
    child.kill('SIGKILL');
    await gone;
    assert.equal(intentStatus(c.ledger(), FIRST_PAYMENT).open?.state, 'submitting', 'killed after it was sent and before an answer');

    // Again, with a seller that would take the money, and with another URL than the first.
    w.facilitator.mode = 'ok';
    for (const args of [[], ['--pay-url', c.hello], ['--pay-url', `${c.hello}?again`]]) {
      const ran = await c.setup(args);
      assert.equal(w.facilitator.settleCalls, 1, `it was sent again: ${ran.out}${ran.err}`);
      assert.equal(w.chain.transfers, moved);
      const status = intentStatus(c.ledger(), FIRST_PAYMENT);
      assert.equal(status.payments.length, 1);
      if (moved === 1) {
        assert.equal(ran.code, 0, ran.err);
        assert.equal(status.completed?.state, 'completed');
        assert.match(ran.out, /paid {5}0\.005 USDC/);
      } else {
        assert.equal(ran.code, 3);
        assert.match(ran.out, /payment {2}sent, and not confirmed yet: 0\.005 USDC\. Do not pay again/);
      }
    }
  }
});

test('an agent tool: its file is shown first; left as it is on "n"; an entry that differs goes only for the word "replace"', SLOW, async () => {
  const c = await computer();
  const no = await c.setup(['--accept-rule', '--wait', '0', '--pay-url', c.hello], ['cursor', 'n']);
  assert.equal(no.code, 0, no.err);
  assert.match(no.out, /Cursor, for this project\. This would be added to .*mcp\.json:/);
  assert.deepEqual([filesIn(c.project), filesIn(c.home)], [{}, {}]);

  const theirs = '{\n  "mcpServers": { "anchor": { "command": "mine" }, "other": { "command": "x" } }\n}\n';
  mkdirSync(join(c.project, '.cursor'));
  writeFileSync(join(c.project, '.cursor', 'mcp.json'), theirs);
  const kept = await c.setup(['--tool', 'cursor'], ['']);
  assert.equal(kept.code, 0, kept.err);
  assert.equal(kept.questions[0], 'Type "replace" to replace it: ');
  assert.equal(readFileSync(join(c.project, '.cursor', 'mcp.json'), 'utf8'), theirs);
  assert.match(kept.out, /agent {4}none/);
  const put = await c.setup(['--tool', 'cursor'], ['replace']);
  assert.match(put.out, /agent {4}Cursor: restart it/);
  const now = JSON.parse(readFileSync(join(c.project, '.cursor', 'mcp.json'), 'utf8')) as { mcpServers: Record<string, { command: string }> };
  assert.deepEqual([now.mcpServers.anchor!.command, now.mcpServers.other!.command], ['npx', 'x']);

  const code = await c.setup(['--tool', 'own-code']);
  assert.match(code.out, /import \{ openAnchor \} from '@withanchor\/fetch';/);
  assert.ok(code.out.includes(`node "--env-file=${c.settings}" your-file.js`));
});

test('setup waits while the person tries again, and goes on by itself with the one that was right', SLOW, async () => {
  const c = await computer();
  // Longer between two tries than any of its own looks at the port take.
  const slowly = (answers: string[]) => async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return answers.shift() ?? Promise.reject(new Interrupted('interrupted'));
  };
  const left = await c.setup(c.ALL, [], { secret: slowly(['short', '', ONE, 'another long passphrase', 'short']) });
  assert.equal(left.code, 1);
  assert.equal(left.typings.length, 6);
  assert.match(left.err, /the signer did not start; it said why above\. Nothing was made/);
  assert.deepEqual(filesIn(c.own), {});

  const ran = await c.setup(c.ALL, [], { secret: slowly(['short', ONE, 'another long passphrase', ONE, ONE]) });
  assert.equal(ran.code, 0, ran.err);
  assert.equal(ran.typings.length, 5);
  assert.equal(ran.started.length, 1, 'the signer was started more than once');
  assert.equal(ran.out.split('That is too short').length - 1, 1);
});

test('Windows: the person is sent to the window, and a window that closes leaves nothing', SLOW, async () => {
  const c = await computer();
  const closed = await c.setup(c.ALL, [], { platform: 'win32', launch: async () => 0 } as never);
  assert.equal(closed.code, 1);
  assert.match(closed.out, /A window named "Anchor signer" is open\. It shows this rule again\. Type your new passphrase there, and not here\./);
  // The window says the rule in a few lines, so with --accept-rule too it is shown whole here.
  assert.match(closed.out, /The rule your agent will pay under\. Base Sepolia, test money\.[^]*A window named/);
  assert.match(closed.err, /window was closed, or said why it could not go on\. Nothing was made/);
  assert.deepEqual(filesIn(c.own), {});
});
