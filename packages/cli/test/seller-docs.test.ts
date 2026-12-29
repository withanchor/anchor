/**
 * The seller's pages on the docs site say what the code does, and this test
 * holds the claims a test can hold (PLAN-4 task 4.9.1):
 *
 *   - the pages are there, in a group of their own in the sidebar;
 *   - every command and option they name is one the command line has;
 *   - the example settings file on the pricing page is one the proxy would
 *     start with, and every default in its table is the default the parser
 *     gives;
 *   - every answer in the table of re-asks is one the proxy sends, with that
 *     status and that word;
 *   - the numbers of a kept answer (hours, times) are the code's;
 *   - the seller benchmark on the benchmark page is the results file's, row
 *     for row and number for number;
 *   - the buyer's pages, the README and SKILL.md name the two ways `receipt`
 *     records a refund, and the commands page lists every command.
 *
 * What a page says in prose beyond these is checked by reading the source,
 * not here.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_REDELIVERIES, parseSellerConfig } from '@withanchor/seller';
import { CLI_USAGE } from '../src/index.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const DOCS_DIR = join('site', 'src', 'content', 'docs');
const doc = (name: string) => read(DOCS_DIR, `${name}.md`);
const flat = (text: string) => text.replace(/\s+/g, ' ');

/** The seller's pages, in the order the sidebar has them. */
const PAGES = ['sell-setup', 'sell-deploy', 'sell-real-funds', 'sell-pricing', 'sell-redelivery', 'sell-refunds', 'sell-earnings', 'sell-mpp', 'sell-limits'];

/** Where each command reads its options. */
const SOURCES: Record<string, string[]> = {
  'sell setup': ['sell.ts', 'sell-setup.ts', 'sell-real.ts'],
  'sell check': ['sell.ts'],
  'sell init': ['sell.ts'],
  'sell start': ['sell.ts'],
  'sell earnings': ['sell.ts'],
  'sell receipt': ['sell.ts'],
  'sell refund': ['sell.ts', 'refund.ts'],
  receipt: ['receipt.ts'],
  fetch: ['fetch.ts'],
  send: ['send.ts'],
  'policy create': ['policy.ts'],
  init: ['init.ts'],
  status: ['status.ts'],
};
const source = (files: string[]) => files.map((file) => read('packages', 'cli', 'src', file)).join('\n');

/** Every `withanchor ...` or `npx @withanchor/cli@beta ...` a text shows, in a code span or a code block. */
function commands(text: string): string[] {
  const spans = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!);
  const blocks = [...text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].flatMap((match) => match[1]!.replace(/\\\n\s*/g, ' ').split('\n'));
  return [...spans, ...blocks]
    .map((line) => line.trim().replace(/\s+#.*$/, ''))
    .map((line) => /^(?:npx @withanchor\/cli(?:@beta)?|withanchor) (.+)$/.exec(line)?.[1])
    // `npx @withanchor/cli <command>` says how a command is run, and is none.
    .filter((line): line is string => line !== undefined && line !== '<command>');
}

test("the seller's pages are in the sidebar, in a group of their own, and each says what Anchor is", async () => {
  const { sidebar } = await import('../../../site/src/data/sidebar.ts');
  const group = sidebar.find((entry) => entry.label === 'Selling');
  assert.ok(group, 'the sidebar has no group "Selling"');
  assert.deepEqual(group.items.map((item) => item.link), PAGES.map((page) => `/docs/${page}/`));
  for (const page of PAGES) {
    const text = flat(doc(page));
    assert.match(text, /Anchor, the open-source payments engine/, `${page} does not say what Anchor is`);
    // Each leads back to the quickstart, which is where a seller starts.
    assert.match(text, /\]\(\/docs\/sell\/\)/, `${page} does not link the seller quickstart`);
  }
});

