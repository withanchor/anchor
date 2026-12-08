/**
 * The README and the documentation, held to what they are for.
 *
 * The README is short: what Anchor is, the benchmark in brief, a quickstart
 * and links to the documentation on withanchor.dev. The documentation is the
 * old long README, moved one topic per page into site/src/content/docs/. It
 * leads with the promise, keeps every section, and its numbers are the ones
 * in the results files. Every section it points at is there. And it says of
 * x402 what is true: there is an extension for recognising a repeated
 * payment, it is optional and the seller's to offer, and it does not help a
 * payer that lost its state.
 *
 * The quickstarts' commands are run in quickstart.test.ts. Every link is
 * checked by the site's own tests (site/test/links.test.ts).
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const README = read('README.md');
const DOCS_DIR = join('site', 'src', 'content', 'docs');
/** Each docs page's text, by the name of its file without `.md`. */
const DOCS = new Map(readdirSync(join(REPO, DOCS_DIR)).filter((file) => file.endsWith('.md')).map((file) => [file.slice(0, -3), read(DOCS_DIR, file)]));
const doc = (name: string) => {
  const text = DOCS.get(name);
  assert.ok(text, `there is no docs page ${name}.md`);
  return text;
};

/** Text without its code blocks, so that a `#` or a quote inside one is not read as prose. */
const prose = (text: string) =>
  text
    .split('\n')
    .reduce<{ fenced: boolean; kept: string[] }>(
      (state, line) => {
        if (line.startsWith('```')) return { fenced: !state.fenced, kept: state.kept };
        if (!state.fenced) state.kept.push(line);
        return state;
      },
      { fenced: false, kept: [] },
    )
    .kept.join('\n');
const headings = (text: string, marks: string) => prose(text).split('\n').filter((line) => line.startsWith(`${marks} `)).map((line) => line.slice(marks.length + 1));
/** One paragraph's worth of text on one line. */
const flat = (text: string) => text.replace(/\s+/g, ' ');
/** The anchor a heading is given: lower case, punctuation dropped, spaces to hyphens. */
const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');

