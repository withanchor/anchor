/**
 * SKILL.md, the file an agent reads to set Anchor up, checked against the
 * code: every command it shows is one the CLI has, with options the command
 * takes; every tool id is one `mcp install` knows; every field and message
 * it tells the agent to look for is one the payment server gives; the
 * commands it keeps for the person are the ones that need a person, one of
 * which is the hand-over; and its part for real funds is the guide's
 * (docs/mainnet.md), which tests of their own follow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIST, REPO, SITE, page } from './html.ts';
import { claims } from '../src/data/claims.ts';
import { installTag as INSTALL_TAG } from '../src/data/install.ts';
import { CLI_USAGE } from '../../packages/cli/src/cli.ts';
import { AGENT_TOOLS } from '../../packages/cli/src/mcp.ts';
import { FAUCET_URL, INIT_NETWORK } from '../../packages/cli/src/init.ts';
import { DEFAULT_RULE } from '../../packages/cli/src/rule-terms.ts';
import { REAL_SIGNER_PORT } from '../../packages/cli/src/setup-real.ts';
import { toolDefinitions } from '../../packages/mcp/src/tools.ts';
import { DEFAULT_SIGNER_PORT, listen } from '../../packages/signer/src/http.ts';
import { NETWORKS, networkNamed } from '../../packages/x402/src/networks.ts';

const SOURCE = join(SITE, 'public', 'SKILL.md');
const raw = readFileSync(SOURCE, 'utf8');
// Read with LF line ends, whatever git checked it out with.
const skill = raw.replace(/\r\n/g, '\n');
const source = (path: string) => readFileSync(join(REPO, path), 'utf8');

/** A code block, also one indented in a list. */
const BLOCK = /^ *```\n([\s\S]*?)^ *```/gm;

