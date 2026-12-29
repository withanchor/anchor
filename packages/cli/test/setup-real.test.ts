/**
 * `withanchor setup --real-funds`: a whole run, every way of running it
 * again, and what it refuses.
 *
 * Real: the command, the signer's first run and the signer it goes on as,
 * the sealed files, the port, the settings, `policy create`, `mcp install`.
 * Stood in for: the person and the terminal, how the signer is started (it
 * runs in this process), the seller. Every state folder, home folder,
 * project and ledger folder is a scratch one, every port a free one, every
 * passphrase made up. The wallets hold nothing and are thrown away. A
 * request to any host fails the test, but for the one seller that is faked.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, test } from 'node:test';
import { parseEnv } from 'node:util';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { SignedPolicy } from '@withanchor/core';
import { loadConfig } from '@withanchor/mcp';
import { Interrupted, KEYSTORE_FILE, LIMITS_FILE, LOG_FILE, openKeystore, passphraseSaved, portTaken, readSealed, RULE_KEY_FILE, runSigner, SAVED_FILE, SETUP_NOTE_FILE, signerControl, stateDir } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { runCli, type CliIo } from '../src/index.ts';
import type { Started } from '../src/signer-process.ts';
import { freePort as nextPort } from './ports.ts';

const SLOW = { timeout: 240_000 };
const ONE = 'heron lantern otter gravel, made up';
const OTHER = 'another one that opens nothing, made up';
const BASE = networkNamed('base-mainnet');
const seller = privateKeyToAccount(generatePrivateKey()).address;
const PRICED = 'https://seller.example/report';

const ports: number[] = [];
async function freePort(): Promise<number> {
  const port = await nextPort();
  ports.push(port);
  return port;
}
async function endSigner(port: number): Promise<void> {
  await signerControl({ url: `http://127.0.0.1:${port}` }).stop();
  for (let i = 0; i < 500 && (await portTaken(port)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}
afterEach(async () => {
  for (const port of ports.splice(0)) await endSigner(port).catch(() => {});
});

function filesIn(dir: string): Record<string, string> {
  const all: Record<string, string> = {};
  for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true, recursive: true }) : []) {
    if (entry.isFile()) all[relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/')] = readFileSync(join(entry.parentPath, entry.name)).toString('base64');
  }
  return all;
}

/** A seller with a price in USDC on Base. It is asked, and never paid. */
function fakeSeller() {
  const asked: string[] = [];
  const accepts = [{ scheme: 'exact', network: BASE.id, amount: '10000', asset: BASE.token.address, payTo: seller, maxTimeoutSeconds: 60, extra: { name: BASE.token.eip712Name, version: BASE.token.eip712Version } }];
  const required = Buffer.from(JSON.stringify({ x402Version: 2, error: 'Payment required', resource: { url: PRICED, description: '', mimeType: 'application/json' }, accepts })).toString('base64');
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    asked.push(`${request.method} ${request.url}`);
    assert.equal(request.url, PRICED, 'a host was asked that nobody named');
    for (const name of ['x-payment', 'payment-signature']) assert.equal(request.headers.get(name), null, 'something was paid');
    return new Response('{}', { status: 402, headers: { 'content-type': 'application/json', 'payment-required': required } });
  }) as typeof globalThis.fetch;
  return { asked, fetch };
}

interface Said {
  code: number;
  out: string;
  err: string;
  /** Everything as it came, `ASKED` before a question and `TYPED` in place of what a passphrase question was answered with. */
  screen: string;
  questions: string[];
  typings: Array<{ into: 'signer' | 'command'; question: string }>;
  started: string[][];
}

