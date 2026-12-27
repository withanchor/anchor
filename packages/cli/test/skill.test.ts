/**
 * SKILL.md, the page an agent is given to set Anchor up, followed here from
 * an empty folder.
 *
 * Two parts are played. The person runs the three commands the page hands
 * to them, read from the page, in a folder of their own. Then the agent
 * runs every command the page gives to the agent, read from the page, in
 * another folder that is empty, and ends with a working quote from the
 * payment server its tool would start.
 *
 * What the agent never does, and how that is known here:
 *
 *   prompts for a passphrase   it has no terminal, and a question put to it fails the test
 *   reads a key file           the sealed wallet and the sealed rule key are taken off the
 *                              disk before the agent starts, and everything still works
 *   signs a rule               the signed rule is the same bytes afterwards, and none of
 *                              the agent's lines is a command the page keeps for the person
 *
 * Real: the commands, the signer, the payment server as a process of its
 * own, the official MCP client. Stand-ins: the seller is local, with a fake
 * facilitator and a fake chain; the person's state folder is a made-up one;
 * `npm install -g` and `node --version` are not run.
 *
 * The page also has a part for real funds, which replaces the three
 * commands of the hand-over when the person asks for it. It is not followed
 * here: nothing in a test makes a wallet for real funds. What is held of it
 * is who runs what: every command in it is the person's, the one line it
 * gives the agent only prints, and the agent cannot write the entry that
 * would let it pay real funds. Its commands and facts are checked against
 * the guide and the code in site/test/skill.test.ts.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { KEYSTORE_FILE, RULE_KEY_FILE, stateDir } from '@withanchor/signer';
import { AGENT_TOOLS, cliVersion, profileDir, runCli, type CliIo } from '../src/index.ts';
import { makeWorld, type World } from './world.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const SKILL = readFileSync(join(REPO, 'site', 'public', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');

/** The commands only a person runs: each asks for a passphrase. */
const THE_PERSONS = [/^withanchor setup\b/, /^withanchor init\b/, /^withanchor signer\b/, /^withanchor policy create\b/, /^withanchor rule\b/, /^withanchor allow\b/, /^withanchor approve\b/, /^withanchor resume\b/];

/** The part of the hand-over that is for real funds: a section of its own here, up to the next `## `. */
const REAL_FUNDS_PART = '### If the person asks for real funds';

/** The page's sections, by `## ` heading, each with the command lines in its fenced blocks. */
function sections(): Map<string, { text: string; commands: string[] }> {
  const found = new Map<string, { text: string; commands: string[] }>();
  let title = '';
  let open = false;
  for (const line of SKILL.split('\n')) {
    if (!open && (line.startsWith('## ') || line === REAL_FUNDS_PART)) title = line.replace(/^#+ /, '').trim();
    const at = found.get(title) ?? { text: '', commands: [] };
    found.set(title, at);
    at.text += `${line}\n`;
    if (line.trim().startsWith('```')) open = !open;
    else if (open && line.trim() !== '') at.commands.push(line.trim());
  }
  assert.equal(open, false, 'a fenced block in SKILL.md is not closed');
  return found;
}

const PAGE = sections();
const titled = (start: string) => {
  const title = [...PAGE.keys()].find((key) => key.startsWith(start));
  assert.ok(title !== undefined, `SKILL.md has no section "${start}"`);
  return PAGE.get(title)!;
};
const HAND_OVER = titled('Step 3');
const REAL_FUNDS = titled(REAL_FUNDS_PART.slice(4));
/** Every command line outside the hand-over and its part for real funds: the agent's. */
const ALL_AGENTS_LINES = [...PAGE.entries()].filter(([, section]) => section !== HAND_OVER && section !== REAL_FUNDS).flatMap(([, section]) => section.commands);
/** The settings file the part for real funds has the person write. An agent's line that names it is for real funds, and is not on the path followed here. */
const REAL_FUNDS_SETTINGS = '.env.base-mainnet';
const AGENTS_LINES = ALL_AGENTS_LINES.filter((line) => !line.includes(REAL_FUNDS_SETTINGS));
const AGENTS_REAL_FUNDS_LINES = ALL_AGENTS_LINES.filter((line) => line.includes(REAL_FUNDS_SETTINGS));

/** Agent lines that are not run here, and why. Any other line that is not the command fails the test. */
const NOT_RUN: { line: RegExp; why: string }[] = [
  { line: /^node --version$/, why: 'the tests are running on it' },
  // While this version is a beta the page installs npm's beta tag: a plain install gives the older release, which the page does not describe.
  { line: new RegExp(`^npm install -g @withanchor/cli${cliVersion().includes('-beta.') ? '@beta' : ''}$`), why: 'the tests run this tree\'s command, which is the one that line installs' },
  { line: /^node -e "fetch\('http:\/\/127\.0\.0\.1:4025\/v1\/info'\)/, why: 'the default port may belong to a real signer: the same address on the test signer is asked instead' },
];

const seller = privateKeyToAccount(generatePrivateKey()).address;
let w: World;
let agentFolder: string;
let agent: CliIo;
const asked: string[] = [];

const filesUnder = (dir: string, prefix = ''): string[] =>
  !existsSync(dir) ? [] : readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));

