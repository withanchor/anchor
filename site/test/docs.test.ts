/**
 * The docs as built: short pages in the sidebar's groups, each with a plain
 * Markdown copy for agents, /llms.txt and /llms-full.txt listing them in the
 * sidebar's order, "Copy page" under every title, and the version beside the
 * wordmark.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIST, REPO, SITE, page, hrefs, text } from './html.ts';
import { pages } from '../scripts/links.ts';
import { sidebar } from '../src/data/sidebar.ts';
import { markdownPath, plainBody } from '../src/data/docs-markdown.ts';

const ORIGIN = 'https://withanchor.dev';
const LINKS = sidebar.flatMap((group) => group.items.map((item) => item.link as string));
const BUILT = [...pages().keys()].filter((path) => path.startsWith('/docs/')).sort();
/** The collection id of a page: "/docs/" is "docs", "/docs/rules/" is "docs/rules". */
const idOf = (path: string) => path.replace(/^\/|\/$/g, '');
const dist = (path: string) => readFileSync(join(DIST, path), 'utf8');
const VERSION = JSON.parse(readFileSync(join(REPO, 'packages', 'cli', 'package.json'), 'utf8')).version as string;

test('every docs page is in the sidebar once, in a group, and the sidebar names no other', () => {
  assert.equal(new Set(LINKS).size, LINKS.length, 'a page is in the sidebar twice');
  assert.deepEqual([...LINKS].sort(), BUILT);
  assert.ok(sidebar.length >= 5, 'the pages are in groups');
  for (const group of sidebar) assert.ok(group.items.length >= 2, `the group "${group.label}" has one page`);
  assert.ok(BUILT.length >= 30, `only ${BUILT.length} docs pages`);
});

