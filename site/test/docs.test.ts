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
import { NEW_GROUP, NEW_IN, NEW_PAGES } from '../src/data/whats-new.ts';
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

test('nothing in the docs is marked as a beta', () => {
  for (const path of BUILT) {
    assert.doesNotMatch(text(page(path)), /\bbetas?\b/i, `${path} says beta`);
    assert.doesNotMatch(dist(markdownPath(idOf(path))), /@beta\b/, `${path} installs a beta`);
  }
});

test('what is new in this version is tagged New: in the sidebar, on its page, and at a new section of an older page', () => {
  // The tags are this minor version's. When the packages go on to the next one, empty the lists in whats-new.ts and take the section tags out.
  assert.equal(NEW_IN.split('.').slice(0, 2).join('.'), VERSION.split('.').slice(0, 2).join('.'), `the docs tag what is new in ${NEW_IN}, and the packages are at ${VERSION}`);
  const inGroup = sidebar.find((group) => group.label === NEW_GROUP)!.items.map((item) => item.link as string);
  for (const path of NEW_PAGES) assert.ok(LINKS.includes(path) && !inGroup.includes(path), `${path} is no page outside the group`);
  const nav = /<nav\b[^>]*aria-label="Main"[\s\S]*?<\/nav>/.exec(page('/docs/'))![0];
  assert.match(text(nav), new RegExp(`${NEW_GROUP} ?New`), 'the group is not tagged');
  for (const path of BUILT) {
    const link = new RegExp(`<a href="${path}"[^>]*>([\\s\\S]*?)</a>`).exec(nav)?.[1];
    assert.ok(link, `the sidebar has no link to ${path}`);
    assert.equal(/New$/.test(text(link)), NEW_PAGES.includes(path), `${path} in the sidebar: ${text(link)}`);
    const tools = page(path).split('class="page-tools"')[0]!;
    assert.equal(tools.includes(`class="new-tag" data-astro-cid`) || />New in [\d.]+<\/span>/.test(tools), NEW_PAGES.includes(path) || inGroup.includes(path), `${path}: the tag by its title`);
    for (const [, version] of page(path).matchAll(/class="new-tag"[^>]*>New in ([\d.]+)</g)) assert.equal(version, NEW_IN, path);
  }
  // A section's tag is in bold in the page's Markdown.
  assert.match(dist(markdownPath('docs/rules')), new RegExp(`## Any seller\\n\\n\\*\\*New in ${NEW_IN.replaceAll('.', '\\.')}\\*\\*\\n`));
});

test('the selling page gives its command, and its small API whole in the Markdown', () => {
  assert.match(dist(markdownPath('docs/sell')), /npx @withanchor\/cli sell setup/);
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

test('a line inside a code block is the reader\'s to copy: an import there stays, and so does a tag', () => {
  const source = [
    "import { Steps } from '@astrojs/starlight/components';",
    '',
    '<Steps>',
    '1. **Write it.**',
    '',
    '   ```ts',
    "   import { openAnchor } from '@withanchor/fetch';",
    '   </TabItem>',
    '   ```',
    '</Steps>',
  ].join('\n');
  assert.equal(plainBody(source), ['1. **Write it.**', '', '   ```ts', "   import { openAnchor } from '@withanchor/fetch';", '   </TabItem>', '   ```'].join('\n'));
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
