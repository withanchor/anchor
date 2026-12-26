/**
 * The quickstarts are run here, line by line, as they are written.
 *
 * Two of them. The README's, which pays the x402 test seller at
 * https://x402.org/protected with the installed `withanchor`; the docs'
 * quickstart page shows the same lines under "Pay the x402 test seller".
 * And the section of that page that runs a seller of its own, from a clone,
 * with `npx @withanchor/cli`. Every command line in their fenced `bash`
 * blocks is read from the file and run in a clean temporary folder, in
 * order, through to a payment. If a file changes a command, this test runs
 * the new one. If it adds a command this test does not know, the test fails.
 *
 * What stands in for what, because a test has no terminal, no faucet and no
 * network:
 *
 *   the person                     passphrases made up for the run, typed by the test
 *   `withanchor <args>` and
 *   `npx @withanchor/cli <args>`   `runCli(<args>)` in this process: the function the
 *                                  command's entry point calls with the same arguments
 *   `withanchor signer`            the signer started in this process on a port of its
 *                                  own. The default port may belong to a real signer
 *   the faucet                     nothing: the fake chain does not look at balances
 *   x402.org/protected     a local seller with the address and the price the README's
 *                          rule names, a fake facilitator and a fake chain behind it
 *   `npm run seller`       not run. That seller settles through a real
 *                          facilitator on a real test network. A local seller
 *                          with the same route, price, port and recipient,
 *                          read from the seller's own source, stands in, with
 *                          a fake facilitator and a fake chain behind it
 *   `npm install` and
 *   the line that installs it   not run. The tests run in a tree that is installed,
 *                               and its command is the one that line installs: see
 *                               `INSTALL` below
 *
 * So this shows that the commands, with the files and defaults each of them
 * leaves for the next, add up to one payment. It does not show the real
 * facilitator, the real chain or the faucet. The link check in site/
 * (`npm run check-links -- --online`) quotes the real test seller.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { parseEnv } from 'node:util';
import { decimalFromUnits, Ledger } from '@withanchor/core';
import { KEYSTORE_FILE, stateDir } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { cliVersion, FAUCET_URL, INIT_LEDGER, profileDir, runCli } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const README = read('README.md');
const PAGE = read('site', 'src', 'content', 'docs', 'quickstart.mdx');
const OWN_SELLER = read('site', 'src', 'content', 'docs', 'own-seller.mdx');
const SELLER_SOURCE = read('examples', 'live', 'seller.ts');
const home = process.cwd();

/** The section under a `## ` heading, up to the next one. */
function section(text: string, title: string, file: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(`## ${title}`);
  assert.ok(start >= 0, `${file} has no "## ${title}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return rest.slice(0, end < 0 ? rest.length : end).join('\n');
}

/**
 * The command lines in the section's fenced `bash` blocks, in order, as a
 * shell reads them: comments, whole or after a command, and empty lines are
 * not commands.
 */
function commands(text: string): string[] {
  const found: string[] = [];
  let open: string | undefined;
  for (const line of text.split('\n')) {
    // A code block inside a numbered step is indented.
    const bare = line.trim();
    if (open === undefined && bare.startsWith('```')) open = bare.slice(3).trim();
    else if (open !== undefined && bare === '```') open = undefined;
    else if (open === 'bash') {
      const command = line.replace(/\s+#.*$/, '').trim();
      if (command !== '' && !command.startsWith('#')) found.push(command);
    }
  }
  assert.equal(open, undefined, 'a fenced block in the quickstart is not closed');
  return found;
}

/**
 * The line that installs this tree's version. While it is a beta that is
 * npm's `beta` tag: a plain install gives the latest release that is not a
 * beta, and the quickstart would then describe a command the reader does not
 * have.
 */
const INSTALL = `npm install -g @withanchor/cli${cliVersion().includes('-beta.') ? '@beta' : ''}`;

/** Lines of the quickstarts that are not run here, and why. Anything else that is not the command fails the test. */
const NOT_RUN: Record<string, string> = {
  'npm install': 'the tests run in a tree that is installed already',
  [INSTALL]: 'the tests run this tree\'s command, which is the one that line installs',
  'npm run seller': 'it settles through a real facilitator; a local seller with the same route stands in',
};

/** The arguments of a line that runs the command, or undefined. */
function argsOf(line: string): string[] | undefined {
  for (const prefix of ['withanchor ', 'npx @withanchor/cli ']) if (line.startsWith(prefix)) return line.slice(prefix.length).split(/\s+/);
  return undefined;
}

function checkLines(lines: string[], text: string, run: string) {
  const at = (start: string) => lines.findIndex((line) => line.startsWith(`${run} ${start}`.trim()) || line === `${run} ${start}`.trim());
  for (const step of ['init', 'policy create ', 'signer', 'fetch ']) assert.ok(at(step) >= 0, `the quickstart has no "${run} ${step.trim()}" line`);
  assert.ok(at('init') < at('policy create '), 'init comes before the rule: it makes the key the rule is signed with');
  assert.ok(at('policy create ') < at('signer'), 'the rule comes before the signer');
  assert.ok(at('signer') < at('fetch '), 'the signer is running before anything is paid');
  // Every line is one this test runs, or one it says it does not run.
  for (const line of lines) {
    assert.ok(argsOf(line) !== undefined || line in NOT_RUN, `the quickstart has a command this test does not know how to run: ${line}`);
    // Split on spaces below, which is what a shell does only when there is nothing to quote or expand.
    assert.doesNotMatch(line, /["'`\\$|&;<>(){}*?~]/, `the line needs a shell to read it: ${line}`);
  }
  // The prose says where the test USDC comes from.
  assert.ok(text.includes(FAUCET_URL), 'the quickstart names the faucet');
}

/** Run every line that is run here, and return what each printed. */
async function runAll(w: World, lines: string[], allowed: (args: string[]) => void) {
  const ran: { line: string; code: number; out: string; err: string; asked: number }[] = [];
  for (const line of lines) {
    if (line in NOT_RUN) continue;
    const args = argsOf(line)!;
    allowed(args);
    w.out.length = 0;
    w.err.length = 0;
    const before = w.sellerAsked();
    const code = await runCli(args, w.io);
    ran.push({ line, code, out: w.out.join('\n'), err: w.err.join('\n'), asked: w.sellerAsked() - before });
    assert.equal(code, 0, `${line}\n${w.said.join('\n')}`);
  }
  return ran;
}

function leftBehind(w: World) {
  // The settings, the rule, its public key, the ledger and the paid response: in the person's own state folder, as the profile "test".
  const profile = profileDir('test', w.io.env);
  for (const file of ['settings.env', 'policy.json', 'public-key.pem', INIT_LEDGER]) {
    assert.ok(existsSync(join(profile, file)), `${file} is in the profile`);
  }
  assert.equal(readdirSync(join(profile, '.anchor', 'responses')).length, 1, 'the paid response was kept');
  // Nothing in the folder the commands were run in: it is not a git project, so not even ignore lines.
  assert.deepEqual(readdirSync(w.project), [], 'the folder the commands were run in is as it was');
  // The wallet is outside the project, in the state folder.
  assert.ok(existsSync(join(stateDir(w.io.env), KEYSTORE_FILE)));
  assert.ok(!stateDir(w.io.env).startsWith(w.project));
  assert.ok(!profile.startsWith(w.project));

  const all = w.said.join('\n');
  assert.ok(!all.includes(RULE_PASSPHRASE) && !all.includes(WALLET_PASSPHRASE));
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
  for (const file of [...walk(w.project), ...walk(profile)]) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(RULE_PASSPHRASE) && !text.includes(WALLET_PASSPHRASE), file);
    assert.doesNotMatch(text, /PRIVATE KEY/, file);
  }
  // The settings file sets five things, none of them a key.
  const settings = parseEnv(readFileSync(join(profile, 'settings.env'), 'utf8'));
  assert.deepEqual(Object.keys(settings).sort(), ['ANCHOR_NETWORK', 'ANCHOR_SIGNER_URL', 'LEDGER_PATH', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE']);
  for (const value of Object.values(settings)) assert.doesNotMatch(value ?? '', /[0-9a-fA-F]{64}/);
}

describe("the README's quickstart, which pays the x402 test seller", () => {
  const QUICKSTART = section(README, 'Quickstart', 'README.md');
  const LINES = commands(QUICKSTART);
  // The docs page's lines: the README's, then a check of the ledger. They are the ones run.
  const PAGE_LINES = commands(PAGE);
  // The seller it pays, as its own lines say: the URL fetched, the address the rule names, the most it pays.
  const fetchLine = LINES.find((line) => line.startsWith('withanchor fetch '));
  const ruleLine = LINES.find((line) => line.startsWith('withanchor policy create '));
  const url = fetchLine?.split(/\s+/)[2];
  const payTo = /--destination (0x[0-9a-fA-F]{40})/.exec(ruleLine ?? '')?.[1];
  const price = /--max ([0-9.]+)/.exec(fetchLine ?? '')?.[1];
  let w: World;

  before(async () => {
    assert.ok(url && payTo && price, 'the README quickstart no longer says what it pays in the form this test reads');
    const { origin, pathname } = new URL(url);
    w = await makeWorld([{ path: pathname, price: `$${price}`, payTo, body: { page: 'paid content' } }], origin);
    process.chdir(w.project);
  });

  after(async () => {
    process.chdir(home);
    await w?.close();
  });

  test('it names every step, in an order that can work, and begins the docs quickstart', () => {
    checkLines(LINES, QUICKSTART, 'withanchor');
    assert.equal(LINES[0], INSTALL, 'the command is installed first, at the version this quickstart is for');
    assert.equal(url, 'https://x402.org/protected');
    // The rule allows the seller's price a payment, and quote asks about the URL fetch pays.
    assert.equal(decimalFromUnits(/--max-per-payment (\d+)/.exec(ruleLine!)![1]!, 6), price);
    assert.ok(LINES.includes(`withanchor quote ${url}`));
    // The docs show the same lines, and then check the ledger.
    assert.deepEqual(PAGE_LINES.slice(0, LINES.length), LINES);
    assert.deepEqual(PAGE_LINES.slice(LINES.length), ['withanchor ledger check']);
  });

  test('run as written in a clean folder, the commands end in one payment to the seller', async () => {
    assert.deepEqual(readdirSync(w.project), [], 'the folder is clean');
    const ran = await runAll(w, PAGE_LINES, (args) => {
      // Never a request to anywhere but the stand-in.
      if (args[0] === 'fetch' || args[0] === 'quote') assert.equal(args[1], url);
    });
    assert.equal(w.signersStarted(), 1);

    // quote showed the price and the address, and paid nothing.
    const quoted = ran.find((step) => step.line.startsWith('withanchor quote '))!;
    // It asked the stand-in, not the seller the URL names: no test here needs x402.org to answer.
    assert.equal(quoted.asked, 1, 'quote reached the seller through the connection it was given');
    assert.match(quoted.out, new RegExp(`price\\s+${price!.replace('.', '\\.')} USDC`));
    assert.ok(quoted.out.toLowerCase().includes(payTo!.toLowerCase()));

    const paid = ran.filter((step) => step.line.startsWith('withanchor fetch '));
    assert.equal(paid.length, 1, 'one payment in the quickstart');
    assert.deepEqual(JSON.parse(paid[0]!.out), { page: 'paid content' });
    assert.match(paid[0]!.err, new RegExp(`paid ${price!.replace('.', '\\.')} USDC`));
    assert.equal(w.chain.transfers, 1);
    assert.equal(w.facilitator.settleCalls, 1);

    const [payment, ...others] = Ledger.read(join(profileDir('test', w.io.env), INIT_LEDGER), networkNamed('base-sepolia'));
    assert.deepEqual(others, []);
    assert.equal(payment!.state, 'completed');
    assert.equal(payment!.request.destination.toLowerCase(), payTo!.toLowerCase());
    assert.equal(payment!.request.amount, '10000');
    assert.equal(payment!.submissions, 1);
  });

  test('what the commands left behind is what the quickstart says, and no secret is in the project or was printed', () => {
    leftBehind(w);
  });
});

describe('the docs quickstart with a seller of its own, from a clone', () => {
  const QUICKSTART = OWN_SELLER;
  const LINES = commands(QUICKSTART);
  // What the real seller script serves, read from its source, so that the stand-in cannot drift from it.
  const sellerPayTo = /const DEFAULT_PAY_TO = '(0x[0-9a-fA-F]{40})';/.exec(SELLER_SOURCE)?.[1];
  const sellerPort = /const DEFAULT_PORT = (\d+);/.exec(SELLER_SOURCE)?.[1];
  const sellerPrice = /'GET \/report': \{\s*accepts: \[\{ scheme: 'exact', price: '(\$[0-9.]+)'/.exec(SELLER_SOURCE)?.[1];
  let w: World;

  before(async () => {
    assert.ok(sellerPayTo && sellerPort && sellerPrice, 'the seller script no longer says what it serves in the form this test reads');
    w = await makeWorld([{ path: '/report', price: sellerPrice, payTo: sellerPayTo, body: { report: 'paid content' } }], `http://localhost:${sellerPort}`);
    // The commands name files as a person does, from the folder they are in.
    process.chdir(w.project);
  });

  after(async () => {
    process.chdir(home);
    await w?.close();
  });

  test('it names every step, in an order that can work', () => {
    checkLines(LINES, QUICKSTART, 'npx @withanchor/cli');
    const at = (start: string) => LINES.findIndex((line) => line.startsWith(start));
    assert.equal(at('npm install'), 0, 'npm install comes first');
    assert.ok(at('npm run seller') >= 0, 'the seller is started');
    assert.ok(at('npm run seller') < at('npx @withanchor/cli fetch '), 'the seller is running before it is asked');
  });

  test('the commands that are not run here are the ones the repository has', () => {
    const root = JSON.parse(read('package.json'));
    assert.match(root.scripts.seller, /examples\/live\/seller\.ts$/);
    const cli = JSON.parse(read('packages', 'cli', 'package.json'));
    // `npx @withanchor/cli` and `withanchor` run this package's one command, whose entry point loads `run.ts`, which hands its arguments to `runCli`.
    assert.equal(cli.bin.withanchor, './src/main.ts');
    assert.match(read('packages', 'cli', 'src', 'main.ts'), /import\('\.\/run\.ts'\)/);
    assert.match(read('packages', 'cli', 'src', 'run.ts'), /await runCli\(process\.argv\.slice\(2\), \{/);
    // The seller the quickstart starts listens where the quickstart's URL points.
    const urls = LINES.filter((line) => line.startsWith('npx @withanchor/cli fetch ')).map((line) => line.split(/\s+/)[3]!);
    assert.ok(urls.length > 0);
    for (const url of urls) assert.ok(url.startsWith(`http://localhost:${sellerPort}/`), `${url} is not the local seller, and this test asks nothing else`);
  });

  test('run as written in a clean folder, the commands end in one payment to the seller', async () => {
    assert.deepEqual(readdirSync(w.project), [], 'the folder is clean');
    const ran = await runAll(w, LINES, (args) => {
      // Never a request to anywhere but the local seller.
      if (args[0] === 'fetch') assert.ok(args[1]!.startsWith(`http://localhost:${sellerPort}/`), args.join(' '));
    });

    // The signer was started once, by the line that starts it.
    assert.equal(w.signersStarted(), 1);

    // The last command printed what the seller sells.
    const paid = ran.filter((step) => step.line.startsWith('npx @withanchor/cli fetch '));
    assert.equal(paid.length, 1, 'one payment in the quickstart');
    assert.deepEqual(JSON.parse(paid[0]!.out), { report: 'paid content' });
    assert.match(paid[0]!.err, /paid 0\.01 USDC/);
    assert.ok(paid[0]!.err.includes(sellerPayTo!));

    // One transfer and one settlement.
    assert.equal(w.chain.transfers, 1);
    assert.equal(w.facilitator.settleCalls, 1);

    // One payment in the ledger the settings name, to the seller, confirmed by the chain.
    const [payment, ...others] = Ledger.read(join(profileDir('test', w.io.env), INIT_LEDGER), networkNamed('base-sepolia'));
    assert.deepEqual(others, []);
    assert.equal(payment!.state, 'completed');
    assert.equal(payment!.request.destination.toLowerCase(), sellerPayTo!.toLowerCase());
    assert.equal(payment!.request.amount, '10000');
    assert.equal(payment!.request.resource, `http://localhost:${sellerPort}/report`);
    assert.equal(payment!.submissions, 1);
  });

  test('what the commands left behind is what the quickstart says, and no secret is in the project or was printed', () => {
    leftBehind(w);
  });
});