/** Every command the file shows: each line of a code block, and each `withanchor ...` in backticks. */
const commands = [
  ...[...skill.matchAll(BLOCK)].flatMap((block) => block[1]!.split('\n')),
  ...[...skill.matchAll(/`(withanchor [^`]+)`/g)].map((inline) => inline[1]!),
]
  .map((line) => line.trim())
  .filter((line) => line.startsWith('withanchor'));

/** Where each command's options are read, and how the command is named in CLI_USAGE. */
const COMMANDS: Record<string, string> = {
  setup: 'packages/cli/src/setup.ts',
  'setup --real-funds': 'packages/cli/src/setup-real.ts',
  init: 'packages/cli/src/init.ts',
  'policy create': 'packages/cli/src/policy.ts',
  policy: 'packages/cli/src/policy.ts',
  rule: 'packages/cli/src/rule.ts',
  allow: 'packages/cli/src/allow.ts',
  signer: 'packages/signer/src/commands.ts',
  'signer init': 'packages/signer/src/commands.ts',
  'signer start': 'packages/signer/src/commands.ts',
  'signer stop': 'packages/cli/src/signer-stop.ts',
  quote: 'packages/cli/src/quote.ts',
  fetch: 'packages/cli/src/fetch.ts',
  approve: 'packages/cli/src/approve.ts',
  pause: 'packages/cli/src/pause.ts',
  resume: 'packages/cli/src/pause.ts',
  status: 'packages/cli/src/status.ts',
  receipt: 'packages/cli/src/receipt.ts',
  'mcp install': 'packages/cli/src/mcp.ts',
};

/** The commands that need a person at a terminal, because they ask for a passphrase. */
const THE_PERSONS = ['withanchor setup', 'withanchor init', 'withanchor signer init', 'withanchor signer', 'withanchor policy create', 'withanchor rule', 'withanchor allow', 'withanchor approve', 'withanchor resume'];

test('the built site serves SKILL.md at /SKILL.md, as plain text, unchanged', () => {
  assert.equal(readFileSync(join(DIST, 'SKILL.md'), 'utf8'), raw);
  const vercel = JSON.parse(readFileSync(join(SITE, 'vercel.json'), 'utf8'));
  const rule = vercel.headers.find((entry: { source: string }) => entry.source === '/SKILL.md');
  assert.deepEqual(rule?.headers, [{ key: 'Content-Type', value: 'text/plain; charset=utf-8' }]);
  // The landing page sends agents to it.
  assert.ok(page('/').includes('set up https://withanchor.dev/SKILL.md'));
  // An agent reads the front matter to know when to use it.
  assert.match(skill, /^---\nname: anchor-setup\ndescription: .+\n---\n/);
});

test('every command SKILL.md shows is one the CLI has, with options it takes, and no placeholder', () => {
  assert.ok(commands.length >= 10, `read ${commands.length} commands`);
  for (const command of commands) {
    const words = command.split(/\s+/);
    if (words[1] === '--version') {
      assert.match(CLI_USAGE, /^  --version /m);
      continue;
    }
    const real = command.startsWith('withanchor setup --real-funds');
    const name = real ? 'setup --real-funds' : words[2] && /^[a-z]+$/.test(words[2]) ? `${words[1]} ${words[2]}` : words[1]!;
    assert.ok(name in COMMANDS, `"${command}": SKILL.md shows a command this test does not know, ${name}`);
    assert.match(CLI_USAGE, new RegExp(`^  ${name.split(' ')[0]}( |$)`, 'm'), `"${command}": the CLI has no "${name}"`);
    if (name === 'signer init') assert.ok(CLI_USAGE.includes('"withanchor signer init"'));
    const options = source(COMMANDS[name]!);
    for (const option of command.match(/--[a-z-]+/g) ?? []) {
      assert.ok(options.includes(`'${option}'`), `"${command}": ${name} takes no ${option}`);
    }
    assert.doesNotMatch(command, /<[^>]*>|\.\.\./, `"${command}" has a placeholder in it`);
  }
});

test('every mcp install command names a tool it knows, and the list of ids is the whole list', () => {
  const installs = commands.filter((command) => command.startsWith('withanchor mcp install '));
  assert.ok(installs.length >= 1);
  for (const command of installs) {
    const id = command.split(' ')[3]!;
    assert.ok(AGENT_TOOLS.some((tool) => tool.id === id), `mcp install has no tool "${id}"`);
  }
  const list = skill.match(/Find your own tool's id in this list:\n\n([\s\S]*?)\n\n/)![1]!;
  const ids = [...list.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]!).sort();
  assert.deepEqual(ids, AGENT_TOOLS.map((tool) => tool.id).sort());
});

test('the commands SKILL.md keeps for the person are the ones that ask for a passphrase, and it never tells the agent to run them', () => {
  // Each of them refuses to go on without a terminal.
  for (const path of ['packages/cli/src/setup.ts', 'packages/cli/src/setup-real.ts', 'packages/cli/src/init.ts', 'packages/cli/src/policy.ts', 'packages/cli/src/rule.ts', 'packages/cli/src/allow.ts', 'packages/cli/src/approve.ts', 'packages/cli/src/pause.ts', 'packages/signer/src/commands.ts']) {
    assert.match(source(path), /terminal/, `${path} has no terminal check`);
  }
  const rule = skill.match(/2\. \*\*Never run the person's commands\.\*\*([\s\S]*?)\n\d\./)![1]!;
  for (const command of THE_PERSONS) assert.ok(rule.includes(`\`${command}\``), `the rule does not name ${command}`);
  for (const words of ['passphrase', 'pipe input', 'fake a terminal']) assert.ok(skill.includes(words), `the rules do not say "${words}"`);
  for (const file of ['`.env`', '`.anchor/`', 'keystore', '`*.ledger.jsonl`']) assert.ok(skill.includes(file), `the rules do not name ${file}`);
  // The person's commands are shown in Step 3, which says not to run them, and nowhere as something to run.
  const step3 = skill.slice(skill.indexOf('## Step 3'), skill.indexOf('## Step 4'));
  assert.ok(step3.replace(/\s+/g, ' ').includes('The person runs one command at their own terminal. Do not run it.'));
  const elsewhere = skill.slice(skill.indexOf('## Step 4'));
  for (const block of elsewhere.matchAll(BLOCK)) {
    for (const command of THE_PERSONS) assert.ok(!block[1]!.split('\n').some((line) => line.trim() === command || line.trim().startsWith(`${command} `)), `${command} is in a code block after Step 3`);
  }
});