test('every command and option the seller pages name is one the command line has', () => {
  let checked = 0;
  for (const page of [...PAGES, 'reference']) {
    for (const command of commands(doc(page))) {
      const words = command.split(/\s+/);
      const name = [`${words[0]} ${words[1]}`, words[0]!].find((candidate) => candidate in SOURCES);
      // A bare `withanchor sell`, or a command this test has no source for, is still checked against the usage.
      assert.match(CLI_USAGE, new RegExp(`^  ${words[0]}( |$)`, 'm'), `${page}: "withanchor ${command}" is not a command`);
      if (name === undefined) continue;
      assert.match(CLI_USAGE, new RegExp(`^  ${name}( |$)`, 'm'), `${page}: the usage has no "${name}"`);
      const options = source(SOURCES[name]!);
      for (const option of command.match(/--[a-z-]+/g) ?? []) {
        assert.ok(options.includes(`'${option}'`), `${page}: "${command}": ${name} takes no ${option}`);
        checked++;
      }
    }
  }
  // An option named by itself on a seller page is an option of a command the page is about.
  const all = source(['sell.ts', 'sell-setup.ts', 'sell-real.ts', 'refund.ts', 'receipt.ts', 'fetch.ts', 'send.ts', 'policy.ts', 'init.ts']);
  for (const page of PAGES) {
    for (const [, option] of doc(page).matchAll(/`(--[a-z-]+)(?: [^`]*)?`/g)) {
      assert.ok(all.includes(`'${option}'`), `${page} names ${option}, which no command takes`);
      checked++;
    }
  }
  assert.ok(checked >= 12, `only ${checked} options were checked`);
});

test('the settings file on the pricing page is one the proxy takes, and the defaults in its table are the parser\'s', () => {
  const page = doc('sell-pricing');
  const files = [...page.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]!);
  assert.ok(files.length >= 1, 'the pricing page shows no settings file');
  for (const file of files) assert.doesNotThrow(() => parseSellerConfig(file, {}), 'a settings file on the page is refused');

  // The least a file must say: everything else is a default.
  const least = parseSellerConfig(
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:4022' },
      payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      routes: [{ method: 'GET', path: '/item', price: '0.01' }],
      refunds: { terms: 'None.', contact: 'mailto:seller@example.com', windowDays: 0 },
    }),
    {},
  ) as unknown as Record<string, unknown>;
  const at = (path: string) => path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], least);
  const said = (value: unknown) => (typeof value === 'object' ? JSON.stringify(value) : String(value));
  // `network` is a name in the file and the whole network once read; a route's `flow` is the first priced route's.
  const real = (setting: string) => (setting === 'network' ? (least.network as { name: string }).name : setting === 'routes.flow' ? (least.routes as { flow: string }[])[0]!.flow : said(at(setting)));
  const rows = [...page.matchAll(/^\| `([a-zA-Z.]+)` \| ([^|]+) \|/gm)];
  assert.ok(rows.length >= 10, `only ${rows.length} settings are in the table`);
  for (const [, setting, cell] of rows) {
    const shown = cell!.trim().replace(/`/g, '').replace(/(\d),(?=\d{3})/g, '$1');
    assert.equal(shown, real(setting!), `the table gives ${setting} the default ${shown}, and the parser gives ${real(setting!)}`);
  }
  // The shortest time a payment must still be valid for, by default.
  assert.match(flat(page), new RegExp(`${least.minimumValiditySeconds as number} seconds`), 'the page does not give the least validity');
});