before(async () => {
  w = await makeWorld([{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'paid content' } }]);
  agentFolder = mkdtempSync(join(tmpdir(), 'cli-agent-'));
  // The agent: the same account on the same machine, no terminal, and nobody to answer a question.
  const refuse = async (question: string) => {
    asked.push(question);
    throw new Error(`the agent was asked: ${question}`);
  };
  agent = { ...w.io, cwd: agentFolder, terminal: false, secret: refuse, line: refuse, signer: async () => assert.fail('the agent started a signer') };
});

after(async () => {
  await w?.close();
});

test('the page keeps the commands that ask for a passphrase for the person, and gives the agent none of them', () => {
  assert.deepEqual(
    HAND_OVER.commands.map((line) => line.split(' ').slice(0, 3).join(' ').replace(/ --.*$/, '')),
    ['withanchor init', 'withanchor policy create', 'withanchor signer'],
    'the hand-over is init, the rule, the signer, in that order',
  );
  assert.ok(AGENTS_LINES.length > 0);
  for (const line of AGENTS_LINES) {
    assert.ok(!THE_PERSONS.some((command) => command.test(line)), `the page has the agent run: ${line}`);
    assert.ok(line.startsWith('withanchor ') || NOT_RUN.some((not) => not.line.test(line)), `the page has a line for the agent that this test does not know: ${line}`);
  }
  // Every command the page keeps for the person is named in its rules.
  const rules = titled('Rules you must keep').text;
  for (const command of ['withanchor setup', 'withanchor init', 'withanchor signer init', 'withanchor signer', 'withanchor policy create', 'withanchor rule', 'withanchor allow', 'withanchor approve', 'withanchor resume']) {
    assert.ok(rules.replace(/\s+/g, ' ').includes(`\`${command.replace(/\s+/g, ' ')}\``), `the rules do not name ${command}`);
  }
});