test("the payment server's tools, fields and messages are the ones SKILL.md tells the agent to read", () => {
  const service = { unit: { label: 'USDC' } } as unknown as Parameters<typeof toolDefinitions>[0];
  const definitions = toolDefinitions(service);
  assert.deepEqual(definitions.map((tool) => tool.name), [...claims.mcpTools]);
  assert.ok(skill.includes('three tools: `quote`, `pay` and `read`'));
  const pay = definitions.find((tool) => tool.name === 'pay')!;
  for (const input of ['url', 'max_amount', 'intent_id']) assert.ok(input in pay.inputSchema.properties, `pay takes no ${input}`);
  assert.ok('reference' in definitions.find((tool) => tool.name === 'read')!.inputSchema.properties);

  // The values of ask_again, as core defines them, and every one is explained.
  const intent = source('packages/core/src/intent.ts');
  const type = intent.slice(intent.indexOf('export type AskAgain ='), intent.indexOf('export function askAgain'));
  const askAgain = [...type.matchAll(/^\s+\| '([a-z-]+)'/gm)].map((m) => m[1]!);
  assert.deepEqual(askAgain.sort(), ['check-status', 'done', 'safe']);
  for (const value of askAgain) assert.ok(skill.includes(`  - \`${value}\`:`), `SKILL.md does not explain ask_again ${value}`);

  // The fields of the pay answer it names.
  const answer = source('packages/mcp/src/service.ts');
  for (const field of ['ask_again', 'delivered', 'approval_needed', 'approve_with', 'truncated', 'reference']) {
    assert.ok(skill.includes(`\`${field}\``) || skill.includes(`"${field}"`), `SKILL.md does not name ${field}`);
    assert.match(answer, new RegExp(`\\b${field}\\b`), `the pay answer has no ${field}`);
  }

  // The messages in the table are words the code says: the rule, the pay answer, and the search for the settings.
  const said = [source('packages/core/src/policy.ts'), answer, source('packages/cli/src/settings.ts')].join('\n');
  // And what a second payment server on one ledger answers.
  assert.ok(skill.includes('another payment server has this ledger open'));
  assert.match(source('packages/mcp/src/standby.ts'), /another payment server\$\{who\} has this ledger open/);
  for (const [, quoted] of skill.matchAll(/^\| "([^"]+)" \|/gm)) assert.ok(said.includes(quoted!), `no message says "${quoted}"`);
});

test('the facts in SKILL.md are those of the code: Node, the faucet, the network, the signer and the test seller', () => {
  const engines = JSON.parse(source('packages/cli/package.json')).engines.node as string;
  assert.ok(skill.includes(`Node ${engines.replace('>=', '')} or later`));
  assert.ok(skill.includes(FAUCET_URL));
  assert.equal(INIT_NETWORK, 'base-sepolia');
  assert.ok(skill.includes('network Base Sepolia'));
  assert.ok(skill.includes(`http://127.0.0.1:${DEFAULT_SIGNER_PORT}/v1/info`));

  // The rule it tells the person about is the one setup offers, for each of two networks, and the agent says what "any seller" means.
  const step3 = skill.slice(skill.indexOf('## Step 3'), skill.indexOf('### If the person asks')).replace(/\s+/g, ' ');
  const days = DEFAULT_RULE.lasts.replace('d', '');
  assert.ok(step3.includes(`${DEFAULT_RULE.perPayment} a payment and ${DEFAULT_RULE.total} in all, for ${days} days, **to any seller**`));
  assert.match(source('packages/cli/src/setup.ts'), /terms: \{ \.\.\.DEFAULT_RULE, anySeller: true, destinations: \[\] \}/);
  assert.ok(step3.includes('you can pay whatever address a paid URL names, up to the total, and that the rule does not check who is paid'));
  assert.ok(step3.includes('so do not choose for them'));
  // The last screen says when no payment was made, in these words.
  assert.ok(step3.includes('`payment NOT MADE`') && source('packages/cli/src/setup.ts').includes('NOT MADE'));

  // The first payment is to the test seller the landing page pays, for no more than that rule allows, which covers its price.
  const { url, price } = claims.testSeller;
  assert.ok(Number(price) <= Number(DEFAULT_RULE.perPayment));
  assert.ok(skill.includes(`\`url\` \`${url}\` and \`max_amount\` \`"${DEFAULT_RULE.perPayment}"\``));
});

