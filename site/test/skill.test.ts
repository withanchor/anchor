/**
 * SKILL.md, the file an agent reads to set Anchor up, checked against the
 * code: every command it shows is one the CLI has, with options the command
 * takes; every tool id is one `mcp install` knows; every field and message
 * it tells the agent to look for is one the payment server gives; the
 * commands it keeps for the person are the ones that need a person; and its
 * part for real funds is the guide's (docs/mainnet.md), which a test of its
 * own follows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIST, REPO, SITE, page } from './html.ts';
import { claims } from '../src/data/claims.ts';
import { HARD_CAPS } from '../../packages/core/src/caps.ts';
import { decimalFromUnits } from '../../packages/core/src/amount.ts';
import { CLI_USAGE } from '../../packages/cli/src/cli.ts';
import { AGENT_TOOLS } from '../../packages/cli/src/mcp.ts';
import { FAUCET_URL, INIT_NETWORK } from '../../packages/cli/src/init.ts';
import { toolDefinitions } from '../../packages/mcp/src/tools.ts';
import { DEFAULT_SIGNER_PORT, listen } from '../../packages/signer/src/http.ts';
import { RULE_KEY_FILE } from '../../packages/signer/src/commands.ts';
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
    const name = words[2] && /^[a-z]+$/.test(words[2]) ? `${words[1]} ${words[2]}` : words[1]!;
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
  for (const path of ['packages/cli/src/init.ts', 'packages/cli/src/policy.ts', 'packages/cli/src/rule.ts', 'packages/cli/src/allow.ts', 'packages/cli/src/approve.ts', 'packages/cli/src/pause.ts', 'packages/signer/src/commands.ts']) {
    assert.match(source(path), /terminal/, `${path} has no terminal check`);
  }
  const rule = skill.match(/2\. \*\*Never run the person's commands\.\*\*([\s\S]*?)\n\d\./)![1]!;
  for (const command of THE_PERSONS) assert.ok(rule.includes(`\`${command}\``), `the rule does not name ${command}`);
  for (const words of ['passphrase', 'pipe input', 'fake a terminal']) assert.ok(skill.includes(words), `the rules do not say "${words}"`);
  for (const file of ['`.env`', '`.anchor/`', 'keystore', '`*.ledger.jsonl`']) assert.ok(skill.includes(file), `the rules do not name ${file}`);
  // The person's commands are shown in Step 3, which says not to run them, and nowhere as something to run.
  const step3 = skill.slice(skill.indexOf('## Step 3'), skill.indexOf('## Step 4'));
  assert.ok(step3.includes('Do not run them.'));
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

  // The first rule pays the test seller the hero pays, its price and no more.
  const { url, payTo, price } = claims.testSeller;
  const rule = commands.find((command) => command.startsWith('withanchor policy create '))!;
  assert.match(rule, new RegExp(`--destination ${payTo}( |$)`));
  assert.equal(decimalFromUnits(rule.match(/--max-per-payment (\d+)/)![1]!, networkNamed('base-sepolia').token.decimals), price);
  assert.ok(skill.includes(`which charges ${price}\ntest USDC on Base Sepolia`) || skill.includes(`which charges ${price} test USDC`));
  assert.ok(skill.includes(`\`url\` \`${url}\` and \`max_amount\` \`"${price}"\``));
  // The amounts it explains are the ones in the command.
  assert.equal(decimalFromUnits('10000', 6), '0.01');
  assert.ok(rule.includes('--max-per-payment 10000') && skill.includes('10000 is 0.01 USDC'));
  assert.ok(rule.includes('--max-total 50000') && skill.includes('50000 is 0.05 USDC'));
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

  // The guide it follows, which packages/cli/test/mainnet-guide.test.ts runs as written.
  const guide = source('docs/mainnet.md').replace(/\r\n/g, '\n');
  assert.ok(part.includes('https://withanchor.dev/docs/mainnet/'));
  assert.ok(part.includes('https://github.com/withanchor/anchor/blob/main/docs/mainnet.md'));
  assert.ok(page('/docs/mainnet/').includes('https://github.com/withanchor/anchor/blob/main/docs/mainnet.md'));
  assert.match(source('packages/cli/test/mainnet-guide.test.ts'), /mainnet\.md/);
  assert.ok(guide.includes('nobody outside the project has audited it') && part.replace(/\s+/g, ' ').includes('nobody outside the project has audited'));

  // Every line of its blocks is a line of the guide: the person's commands, the rule's options, the settings.
  const lines = [...part.matchAll(BLOCK)].flatMap((block) => block[1]!.split('\n')).map((line) => line.trim()).filter(Boolean);
  const shown = lines.filter((line) => line.startsWith('withanchor'));
  assert.deepEqual(shown.map((line) => line.split(' ').slice(1, 3).join(' ')), ['signer init', 'signer start']);
  for (const line of shown) {
    assert.ok(guide.includes(line.replace(/^withanchor /, 'npx @withanchor/cli ')), `the guide has no "${line}"`);
    // And the part says, at each, that it is not the agent's to run.
    const before = part.slice(0, part.indexOf(line));
    const item = before.slice([...before.matchAll(/^\d\. /gm)].at(-1)!.index);
    assert.ok(item.includes('Do not run it'), `"${line}" is shown without "Do not run it"`);
  }
  const folder = shown[0]!.match(/--dir (\S+)$/)![1]!;
  assert.ok(shown[0]!.includes('--real-funds'));
  assert.ok(shown[1]!.endsWith(`--dir ${folder}`), 'the signer is started on another folder than the one made');

  const options = lines.find((line) => line.startsWith('--signing-key'))!;
  const policy = source('packages/cli/src/policy.ts');
  const pairs = [...options.matchAll(/(--[a-z-]+) (\S+)/g)];
  assert.deepEqual(pairs.map((pair) => pair[1]), ['--signing-key', '--public-key', '--out']);
  for (const [whole, option] of pairs) {
    assert.ok(policy.includes(`'${option}'`), `policy create takes no ${option}`);
    assert.ok(guide.includes(whole!), `the guide has no "${whole}"`);
  }
  assert.equal(pairs[0]![2], `${folder}/${RULE_KEY_FILE}`);

  const settings = lines.filter((line) => /^[A-Z_]+=/.test(line));
  assert.deepEqual(settings.map((line) => line.split('=')[0]), ['ANCHOR_NETWORK', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE', 'ANCHOR_SIGNER_URL']);
  const config = source('packages/mcp/src/config.ts');
  for (const line of settings) {
    assert.ok(guide.includes(`\n${line}\n`), `the guide has no "${line}"`);
    assert.ok(config.includes(line.split('=')[0]!), `the payment server reads no ${line.split('=')[0]}`);
  }
  assert.ok(settings.includes(`ANCHOR_SIGNER_URL=http://127.0.0.1:${DEFAULT_SIGNER_PORT}`));
  assert.ok(part.includes(`both\n   listen on port ${DEFAULT_SIGNER_PORT}`) || part.includes(`both listen on port ${DEFAULT_SIGNER_PORT}`));
  // The paths in the settings are where the rule's options wrote the rule and its key.
  assert.ok(settings[1]!.endsWith(`/${pairs[2]![2]}`) && settings[2]!.endsWith(`/${pairs[1]![2]}`));
  // Nothing else is in a block there: no whole rule command with a made-up address in it.
  assert.equal(lines.length, shown.length + 1 + settings.length);

  // The network: Base, the one with real funds that a recorded payment has proven, and its USDC.
  const base = networkNamed(settings[0]!.split('=')[1]!);
  assert.equal(base.name, 'base-mainnet');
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

  // The hard caps, as packages/core sets them.
  const usdc = HARD_CAPS.USDC!;
  const asShown = (units: string) => Number(decimalFromUnits(units, usdc.decimals)).toFixed(2);
  assert.ok(part.replace(/\s+/g, ' ').includes(`never pays more than ${asShown(usdc.maxPerPayment)} USDC a payment or ${asShown(usdc.maxTotal)} USDC in total`));
  assert.ok(part.includes(`more than ${asShown(usdc.maxTotal)} USDC is of no use to it`));

  // Step 4: the agent only prints the entry. Writing it takes a person, who types the network's name.
  const step4 = skill.slice(end, skill.indexOf('## Step 5'));
  const install = [...step4.matchAll(BLOCK)].flatMap((block) => block[1]!.split('\n')).map((line) => line.trim()).filter((line) => line.includes('.env.'));
  assert.deepEqual(install, [`withanchor mcp install claude-code --env .env.${base.name} --print`]);
  assert.ok(part.includes(`\`.env.${base.name}\``) && guide.includes(`--env .env.${base.name}`));
  const mcp = source('packages/cli/src/mcp.ts');
  assert.ok(step4.includes('a line that starts `REAL FUNDS`') && mcp.includes('`  REAL FUNDS: these settings name ${realFunds}.'));
  assert.ok(mcp.includes("Type the network's name, ${realFunds}, to write the entry: "));
  assert.ok(mcp.includes('Type "replace" to replace it: '));
  const said = step4.replace(/\s+/g, ' ');
  assert.ok(said.includes(`who types the network's name, \`${base.name}\`, when asked, and \`replace\` if`));
  assert.ok(said.includes('Do not run it without `--print` yourself'));

  // Step 5: what a signer for real funds answers, and a go-ahead for each payment.
  const step5 = skill.slice(skill.indexOf('## Step 5'), skill.indexOf('## How to pay')).replace(/\s+/g, ' ');
  assert.ok(step5.includes(`must have \`"realFunds": true\` and list \`${base.id}\``));
  assert.match(source('packages/signer/src/signer.ts'), /realFunds: this\.parts\.realFunds/);
  assert.ok(step5.includes('only after they say yes to that payment, and ask again before the next one'));
});
