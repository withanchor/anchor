/**
 * The quickstart in the README is run here, line by line, as it is written.
 *
 * Every command line in the fenced blocks of the "Quickstart" section is
 * read from the README and run in a clean temporary folder, in order,
 * through to a payment. If the README changes a command, this test runs the
 * new one. If it adds a command this test does not know, the test fails.
 *
 * What stands in for what, because a test has no terminal, no faucet and no
 * network:
 *
 *   the person                     passphrases made up for the run, typed by the test
 *   `npx @withanchor/cli <args>`   `runCli(<args>)` in this process: the function the
 *                                  command's entry point calls with the same arguments
 *   `npx @withanchor/cli signer`   the signer started in this process on a port of its
 *                                  own. The default port may belong to a real signer
 *   the faucet                     nothing: the fake chain does not look at balances
 *   `npm run seller`       not run. That seller settles through a real
 *                          facilitator on a real test network. A local seller
 *                          with the same route, price, port and recipient,
 *                          read from the seller's own source, stands in, with
 *                          a fake facilitator and a fake chain behind it
 *   `npm install`          not run. The tests run in a tree that is installed
 *
 * So this shows that the commands, with the files and defaults each of them
 * leaves for the next, add up to one payment. It does not show the real
 * facilitator, the real chain or the faucet.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseEnv } from 'node:util';
import { Ledger } from '@withanchor/core';
import { KEYSTORE_FILE, stateDir } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { FAUCET_URL, INIT_LEDGER, runCli } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const README = readFileSync(join(REPO, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const SELLER_SOURCE = readFileSync(join(REPO, 'examples', 'live', 'seller.ts'), 'utf8');
const home = process.cwd();

/** The section under a `## ` heading, up to the next one. */
function section(title: string): string {
  const lines = README.split('\n');
  const start = lines.indexOf(`## ${title}`);
  assert.ok(start >= 0, `the README has no "## ${title}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return rest.slice(0, end < 0 ? rest.length : end).join('\n');
}

/** The command lines in the section's fenced `bash` blocks, in order. Comments and empty lines are not commands. */
function commands(text: string): string[] {
  const found: string[] = [];
  let open: string | undefined;
  for (const line of text.split('\n')) {
    if (open === undefined && line.startsWith('```')) open = line.slice(3).trim();
    else if (open !== undefined && line === '```') open = undefined;
    else if (open === 'bash' && line.trim() !== '' && !line.trim().startsWith('#')) found.push(line.trim());
  }
  assert.equal(open, undefined, 'a fenced block in the quickstart is not closed');
  return found;
}

/** Lines of the quickstart that are not run here, and why. Anything else that is not `npx @withanchor/cli ...` fails the test. */
const NOT_RUN: Record<string, string> = {
  'npm install': 'the tests run in a tree that is installed already',
  'npm run seller': 'it settles through a real facilitator; a local seller with the same route stands in',
};

