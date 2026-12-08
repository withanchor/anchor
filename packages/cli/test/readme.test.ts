/**
 * The README, held to what it is for.
 *
 * It leads with the promise, then follows PLAN-3 task 2.1: the benchmark,
 * the quickstart, how it works, spending rules and the signer, networks,
 * real funds, use with any agent, the risks and limits, and security,
 * licence and contributing. Only then does it become a reference. The
 * numbers in it are the ones in the results files. Every section it points
 * at is there. And it says of x402 what is true: there is an extension for
 * recognising a repeated payment, it is optional and the seller's to offer,
 * and it does not help a payer that lost its state.
 *
 * The quickstart's own commands are run in quickstart.test.ts.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');
const read = (...path: string[]) => readFileSync(join(REPO, ...path), 'utf8').replace(/\r\n/g, '\n');
const README = read('README.md');
/** The header above the title: the wordmark, a tagline, links and badges, all centred HTML and no section. */
const HEADER = README.slice(0, README.indexOf('# Anchor\n'));
const BODY = README.slice(HEADER.length);

/** The README without its code blocks, so that a `#` or a quote inside one is not read as prose. */
const PROSE = BODY.split('\n')
  .reduce<{ fenced: boolean; kept: string[] }>(
    (state, line) => {
      if (line.startsWith('```')) return { fenced: !state.fenced, kept: state.kept };
      if (!state.fenced) state.kept.push(line);
      return state;
    },
    { fenced: false, kept: [] },
  )
  .kept.join('\n');

const headings = (text: string, marks: string) => text.split('\n').filter((line) => line.startsWith(`${marks} `)).map((line) => line.slice(marks.length + 1));
const SECTIONS = headings(PROSE, '##');
const ALL_HEADINGS = [...SECTIONS, ...headings(PROSE, '###')];
const LEAD = PROSE.slice(0, PROSE.indexOf('\n## '));
/** One paragraph's worth of text on one line. */
const flat = (text: string) => text.replace(/\s+/g, ' ');

