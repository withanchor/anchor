/**
 * Every fact the landing page states, checked against the repository: the
 * code, the benchmark's results and the evidence. If one of these fails, the
 * page says something the repository no longer backs: change the page, or
 * the fact in src/data/claims.ts, to what is true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO, SITE, page, text, claimed, hrefs } from './html.ts';
import { claims } from '../src/data/claims.ts';
import { policyExample } from '../src/data/examples.ts';
import { RETRYING_PAYER } from '../src/data/benchmark-marks.ts';
import { decimalFromUnits } from '../../packages/core/src/amount.ts';
import type { Policy } from '../../packages/core/src/policy.ts';
import { TRANSITIONS } from '../../packages/core/src/state.ts';
import { CLI_USAGE } from '../../packages/cli/src/cli.ts';
import { AGENT_TOOLS } from '../../packages/cli/src/mcp.ts';
import { DEFAULT_RULE } from '../../packages/cli/src/rule-terms.ts';
import { TEST_SELLER_URL } from '../../packages/cli/src/setup.ts';
import { toolDefinitions } from '../../packages/mcp/src/tools.ts';
import { DEFAULT_LIMITS, DEFAULT_UPSTREAM_LIMITS, FACILITATORS, parseSellerConfig, SellerConfigError, WALLET_VARIABLES } from '../../packages/seller/src/config.ts';
import { defaultFacilitatorFor } from '../../packages/x402/src/transfer.ts';
import { MPP_NETWORKS } from '../../packages/mpp/src/networks.ts';
import { networkNamed } from '../../packages/x402/src/networks.ts';

/** What follows @withanchor/cli while its version is a pre-release: npm's beta tag. */
const INSTALL_TAG = (JSON.parse(readFileSync(join(REPO, 'packages', 'cli', 'package.json'), 'utf8')) as { version: string }).version.includes('-') ? '@beta' : '';

/** The token amounts on the pages are in. */
const USDC = networkNamed('base-sepolia').token;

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

test("each mark on the page is that purchase in the benchmark's schedule", () => {
  const results = json('bench/results.json') as { schedule: string[] | { fault: string }[]; byFault: { fault: string; payments: number; naive: { duplicates: number; recordedPaidNothingOnChain: number } }[] };
  // Every purchase that met one fault ended the same way, so the fault says how each ended.
  const ended = new Map(results.byFault.map(({ fault, payments, naive }) => {
    assert.ok([0, payments].includes(naive.duplicates) && [0, payments].includes(naive.recordedPaidNothingOnChain), `${fault}: not all of its purchases ended the same way`);
    return [fault, naive.duplicates > 0 ? '2' : naive.recordedPaidNothingOnChain > 0 ? '0' : '1'];
  }));
  const marks = results.schedule.map((entry) => ended.get(typeof entry === 'string' ? entry : entry.fault)).join('');
  assert.equal(marks.length, claims.benchmark.purchases);
  assert.equal(RETRYING_PAYER, marks);
  assert.equal([...RETRYING_PAYER].filter((mark) => mark === '2').length, claims.benchmark.retryingPaidTwice);
  // What a screen reader is told of the drawing.
  const never = [...RETRYING_PAYER].filter((mark) => mark === '0').length;
  assert.ok(html.includes(`aria-label="${claims.benchmark.retryingPaidTwice} purchases paid twice, ${never} never paid, and the rest paid once."`));
  assert.ok(html.includes(`aria-label="All ${claims.benchmark.purchases} purchases paid once."`));
});