test('selling is marked Beta: in the sidebar, on the page, and in its Markdown', () => {
  const html = page('/docs/sell/');
  const link = /<a href="\/docs\/sell\/"[^>]*>([\s\S]*?)<\/a>/.exec(html)?.[1];
  assert.ok(link, 'the sidebar has no link to /docs/sell/');
  assert.match(text(link), /Sell an API\s*Beta/, 'the sidebar does not mark the page Beta');
  assert.ok(text(html).includes(`Selling is in beta, in version ${VERSION}`), 'the page names another version');
  assert.match(dist(markdownPath('docs/sell')), /npx @withanchor\/cli(@beta)? sell setup/);
  // The small API the page shows is whole in its copy, its first line too.
  assert.match(dist(markdownPath('docs/sell')), /```js title="fact-api\.mjs"\n +import \{ createServer \} from "node:http";\n/);
});

test('every docs page has a plain Markdown copy: its title, its description, no components, and whole links', () => {
  for (const path of BUILT) {
    const html = page(path);
    const title = text(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)![1]!);
    const md = dist(markdownPath(idOf(path)));
    assert.ok(md.startsWith(`# ${title}\n\n> `), `${path}: the Markdown does not open with "# ${title}" and its description`);
    // Outside its code: a line of code may begin with `import` too, and belongs in the copy.
    assert.doesNotMatch(md.replace(/^ *```[\s\S]*?^ *```/gm, ''), /^import |<\/?(Steps|Tabs|TabItem|CardGrid|LinkCard|Aside)\b|^:::/m, `${path}: a component was left in the Markdown`);
    assert.doesNotMatch(md, /\]\(\//, `${path}: a link in the Markdown only works on the site`);
    assert.ok(md.endsWith(`From ${ORIGIN}${path}. Every page: ${ORIGIN}/llms.txt\n`), `${path}: the Markdown does not say where it is from`);
    // Every command on the page is in its copy.
    const flatMd = md.replace(/[ \t]+/g, ' ');
    let commands = 0;
    for (const block of html.matchAll(/<pre[^>]*data-language="bash"[^>]*>([\s\S]*?)<\/pre>/g)) {
      // Each line of a code block is an element of its own.
      for (const line of block[1]!.split(/<div class="ec-line[^"]*"[^>]*>/).slice(1).map(text).filter(Boolean)) {
        assert.ok(flatMd.includes(line), `${path}: "${line}" is on the page and not in its Markdown`);
        commands++;
      }
    }
    if (path === '/docs/from-code/') assert.match(md, /```ts\nimport \{ openAnchor, PaymentError \} from "@withanchor\/fetch";\n/, 'the code in the copy begins with its import');
    if (path === '/docs/quickstart/') assert.ok(commands >= 5, `only ${commands} command lines were read from the quickstart`);
  }
});

test('each docs page offers to copy itself, links its Markdown and /llms.txt, and shows the version', () => {
  for (const path of BUILT) {
    const html = page(path);
    assert.match(html, new RegExp(`data-copy-page="${markdownPath(idOf(path)).replace(/\./g, '\\.')}"`), `${path}: no Copy page button`);
    const links = hrefs(html);
    assert.ok(links.includes(markdownPath(idOf(path))), `${path}: no link to its Markdown`);
    assert.ok(links.includes('/llms.txt'), `${path}: no link to /llms.txt`);
    assert.match(html, new RegExp(`class="version"[^>]*>v${VERSION.replace(/\./g, '\\.')}</a>`), `${path}: the version is not v${VERSION}`);
  }
});

test('/llms.txt lists every docs page, in the sidebar\'s order and groups, with the address of its Markdown', () => {
  const llms = dist('llms.txt');
  assert.match(llms, /^# Anchor\n\n> Anchor, the open-source payments engine/);
  assert.ok(llms.includes(`${ORIGIN}/SKILL.md`));
  assert.ok(llms.includes(`${ORIGIN}/llms-full.txt`));
  const listed = [...llms.matchAll(/^- \[[^\]]+\]\(https:\/\/withanchor\.dev(\/docs\/[^)]+\.md)\)/gm)].map((m) => m[1]);
  assert.deepEqual(listed, LINKS.map((link) => markdownPath(idOf(link))));
  assert.deepEqual([...llms.matchAll(/^## (.+)$/gm)].map((m) => m[1]), sidebar.map((group) => group.label));
});

test('/llms-full.txt is every page\'s Markdown, in the same order', () => {
  const full = dist('llms-full.txt');
  const expected = LINKS.map((link) => dist(markdownPath(idOf(link)))).join('\n');
  assert.equal(full, expected);
});

test('the Markdown copies are served as plain text, so that a browser shows them', () => {
  const vercel = JSON.parse(readFileSync(join(SITE, 'vercel.json'), 'utf8'));
  const rule = vercel.headers.find((entry: { source: string }) => entry.source === '/docs/:page.md');
  assert.deepEqual(rule?.headers, [{ key: 'Content-Type', value: 'text/plain; charset=utf-8' }]);
});

test('the components are turned into plain Markdown', () => {
  const source = [
    "import { Steps, Tabs, TabItem, Aside, CardGrid, LinkCard } from '@astrojs/starlight/components';",
    '',
    '<Steps>',
    '1. **First.**',
    '',
    '   ```bash',
    '   withanchor init',
    '   ```',
    '</Steps>',
    '',
    '<Tabs syncKey="agent">',
    '  <TabItem label="Cursor">',
    'Run it.',
    '  </TabItem>',
    '</Tabs>',
    '',
    '<Aside type="caution" title="Real money">',
    'It is final.',
    '</Aside>',
    '',
    ':::tip',
    'A tip.',
    ':::',
    '',
    '<CardGrid>',
    '  <LinkCard title="Quickstart" description="One payment." href="/docs/quickstart/" />',
    '</CardGrid>',
    'See [Risks](/docs/limits/).',
  ].join('\n');
  assert.equal(
    plainBody(source),
    [
      '1. **First.**',
      '',
      '   ```bash',
      '   withanchor init',
      '   ```',
      '',
      '**Cursor**',
      'Run it.',
      '',
      '> **Real money**',
      '>',
      '> It is final.',
      '',
      '> **Tip**',
      '>',
      '> A tip.',
      '',
      `- [Quickstart](${ORIGIN}/docs/quickstart/): One payment.`,
      `See [Risks](${ORIGIN}/docs/limits/).`,
    ].join('\n'),
  );
});

test('the files whose names carry a hash of their content are kept by browsers for a year, and nothing else is', () => {
  const vercel = JSON.parse(readFileSync(join(SITE, 'vercel.json'), 'utf8')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
  const cached = vercel.headers.filter((entry) => entry.headers.some((h) => h.key === 'Cache-Control'));
  assert.deepEqual(cached.map((entry) => entry.source), ['/_astro/:file*']);
  assert.deepEqual(cached[0]!.headers, [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }]);
  // Every file in _astro has a hash of its content in its name (Expressive Code uses five
  // characters, Astro eight), so a changed file is a new address.
  const names = readdirSync(join(DIST, '_astro'));
  assert.ok(names.length > 0);
  for (const name of names) assert.match(name, /\.[A-Za-z0-9_-]{5,}\.[a-z0-9]+$/, `${name} has no hash in its name`);
});