test("the signer check runs as written, and reads a signer's /v1/info", async () => {
  const check = skill.match(/^\s+(node -e "fetch\('http:\/\/127\.0\.0\.1:4025\/v1\/info'\)[^\n]+")$/m)![1]!;
  const script = check.match(/^node -e "(.*)"$/)![1]!;
  const info = { address: '0x0000000000000000000000000000000000000001', networks: ['eip155:84532'], ruleKey: 'f'.repeat(64), realFunds: false };
  const signer = { info: () => info } as unknown as Parameters<typeof listen>[0];
  const run = promisify(execFile);
  // A signer as the real listener serves it, on a free port: the check must get past its Host and Origin checks.
  const listening = await listen(signer, { port: 0 });
  try {
    const { stdout } = await run(process.execPath, ['-e', script.replace(':4025/', `:${new URL(listening.url).port}/`)]);
    assert.deepEqual(JSON.parse(stdout), info);
  } finally {
    listening.close();
  }
  // With nothing listening, it says so in words.
  const closed = await listen(signer, { port: 0 });
  const port = new URL(closed.url).port;
  closed.close();
  const { stdout } = await run(process.execPath, ['-e', script.replace(':4025/', `:${port}/`)]);
  assert.equal(stdout.trim(), 'no signer is answering on port 4025');
});