test("the payment that is played at the top goes the way the engine's payments go, and keeps to the rule setup offers", () => {
  const script = readFileSync(join(SITE, 'src', 'scripts', 'run.ts'), 'utf8');
  const written = [...script.matchAll(/write\(what, '([a-z ]+)'/g)].map((match) => match[1]!);
  assert.deepEqual(written, ['created', 'rejected', 'authorized', 'submitting', 'process killed', 'unknown', 'submitted', 'completed']);
  // Each payment it plays: refused, killed and found again, and one that nothing happened to.
  const goes = (...states: string[]) => {
    for (const [i, state] of states.slice(1).entries()) assert.ok((TRANSITIONS as Record<string, readonly string[]>)[states[i]!]!.includes(state), `${states[i]} to ${state} is not a transition`);
  };
  goes('created', 'rejected');
  goes('created', 'authorized', 'submitting', 'unknown', 'completed');
  goes('created', 'authorized', 'submitting', 'submitted', 'completed');
  assert.equal(Number(/const MOST = (\d+);/.exec(script)![1]) / 1000, Number(DEFAULT_RULE.perPayment));
  assert.ok(script.includes(`your rule allows ${DEFAULT_RULE.perPayment} a payment`));
  const prices = [...script.matchAll(/price: (\d+) \}/g)].map((match) => Number(match[1]));
  assert.ok(prices.some((price) => price > 10) && prices.some((price) => price <= 10), 'one is refused and others are paid');
  assert.ok(text(html).includes('A drawing of what the engine does, with its own states. No money moves on this page.'));
});

test("the scale's answers are the example rule's", () => {
  const amount = (key: string) => Number(decimalFromUnits(String(policyExample.lines.find((line) => line.key === key)!.value), USDC.decimals));
  const [asks, most] = [amount('approveAbove'), amount('maxPerPayment')];
  const zone = (id: string) => text(html.match(new RegExp(`data-zone="${id}"[\\s\\S]*?</li>`))![0].replace(/^[^>]*>/, ''));
  assert.equal(zone('pays'), `Pays by itself Up to ${asks} USDC`.replace(' Up', 'Up'));
  assert.ok(zone('asks').endsWith(`Above ${asks}, up to ${most}`));
  assert.ok(zone('refuses').endsWith(`Anything above ${most}`));
  // The script that moves the answer has the same two marks, in thousandths.
  const script = readFileSync(join(SITE, 'src', 'scripts', 'landing.ts'), 'utf8');
  assert.match(script, new RegExp(`<= ${asks * 1000} \\? 'pays'`));
  assert.match(script, new RegExp(`<= ${most * 1000} \\? 'asks'`));
});

test("what the page says setup gives is what setup offers", () => {
  const page = text(html);
  assert.ok(page.includes(`Press Enter for ${DEFAULT_RULE.perPayment} a payment and ${DEFAULT_RULE.total} in all, for a week.`));
  assert.equal(DEFAULT_RULE.lasts, '7d');
  assert.ok(page.includes(`Claude Code, Codex, Cursor, Gemini CLI and ${['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'][AGENT_TOOLS.length - 4]} more.`));
  // One address on two test networks, and the wallet for real funds is another one with no amount suggested.
  assert.deepEqual([...claims.testSeller.networks], ['base-sepolia', 'tempo-moderato']);
  assert.equal(claims.testSeller.url, TEST_SELLER_URL, "the page's commands pay the seller setup pays");
  assert.match(CLI_USAGE, /setup --real-funds/);
});

test('the page calls nothing a beta', () => {
  assert.doesNotMatch(text(html), /\bbeta\b/i);
});