// What the real seller script serves, read from its source, so that the stand-in cannot drift from it.
const sellerPayTo = /const DEFAULT_PAY_TO = '(0x[0-9a-fA-F]{40})';/.exec(SELLER_SOURCE)?.[1];
const sellerPort = /const DEFAULT_PORT = (\d+);/.exec(SELLER_SOURCE)?.[1];
const sellerPrice = /'GET \/report': \{\s*accepts: \[\{ scheme: 'exact', price: '(\$[0-9.]+)'/.exec(SELLER_SOURCE)?.[1];

const QUICKSTART = section('Quickstart');
const LINES = commands(QUICKSTART);

let w: World;
const ran: { line: string; code: number; out: string; err: string }[] = [];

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

test('the quickstart names every step, in an order that can work', () => {
  const at = (start: string) => LINES.findIndex((line) => line.startsWith(start));
  const steps = ['npm install', 'npx @withanchor/cli init', 'npx @withanchor/cli policy create ', 'npx @withanchor/cli signer', 'npm run seller', 'npx @withanchor/cli fetch '];
  for (const step of steps) assert.ok(at(step) >= 0, `the quickstart has no "${step.trim()}" line`);
  assert.equal(at('npm install'), 0, 'npm install comes first');
  assert.ok(at('npx @withanchor/cli init') < at('npx @withanchor/cli policy create '), 'init comes before the rule: it makes the key the rule is signed with');
  assert.ok(at('npx @withanchor/cli policy create ') < at('npx @withanchor/cli signer'), 'the rule comes before the signer');
  assert.ok(at('npx @withanchor/cli signer') < at('npx @withanchor/cli fetch '), 'the signer is running before anything is paid');
  assert.ok(at('npm run seller') < at('npx @withanchor/cli fetch '), 'the seller is running before it is asked');
  // Every line is one this test runs, or one it says it does not run.
  for (const line of LINES) {
    assert.ok(line.startsWith('npx @withanchor/cli ') || line in NOT_RUN, `the quickstart has a command this test does not know how to run: ${line}`);
    // Split on spaces below, which is what a shell does only when there is nothing to quote or expand.
    assert.doesNotMatch(line, /["'`\\$|&;<>(){}*?~]/, `the line needs a shell to read it: ${line}`);
  }
  // The prose says where the test USDC comes from.
  assert.ok(QUICKSTART.includes(FAUCET_URL), 'the quickstart names the faucet');
});

test('the commands that are not run here are the ones the repository has', () => {
  const root = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  assert.match(root.scripts.seller, /examples\/live\/seller\.ts$/);
  const cli = JSON.parse(readFileSync(join(REPO, 'packages', 'cli', 'package.json'), 'utf8'));
  // `npx @withanchor/cli` runs this package's one command, `withanchor`, whose entry point hands its arguments to `runCli`.
  assert.equal(cli.bin.withanchor, './src/main.ts');
  assert.match(readFileSync(join(REPO, 'packages', 'cli', 'src', 'main.ts'), 'utf8'), /await runCli\(process\.argv\.slice\(2\), \{/);
  // The seller the quickstart starts listens where the quickstart's URL points.
  const urls = LINES.filter((line) => line.startsWith('npx @withanchor/cli fetch ')).map((line) => line.split(/\s+/)[3]!);
  assert.ok(urls.length > 0);
  for (const url of urls) assert.ok(url.startsWith(`http://localhost:${sellerPort}/`), `${url} is not the local seller, and this test asks nothing else`);
});

test('run as written in a clean folder, the commands end in one payment to the seller', async () => {
  assert.deepEqual(readdirSync(w.project), [], 'the folder is clean');

  for (const line of LINES) {
    if (line in NOT_RUN) continue;
    assert.ok(line.startsWith('npx @withanchor/cli '), line);
    const args = line.split(/\s+/).slice(2);
    // Never a request to anywhere but the local seller.
    if (args[0] === 'fetch') assert.ok(args[1]!.startsWith(`http://localhost:${sellerPort}/`), line);
    w.out.length = 0;
    w.err.length = 0;
    const code = await runCli(args, w.io);
    ran.push({ line, code, out: w.out.join('\n'), err: w.err.join('\n') });
    assert.equal(code, 0, `${line}\n${w.said.join('\n')}`);
  }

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
  const [payment, ...others] = Ledger.read(join(w.project, INIT_LEDGER), networkNamed('base-sepolia'));
  assert.deepEqual(others, []);
  assert.equal(payment!.state, 'completed');
  assert.equal(payment!.request.destination.toLowerCase(), sellerPayTo!.toLowerCase());
  assert.equal(payment!.request.amount, '10000');
  assert.equal(payment!.request.resource, `http://localhost:${sellerPort}/report`);
  assert.equal(payment!.submissions, 1);
});

test('what the commands left behind is what the quickstart says, and no secret is in the project or was printed', () => {
  for (const file of ['.env', '.gitignore', join('.anchor', 'policy.json'), join('.anchor', 'public-key.pem'), INIT_LEDGER]) {
    assert.ok(existsSync(join(w.project, file)), `${file} is in the project`);
  }
  assert.equal(readdirSync(join(w.project, '.anchor', 'responses')).length, 1, 'the paid response was kept');
  // The wallet is outside the project, in the state folder.
  assert.ok(existsSync(join(stateDir(w.io.env), KEYSTORE_FILE)));
  assert.ok(!stateDir(w.io.env).startsWith(w.project));

  const all = w.said.join('\n');
  assert.ok(!all.includes(RULE_PASSPHRASE) && !all.includes(WALLET_PASSPHRASE));
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
  for (const file of walk(w.project)) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(RULE_PASSPHRASE) && !text.includes(WALLET_PASSPHRASE), file);
    assert.doesNotMatch(text, /PRIVATE KEY/, file);
  }
  // The settings file sets five things, none of them a key.
  const settings = parseEnv(readFileSync(join(w.project, '.env'), 'utf8'));
  assert.deepEqual(Object.keys(settings).sort(), ['ANCHOR_NETWORK', 'ANCHOR_SIGNER_URL', 'LEDGER_PATH', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE']);
  for (const value of Object.values(settings)) assert.doesNotMatch(value ?? '', /[0-9a-fA-F]{64}/);
});