test('the README is the short one: the header, what it is, the benchmark, a quickstart, and links to the docs', () => {
  const header = README.slice(0, README.indexOf('\n---\n'));
  for (const block of header.trim().split(/\n\n+/)) assert.match(block, /^<p align="center">/);
  assert.match(header, /docs\/assets\/anchor-wordmark-on-light\.svg/);
  assert.match(header, /<strong>Open-source payments for AI agents and apps\.<\/strong>/);
  assert.deepEqual(headings(README, '##'), ['What you get', 'Tested where payments break', 'Quickstart', 'Use it with your agent', 'Status', 'Documentation', 'Contributing and security', 'Licence']);
  assert.ok(README.split('\n').length < 150);
  // Its links into the docs go to withanchor.dev; none goes to a section of itself.
  assert.ok([...README.matchAll(/https:\/\/withanchor\.dev\/docs\//g)].length >= 10);
  assert.doesNotMatch(README, /\]\(#/);
});

test("the README's benchmark figures are the ones in bench/results.json, seed 1", () => {
  const results = JSON.parse(read('bench', 'results.json'));
  assert.equal(results.seed, '1');
  const row = (name: string) => README.split('\n').find((line) => line.startsWith(`| ${name} |`))!.split('|').slice(2, -1).map((cell) => cell.replace(/\*/g, '').trim());
  const { anchor, naive } = results.payers;
  const n = results.payments;
  assert.deepEqual(row('**Anchor**'), [String(anchor.duplicates), String(anchor.paidNotRecorded), `${anchor.intentsCompleted} of ${n}`]);
  assert.deepEqual(row('Retrying payer'), [String(naive.duplicates), String(naive.paidNotRecorded), `${naive.intentsCompleted} of ${n}`]);
  assert.match(README, new RegExp(`We ran ${n} payments`));
});

test('the docs lead with the promise, before any section', () => {
  const lead = flat(prose(doc('index')).replace(/^---[\s\S]*?---\n/, '')).trim();
  assert.match(lead, /^Anchor, the open-source payments engine,/, 'the first mention of the name');
  assert.match(lead, /\*\*It never sends a payment twice, and it always finds out what happened\.\*\*/);
  assert.ok(lead.indexOf('It never sends a payment twice') < 600, 'the promise is in the first lines');
  assert.ok(lead.indexOf('It never sends a payment twice') < lead.indexOf('**Status:'));
  // It says where the promise stops, and sends the reader there.
  assert.match(lead, /What it does not cover is under \[Limits\]\(\/docs\/limits\/#limits\)/);
});

test('every section of the old README is in the docs, on the page for its topic', () => {
  const where: Record<string, string[]> = {
    index: ['Security, licence and contributing'],
    quickstart: ['Pay the x402 test seller', 'With a seller of your own', 'What `withanchor init` makes'],
    'how-it-works': ['One purchase, many attempts', 'The x402 adapter'],
    rules: ['Signed spending rules'],
    agents: ['The payment server'],
    mainnet: ['Networks'],
    benchmark: ['First live run'],
    limits: ['Limits'],
    reference: ['From plain code', 'Layout', 'Names and publishing'],
  };
  for (const [page, sections] of Object.entries(where)) {
    for (const title of sections) assert.ok(headings(doc(page), '##').includes(title), `${page}.md has no "## ${title}"`);
  }
  const subsections: Record<string, string[]> = {
    mainnet: ['Finalised reads where funds are real', 'Hard caps where funds are real', 'Real funds have their own files'],
    limits: ['Where the promise stops', 'What has been run, and how little', 'The signer, the rule and the machine', 'The payment server', 'What was paid for', 'Not built'],
    rules: ['Approval above a set amount'],
    benchmark: ['Many payments, killed at random'],
    'how-it-works': ['What the tests prove, and what they do not'],
  };
  for (const [page, sections] of Object.entries(subsections)) {
    for (const title of sections) assert.ok(headings(doc(page), '###').includes(title), `${page}.md has no "### ${title}"`);
  }
  // The pages whose topic is one old section: the invariants, the design choices, the signer.
  assert.match(doc('invariants'), /I1/);
  assert.match(doc('design'), /^title: "Design choices"$/m);
  assert.match(doc('signer'), /What this protects, and what it does not/);
  // And the risks, which open the limits page.
  assert.match(flat(doc('limits')), /^---.*?--- Anchor, the open-source payments engine, moves money\./);
});

test('the benchmark tables are the ones in the results files, row for row', () => {
  const rows = (text: string) => text.split('\n').filter((line) => /^\| (Payer|Anchor|Naive payer) \|/.test(line));
  const offline = rows(read('bench', 'results.md')).slice(0, 3);
  const live = rows(read('bench', 'live-results.md')).slice(0, 3);
  assert.equal(offline.length, 3);
  assert.equal(live.length, 3);
  const benchmark = doc('benchmark');
  assert.deepEqual(rows(benchmark.slice(0, benchmark.indexOf('\n## First live run'))), [...offline, ...live]);
});

test("of x402 they say what is true: the extension exists, is optional and the seller's, and does not help a payer that lost its state", () => {
  const lead = flat(doc('index'));
  assert.match(lead, /payment-identifier extension/);
  assert.match(lead, /It is optional, and it is the seller's to offer/);
  assert.match(lead, /it does not help a payer that has lost its state/);
  // Nowhere does it say x402 has nothing of the kind.
  for (const text of [README, ...DOCS.values()]) {
    assert.doesNotMatch(flat(text), /x402 (has|offers|provides|defines) no (idempotency|way|means|protection)|no idempotency in x402|x402 lacks/i);
  }
  // And the naive payer is not passed off as x402 at its best.
  assert.match(flat(doc('benchmark')), /The naive payer is not x402 at its best either/);
});

test('the limits say where the promise stops, first', () => {
  const limits = doc('limits');
  const section = limits.slice(limits.indexOf('\n## Limits\n'));
  assert.equal(headings(section, '###')[0], 'Where the promise stops');
  const first = flat(section.slice(section.indexOf('### Where the promise stops'), section.indexOf('### What has been run')));
  for (const said of [/A purchase is what the caller says it is/, /It rests on the ledger file/, /It believes the chain it is shown/, /Finding out takes time/, /about the money, not the goods/, /It holds for one adapter/]) {
    assert.match(first, said);
  }
});

test('every section the docs point at is there', () => {
  let links = 0;
  for (const [page, text] of DOCS) {
    for (const [, target, anchor] of text.matchAll(/\]\(\/docs\/([a-z-]*)\/?(?:#([a-z0-9-]+))?\)/g)) {
      const name = target || 'index';
      const to = doc(name);
      links++;
      if (anchor) {
        const slugs = [...headings(to, '##'), ...headings(to, '###')].map(slug);
        assert.ok(slugs.includes(anchor), `${page}.md points at /docs/${target}/#${anchor}, and ${name}.md has no such heading`);
      }
    }
    for (const [, anchor] of text.matchAll(/\]\(#([a-z0-9-]+)\)/g)) {
      links++;
      assert.ok([...headings(text, '##'), ...headings(text, '###')].map(slug).includes(anchor!), `${page}.md points at #${anchor}, which it does not have`);
    }
    // A section named in quotes is one the notebook has, since every section of the docs is linked.
    const notebook = headings(read('NOTES.md'), '##');
    for (const [, title] of flat(prose(text)).matchAll(/(?:\b[Ss]ee|\bunder|\bcalled) "([^"]+)"/g)) {
      assert.ok(notebook.some((heading) => heading.includes(title!)), `${page}.md names "${title}" in quotes, and it is not a link`);
    }
  }
  assert.ok(links >= 20, `only ${links} links between the docs pages were found`);
});

test('the name is used as agreed', () => {
  for (const text of [README, ...DOCS.values()]) assert.doesNotMatch(text, /anchor-lang|Anchor framework|npx anchor\b/i);
  assert.match(flat(doc('reference')), /every package stays marked `private`/);
  assert.match(flat(doc('reference')), /The six packages are published on npm at 0\.1\.0/);
});

test('every command in the code blocks names a script or a command that exists, and none is a placeholder', async () => {
  const { CLI_USAGE } = await import('@withanchor/cli');
  const scripts = Object.keys((JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts);
  const lines = [README, ...DOCS.values()].flatMap((text) => [...text.matchAll(/```(?:bash|sh|powershell)\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.replace(/\\\n\s*/g, ' ').split('\n')));
  let checked = 0;
  for (const line of lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
    const script = /^npm run ([\w:-]+)/.exec(line);
    if (script) {
      assert.ok(scripts.includes(script[1]!), `"npm run ${script[1]}" is not a script in package.json`);
      checked++;
    }
    const command = /^(?:npx @withanchor\/cli|withanchor) ([a-z]+)/.exec(line);
    if (command) {
      assert.match(CLI_USAGE, new RegExp(`^  ${command[1]}( |$)`, 'm'), `"withanchor ${command[1]}" is not a command`);
      assert.doesNotMatch(line.replace(/\s+#.*$/, ''), /<[^>]+>|0xRecipient|\.\.\./, `"${line}" has a placeholder in it`);
      checked++;
    }
  }
  assert.ok(checked >= 25, `only ${checked} commands were found`);
});