/** One person's computer: a state folder, a home folder, a project and a folder for the ledgers of real funds, all empty. */
async function computer() {
  const root = mkdtempSync(join(tmpdir(), 'cli-setup-real-'));
  const [own, home, project, funds] = ['own', 'home', 'project', 'funds'].map((name) => join(root, name)) as [string, string, string, string];
  for (const dir of [own, home, project, funds]) mkdirSync(dir);
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming') };
  const usual = stateDir(env);
  const dir = join(usual, '..', 'signer-real-funds');
  const payments = join(usual, '..', 'payments', 'base-mainnet');
  const port = await freePort();
  const shop = fakeSeller();

  const run = async (args: string[], answers: string[] = [], over: Partial<CliIo> & { passphrases?: string[]; platform?: string; launch?: (args: string[]) => Promise<number> } = {}): Promise<Said> => {
    const said: Said = { code: -1, out: '', err: '', screen: '', questions: [], typings: [], started: [] };
    const left = [...answers];
    const { passphrases, platform = 'linux', launch, ...rest } = over;
    const typings = passphrases === undefined ? undefined : [...passphrases];
    const typed = (into: 'signer' | 'command') => async (question: string) => {
      said.typings.push({ into, question });
      said.screen += `ASKED ${question}TYPED\n`;
      const next = typings === undefined ? ONE : typings.shift();
      if (next === undefined) throw new Interrupted('interrupted');
      return next;
    };
    const line = async (question: string) => {
      said.questions.push(question);
      const answer = left.shift();
      if (answer === undefined) assert.fail(`nobody expected to be asked: ${question}\n${said.screen}`);
      said.screen += `ASKED ${question}${answer}\n`;
      if (answer === '^C') throw new Interrupted('interrupted');
      return answer;
    };
    const out = (text: string) => {
      said.out += `${text}\n`;
      said.screen += `${text}\n`;
    };
    const io: CliIo = {
      reach: { fetch: shop.fetch } as CliIo['reach'],
      fundsHome: funds,
      out,
      err: (text) => {
        said.err += `${text}\n`;
        said.screen += `${text}\n`;
      },
      terminal: true,
      env,
      cwd: project,
      secret: typed('command'),
      line,
      signer: async () => assert.fail('the signer is started as a process of its own'),
      signerProcess: {
        platform,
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
    } as CliIo;
    said.code = await runCli(args, io);
    assert.equal(left.length, 0, `never asked for: ${left.join(', ')}\n${said.screen}`);
    for (const passphrase of [ONE, OTHER]) assert.ok(!said.screen.includes(passphrase) && !JSON.stringify(said.started).includes(passphrase), 'a passphrase was shown, or handed to a process');
    return said;
  };
  const at = (folder: string) => ({
    keystore: join(folder, KEYSTORE_FILE),
    address: () => String(readSealed(join(folder, KEYSTORE_FILE)).about.address),
  });
  return {
    root, own, home, project, funds, env, usual, dir, payments, port, shop, run, at,
    setup: (args: string[] = [], ...more: [string[]?, Parameters<typeof run>[2]?]) => run(['setup', '--real-funds', '--port', String(port), ...args], ...more),
    settings: join(payments, 'settings.env'),
    address: at(dir).address,
    rule: () => (JSON.parse(readFileSync(join(payments, 'policy.json'), 'utf8')) as SignedPolicy).policy,
    ruleKey: join(dir, RULE_KEY_FILE),
  };
}

/** Every limit as an option. What is left to a person: Enter for the rule, its total, the passphrases. */
const LIMITS = ['--max-per-payment', '0.02', '--max-total', '0.10', '--expires-in', '7d', '--approve-above', 'never', '--any-seller'];
const QUIET = [...LIMITS, '--tool', 'skip'];
/** Enter for the rule, the total, Enter for no price. */
const ANSWERS = ['', '0.1', ''];
const shows = (text: string, address: string) => text.toLowerCase().includes(address.toLowerCase());

test('a whole run: every limit is typed, then the total, a passphrase twice and once more, the network\'s name, and a price is read', SLOW, async (t) => {
  const c = await computer();
  const ran = await c.setup([], ['0.02', '0.10', '7d', 'never', 'any', '', '0.10', '4', '', 'base-mainnet', PRICED]);
  t.diagnostic(ran.screen);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual(ran.questions.map((question) => question.replace(/until \S+Z/, 'until <time>')), [
    'The most for one payment, in USDC: ',
    'The most in all, in USDC: ',
    'For how long: a number, then m, h or d for minutes, hours or days: ',
    'Ask you before each payment above how much, in USDC, or the word never: ',
    'Addresses with a space between, or the word any: ',
    'Press Enter to take this rule, or type c to change it: ',
    'This rule is for REAL FUNDS: up to 0.02 USDC a payment and 0.1 USDC in total, until <time>. Type the total, in USDC, to sign it: ',
    'Its number, or Enter for none now: ',
    'Press Enter to add it, or type n to leave the file as it is: ',
    'Type the network\'s name, base-mainnet, to write the entry: ',
    'A paid URL to read a price from, or Enter for none now: ',
  ]);
  assert.equal(ran.typings.length, 3);
  assert.ok(ran.typings.every(({ into }) => into === 'signer'), 'a passphrase was typed into the command');

  // What can be lost is said before the first question, and what any seller means before that one.
  const before = (text: string, question: string) => assert.ok(ran.screen.includes(text) && ran.screen.indexOf(text) < ran.screen.indexOf(question), `not said before "${question}": ${text}`);
  before('All that your rules allow can be lost, up to all that the wallet holds.', 'ASKED The most for one payment');
  before('an agent can then pay whatever address a paid URL names', 'ASKED Addresses with a space');
  before('Any seller means any address a paid URL names. The total, 0.10 USDC,', 'ASKED Press Enter to take this rule');
  before('Without the passphrase, the money sent to this wallet cannot be\nrecovered by anyone.', 'ASKED The passphrase, from where you saved it');
  assert.ok(!shows(ran.screen.slice(0, ran.screen.indexOf('ASKED The passphrase, from where')), c.address()), 'the address was shown too early');

  // The wallet is for real funds, in a folder of its own. The test wallet's is not even made.
  const wallet = openKeystore(readSealed(join(c.dir, KEYSTORE_FILE)), ONE);
  assert.equal(wallet.realFunds, true);
  assert.ok(!existsSync(c.usual));
  const { notBefore, expiresAt, ...rule } = c.rule();
  assert.deepEqual(rule, { id: 'pol_base-mainnet-1', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '20000', maxTotal: '100000', anySeller: true, allowedDestinations: [] });
  assert.ok(Math.abs(Date.parse(expiresAt) - Date.parse(notBefore) - 7 * 86_400_000) < 120_000);

  // Settings: paths and no key, and no ledger. The ledger is the one of real funds, and is not made here.
  const text = readFileSync(c.settings, 'utf8');
  assert.deepEqual(Object.keys(parseEnv(text)).sort(), ['ANCHOR_NETWORK', 'ANCHOR_SIGNER_URL', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE']);
  assert.match(text, /# REAL FUNDS\. What is paid with these settings is real money\./);
  const config = loadConfig(parseEnv(text), c.funds);
  assert.deepEqual([config.network.name, config.ledgerPath, config.signerUrl], ['base-mainnet', join(c.funds, 'base-mainnet.ledger.jsonl'), `http://127.0.0.1:${c.port}`]);
  assert.deepEqual(filesIn(c.funds), {}, 'nothing was paid, so no ledger was made');

  // The agent tool has the real settings.
  const entry = JSON.parse(readFileSync(join(c.project, '.cursor', 'mcp.json'), 'utf8')) as { mcpServers: { anchor: { args: string[] } } };
  assert.equal(entry.mcpServers.anchor.args.at(-1), c.settings);

  // The last screen: the address, the token, that the signer is on, how to pause it and how to stop it.
  const end = ran.out.slice(ran.out.indexOf('\nDone. Nothing was paid.\n'));
  for (const part of [
    `  wallet   ${wallet.address}  Base Mainnet, REAL FUNDS\n`, '0.02 USDC a payment, 0.10 USDC in all, any seller, until ', BASE.token.address,
    'ON. It signs by itself whatever your rule allows, and does not ask you first.', 'npx @withanchor/cli pause --profile base-mainnet\n', `npx @withanchor/cli signer stop --port ${c.port}\n`,
    'npx @withanchor/cli quote <url> --network base-mainnet', `\n  ${join(c.funds, 'base-mainnet.ledger.jsonl')}\n`, `\n  ${c.settings}\n`,
  ]) assert.ok(end.includes(part), `the last screen does not say ${part}\n${end}`);
  assert.doesNotMatch(ran.out, /faucet|test money|test seller/i);

  // One request, for the price, and it is the last thing.
  assert.deepEqual(c.shop.asked, [`GET ${PRICED}`]);
  assert.match(end, /price {6}0\.01 USDC[^]*REAL FUNDS[^]*Nothing was paid\.\n$/);

  // ---- Again: nothing is asked, started, written or read from a seller.
  const files = [filesIn(c.own), filesIn(c.project), filesIn(c.funds)];
  const second = await c.run(['setup', '--real-funds']);
  assert.equal(second.code, 0, second.err);
  assert.deepEqual([second.questions, second.typings, second.started], [[], [], []]);
  assert.match(second.out, /Everything is set up already\. Nothing was changed, and nothing was paid\./);
  assert.deepEqual([filesIn(c.own), filesIn(c.project), filesIn(c.funds)], files);
  assert.equal(c.shop.asked.length, 1);
});

test('docs/mainnet.md, steps 1, 3 and 6: its command with the answers it shows, its price, and how it pauses and stops', SLOW, async () => {
  const guide = readFileSync(join(import.meta.dirname, '..', '..', '..', 'docs', 'mainnet.md'), 'utf8').replace(/\r\n/g, '\n');
  const step = (n: number) => guide.slice(guide.indexOf(`\n## ${n}. `), guide.indexOf(`\n## ${n + 1}. `));
  const block = (n: number, language: string) => new RegExp(`\`\`\`${language}\\n([^]*?)\\n\`\`\``).exec(step(n))![1]!.split('\n');
  const argsOf = (line: string) => line.replace(/^npx @withanchor\/cli(@beta)? /, '').split(/\s+/);

  const c = await computer();
  const shown = block(1, 'text');
  // Each line is a question as it is asked, then its answer. 0xYourSeller is the reader's own.
  const answers = shown.map((line) => /^(.*: )(\S+)$/.exec(line)!);
  assert.deepEqual(block(1, 'bash').map(argsOf), [['setup', '--real-funds']]);
  // Then Enter for the rule, its total, Enter for no tool, Enter for no price.
  const ran = await c.setup([], [...answers.map(([, , answer]) => (answer === '0xYourSeller' ? seller : answer!)), '', '0.10', '', '']);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual(ran.questions.slice(0, answers.length), answers.map(([, question]) => question));
  assert.deepEqual([c.rule().maxPerPayment, c.rule().maxTotal, c.rule().allowedDestinations], ['20000', '100000', [seller]]);
  assert.equal(ran.typings.length, 3, 'a new passphrase twice, and once more');
  assert.deepEqual(filesIn(c.funds), {}, 'nothing was paid');

  const priced = await c.run(argsOf(block(3, 'bash')[0]!));
  assert.equal(priced.code, 0, priced.screen);
  for (const line of block(3, 'text')) {
    const [before, after] = line.split('...');
    assert.ok(priced.out.split('\n').some((said) => said.startsWith(before!) && said.endsWith(after ?? '')), `quote printed no line like: ${line}\n${priced.out}`);
  }

  // The guide has the command's own port. This run's signer has a free one.
  assert.ok(step(6).includes('--port 4027'));
  const [pause, stop] = block(6, 'bash').map(argsOf);
  const paused = await c.run(pause!);
  assert.equal(paused.code, 0, paused.screen);
  const stopped = await c.run(stop!.map((arg) => (arg === '4027' ? String(c.port) : arg)));
  assert.equal(stopped.code, 0, stopped.screen);
  assert.equal(await portTaken(c.port), false);
});

test('Enter is no answer to a question about the rule, and what cannot be is said and asked again', SLOW, async () => {
  const c = await computer();
  const ran = await c.setup(['--tool', 'skip'], ['', '0', '1', '', '0.5', '5', '', '1m', '12h', '', '1', '0.25', '', '0xnobody', seller, '', '5', '']);
  assert.equal(ran.code, 0, ran.screen);
  assert.equal(ran.out.split('This has no default.').length - 1, 5);
  assert.equal(ran.out.split('That cannot be: ').length - 1, 5);
  const { maxPerPayment, maxTotal, approveAbove, anySeller, allowedDestinations } = c.rule();
  assert.deepEqual({ maxPerPayment, maxTotal, approveAbove, anySeller, allowedDestinations }, { maxPerPayment: '1000000', maxTotal: '5000000', approveAbove: '250000', anySeller: undefined, allowedDestinations: [seller] });
  assert.match(ran.out, /Only a payment above 0\.25 USDC waits for your approval\./);
  assert.ok(ran.out.includes(`approve <payment id> --profile base-mainnet --signing-key "${c.ruleKey}"`));
  // No limit is suggested anywhere before it is asked for.
  assert.doesNotMatch(ran.screen.slice(0, ran.screen.indexOf('ASKED The most for one payment')), /\d USDC|such as/);
});

test('the options give the limits, and the total is typed all the same: another one makes nothing', SLOW, async () => {
  const c = await computer();
  for (const wrong of ['', '0.02', '100000']) {
    const ran = await c.setup(QUIET, ['', wrong]);
    assert.equal(ran.code, 1);
    assert.match(ran.out, /that is not this rule's total\. Nothing was signed and nothing was made/);
    assert.match(ran.err, /Nothing was made/);
    assert.deepEqual([ran.typings, filesIn(c.own)], [[], {}]);
  }
});

test('what it refuses before anything is asked: another network, an option that would skip or pay, a script', SLOW, async () => {
  const c = await computer();
  for (const [args, why] of [
    [['--network', 'tempo'], /Base alone \(base-mainnet\).*Real funds on Tempo are not supported/],
    [['--network', 'tempo-moderato'], /Real funds on Tempo are not supported/],
    [['--network', 'arbitrum-one'], /No real payment through the signer is on record on Arbitrum One/],
    [['--network=base-sepolia'], /Base Sepolia is a test network: leave --real-funds out/],
    [['--network', '__proto__'], /Base alone/],
    [['--accept-rule'], /--accept-rule is not for --real-funds/],
    [['--pay-url', PRICED], /--pay-url is not for --real-funds: this command makes no payment/],
    [['--wait', '5'], /--wait is not for --real-funds/],
    [['--passphrase', 'x'], /unknown option --passphrase/],
    [['--yes'], /unknown option --yes/],
    [['--tool', 'own-code'], /pays on test networks only/],
    [['--quote-url', 'seller.example'], /--quote-url must be a whole URL/],
  ] as Array<[string[], RegExp]>) {
    const ran = await c.setup(args);
    assert.equal(ran.code, 2, args.join(' '));
    assert.match(ran.err, why);
  }
  // Limits that are no rule are said before the first question too.
  const wrong = await c.setup(['--max-per-payment', '2', '--max-total', '1']);
  assert.deepEqual([wrong.code, wrong.questions], [2, []]);
  assert.match(wrong.err, /--max-per-payment is above --max-total/);
  const script = await c.setup(QUIET, [], { terminal: false });
  assert.equal(script.code, 2);
  assert.match(script.err, /needs a person at a terminal/);
  const set = await c.setup(QUIET, [], { env: { ...c.env, LEDGER_PATH: join(c.root, 'mine.jsonl') } });
  assert.match(set.err, /LEDGER_PATH is set in this terminal's environment/);
  // Without --real-funds it is the test setup, which names this one.
  const test = await c.run(['setup', '--network', 'base-mainnet']);
  assert.equal(test.code, 2);
  assert.match(test.err, /must be a test network.*setup --real-funds/);
  assert.deepEqual([filesIn(c.own), filesIn(c.funds), c.shop.asked], [{}, {}, []]);
  const help = await c.run(['setup', '--real-funds', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.out, /signer init --real-funds --import --dir <folder>/);
});

test('a test setup and a real one side by side: neither changes a byte of the other, on a first run or a second', SLOW, async () => {
  const c = await computer();
  const testPort = await freePort();
  const testSetup = ['setup', '--network', 'base-sepolia', '--port', String(testPort), '--accept-rule', '--tool', 'skip', '--wait', '0'];
  const reach = { ...{ rpc: undefined }, fetch: async () => assert.fail('a host was asked') } as unknown as CliIo['reach'];
  const of = (part: 'signer' | 'payments/test' | 'signer-real-funds' | 'payments/base-mainnet') => Object.fromEntries(Object.entries(filesIn(join(c.usual, '..'))).filter(([name]) => name.startsWith(`${part}/`)));
  const testFiles = () => ({ ...of('signer'), ...of('payments/test') });
  const realFiles = () => ({ ...of('signer-real-funds'), ...of('payments/base-mainnet') });

  assert.equal((await c.run(testSetup, [], { reach })).code, 0);
  const tested = testFiles();
  assert.ok(Object.keys(tested).length > 5);
  const real = await c.setup(QUIET, ANSWERS);
  assert.equal(real.code, 0, real.screen);
  assert.deepEqual(testFiles(), tested);
  const made = realFiles();
  assert.ok(Object.keys(made).length > 5);

  // Both signers run, each with a wallet and a rule key of its own.
  const [one, other] = await Promise.all([testPort, c.port].map((port) => signerControl({ url: `http://127.0.0.1:${port}` }).info()));
  assert.deepEqual([one!.realFunds, other!.realFunds], [false, true]);
  assert.notEqual(one!.address, other!.address);
  assert.notEqual(one!.ruleKey, other!.ruleKey);

  const again = await c.run(testSetup.filter((arg) => arg !== '--accept-rule'), [], { reach });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual([testFiles(), realFiles()], [tested, made]);

  // Started for real funds on the test signer's port, it leaves that signer alone.
  const d = await computer();
  const taken = await d.run(['setup', '--real-funds', '--port', String(testPort), ...QUIET]);
  assert.equal(taken.code, 1);
  assert.match(taken.err, /another signer is at .*\(a test wallet\)\. It is left running, and nothing was made/);
  assert.deepEqual(filesIn(d.own), {});
});

test('a wrong passphrase the third time: no address, no settings, and the next run asks for it before it shows one', SLOW, async () => {
  const c = await computer();
  const ran = await c.setup(QUIET, ['', '0.1'], { passphrases: [ONE, ONE, OTHER, OTHER, OTHER] });
  assert.equal(ran.code, 1);
  assert.ok(!shows(ran.screen, c.address()));
  assert.match(ran.out, /its address is not shown\. Send nothing to it\. .*To start over with a new wallet, move that folder away/);
  assert.match(ran.err, /What was made stays\. Run npx @withanchor\/cli setup --real-funds again: it goes on from there/);
  assert.ok(!existsSync(c.settings) && !passphraseSaved(c.dir));
  const keystore = readFileSync(join(c.dir, KEYSTORE_FILE), 'utf8');

  // Ctrl-C there, or wrong again: the same.
  for (const passphrases of [[], [OTHER, OTHER, OTHER]]) {
    const still = await c.setup(QUIET, [], { passphrases });
    assert.equal(still.code, 1);
    assert.ok(!shows(still.screen, c.address()), still.screen);
    assert.match(still.err, /the wallet's address is not shown, because its passphrase was not typed from where you saved it\. Send nothing to this wallet/);
    assert.ok(!existsSync(c.settings));
  }

  // The right one, once. It is the one typing: it starts the signer too.
  const on = await c.setup(['--tool', 'skip'], ['']);
  assert.equal(on.code, 0, on.screen);
  assert.deepEqual(on.typings, [{ into: 'signer', question: 'The wallet passphrase, from where you saved it (nothing is shown): ' }]);
  assert.ok(!shows(on.screen.slice(0, on.screen.indexOf('ASKED The wallet passphrase')), c.address()));
  assert.ok(on.out.includes(`  wallet   ${c.address()}  Base Mainnet, REAL FUNDS\n`));
  assert.equal(readFileSync(join(c.dir, KEYSTORE_FILE), 'utf8'), keystore);
  assert.equal(c.rule().id, 'pol_base-mainnet-1', 'the rule that was signed is kept');

  // From then on a start asks as it always does.
  await endSigner(c.port);
  const later = await c.run(['setup', '--real-funds']);
  assert.equal(later.code, 0, later.err);
  assert.match(later.typings[0]!.question, /^Wallet passphrase, for /);
});

test('started over: the folder is moved away by the person, and a new wallet gets the next rule id', SLOW, async () => {
  const c = await computer();
  await c.setup(QUIET, ['', '0.1'], { passphrases: [ONE, ONE] });
  const old = c.address();
  renameSync(c.dir, `${c.dir}-old`);
  const ran = await c.setup(QUIET, ANSWERS);
  assert.equal(ran.code, 0, ran.screen);
  assert.notEqual(c.address(), old);
  assert.equal(c.rule().id, 'pol_base-mainnet-2');
  assert.match(ran.out, /moved {6}.*policy\.json, which no signer here obeys, to .*policy\.json\.replaced-/);
  assert.equal(c.at(`${c.dir}-old`).address(), old);
});

/** A wallet as `signer init` makes it, by hand, in this folder. */
async function byHand(c: Awaited<ReturnType<typeof computer>>, dir: string, more: string[] = ['--real-funds']): Promise<string> {
  const code = await runSigner(['init', '--dir', dir, ...more], { out: () => {}, secret: async () => ONE, line: async () => '', terminal: true, execArgv: [], env: c.env, serving: async () => {} });
  assert.equal(code, 0);
  return c.at(dir).address();
}

test('a wallet for real funds that is there already, in the usual folder: named and left alone, and set up only when its folder is named', SLOW, async () => {
  const c = await computer();
  const address = await byHand(c, c.usual);
  // As an earlier version left it: its limits were not read yet.
  rmSync(join(c.usual, LIMITS_FILE));
  const before = filesIn(c.own);
  const stopped = await c.setup(QUIET);
  assert.equal(stopped.code, 1);
  assert.ok(stopped.err.includes(`there is a wallet for REAL FUNDS in ${c.usual} already. It is left as it is, and nothing was made. To set that one up, name its folder: npx @withanchor/cli setup --real-funds --dir "${c.usual}"`), stopped.err);
  assert.deepEqual([filesIn(c.own), stopped.questions, stopped.started], [before, [], []]);

  // Named. The rule by `policy create`, with its own question for the total; then the signer, with its question about limits.
  const ran = await c.setup([...QUIET, '--dir', c.usual], ['', '0.1', 'my rules are the limit', '']);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual(ran.typings.map(({ into, question }) => [into, question.slice(0, 43)]), [['command', `Rule passphrase, for ${join(c.usual, RULE_KEY_FILE)}`.slice(0, 43)], ['signer', 'The wallet passphrase, from where you saved it'.slice(0, 43)]]);
  assert.match(ran.questions[1]!, /^This rule is for REAL FUNDS: up to 0\.02 USDC/);
  assert.equal(c.at(c.usual).address(), address);
  const kept = filesIn(c.own);
  for (const name of Object.keys(before).filter((one) => one.endsWith(KEYSTORE_FILE) || one.endsWith(RULE_KEY_FILE))) assert.equal(kept[name], before[name]);
  assert.ok(!existsSync(c.dir));

  // Again with no --dir: its settings are for a wallet that is not in the folder looked in, and that is said.
  const again = await c.setup(QUIET);
  assert.equal(again.code, 1);
  assert.match(again.err, /there is a wallet for REAL FUNDS in .*name its folder/);
  const whole = await c.setup(['--dir', c.usual]);
  assert.equal(whole.code, 0, whole.err);
  assert.match(whole.out, /Everything is set up already/);

  // Another wallet does not take the place of the settings there are.
  const other = await c.setup([...QUIET, '--dir', join(c.root, 'another')]);
  assert.equal(other.code, 1);
  assert.match(other.err, /settings\.env is there already, and is for a wallet that is not in .*another/);
  assert.ok(!existsSync(join(c.root, 'another')));
});

test('its signer runs already and the passphrase was never typed from where it was saved: it is not taken for one that was', SLOW, async () => {
  const c = await computer();
  const dir = join(c.root, 'mine');
  const address = await byHand(c, dir);
  assert.equal((await c.run(['setup', '--real-funds', '--port', String(c.port), '--dir', dir, ...QUIET], ANSWERS)).code, 0);
  rmSync(join(dir, SAVED_FILE));
  const before = filesIn(c.own);
  const ran = await c.setup(['--dir', dir]);
  assert.equal(ran.code, 1);
  assert.match(ran.err, new RegExp(`the signer of this wallet is running, and its passphrase was never typed from where you saved it\\..*signer stop --port ${c.port}`));
  assert.ok(!shows(ran.screen, address));
  assert.deepEqual([filesIn(c.own), ran.questions], [before, []]);
});

test('a test wallet is never taken for a real one, and a lone rule key or count stops it', SLOW, async () => {
  const c = await computer();
  const dir = join(c.root, 'tests');
  await byHand(c, dir, []);
  const before = filesIn(dir);
  const ran = await c.setup([...QUIET, '--dir', dir]);
  assert.equal(ran.code, 1);
  assert.match(ran.err, /is a test wallet, and real funds take a wallet of their own/);
  for (const gone of [KEYSTORE_FILE, 'signatures.journal.jsonl']) {
    renameSync(join(dir, gone), join(c.root, gone));
    const stopped = await c.setup([...QUIET, '--dir', dir]);
    assert.equal(stopped.code, 1);
    assert.match(stopped.err, gone === KEYSTORE_FILE ? /the count of a keystore that is gone/ : /a rule key with no wallet beside it/);
    assert.deepEqual(stopped.questions, []);
  }
  for (const gone of [KEYSTORE_FILE, 'signatures.journal.jsonl']) renameSync(join(c.root, gone), join(dir, gone));
  assert.deepEqual([filesIn(dir), filesIn(c.own)], [before, {}]);
});

test('a setup that stopped while it wrote: the next run offers to start again, and moves what is there on those words alone', SLOW, async () => {
  const c = await computer();
  // Killed after the keystore had its name.
  const stopping = await c.setup(QUIET, ['', '0.1'], {
    signerProcess: {
      platform: 'linux',
      here: async () => 1,
      lasting: (given: string[]): Started => ({
        ended: runSigner(given, {
          out: () => {}, secret: async () => ONE, line: async () => '0.1', terminal: true, execArgv: ['--disable-sigusr1'], env: c.env, serving: async () => {},
          wrote: (what) => {
            if (what === KEYSTORE_FILE) throw Object.assign(new Error('killed'), { code: 'EKILLED' });
          },
        }),
        letGo: () => {},
        end: () => {},
      }),
    },
  } as never).catch((error: Error) => error);
  assert.ok(existsSync(join(c.dir, SETUP_NOTE_FILE)), String(stopping));
  const left = filesIn(c.own);
  const no = await c.setup(QUIET, ['', 'no']);
  assert.equal(no.code, 1);
  assert.deepEqual(filesIn(c.own), left);
  const yes = await c.setup(QUIET, ['', 'start again', '0.1', '']);
  assert.equal(yes.code, 0, yes.screen);
  assert.ok(readdirSync(c.dir).some((name) => name.startsWith('setup-set-aside-')));
});

test('another rule: a new id and a new total, typed; the agent tool only for the network\'s name; an id used in any real ledger is not used again', SLOW, async () => {
  const c = await computer();
  const ran = await c.setup([...LIMITS, '--tool', 'cursor'], ['', '0.1', 'base', '']);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual(filesIn(c.project), {}, 'an entry was written without the network\'s name');
  assert.match(ran.out, /agent {4}none/);

  // A ledger of another network with real funds has a payment under a later id. Ids are counted over all of them.
  writeFileSync(join(c.funds, 'arbitrum-one.ledger.jsonl'), `${JSON.stringify({ policyId: 'pol_base-mainnet-6' })}\n`);
  const refused = await c.setup([...LIMITS, '--new-rule'], ['', '0.3']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /that is not this rule's total\. Nothing was signed/);
  assert.equal(c.rule().id, 'pol_base-mainnet-1');
  const next = await c.setup([...LIMITS, '--new-rule'], ['', '0.1', '']);
  assert.equal(next.code, 0, next.screen);
  assert.equal(c.rule().id, 'pol_base-mainnet-7');
  assert.match(next.out, /This is a new rule, with a total of its own: 0\.10 USDC, on top of what pol_base-mainnet-1 has left\./);
  assert.deepEqual([next.typings.map(({ into }) => into), next.started], [['command'], []]);
});

test('the commands on the last screen do what it says: pause, lift the pause, stop; and a paused signer is called paused', SLOW, async () => {
  const c = await computer();
  assert.equal((await c.setup(QUIET, ANSWERS)).code, 0);
  /** A command as it is printed, with what stands in quotation marks as one argument. */
  const printed = (out: string, name: string) => {
    const line = out.split('\n').find((one) => one.includes(`npx @withanchor/cli ${name} `));
    assert.ok(line, `${name} is not on the screen\n${out}`);
    return [...line.slice(line.indexOf(`cli ${name}`) + 4).matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
  };
  const first = await c.run(['setup', '--real-funds']);
  assert.equal((await c.run(printed(first.out, 'pause'))).code, 0);
  const paused = await c.run(['setup', '--real-funds']);
  assert.equal(paused.code, 0, paused.err);
  assert.match(paused.out, /signer {3}PAUSED: it signs nothing/);
  assert.doesNotMatch(paused.out, /It signs by itself/);
  const resumed = await c.run(printed(paused.out, 'resume'));
  assert.equal(resumed.code, 0, resumed.screen);
  assert.equal((await signerControl({ url: `http://127.0.0.1:${c.port}` }).info()).paused, undefined);
  assert.equal((await c.run(printed(first.out, 'signer stop'))).code, 0);
  for (let i = 0; i < 500 && (await portTaken(c.port)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await portTaken(c.port), false);
});

test('a real ledger that is gone or cut short stops it, as it stops every payment', SLOW, async () => {
  const c = await computer();
  mkdirSync(join(c.funds, 'real-funds.registry'));
  const at = new Date().toISOString();
  writeFileSync(join(c.funds, 'real-funds.registry', 'base-mainnet.json'), JSON.stringify({ ledger: 'base-mainnet.ledger.jsonl', network: BASE.id, registered: at, bytes: 120, recorded: at }));
  const ran = await c.setup(QUIET);
  assert.equal(ran.code, 1);
  assert.match(ran.err, /base-mainnet\.ledger\.jsonl is not there, and it was.*Nothing was made/s);
  assert.deepEqual([ran.questions, filesIn(c.own)], [[], {}]);
});

test('Windows: the person is sent to the window for the total and the passphrase, and a window that closes leaves nothing', SLOW, async () => {
  const c = await computer();
  const closed = await c.setup(QUIET, [''], { platform: 'win32', launch: async () => 0 });
  assert.equal(closed.code, 1);
  assert.match(closed.out, /The rule your agent will pay under\. Base Mainnet, REAL FUNDS\.[^]*A window named "Anchor signer" is open\. It shows this rule again\. Type its total there, then your new passphrase, and not here\.\nIt asks for the passphrase once more at the end/);
  assert.match(closed.err, /window was closed, or said why it could not go on\. Nothing was made/);
  assert.ok(closed.started[0]!.includes('--real-funds'));
  assert.deepEqual(filesIn(c.own), {});
});

test('a price that cannot be read, and Ctrl-C at that question, leave a setup that is whole', SLOW, async () => {
  const c = await computer();
  const ran = await c.setup([...QUIET, '--quote-url', PRICED], ['', '0.1'], { reach: { fetch: async () => new Response('free', { status: 200 }) } as unknown as CliIo['reach'] });
  assert.equal(ran.code, 0, ran.screen);
  assert.match(ran.out, /No price was read\. Everything is set up all the same\. Ask again with: npx @withanchor\/cli quote <url> --network base-mainnet/);
  const d = await computer();
  const left = await d.setup(QUIET, ['', '0.1', '^C']);
  assert.equal(left.code, 0, left.screen);
  assert.ok(existsSync(d.settings) && existsSync(join(d.dir, LOG_FILE)));
});