test('the README leads with the promise, before any section', () => {
  assert.ok(BODY.startsWith('# Anchor\n'));
  // The header is short, and only centred blocks: no heading, no prose of the lead's.
  assert.ok(HEADER.length < 2000, 'the header stays short');
  for (const block of HEADER.trim().split(/\n\n+/)) assert.match(block, /^<(p|h3) align="center">/);
  assert.match(HEADER, /docs\/assets\/anchor-wordmark-light\.svg/);
  assert.match(flat(LEAD), /^# Anchor Anchor, the open-source payments engine,/, 'the first mention of the name');
  assert.match(flat(LEAD), /\*\*It never sends a payment twice, and it always finds out what happened\.\*\*/);
  // The promise comes before the status, the contents and everything else in the lead.
  assert.ok(LEAD.indexOf('It never sends a payment twice') < LEAD.indexOf('**Status: prototype.**'));
  assert.ok(LEAD.indexOf('It never sends a payment twice') < 600, 'the promise is in the first lines');
  // It says where the promise stops, and sends the reader there.
  assert.match(flat(LEAD), /What it does not cover is under "Limits"/);
});

test('then the benchmark, the quickstart, how it works, the rules and the signer, networks, real funds, agents, risks, limits and security, in that order, before the reference', () => {
  assert.deepEqual(SECTIONS.slice(0, 10), [
    'Does it pay twice? A benchmark',
    'Quickstart',
    'How it works',
    'Spending rules and the signer',
    'Networks',
    'Real funds',
    'Use with any agent',
    'Risks',
    'Limits',
    'Security, licence and contributing',
  ]);
  assert.equal(new Set(SECTIONS).size, SECTIONS.length, 'no two sections share a name');
  // The reference is all still there.
  for (const title of ['Run it', 'What `withanchor init` makes', 'The invariants', 'Design choices worth knowing', 'Signed spending rules', 'The payment server', 'From plain code', 'The x402 adapter', 'First live run', 'Layout', 'Names and publishing']) {
    assert.ok(SECTIONS.includes(title), `the section "${title}" is gone`);
  }
});

test('the benchmark tables are the ones in the results files, row for row', () => {
  const rows = (text: string) => text.split('\n').filter((line) => /^\| (Payer|Anchor|Naive payer) \|/.test(line));
  const offline = rows(read('bench', 'results.md')).slice(0, 3);
  const live = rows(read('bench', 'live-results.md')).slice(0, 3);
  assert.equal(offline.length, 3);
  assert.equal(live.length, 3);
  const section = README.slice(README.indexOf('\n## Does it pay twice? A benchmark'), README.indexOf('\n## Quickstart'));
  assert.deepEqual(rows(section), [...offline, ...live]);
});

test('of x402 it says what is true: the extension exists, is optional and the seller\'s, and does not help a payer that lost its state', () => {
  const lead = flat(LEAD);
  assert.match(lead, /payment-identifier extension/);
  assert.match(lead, /It is optional, and it is the seller's to offer/);
  assert.match(lead, /it does not help a payer that has lost its state/);
  // Nowhere does it say x402 has nothing of the kind.
  assert.doesNotMatch(flat(README), /x402 (has|offers|provides|defines) no (idempotency|way|means|protection)|no idempotency in x402|x402 lacks/i);
  // And the naive payer is not passed off as x402 at its best.
  const benchmark = flat(README.slice(README.indexOf('\n## Does it pay twice? A benchmark'), README.indexOf('\n## Quickstart')));
  assert.match(benchmark, /The naive payer is not x402 at its best either/);
});

test('the limits say where the promise stops, first', () => {
  const limits = README.slice(README.indexOf('\n## Limits\n'), README.indexOf('\n## Run it\n'));
  assert.deepEqual(headings(limits, '###')[0], 'Where the promise stops');
  const first = flat(limits.slice(limits.indexOf('### Where the promise stops'), limits.indexOf('### What has been run')));
  for (const said of [/A purchase is what the caller says it is/,/It rests on the ledger file/, /It believes the chain it is shown/, /Finding out takes time/, /about the money, not the goods/, /It holds for one adapter/]) {
    assert.match(first, said);
  }
});

test('every section the README points at is there', () => {
  const notebook = headings(read('NOTES.md'), '##');
  // Flattened first: a section's name may be broken across two lines.
  const pointedAt = [...flat(PROSE).matchAll(/(?:\b[Ss]ee|\bunder|\bcalled) "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(pointedAt.length >= 8, `only ${pointedAt.length} were found: the pattern no longer matches how the README points`);
  for (const title of pointedAt) {
    assert.ok(ALL_HEADINGS.includes(title) || notebook.some((heading) => heading.includes(title)), `"${title}" is pointed at and is not a section`);
  }
  // The links in the contents line.
  const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');
  const slugs = new Set(ALL_HEADINGS.map(slug));
  const links = [...README.matchAll(/\]\(#([^)]+)\)/g)].map((match) => match[1]);
  assert.ok(links.length >= 16, 'the contents line');
  for (const link of links) assert.ok(slugs.has(link), `#${link} leads nowhere`);
  // And every section is in it.
  for (const title of SECTIONS) assert.ok(links.includes(slug(title)), `"${title}" is not in the contents`);
});

test('the name is used as agreed', () => {
  assert.doesNotMatch(README, /anchor-lang|Anchor framework/i);
  assert.match(flat(README), /Every package is marked `private`/);
});

test('every command in the README\'s code blocks names a script or a command that exists', async () => {
  const { CLI_USAGE } = await import('@withanchor/cli');
  const scripts = Object.keys((JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts);
  const lines = [...README.matchAll(/```(?:bash|sh|powershell)\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.replace(/\\\n\s*/g, ' ').split('\n'));
  let checked = 0;
  for (const line of lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
    const script = /^npm run ([\w:-]+)/.exec(line);
    if (script) {
      assert.ok(scripts.includes(script[1]!), `the README runs "npm run ${script[1]}", which package.json does not have`);
      checked++;
    }
    const command = /^npx @withanchor\/cli ([a-z]+)/.exec(line);
    if (command) {
      assert.match(CLI_USAGE, new RegExp(`^  ${command[1]} `, 'm'), `the README runs "withanchor ${command[1]}", which the command does not have`);
      checked++;
    }
  }
  assert.ok(checked >= 15, `only ${checked} commands were found`);
});