test('the part for real funds gives the agent nothing that signs, writes or pays: its commands are the person\'s, and the agent\'s one line only prints', async () => {
  // In the part itself: the person's commands, the options of the person's `policy create`, and the lines of the settings file the person writes.
  const persons = REAL_FUNDS.commands.filter((line) => THE_PERSONS.some((command) => command.test(line)));
  assert.deepEqual(persons.map((line) => line.split(' ').slice(0, 3).join(' ')), ['withanchor signer init', 'withanchor signer start'], 'the person makes the wallet for real funds and starts its signer');
  for (const line of REAL_FUNDS.commands) {
    assert.ok(persons.includes(line) || /^--signing-key \S+ --public-key \S+ --out \S+$/.test(line) || /^[A-Z_]+=\S+$/.test(line), `the part for real funds has a line this test does not know: ${line}`);
  }
  const settings = REAL_FUNDS.commands.filter((line) => /^[A-Z_]+=/.test(line));
  assert.ok(settings.includes('ANCHOR_NETWORK=base-mainnet'));
  assert.ok(REAL_FUNDS.text.includes(`\`${REAL_FUNDS_SETTINGS}\``), 'the part names the settings file');

  // Outside it, the agent has one line for real funds: the entry, shown and not written.
  assert.deepEqual(AGENTS_REAL_FUNDS_LINES, [`withanchor mcp install claude-code --env ${REAL_FUNDS_SETTINGS} --print`]);
  const args = AGENTS_REAL_FUNDS_LINES[0]!.split(/\s+/).slice(1);

  // The agent, in a folder where the person has written those settings as the page gives them. No terminal, and a question fails.
  const folder = mkdtempSync(join(tmpdir(), 'cli-agent-real-'));
  writeFileSync(join(folder, REAL_FUNDS_SETTINGS), `${settings.join('\n').replaceAll('/whole/path/to/project', folder.replaceAll('\\', '/'))}\n`);
  const questions: string[] = [];
  const refuse = async (question: string) => {
    questions.push(question);
    throw new Error(`the agent was asked: ${question}`);
  };
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { ...w.io, cwd: folder, terminal: false, secret: refuse, line: refuse, out: (text) => out.push(text), err: (text) => err.push(text), signer: async () => assert.fail('the agent started a signer') };

  // The line as written prints the entry and the warning the page quotes, and writes nothing.
  assert.equal(await runCli(args, io), 0, [...out, ...err].join('\n'));
  assert.ok(out.some((line) => line.trim().startsWith('REAL FUNDS')), `--print says the settings are for real funds:\n${out.join('\n')}`);
  assert.deepEqual(filesUnder(folder), [REAL_FUNDS_SETTINGS], '--print changed nothing');

  // The same line without --print, which the page keeps for the person: for the agent it writes nothing, and says why.
  out.length = 0;
  assert.notEqual(await runCli(args.filter((arg) => arg !== '--print'), io), 0, 'an agent wrote the entry for real funds');
  assert.match([...out, ...err].join('\n'), /Nothing was written\. Run this at a terminal/);
  assert.deepEqual(filesUnder(folder), [REAL_FUNDS_SETTINGS], 'no entry was written');
  assert.deepEqual(questions, [], 'and the agent was not asked to type the network\'s name');
  // The page says so, in the words the command asks a person with.
  const step4 = titled('Step 4').text.replace(/\s+/g, ' ');
  assert.match(step4, /Do not run it without `--print` yourself/);
  assert.match(step4, /types the network's name, `base-mainnet`, when asked/);
});

test('the page says where things are now: the person\'s own state folder, found from any folder', () => {
  const flat = (text: string) => text.replace(/\s+/g, ' ');
  // The person's commands are not tied to the folder the agent works in.
  assert.match(flat(HAND_OVER.text), /in any folder/);
  assert.doesNotMatch(flat(SKILL), /settings to `\.env` in this folder/);
  assert.doesNotMatch(flat(SKILL), /were run in this project folder/);
  // What the agent must not open is named where it is.
  const rules = flat(titled('Rules you must keep').text);
  assert.match(rules, /settings\.env/);
  assert.match(rules, /state folder/);
  // The tools the page lists are the ones `mcp install` knows.
  for (const tool of AGENT_TOOLS) assert.ok(SKILL.includes(`\`${tool.id}\``), `the page does not list ${tool.id}`);
});

test('followed from an empty folder, the page ends with a working quote, and the agent never meets a passphrase, a key file or a rule to sign', { timeout: 120_000 }, async () => {
  // 1. The person, at their own terminal, in a folder of their own: the three lines of the hand-over, as written,
  //    but for the address the rule pays, which is this test's seller.
  const persons = mkdtempSync(join(tmpdir(), 'cli-person-'));
  const home = process.cwd();
  process.chdir(persons);
  try {
    for (const line of HAND_OVER.commands) {
      const args = line.split(/\s+/).slice(1).map((arg) => (/^0x[0-9a-fA-F]{40}$/.test(arg) ? seller : arg));
      assert.equal(await runCli(args, { ...w.io, cwd: persons }), 0, `${line}\n${w.said.join('\n')}`);
    }
  } finally {
    process.chdir(home);
  }
  assert.equal(w.signersStarted(), 1);

  // 2. From here on no sealed key is on the disk. The signer that is running holds the wallet; nothing else needs either.
  const keys = stateDir(w.io.env);
  const away = mkdtempSync(join(tmpdir(), 'cli-keys-away-'));
  for (const file of [KEYSTORE_FILE, RULE_KEY_FILE]) {
    assert.ok(existsSync(join(keys, file)), `${file} was made by the person's init`);
    renameSync(join(keys, file), join(away, file));
  }
  const profile = profileDir('test', w.io.env);
  const rule = readFileSync(join(profile, 'policy.json'));

  // 3. The agent, in an empty folder: every line the page gives it, in order.
  w.said.length = 0;
  let installLine: string | undefined;
  for (const line of AGENTS_LINES) {
    if (NOT_RUN.some((not) => not.line.test(line))) continue;
    w.out.length = 0;
    const args = line.split(/\s+/).slice(1);
    assert.equal(await runCli(args, agent), 0, `${line}\n${w.said.join('\n')}`);
    if (args[0] === '--version') assert.equal(w.out.join('\n').trim(), cliVersion());
    if (args[0] === 'mcp' && args[1] === 'install') {
      installLine = line;
      assert.ok(args.includes('--print'), 'the page shows the person what would change before changing it');
      assert.ok(w.out.join('\n').includes(join(profile, 'settings.env')), `--print says which settings the entry uses:\n${w.out.join('\n')}`);
      assert.deepEqual(filesUnder(agentFolder), [], '--print changed nothing');
    }
  }
  assert.ok(installLine !== undefined, 'the page has the agent add the payment server to its tool');

  // "When the person agrees, run the same command without --print."
  assert.equal(await runCli(installLine.split(/\s+/).slice(1).filter((arg) => arg !== '--print'), agent), 0, w.said.join('\n'));
  assert.deepEqual(filesUnder(agentFolder), ['.mcp.json']);
  const entry = JSON.parse(readFileSync(join(agentFolder, '.mcp.json'), 'utf8')).mcpServers.anchor as { command: string; args: string[] };
  assert.deepEqual([entry.command, ...entry.args.slice(0, 2)], ['npx', '-y', `@withanchor/cli@${cliVersion()}`]);
  assert.deepEqual(entry.args.slice(2), ['mcp', '--env', join(profile, 'settings.env')], 'the entry names the settings by their whole path, so the tool can start it from any folder');

  // The signer answers what the page's check asks, and nothing secret is in it.
  const info = (await (await fetch(`${w.io.env.ANCHOR_SIGNER_URL}/v1/info`)).json()) as Record<string, unknown>;
  assert.match(String(info.address), /^0x[0-9a-fA-F]{40}$/);
  // The wallet's address, its networks, the fingerprint of the rule's public key, and whether funds are real. No key.
  assert.deepEqual(Object.keys(info).sort(), ['address', 'networks', 'realFunds', 'ruleKey']);

  // 4. The agent's tool starts the entry: this tree's command in place of the published one, with the entry's own arguments,
  //    in the folder the agent works in. Then the page's last step: the three tools, and a quote.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, ...entry.args.slice(2)],
    cwd: agentFolder,
    env: { LOCALAPPDATA: w.own, XDG_STATE_HOME: w.own, ANCHOR_SIGNER_URL: w.io.env.ANCHOR_SIGNER_URL!, RPC_URL: 'http://127.0.0.1:9', RECOVER_EVERY_SECONDS: '1' },
    stderr: 'pipe',
  });
  let log = '';
  transport.stderr!.on('data', (chunk) => (log += chunk));
  const client = new Client({ name: 'an-agent-tool', version: '0.0.0' });
  try {
    await client.connect(transport).catch((error) => assert.fail(`the payment server did not start: ${error.message}\n${log}`));
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ['quote', 'pay', 'read']);
    const quoted = (await client.callTool({ name: 'quote', arguments: { url: `${w.shop.origin}/report` } })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.notEqual(quoted.isError, true, quoted.content[0]!.text);
    const quote = quoted.content[0]!.text;
    assert.match(quote, /0\.01/, quote);
    assert.ok(quote.toLowerCase().includes(seller.toLowerCase()), quote);
  } finally {
    await client.close();
  }

  // What the agent never did.
  assert.deepEqual(asked, [], 'the agent was never asked for anything');
  assert.deepEqual(readFileSync(join(profile, 'policy.json')), rule, 'the signed rule is as the person left it');
  for (const file of [KEYSTORE_FILE, RULE_KEY_FILE]) assert.equal(existsSync(join(keys, file)), false, `${file} was off the disk the whole time`);
  assert.equal(w.chain.transfers, 0, 'a quote pays nothing');
  assert.deepEqual(filesUnder(agentFolder), ['.mcp.json'], 'the payment server wrote nothing in the folder it was started in');
  assert.deepEqual(filesUnder(persons), [], 'and the person\'s folder holds nothing either');
});