test('every answer to a buyer that asks again is one the proxy sends, with that status and that word', () => {
  const page = doc('sell-redelivery');
  const proxy = read('packages', 'seller', 'src', 'proxy.ts');
  const rows = [...page.matchAll(/^\| (\d{3}) \| `([a-z_]+)` \|/gm)];
  assert.deepEqual([...new Set(rows.map((row) => row[1]))].sort(), ['402', '409', '410', '503'], 'the table does not cover 402, 409, 410 and 503');
  const sends: Record<string, (word: string) => RegExp> = {
    '402': (word) => new RegExp(`paymentRequired\\(\\s*['\`]${word}:`),
    '410': (word) => new RegExp(`gone\\(\\s*['\`]${word}:`),
    '409': (word) => new RegExp(`json\\(res, 409, \\{ error: ['\`]${word}:`),
    '503': (word) => new RegExp(`json\\(res, 503, \\{ error: ['\`]${word}:`),
  };
  for (const [, status, word] of rows) assert.match(proxy, sends[status!]!(word!), `the proxy sends no ${status} ${word}`);
  // And the table leaves out none of the words the proxy has for a re-ask.
  const reask = proxy.slice(proxy.indexOf('payment_identifier_conflict:') - 100, proxy.indexOf('redelivery_limit:') + 200);
  const words = new Set([...reask.matchAll(/(?:gone|paymentRequired|error:)\(?\s*[`']([a-z_]+): /g)].map((match) => match[1]!));
  for (const word of words) assert.ok(rows.some((row) => row[2] === word), `the proxy answers a re-ask with ${word}, and the page's table does not have it`);
  // The status question: 204, and nothing else.
  assert.match(proxy, /res\.writeHead\(204\)/);
  assert.match(flat(page), /204/);
});

test("a kept answer's numbers are the code's: how long, how often, how much", () => {
  const defaults = parseSellerConfig(
    JSON.stringify({
      version: 1,
      upstream: { url: 'http://127.0.0.1:4022' },
      payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      routes: [{ method: 'GET', path: '/item', price: '0.01' }],
      refunds: { terms: 'None.', contact: 'mailto:seller@example.com', windowDays: 0 },
    }),
    {},
  ).redelivery;
  const page = flat(doc('sell-redelivery'));
  assert.equal(MAX_REDELIVERIES, 5);
  assert.match(page, /at most five times/);
  assert.equal(defaults.keepHours, 24);
  assert.match(page, /for 24 hours/);
  // 168 hours, a week, is the most a file may ask for.
  assert.throws(() => parseSellerConfig(JSON.stringify({ version: 1, upstream: { url: 'http://127.0.0.1:4022' }, payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', routes: [{ method: 'GET', path: '/item', price: '0.01' }], refunds: { terms: 'None.', contact: 'mailto:seller@example.com', windowDays: 0 }, redelivery: { keepHours: 169 } }), {}));
  assert.match(page, /168/);
  // The buyer's schedule, as the payment server keeps it.
  const service = read('packages', 'mcp', 'src', 'service.ts');
  assert.match(service, /REDELIVER_AFTER_MS[^=]*= \[0, 60_000, 5 \* 60_000, 15 \* 60_000, 60 \* 60_000\]/);
  assert.match(page, /at once, then after 1, 5, 15 and 60 minutes/);
});

test('the seller benchmark on the benchmark page is the results file, row for row and number for number', () => {
  const rows = (text: string) => text.split('\n').filter((line) => /^\| (Seller|Official middleware|Anchor's seller) \|/.test(line));
  const results = rows(read('bench', 'seller-results.md')).slice(0, 3);
  assert.equal(results.length, 3);
  const page = doc('benchmark');
  assert.deepEqual(rows(page), results);
  for (const file of ['bench/seller-results.md', 'bench/results-anchor-seller.md']) {
    assert.ok(page.includes(`https://github.com/withanchor/anchor/blob/main/${file}`), `the page does not link ${file}`);
  }
  // Both sides together, in prose: the payer's table has rows of its own on the page, and these are not among them.
  const both = JSON.parse(read('bench', 'results-anchor-seller.json')) as { payments: number; payers: Record<'anchor' | 'naive', Record<string, number>> };
  const { anchor, naive } = both.payers;
  const text = flat(page);
  assert.ok(text.includes(`all ${anchor.delivered} of ${both.payments}`), 'what Anchor\'s payer was delivered from Anchor\'s seller');
  assert.equal(anchor.duplicates, 0);
  assert.equal(anchor.transfersOnChain, both.payments);
  assert.ok(text.includes(`${naive.transfersOnChain} transfers`), 'the naive payer\'s transfers');
  assert.ok(text.includes(`${naive.duplicates} of them duplicates`), 'the naive payer\'s duplicates');
  assert.ok(text.includes(`received ${naive.delivered}`), 'what the naive payer was delivered');
  // The conditions stand beside the numbers.
  for (const said of [/fake chain/, /fake facilitator/, /Quick Start/, /not how often/]) assert.match(text, said);
});

test('the buyer is told how a refund is recorded and what fetch does after a lost answer', () => {
  const reference = flat(doc('reference'));
  // The commands page lists every command the usage has.
  const names = [...new Set([...CLI_USAGE.matchAll(/^  ([a-z]+)(?: |$)/gm)].map((match) => match[1]!))];
  assert.ok(names.includes('receipt') && names.includes('sell'));
  const list = reference.slice(reference.indexOf('`withanchor` is the command line'), reference.indexOf('`withanchor --help` lists them'));
  for (const name of names) assert.ok(list.includes(`\`${name}\``), `the commands page does not list ${name}`);
  for (const text of [reference, flat(read('README.md')), flat(read('site', 'public', 'SKILL.md'))]) {
    assert.match(text, /--ask-seller/);
    assert.match(text, /--refund/);
  }
  // What fetch says after a lost answer is what the code says.
  const fetch = read('packages', 'cli', 'src', 'fetch.ts');
  assert.match(fetch, /'--intent'/);
  assert.match(reference, /`--intent`/);
  assert.match(reference, /exit 3/);
  // An answer that comes before the command ends is printed, with exit 0; exit 3 is for content that is not here.
  assert.match(fetch, /the seller was asked for it again, free, and sent it/);
  assert.match(reference, /If the answer comes, the command prints it and ends with exit 0/);
  assert.doesNotMatch(reference, /still ends with exit 3/);
});

test('the changelog says, under 0.2.0-beta.1, that a lost answer is sent again', () => {
  const changelog = read('CHANGELOG.md');
  const from = changelog.indexOf('\n## 0.2.0-beta.1 ');
  assert.ok(from > 0 && from < changelog.indexOf('\n## 0.2.0-beta.0'), 'the entry for 0.2.0-beta.1 is above the one for 0.2.0-beta.0');
  const entry = flat(changelog.slice(from, changelog.indexOf('\n## 0.2.0-beta.0')));
  assert.match(entry, /payment-identifier/);
  assert.match(entry, /`redelivery`/);
  assert.match(entry, /sent again/);
  // The released sections are as they were: the one below still opens as it did.
  assert.match(changelog, /\n## 0\.2\.0-beta\.0 \(2026-12-18\), beta\n/);
});
