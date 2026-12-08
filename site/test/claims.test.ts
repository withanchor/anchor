/**
 * Every fact the landing page states, checked against the repository: the
 * code, the benchmark's results and the evidence. If one of these fails, the
 * page says something the repository no longer backs: change the page, or
 * the fact in src/data/claims.ts, to what is true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO, SITE, page, text, claimed } from './html.ts';
import { claims } from '../src/data/claims.ts';
import { policyExample } from '../src/data/examples.ts';
import { HARD_CAPS } from '../../packages/core/src/caps.ts';
import { decimalFromUnits } from '../../packages/core/src/amount.ts';
import type { Policy } from '../../packages/core/src/policy.ts';
import { CLI_USAGE } from '../../packages/cli/src/cli.ts';
import { AGENT_TOOLS } from '../../packages/cli/src/mcp.ts';
import { toolDefinitions } from '../../packages/mcp/src/tools.ts';

const html = page('/');
const json = (path: string) => JSON.parse(readFileSync(join(REPO, path), 'utf8'));

test('the benchmark numbers are those of bench/results.json, seed 1, and the page shows them', () => {
  const results = json('bench/results.json');
  assert.equal(results.seed, '1');
  assert.equal(results.payments, claims.benchmark.purchases);
  assert.equal(results.payers.anchor.duplicates, claims.benchmark.anchorPaidTwice);
  assert.equal(results.payers.naive.duplicates, claims.benchmark.retryingPaidTwice);
  assert.deepEqual(claimed(html, 'anchor-paid-twice'), [String(claims.benchmark.anchorPaidTwice)]);
  assert.deepEqual(claimed(html, 'retrying-paid-twice'), [String(claims.benchmark.retryingPaidTwice)]);
  assert.deepEqual(claimed(html, 'purchases'), [String(claims.benchmark.purchases)]);
});

test('the caps on real funds are the hard caps in packages/core, and the page shows them', () => {
  const usdc = HARD_CAPS.USDC!;
  const asShown = (units: string) => Number(decimalFromUnits(units, usdc.decimals)).toFixed(2);
  assert.equal(asShown(usdc.maxPerPayment), claims.caps.perPayment);
  assert.equal(asShown(usdc.maxTotal), claims.caps.total);
  assert.deepEqual(claimed(html, 'cap-total'), [claims.caps.total]);
  const page = text(html);
  assert.ok(page.includes(`capped in code at ${claims.caps.total} USDC`), 'the FAQ gives the total cap');
  // No other amount is given as a cap.
  for (const match of page.matchAll(/(\d+\.\d+) USDC cap|capped in code at (\d+\.\d+)/g)) {
    assert.equal(match[1] ?? match[2], claims.caps.total);
  }
});

test('the first real payment is the one docs/evidence records', () => {
  const evidence = json('docs/evidence/base-mainnet.json');
  assert.equal(evidence.state, 'completed');
  assert.equal(evidence.amount, claims.firstRealPayment.amount);
  assert.equal(evidence.asset, claims.firstRealPayment.asset);
  assert.equal(evidence.networkName, 'base-mainnet');
  assert.equal(claims.firstRealPayment.network, 'Base');
  assert.deepEqual(claimed(html, 'first-payment'), [`${claims.firstRealPayment.amount} ${claims.firstRealPayment.asset} on ${claims.firstRealPayment.network}`]);
});

test("the payment server's tools are the three the page names", () => {
  const service = { unit: { label: 'USDC' } } as unknown as Parameters<typeof toolDefinitions>[0];
  const tools = toolDefinitions(service).map((tool) => tool.name);
  assert.deepEqual(tools, [...claims.mcpTools]);
  assert.deepEqual(claimed(html, 'mcp-tool'), [...claims.mcpTools]);
});

test('the agents named in the hero are among those mcp install supports', () => {
  const label = html.match(/class="hero__agents"[^>]*aria-label="([^"]+)"|aria-label="([^"]+)"[^>]*class="hero__agents"/);
  const names = (label?.[1] ?? label?.[2] ?? '').replace(/ and other agents$/, '').split(', ').flatMap((name) => name.split(' and '));
  assert.ok(names.length >= 3, `read ${names.join(', ')}`);
  for (const name of names) {
    assert.ok(AGENT_TOOLS.some((tool) => tool.title.toLowerCase().includes(name.toLowerCase())), `${name} is not one of mcp install's tools`);
  }
  assert.equal(AGENT_TOOLS.length, 10);
});

test("every command in the hero's terminal tab runs as written: a command the CLI has, with options it takes, and no placeholder", () => {
  const terminal = text(html.match(/id="panel-cli"[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/)![1]!.replace(/\n/g, '\u0000')).split('\u0000');
  // A command, without the "$ " prompt and without a trailing "# comment".
  const commands = terminal.filter((line) => line.startsWith('$ ')).map((line) => line.slice(2).replace(/\s+#.*$/, '').trim());
  assert.equal(commands.length, 6);
  const { url, payTo, price } = claims.testSeller;
  for (const command of commands) {
    assert.doesNotMatch(command, /\.\.\.|<[^>]+>|example\.(com|org)/, `"${command}" has a placeholder in it`);
    const [program, name, sub] = command.split(' ');
    assert.equal(program, 'withanchor', command);
    // "policy create" and "mcp install" have a second word; "quote <url>" does not.
    const words = sub && /^[a-z]+$/.test(sub) ? `${name} ${sub}` : name;
    assert.match(CLI_USAGE, new RegExp(`^  ${words}( |$)`, 'm'), `"${command}": the CLI has no "${words}"`);
  }
  const line = (start: string) => commands.find((command) => command.startsWith(start))!;

  // The rule names the seller's address, and only options policy create takes.
  const policyUsage = readFileSync(join(REPO, 'packages', 'cli', 'src', 'policy.ts'), 'utf8');
  const rule = line('withanchor policy create ');
  for (const option of rule.match(/--[a-z-]+/g)!) assert.ok(policyUsage.includes(`'${option}'`), `policy create takes no ${option}`);
  assert.match(rule, new RegExp(`--destination ${payTo}( |$)`));
  const perPayment = rule.match(/--max-per-payment (\d+)/)![1]!;
  assert.equal(decimalFromUnits(perPayment, HARD_CAPS.USDC!.decimals), price, 'the rule allows the seller\'s price, and no more');

  // quote and fetch ask for the seller's URL; fetch allows its price.
  assert.equal(line('withanchor quote '), `withanchor quote ${url}`);
  assert.equal(line('withanchor fetch '), `withanchor fetch ${url} --max ${price}`);
  assert.match(CLI_USAGE, /fetch <url> --max <amount>/);

  // mcp install names a tool it knows.
  const tool = line('withanchor mcp install ').split(' ')[3]!;
  assert.ok(AGENT_TOOLS.some((known) => known.id === tool), `mcp install has no tool "${tool}"`);
});

test('the TypeScript example typechecks against @withanchor/fetch', () => {
  const example = text(html.match(/id="panel-ts"[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/)![1]!.replace(/\n/g, '\u0000')).split('\u0000').join('\n');
  assert.match(example, /import \{ openAnchor \} from '@withanchor\/fetch';/);
  assert.ok(example.includes(`anchor.fetch('${claims.testSeller.url}'`), 'the example pays the same seller as the terminal tab');
  assert.doesNotMatch(example, /example\.(com|org)/);
  // Written inside the repository, so that @withanchor/fetch resolves to the workspace package.
  const folder = join(SITE, 'test', '.example');
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  try {
    writeFileSync(join(folder, 'package.json'), '{ "type": "module" }\n');
    writeFileSync(join(folder, 'hero.ts'), `${example}\nexport {};\n`);
    writeFileSync(
      join(folder, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, allowImportingTsExtensions: true, skipLibCheck: true, types: ['node'] },
        files: ['hero.ts'],
      }),
    );
    const tsc = join(REPO, 'node_modules', 'typescript', 'bin', 'tsc');
    const result = spawnSync(process.execPath, [tsc, '-p', join(folder, 'tsconfig.json')], { encoding: 'utf8' });
    assert.equal(result.status, 0, `the example does not typecheck:\n${result.stdout}${result.stderr}`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the policy.json example is a rule as policy create writes it, and its notes say what its amounts are', () => {
  // The fields, in the order policy create writes them.
  const source = readFileSync(join(REPO, 'packages', 'cli', 'src', 'policy.ts'), 'utf8');
  const literal = source.match(/const policy: Policy = \{([\s\S]*?)\n  \};/)![1]!;
  const order = [...literal.matchAll(/^\s+(?:\.\.\.\(\w+ === undefined \? \{\} : \{ )?(\w+)/gm)].map((m) => m[1]!);
  const shown = policyExample.lines.map((line) => line.key);
  // approvalLastsSeconds is written only with --approval-lasts, which the example does not use.
  assert.deepEqual(shown, order.filter((key) => key !== 'approvalLastsSeconds'), 'the example has the fields of a rule, in the order policy create writes them');

  // It is a valid Policy: every field of the type, with values of the right shape.
  const policy = Object.fromEntries(policyExample.lines.map((line) => [line.key, line.value])) as unknown as Policy;
  assert.match(policy.id, /^pol_/);
  assert.equal(policy.id, `pol_${policy.agentId}`, 'the id policy create gives by default');
  assert.equal(policy.version, 1);
  for (const key of ['maxPerPayment', 'maxTotal', 'approveAbove'] as const) assert.match(policy[key]!, /^\d+$/);
  for (const key of ['notBefore', 'expiresAt'] as const) assert.equal(new Date(policy[key]).toISOString(), policy[key], `${key} as toISOString writes it`);
  assert.ok(Date.parse(policy.expiresAt) > Date.parse(policy.notBefore));
  assert.ok(BigInt(policy.approveAbove!) < BigInt(policy.maxPerPayment) && BigInt(policy.maxPerPayment) <= BigInt(policy.maxTotal));

  // The notes beside the amounts are right.
  const decimals = HARD_CAPS.USDC!.decimals;
  for (const line of policyExample.lines.filter((l) => l.note)) {
    const amount = decimalFromUnits(String(line.value), decimals);
    assert.ok(line.note!.includes(amount.replace(/0+$/, '').replace(/\.$/, '')) || line.note!.includes(Number(amount).toFixed(2)), `${line.key}: "${line.note}" is not ${amount}`);
  }

  // The page shows the example.
  const shownOnPage = text(html.match(/aria-label="An example rule, policy\.json"[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/)![1]!);
  for (const line of policyExample.lines) assert.ok(shownOnPage.includes(`"${line.key}":`), `the page does not show ${line.key}`);
});
