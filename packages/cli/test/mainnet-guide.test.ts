/**
 * The two guides to real funds. docs/mainnet-by-hand.md, run as written: steps
 * 1, 3, 4 and 5. And of docs/mainnet.md, which leads with `setup --real-funds`:
 * its price, its ledger check and the messages it quotes. Its own command and
 * answers are run in setup-real.test.ts, where a person's computer is at hand.
 *
 * The commands are taken from the guide's code blocks, not retyped here, and
 * changed only where the run must stay on this machine: the folders are made
 * for the run, the seller is a local one on the test network with a fake
 * facilitator, and the signer listens on a free port. The keystore for real
 * funds is made and opened, but no network with real funds is reached, and
 * nothing is signed or paid anywhere. Steps 2 and 6 move real money and are
 * checked by hand.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { parseEnv } from 'node:util';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { runCli, type CliIo } from '@withanchor/cli';
import { Ledger } from '@withanchor/core';
import { loadConfig } from '@withanchor/mcp';
import { runSigner } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, startSeller, type Seller } from '@withanchor/x402/testing';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (name: string) => readFileSync(join(REPO, 'docs', name), 'utf8').replace(/\r\n/g, '\n');
const GUIDE = read('mainnet-by-hand.md');
const LEADS = read('mainnet.md');

const RULE_PASSPHRASE = 'made up for the rule key in this test';
const WALLET_PASSPHRASE = 'made up for the wallet in this test';
const sellerAddress = privateKeyToAccount(generatePrivateKey()).address;

const funds = mkdtempSync(join(tmpdir(), 'guide-real-funds-'));
const project = mkdtempSync(join(tmpdir(), 'guide-project-'));
const home = mkdtempSync(join(tmpdir(), 'guide-funds-home-'));
let shop: Seller;

before(async () => {
  shop = await startSeller(new FakeFacilitator(new FakeChain()), [{ path: '/report', price: '$0.01', payTo: sellerAddress, body: { report: 'the answer is 42' } }]);
});
after(() => shop.close());

/** A step's section of a guide, from its heading to the next. */
function step(n: number, guide = GUIDE): string {
  const start = guide.indexOf(`\n## ${n}. `);
  assert.ok(start >= 0, `the guide has no step ${n}`);
  const end = guide.indexOf('\n## ', start + 1);
  return guide.slice(start, end < 0 ? undefined : end);
}

/** The fenced blocks of a section with this language. */
function blocks(section: string, language: string): string[] {
  return [...section.matchAll(/```([a-z]*)\n([\s\S]*?)```/g)].filter((m) => m[1] === language).map((m) => m[2]!);
}

/** The one `npx @withanchor/cli` command in a section, as arguments, with the run's own places put in. */
function command(section: string, swaps: Array<[string, string]> = []): { env: Record<string, string>; args: string[] } {
  // While this version is a beta, docs/mainnet.md gives every command as the beta's.
  const lines = blocks(section, 'bash').map((block) => block.replace(/\\\n\s*/g, ' ').replaceAll('@withanchor/cli@beta ', '@withanchor/cli ').trim()).filter((line) => line.includes('npx @withanchor/cli '));
  assert.equal(lines.length, 1, `expected one command in:\n${section}`);
  let line = lines[0]!;
  for (const [from, to] of [['~/anchor-real-funds', funds], ...swaps] as Array<[string, string]>) line = line.replaceAll(from, to);
  const [before, after] = line.split('npx @withanchor/cli ');
  const env = Object.fromEntries(before!.trim().split(/\s+/).filter(Boolean).map((pair) => pair.split('=') as [string, string]));
  return { env, args: after!.trim().split(/\s+/) };
}

function io(env: Record<string, string> = {}, line: (question: string) => Promise<string> = async () => ''): { io: CliIo; said: string[] } {
  const said: string[] = [];
  const secret = async (question: string) => (/rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE);
  const cli: CliIo = {
    out: (line) => said.push(line),
    err: (line) => said.push(line),
    terminal: true,
    secret,
    line,
    env,
    cwd: project,
    // The signer, in this process: it is given the same arguments the command line would give it.
    signer: (args) =>
      runSigner([...args, ...(args[0] === 'start' ? ['--port', '0'] : [])], {
        out: (line) => said.push(line),
        secret,
        line: async () => '',
        terminal: true,
        execArgv: ['--disable-sigusr1'],
        env,
        serving: async () => {},
      }),
  };
  return { io: cli, said };
}