test('the page says that the rule is the only limit on real funds, and promises no cap', () => {
  assert.deepEqual(claimed(html, 'real-funds-limit'), ['Your rule']);
  const page = text(html);
  assert.ok(page.includes('nothing in the code limits an amount: the rule you sign does'), 'the FAQ says what limits an amount');
  assert.ok(page.includes('All that your rules allow can be lost, up to all the wallet holds.'), 'the FAQ says what can be lost');
  assert.doesNotMatch(page, /USDC cap|capped in code|hard cap/i);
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
  assert.equal(commands.length, 4);
  const { url, price } = claims.testSeller;
  // The first is the install, at the version the page is written for, and the second is the one command that sets everything up.
  assert.equal(commands[0], `npm install -g @withanchor/cli${INSTALL_TAG}`);
  assert.equal(commands[1], 'withanchor setup');
  // The parts it does are not a second way to begin.
  assert.ok(!commands.some((command) => /^withanchor (init|policy|signer)\b/.test(command)), 'the hero shows the parts beside setup');
  for (const command of commands.slice(1)) {
    assert.doesNotMatch(command, /\.\.\.|<[^>]+>|example\.(com|org)/, `"${command}" has a placeholder in it`);
    const [program, name, sub] = command.split(' ');
    assert.equal(program, 'withanchor', command);
    // "policy create" and "mcp install" have a second word; "quote <url>" does not.
    const words = sub && /^[a-z]+$/.test(sub) ? `${name} ${sub}` : name;
    assert.match(CLI_USAGE, new RegExp(`^  ${words}( |$)`, 'm'), `"${command}": the CLI has no "${words}"`);
  }
  const line = (start: string) => commands.find((command) => command.startsWith(start))!;

  // The rule setup offers, taken with Enter, allows the seller's price, and any seller.
  assert.ok(Number(price) <= Number(DEFAULT_RULE.perPayment), 'the rule setup offers does not allow the seller\'s price');
  assert.match(readFileSync(join(REPO, 'packages', 'cli', 'src', 'setup.ts'), 'utf8'), /terms: \{ \.\.\.DEFAULT_RULE, anySeller: true, destinations: \[\] \}/);

  // quote and fetch ask for the seller's URL; fetch allows its price.
  assert.equal(line('withanchor quote '), `withanchor quote ${url}`);
  assert.equal(line('withanchor fetch '), `withanchor fetch ${url} --max ${DEFAULT_RULE.perPayment}`);
  assert.match(CLI_USAGE, /fetch <url> --max <amount>/);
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
  const { decimals } = USDC;
  for (const line of policyExample.lines.filter((l) => l.note)) {
    const amount = decimalFromUnits(String(line.value), decimals);
    assert.ok(line.note!.includes(amount.replace(/0+$/, '').replace(/\.$/, '')) || line.note!.includes(Number(amount).toFixed(2)), `${line.key}: "${line.note}" is not ${amount}`);
  }

  // The page shows the example.
  const shownOnPage = text(html.match(/aria-label="An example rule, policy\.json"[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/)![1]!);
  for (const line of policyExample.lines) assert.ok(shownOnPage.includes(`"${line.key}":`), `the page does not show ${line.key}`);
});

/** The seller section, by its heading's section. */
const sellSection = html.match(/<section id="sell"[\s\S]*?<\/section>/)?.[0] ?? '';

test("the seller section's commands are ones the CLI has, and the docs about selling give each", () => {
  const { commands } = claims.selling;
  assert.ok(sellSection, 'the page has no section with id="sell"');
  const terminal = text(sellSection.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)![1]!.replace(/\n/g, '\u0000')).split('\u0000');
  const shown = terminal.filter((line) => line.startsWith('$ ')).map((line) => line.slice(2).replace(/\s+#.*$/, '').trim());
  assert.deepEqual(shown, commands.map((command) => `npx @withanchor/cli${INSTALL_TAG} ${command}`));
  const pages = ['sell.mdx', 'sell-real-funds.md'].map((name) => readFileSync(join(SITE, 'src', 'content', 'docs', name), 'utf8')).join('\n').replace(/\r\n/g, '\n');
  for (const [i, command] of commands.entries()) {
    assert.match(CLI_USAGE, new RegExp(`^  ${command.replace(' --real-funds', '')}( |$)`, 'm'), `the CLI has no "${command}"`);
    assert.ok(pages.includes(shown[i]!) || pages.includes(`\nwithanchor ${command}\n`), `the docs about selling do not give "${command}"`);
  }
});

test('the answers that were paid for and never came are those of bench/seller-results.json, seed 1', () => {
  const results = json('bench/seller-results.json');
  const { purchases, officialNeverDelivered, anchorNeverDelivered } = claims.selling.benchmark;
  assert.equal(results.seed, '1');
  assert.equal(results.purchases, purchases);
  assert.equal(results.sellers.official.paidNeverDelivered, officialNeverDelivered);
  assert.equal(results.sellers.anchor.paidNeverDelivered, anchorNeverDelivered);
  assert.deepEqual(claimed(html, 'official-never-delivered'), [String(officialNeverDelivered)]);
  assert.deepEqual(claimed(html, 'anchor-never-delivered'), [String(anchorNeverDelivered)]);
  assert.ok(text(sellSection).includes(`of ${purchases} buyers paid the standard x402 seller and never got their answer, when answers were lost and sellers crashed.`));
});

test('selling has run on the test network in the sales docs/evidence records, and for real funds only in the worked example', () => {
  const evidence = json('docs/evidence/sales.json') as { network: { name: string; realFunds: boolean }; runs: { status: string; buyer: string }[] };
  assert.equal(evidence.network.name, 'base-sepolia');
  assert.equal(evidence.network.realFunds, false);
  const done = evidence.runs.filter((run) => run.status === 'done');
  assert.equal(done.length, 2);
  assert.match(done[0]!.buyer, /^the official x402 client/);
  assert.match(done[1]!.buyer, /^Anchor's own buyer/);
  // No record of a sale anywhere else: sales.json, and the worked example's social-sales.json. The two records
  // named mpp- are of payments over MPP on Tempo's test network, to which packages/cli/test/mpp-docs.test.ts holds the docs.
  const others = readdirSync(join(REPO, 'docs', 'evidence')).filter((name) => /sale|sell/i.test(name));
  assert.deepEqual(others.sort(), ['mpp-mppx-seller.json', 'mpp-sale.json', 'sales.json', 'social-sales.json']);
  // The example has sold for real funds since the day its evidence gives, and it is the one that has.
  const { liveSince, realFundsNetwork } = claims.socialExample;
  assert.deepEqual(claimed(html, 'example-live-since'), [liveSince]);
  assert.ok(text(sellSection).includes(`since ${liveSince}, a social-data API sells for real USDC on ${realFundsNetwork} through Anchor.`));
  assert.ok(text(html).includes(`One API does, since ${liveSince}. The one-command setup is new in this version`));
});

test("what the seller section says a seller gets is what the seller's code does", () => {
  const section = text(sellSection);
  const seller = { version: 1, upstream: { url: 'http://127.0.0.1:8080' }, payTo: '0x1111111111111111111111111111111111111111', routes: [{ method: 'GET', path: '/v1/fact', price: '0.01' }], refunds: { terms: 'Refunded in full.', contact: 'mailto:you@example.com', windowDays: 7 } };
  const config = parseSellerConfig(JSON.stringify(seller), {});

  // Paid to your address, and the proxy holds no key: the file takes an address and refuses a key,
  // and the proxy does not start beside a wallet key.
  assert.equal(config.payTo, seller.payTo);
  assert.throws(() => parseSellerConfig(JSON.stringify({ ...seller, privateKey: 'x' }), {}), SellerConfigError);
  assert.ok(WALLET_VARIABLES.includes('EVM_PRIVATE_KEY'));
  assert.match(readFileSync(join(REPO, 'packages', 'seller', 'src', 'proxy.ts'), 'utf8'), /for \(const name of WALLET_VARIABLES\) \{\s+if \(env\[name\] !== undefined\) \{\s+throw new SellerStartRefused/);
  assert.ok(section.includes('The proxy holds no key.'));

  // A ledger the chain checks, earnings and receipts.
  assert.match(CLI_USAGE, /^ {2}sell earnings +what the sales the chain confirmed earned, by day and by route$/m);
  assert.match(CLI_USAGE, /^ {2}sell receipt /m);
  assert.ok(section.includes('what you earned, as the chain confirmed it'));
  assert.ok(section.includes('A message to your webhook, earnings by day and by route, and a receipt for each sale.'));
  assert.match(readFileSync(join(REPO, 'packages', 'cli', 'src', 'sell-setup.ts'), 'utf8'), /'--sale-webhook'/);

  // Limits on by default: a file that names none gets rate limits and time and size limits.
  assert.deepEqual(config.limits, DEFAULT_LIMITS);
  assert.notEqual(config.limits.perSource, false);
  assert.notEqual(config.limits.perBuyer, false);
  assert.equal(config.upstream.timeoutSeconds, DEFAULT_UPSTREAM_LIMITS.timeoutSeconds);
  assert.equal(config.upstream.maxRequestBytes, DEFAULT_UPSTREAM_LIMITS.maxRequestBytes);
  assert.ok(section.includes('Rate limits per source and per buyer, and time and size limits, from the start.'));

  // The facilitators: the three the seller knows, x402.org's the default on Base Sepolia.
  const { facilitators, defaultFacilitator } = claims.selling;
  assert.deepEqual(Object.keys(facilitators).sort(), Object.keys(FACILITATORS).sort());
  assert.equal(config.network.name, 'base-sepolia');
  assert.equal(config.facilitator.use, defaultFacilitator);
  assert.equal(defaultFacilitatorFor({ realFunds: false }), defaultFacilitator);
  assert.deepEqual(claimed(html, 'facilitator'), [facilitators.x402org, facilitators.payai, facilitators.coinbase]);
  assert.ok(section.includes(`${facilitators[defaultFacilitator]} by default for test money, needing no account, and ${facilitators[defaultFacilitatorFor({ realFunds: true })]} for real money`));
});

/** The worked example's sales, as docs/evidence records them. */
interface SocialSale {
  network: { name: string; realFunds: boolean; tokenAddress: string };
  status: string;
  delivered: boolean;
  transaction: string;
  block: number;
  to: string;
  amount: string;
  amountUnits: string;
}
const social = json('docs/evidence/social-sales.json') as {
  seller: { url: string; liveNetwork: string; liveNetworkSince: string; liveNetworkNote: string; payTo: string; facilitator: { use: string }; routes: { route: string; price?: string; free?: boolean }[] };
  sales: SocialSale[];
};
const example = claims.socialExample;
const examplePage = page(example.page);
/** The page's text with the "Copy page" button and the sidebar left out: the article itself. */
const exampleArticle = text(examplePage.match(/<main[\s\S]*?<\/main>/)![0]);

test("the worked example's sales are those docs/evidence records: to its address, at its price, on its networks", () => {
  const done = social.sales.filter((sale) => sale.status === 'done' && sale.delivered);
  assert.equal(done.length, social.sales.length);
  assert.equal(done.filter((sale) => !sale.network.realFunds).length, example.testSales);
  assert.equal(done.filter((sale) => sale.network.realFunds).length, example.realFundsSales);
  for (const sale of done) {
    assert.equal(sale.to, social.seller.payTo);
    assert.equal(sale.amount, example.price);
    assert.equal(decimalFromUnits(sale.amountUnits, USDC.decimals), example.price);
    assert.match(sale.transaction, /^0x[0-9a-f]{64}$/);
    assert.ok(['base-mainnet', 'base-sepolia'].includes(sale.network.name), sale.network.name);
    assert.equal(sale.network.realFunds, sale.network.name === 'base-mainnet');
  }
  assert.equal(example.realFundsNetwork, 'Base');
  assert.equal(social.seller.url, example.url);
  assert.equal(social.seller.liveNetwork, example.network);
  // Live for real funds since the day the evidence gives, on the network and token of its real-funds sale.
  assert.equal(new Date(`${social.seller.liveNetworkSince}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }), example.liveSince);
  const realSale = done.find((sale) => sale.network.realFunds)!;
  assert.equal(realSale.network.name, social.seller.liveNetwork);
  assert.ok(social.seller.liveNetworkNote.includes(`asset ${realSale.network.tokenAddress}`));
  assert.ok(social.seller.liveNetworkNote.includes(`amount ${realSale.amountUnits}`));
  // Each paid route at the example's price.
  const paid = social.seller.routes.filter((route) => !route.free);
  assert.equal(paid.length, example.paidRoutes);
  for (const route of paid) assert.equal(route.price, example.price, route.route);
});

test("the example page's seller.json is a file the seller takes, and says what the evidence says", () => {
  const block = examplePage.match(/<figure[^>]*>(?:(?!<\/figure>)[\s\S])*?seller\.json(?:(?!<\/figure>)[\s\S])*?<pre[^>]*>([\s\S]*?)<\/pre>/);
  assert.ok(block, 'the page shows no seller.json');
  const source = block![1]!.split(/<div class="ec-line[^"]*"[^>]*>/).slice(1).map(text).join('\n');
  const config = parseSellerConfig(source, {});
  assert.equal(config.network.name, example.network);
  assert.equal(config.network.realFunds, true);
  assert.equal(config.realFunds, true);
  assert.equal(config.payTo, social.seller.payTo);
  assert.equal(config.facilitator.use, social.seller.facilitator.use);
  // PayAI, the file's facilitator, is also the default where funds are real.
  assert.equal(defaultFacilitatorFor({ realFunds: true }), social.seller.facilitator.use);
  assert.match(exampleArticle, /It names PayAI as its facilitator, which is also Anchor.s default where funds are real\./);
  assert.deepEqual(config.limits, DEFAULT_LIMITS, 'the page says the limits are the defaults');
  const routes = JSON.parse(source).routes as { method: string; path: string; price?: string; free?: boolean }[];
  assert.deepEqual(routes.map((route) => `${route.method} ${route.path}`), social.seller.routes.map((route) => route.route));
  for (const route of routes.filter((route) => !route.free)) assert.equal(route.price, example.price);
  // The table of routes gives the same price for each paid route.
  assert.ok(exampleArticle.split(`${example.price} USDC`).length - 1 >= example.paidRoutes, 'the table does not give the price for each paid route');
  for (const route of routes) assert.ok(exampleArticle.includes(`${route.method} ${route.path}`), `the page does not list ${route.path}`);
  assert.ok(exampleArticle.includes(`Since ${example.liveSince} it runs on Base, for real USDC: a paid request costs real money. Before that it ran on Base Sepolia, a test network.`));
  assert.ok(exampleArticle.includes('For that reason the live site sold on Base Sepolia only, until 21 December 2026; since then it sells for real USDC on Base.'));
});

test('the example page links the live site, gives a price command that runs as written, says what paying takes, and links the code only once it is public', () => {
  assert.ok(hrefs(examplePage).includes(example.url), 'the page does not link the live site');
  const quote = exampleArticle.match(/npx @withanchor\/cli(?:@beta)? quote '([^']+)' --network (\S+)/);
  assert.ok(quote, 'the page has no quote command');
  assert.ok(quote![1]!.startsWith(`${example.url}/v1/`), quote![1]);
  assert.equal(quote![2], example.network);
  assert.match(CLI_USAGE, /quote <url> \[--network <name>\]/);
  // Where funds are real the fetch wrapper refuses, so the page gives no fetch command for the live site,
  // and it says what limits what the payment server pays.
  assert.doesNotMatch(exampleArticle, /cli(@beta)? fetch/);
  assert.match(readFileSync(join(REPO, 'packages', 'fetch', 'src', 'index.ts'), 'utf8'), /if \(network\.realFunds\) \{\s+throw new ConfigError\(`on \$\{network\.name\} funds are real, and real funds are paid by the payment server only/);
  assert.ok(exampleArticle.includes('fetch pays on test networks only'));
  assert.ok(exampleArticle.includes('The rule you sign is the only limit on what it pays, from 0.2.0.'));
  assert.ok(hrefs(examplePage).includes('/docs/mainnet/'), 'the page does not link the real-funds guide');
  const curl = exampleArticle.match(/curl -i '([^']+)'/);
  assert.ok(curl && curl[1]!.startsWith(`${example.url}/v1/`), 'the page has no unpaid request to try');
  // The repository: one sentence until it is public, then a link.
  const repoLinks = hrefs(examplePage).filter((href) => /anchor-social/.test(href));
  if (example.repo === null) {
    assert.deepEqual(repoLinks, [], 'the page links a repository that is not public yet');
    assert.ok(exampleArticle.includes('The code, in the anchor-social repository, is not public yet; it will be linked here.'));
  } else {
    assert.deepEqual(repoLinks, [example.repo]);
    assert.doesNotMatch(exampleArticle, /not public yet/);
    assert.ok(readFileSync(join(REPO, 'README.md'), 'utf8').includes(`](${example.repo})`), 'the README does not link the code');
  }
});

test('the example page shows each sale docs/evidence records, with its block and a link to it on the chain', () => {
  for (const sale of social.sales) {
    const explorer = sale.network.realFunds ? 'https://basescan.org/tx/' : 'https://sepolia.basescan.org/tx/';
    const row = examplePage.match(new RegExp(`<tr>(?:(?!</tr>)[\\s\\S])*?${explorer.replace(/[./]/g, '\\$&')}${sale.transaction}(?:(?!</tr>)[\\s\\S])*?</tr>`))?.[0];
    assert.ok(row, `the page does not link ${sale.transaction}`);
    assert.ok(text(row!).includes(String(sale.block)), `the row for ${sale.transaction} does not give block ${sale.block}`);
    assert.ok(text(row!).startsWith(sale.network.realFunds ? `Base, ${example.price} USDC` : `Base Sepolia, ${example.price} test USDC`), text(row!));
  }
  assert.equal([...examplePage.matchAll(/basescan\.org\/tx\//g)].length, social.sales.length, 'the page links a transaction the evidence does not have');
  assert.ok(exampleArticle.includes('one with real funds on Base, and two with test USDC on Base Sepolia'));
  assert.equal(example.realFundsSales, 1);
  assert.equal(example.testSales, 2);
});

test('the seller section, the quickstart and the README point at the example', () => {
  assert.deepEqual(claimed(html, 'example-real-network'), [example.realFundsNetwork]);
  assert.ok(hrefs(sellSection).includes(example.page), 'the seller section does not link the example');
  assert.ok(hrefs(page('/docs/sell/')).includes(example.page), 'the seller quickstart does not link the example');
  // Read with LF line ends, whatever git checked it out with: on Windows that is CRLF.
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const examples = readme.match(/## Examples\n([\s\S]*?)\n## /)?.[1];
  assert.ok(examples, 'the README has no Examples section');
  assert.ok(examples!.includes(`](${example.url})`), 'the README does not link the live example');
  assert.ok(examples!.includes(`](https://withanchor.dev${example.page})`), 'the README does not link the example page');
  assert.ok(examples!.includes(`${example.price} USDC a request`));
});

test('the second protocol is MPP, on the one Tempo network the adapter lists, which is a test network', () => {
  const { mpp } = claims;
  // The network: one, and its money is not real. A Tempo network with real funds on the list makes this sentence false.
  const networks = Object.values(MPP_NETWORKS);
  assert.deepEqual(networks.map((network) => network.name), [mpp.networkName]);
  assert.ok(networks.every((network) => !network.realFunds && network.support === 'test'), 'an MPP network with real funds is listed, and the page says a test network');
  assert.equal(networks[0]!.token.label, mpp.token);
  // To pay and to sell: Anchor's buyer has paid Anchor's seller over MPP, once, on that network, in that token.
  const sale = json('docs/evidence/mpp-sale.json') as { network: { name: string; realFunds: boolean; token: string }; result: string };
  assert.equal(sale.network.name, mpp.networkName);
  assert.equal(sale.network.realFunds, false);
  assert.equal(sale.network.token, mpp.token);
  assert.match(sale.result, /^Done once\./);
  // What the page says, once, and where it sends the reader: the two docs pages exist.
  assert.deepEqual(claimed(html, 'mpp'), [`MPP on ${mpp.network}, a test network, to pay and to sell`]);
  for (const href of [mpp.page, mpp.sellPage]) {
    assert.ok(hrefs(html).includes(href), `the page links ${href}`);
    assert.match(page(href), /<h1\b/);
  }
  // Every part of the page that names MPP says it is on a test network, but the one about what is not built.
  const parts = html.split('<section').slice(1).filter((part) => /\bMPP\b/.test(text(`<section${part}`)));
  assert.ok(parts.length >= 3);
  for (const part of parts) assert.match(text(`<section${part}`), /test network|What's coming/);
});