test("the part for real funds is the guide's: its commands, its settings and its facts are those of docs/mainnet.md and the code", () => {
  const start = skill.indexOf('### If the person asks for real funds');
  const end = skill.indexOf('## Step 4');
  // It is in Step 3, with the person's other commands, and the rule that keeps to a test network sends the agent there.
  assert.ok(start > skill.indexOf('## Step 3') && start < end, 'the part for real funds is not in Step 3');
  const part = skill.slice(start, end);
  const rule = skill.match(/5\. \*\*Use a test network\*\*([\s\S]*?)\n\d\./)![1]!.replace(/\s+/g, ' ');
  assert.ok(rule.includes('unless the person asks for real funds'));
  assert.ok(rule.includes('"If the person asks for real funds" in Step 3'));
  assert.ok(rule.includes('wait for their go-ahead before every payment'));

  // The guide it follows, which packages/cli/test/setup-real.test.ts and mainnet-guide.test.ts run as written.
  const guide = source('docs/mainnet.md').replace(/\r\n/g, '\n');
  assert.ok(part.includes('https://withanchor.dev/docs/mainnet/'));
  assert.ok(part.includes('https://github.com/withanchor/anchor/blob/main/docs/mainnet.md'));
  assert.ok(page('/docs/mainnet/').includes('https://github.com/withanchor/anchor/blob/main/docs/mainnet.md'));
  for (const path of ['packages/cli/test/mainnet-guide.test.ts', 'packages/cli/test/setup-real.test.ts']) assert.match(source(path), /mainnet\.md/);
  assert.ok(guide.replace(/\s+/g, ' ').includes('nobody outside the project has audited it') && part.replace(/\s+/g, ' ').includes('nobody outside the project has audited'));

  // Its one block is one command, the one the guide leads with, and the part says that it is not the agent's to run.
  const lines = [...part.matchAll(BLOCK)].flatMap((block) => block[1]!.split('\n')).map((line) => line.trim()).filter(Boolean);
  assert.deepEqual(lines, ['withanchor setup --real-funds']);
  assert.ok(guide.includes(`\n${lines[0]!.replace(/^withanchor /, `npx @withanchor/cli${INSTALL_TAG} `)}\n`), `the guide has no "${lines[0]}"`);
  const before = part.slice(0, part.indexOf(lines[0]!));
  assert.ok(before.slice([...before.matchAll(/^\d\. /gm)].at(-1)!.index).replace(/\s+/g, ' ').includes('Do not run it'), 'the command is shown without "Do not run it"');
  // What it says of the command: a wallet of its own, no default for a limit, the total and the passphrase typed again, no payment.
  const real = source('packages/cli/src/setup-real.ts').replace(/\s+/g, ' ');
  const told = part.replace(/\s+/g, ' ');
  for (const [words, code] of [
    ['it pays nothing', 'It makes no payment.'],
    ['no limit has a default', 'Nothing about the rule has a default.'],
    ["types the rule's total", "The rule's total is typed again before it is signed"],
    ['and the passphrase once more from where they saved it', 'passphrase once more, from where you saved it'],
  ] as const) {
    assert.ok(told.includes(words), `the part does not say "${words}"`);
    assert.ok(real.includes(code), `the command does not say "${code}"`);
  }
  assert.ok(told.includes('`any` lets you pay whoever a paid URL names. That is theirs to choose, so do not suggest it.'));

  // The network: Base, the one with real funds that a recorded payment has proven, and its USDC.
  const base = networkNamed('base-mainnet');
  assert.equal(base.realFunds, true);
  assert.deepEqual(Object.values(NETWORKS).filter((network) => network.realFunds && network.support === 'proven').map((network) => network.name), [base.name]);
  assert.ok(part.includes(`Base (\`${base.name}\`), the one network with real funds`));
  assert.ok(part.includes(`\`${base.token.address}\``));
  // The price is read with quote, which takes the network and prints these lines.
  const quote = source('packages/cli/src/quote.ts');
  assert.ok(part.includes('`withanchor quote`') && part.includes(`\`--network ${base.name}\``) && quote.includes("'--network'"));
  for (const label of ['price', 'pay to', 'token']) {
    assert.ok(part.includes(`\`${label}\``));
    assert.match(quote, new RegExp(`io\\.out\\(\`${label} `), `quote prints no line "${label}"`);
  }

  // Nothing in the code limits an amount, so the person is told what they can lose, and the amounts are theirs.
  const plain = part.replace(/\s+/g, ' ');
  assert.ok(plain.includes('nothing in Anchor limits the amounts except the rule the person signs, and what they can lose is all it allows, up to what the wallet holds. Say so. Ask them for each amount, and do not suggest one.'));
  assert.ok(plain.includes('never more than they can afford to lose'));

  // Step 4: the agent only prints the entry. Writing it takes a person, who types the network's name.
  const step4 = skill.slice(end, skill.indexOf('## Step 5'));
  const install = [...step4.matchAll(BLOCK)].flatMap((block) => block[1]!.split('\n')).map((line) => line.trim()).filter((line) => line.includes(base.name));
  assert.deepEqual(install, [`withanchor mcp install claude-code --profile ${base.name} --print`]);
  assert.ok(guide.includes(`mcp install <tool> --profile ${base.name}`));
  const mcp = source('packages/cli/src/mcp.ts');
  assert.ok(step4.includes('a line that starts `REAL FUNDS`') && mcp.includes('`  REAL FUNDS: these settings name ${realFunds}.'));
  assert.ok(mcp.includes("Type the network's name, ${realFunds}, to write the entry: "));
  assert.ok(mcp.includes('Type "replace" to replace it: '));
  const said = step4.replace(/\s+/g, ' ');
  assert.ok(said.includes(`who types the network's name, \`${base.name}\`, when asked, and \`replace\` if`));
  assert.ok(said.includes('Do not run it without `--print` yourself'));

  // Step 5: what a signer for real funds answers, and a go-ahead for each payment.
  const step5 = skill.slice(skill.indexOf('## Step 5'), skill.indexOf('## How to pay')).replace(/\s+/g, ' ');
  assert.ok(step5.includes(`put port ${REAL_SIGNER_PORT} in place of ${DEFAULT_SIGNER_PORT}`));
  assert.ok(step5.includes(`must have \`"realFunds": true\` and list \`${base.id}\``));
  assert.match(source('packages/signer/src/signer.ts'), /realFunds: this\.parts\.realFunds/);
  assert.ok(step5.includes('only after they say yes to that payment, and ask again before the next one'));
});