/** The lines of a "You should see" block, as patterns: `...` stands for what differs from run to run. */
function shown(block: string): RegExp[] {
  return block
    .trimEnd()
    .split('\n')
    .map((line) => new RegExp(`^${line.split('...').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
}

function sees(said: string[], block: string, what: string): void {
  for (const pattern of shown(block)) assert.ok(said.some((line) => pattern.test(line.replaceAll('\\', '/'))), `${what}: nothing printed matches ${pattern}\n${said.join('\n')}`);
}

let ruleKey = '';

test('step 1: a new wallet for real funds, in a folder of its own', async () => {
  const { args } = command(step(1));
  assert.deepEqual(args.slice(0, 3), ['signer', 'init', '--real-funds']);
  const run = io();
  assert.equal(await runCli(args, run.io), 0, run.said.join('\n'));
  const [expected] = blocks(step(1), 'text');
  // The folder is the run's own; the guide shows its own name for it.
  sees(run.said, expected!.replace('.../anchor-real-funds/', '...'), 'step 1');
  assert.ok(run.said.includes(`keystore   ${join(funds, 'wallet.keystore.json')}`), run.said.join('\n'));
  ruleKey = run.said.find((line) => line.startsWith('rule key'))!.slice('rule key'.length).trim();
  assert.ok(existsSync(join(funds, 'wallet.keystore.json')));
  assert.ok(existsSync(join(funds, 'rule-key.sealed.json')));
  assert.ok(!run.said.join('\n').includes(WALLET_PASSPHRASE) && !run.said.join('\n').includes(RULE_PASSPHRASE));
});

test('step 3: the signer starts with the keystore for real funds, with the setting the guide gives', async () => {
  const { env, args } = command(step(3));
  assert.deepEqual(env, { ALLOW_UNTESTED_NETWORKS: '1' });
  const run = io(env);
  assert.equal(await runCli(args, run.io), 0, run.said.join('\n'));
  const [expected] = blocks(step(3), 'text');
  // The port is the run's own; the guide shows the default.
  sees(run.said, expected!.replace('http://127.0.0.1:4025', 'http://127.0.0.1:...'), 'step 3');
  assert.ok(run.said.some((line) => line === `rule key   ${ruleKey}`), 'the signer obeys the rule key from step 1');
});

let payTo = '';

test('step 4: the price and the recipient, read and nothing paid', async () => {
  // The local seller is on the test network: the guide's network name is swapped for it, and its token in what is shown.
  const { args } = command(step(4), [['https://seller.example/report', `${shop.origin}/report`], ['base-mainnet', 'base-sepolia']]);
  const run = io();
  assert.equal(await runCli(args, run.io), 0, run.said.join('\n'));
  const sepolia = networkNamed('base-sepolia');
  const [expected] = blocks(step(4), 'text');
  const adjusted = expected!
    .replace('base-mainnet (eip155:8453)  REAL FUNDS', `base-sepolia (${sepolia.id})  test network`)
    .replace(networkNamed('base-mainnet').token.address, sepolia.token.address)
    .split('\n')
    .filter((line) => !line.startsWith('untested'))
    .join('\n');
  sees(run.said, adjusted, 'step 4');
  // The guide that leads reads the price with the same command, and shows the same lines.
  assert.deepEqual([command(step(3, LEADS)), blocks(step(3, LEADS), 'text')], [command(step(4)), blocks(step(4), 'text')]);
  payTo = run.said.find((line) => line.startsWith('pay to'))!.slice('pay to'.length).trim();
  assert.equal(payTo, sellerAddress);

  // And on the network the guide names, the token shown is the one listed for it, and the network is proven, as the guide says, with its evidence.
  const mainnet = networkNamed('base-mainnet');
  assert.ok(expected!.includes(mainnet.token.address));
  assert.equal(mainnet.support, 'proven', 'the guide says Base is proven: update it');
  assert.match(GUIDE, /Base is proven: a payment through the signer is recorded in\s+\[evidence\/base-mainnet\.json\]\(evidence\/base-mainnet\.json\)/);
  assert.doesNotMatch(expected!, /^untested/m, 'quote prints no untested line for a proven network');
});

test('step 5: a rule for that seller, signed with the rule key from step 1, and the settings the guide gives start the server', async () => {
  const { args } = command(step(5), [['0xSellerAddressFromStep4', payTo], ['.anchor/', `${join(project, '.anchor')}/`]]);
  const [question, expected] = blocks(step(5), 'text');
  // The one question whose answer shows, as the guide has it, and the answer the guide says to type.
  const asked: string[] = [];
  const answer = /^Type `([\d.]+)`, or what you chose\./m.exec(step(5))![1]!;
  const run = io({}, async (text) => {
    asked.push(text);
    return answer;
  });
  assert.equal(await runCli(args, run.io), 0, run.said.join('\n'));
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.trim(), shown(question!)[0]!);
  assert.ok(run.said.some((line) => line === `rule key       ${ruleKey}`), `the rule is not signed with the key from step 1:\n${run.said.join('\n')}`);
  sees(run.said, expected!.replace(/\.anchor\//g, '...').replace(/\.\.\.\/anchor-real-funds\//, '...'), 'step 5');
  const rule = JSON.parse(readFileSync(join(project, '.anchor', 'policy.json'), 'utf8')) as Record<string, unknown>;
  assert.ok(JSON.stringify(rule).includes(payTo));

  // The settings file the guide shows, with the project's paths, is one the server takes, on the network it names.
  const [settings] = blocks(step(5), 'bash').filter((block) => block.includes('ANCHOR_NETWORK='));
  assert.ok(settings);
  const filled = settings.replaceAll('/whole/path/to/project', project.replaceAll('\\', '/'));
  // Named for its network, like its ledger. `.env.mainnet` is the old file that held a wallet key, before the signer: the guide never names a file of its own so.
  assert.match(GUIDE, /settings file of its own, `\.env\.base-mainnet`/);
  assert.doesNotMatch(GUIDE, /\.env\.mainnet/);
  writeFileSync(join(project, '.env.base-mainnet'), filled);
  const config = loadConfig(parseEnv(filled), home);
  assert.equal(config.network.name, 'base-mainnet');
  assert.equal(config.ledgerPath, join(home, 'base-mainnet.ledger.jsonl'));
  assert.doesNotMatch(filled, /KEY=0x|PRIVATE|PASSPHRASE|LEDGER_PATH/);
  // Without the setting the guide explains, it starts on Base, which is proven, and on a network that is not, it does not.
  const without = filled.replace('ALLOW_UNTESTED_NETWORKS=1\n', '');
  assert.notEqual(without, filled);
  assert.equal(loadConfig(parseEnv(without), home).network.name, 'base-mainnet');
  assert.throws(() => loadConfig(parseEnv(without.replace('ANCHOR_NETWORK=base-mainnet', 'ANCHOR_NETWORK=arbitrum-one')), home), /untested/);
});

function ledgerWith(state: 'completed' | 'unknown'): string {
  const path = join(mkdtempSync(join(tmpdir(), 'guide-ledger-')), 'base-mainnet.ledger.jsonl');
  const ledger = new Ledger(path, networkNamed('base-mainnet'));
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'agent', destination: sellerAddress, amount: '10000', asset: 'USDC' });
  ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_agent', policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  ledger.transition(id, state, 'reported', state === 'completed' ? { providerRef: '0xpaid' } : {});
  ledger.close();
  return path;
}

test('docs/mainnet.md, step 5: the ledger check reads as the guide says, and exit code 3 means a payment is still open', async () => {
  const { args: shown } = command(step(5, LEADS));
  assert.deepEqual(shown, ['ledger', 'check', '--profile', 'base-mainnet']);
  // By its file here, and never by the profile: that would look for the ledger of whoever runs the tests.
  const args = ['ledger', 'check', ledgerWith('completed')];
  const run = io();
  assert.equal(await runCli(args, run.io), 0, run.said.join('\n'));
  assert.ok(step(5, LEADS).includes('`needs recovery  none`'));
  assert.ok(run.said.some((line) => line.trim() === 'needs recovery  none'), run.said.join('\n'));
  assert.ok(step(5, LEADS).includes('Exit code 3'));
  const open = io();
  assert.equal(await runCli(['ledger', 'check', ledgerWith('unknown')], open.io), 3, open.said.join('\n'));
});

test('docs/mainnet.md, step 7: what the guide quotes is what the software says', () => {
  const section = step(7, LEADS);
  const sources = ['packages/mcp/src/ledgers.ts', 'packages/core/src/policy.ts', 'packages/mcp/src/responses.ts', 'packages/mcp/src/service.ts']
    .map((file) => readFileSync(join(REPO, file), 'utf8'))
    .join('\n')
    .replace(/'\s*\+\s*\n\s*'/g, '');
  const quoted = [...section.matchAll(/"([^"]{12,})"/g)].map((m) => m[1]!.replace(/\s+/g, ' '));
  assert.ok(quoted.length >= 2, 'the guide quotes the messages');
  for (const text of quoted) {
    for (const piece of text.split(' ... ')) assert.ok(sources.includes(piece), `the guide quotes "${piece}", which the software does not say`);
  }
  assert.ok(section.includes('Nothing removes it for you') && sources.includes('Nothing removes it for you'));
  assert.ok(section.includes('`incomplete: true`') && sources.includes('incomplete: true'));
  // An unknown payment is settled by the chain, never by paying again.
  assert.match(section, /\*\*Send nothing\.\*\*/);
});

test('docs/mainnet.md leads with the one command, says what can be lost and what was never done, and leads to the guide by hand', () => {
  const flat = LEADS.replace(/\s+/g, ' ');
  assert.match(blocks(LEADS, 'bash')[0]!.trim(), /^npx @withanchor\/cli(@beta)? setup --real-funds$/);
  assert.match(flat, /What you can lose is everything the rules you sign allow, up to all the wallet holds\./);
  assert.match(flat, /Several rules add up, and nothing limits their sum\./);
  assert.match(flat, /Nobody has paid real money with a wallet this command made\./);
  assert.ok(LEADS.includes('](mainnet-by-hand.md)') && GUIDE.includes('](mainnet.md)'), 'the two guides link each other');
  // The guide each message of the command line points to, and where that guide says it: by hand, and on another network.
  assert.match(LEADS, /^## By hand, and on other networks$/m);
  assert.doesNotMatch(LEADS, /\.env\.mainnet/);
});
