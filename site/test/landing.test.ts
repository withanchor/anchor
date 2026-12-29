/**
 * The landing page as built: its sections, its headings, and what it loads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIST, SITE, page, headings, hrefs } from './html.ts';
import { starsToShow } from '../src/lib/badges.ts';

const html = page('/');

/** The sections, in the order the design gives them, by their heading. */
const SECTIONS = [
  'Payments for AI agents',
  'Watch a payment survive a crash',
  'One command sets it all up',
  "You sign the limits. Your agent can't change them.",
  'It never pays twice.',
  'Works with the agent you already use',
  'Put a price on your API',
  'Open source, on your machine',
  'Where it stands today',
  "What's coming",
  'Frequently asked questions',
];

test('each section has its heading, in the order of the design', () => {
  const found = headings(html).filter((h) => h.level <= 2).map((h) => h.text);
  for (const title of SECTIONS) assert.ok(found.includes(title), `no heading "${title}"`);
  const order = SECTIONS.map((title) => found.indexOf(title));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the sections are out of order');
  assert.ok(found.at(-1)?.startsWith('Make your first payment'), 'the closing call to action comes last');
});

test('there is one h1, and no heading skips a level', () => {
  const all = headings(html);
  assert.equal(all.filter((h) => h.level === 1).length, 1);
  assert.equal(all[0]?.level, 1, 'the first heading is the h1');
  for (let i = 1; i < all.length; i++) {
    assert.ok(all[i]!.level <= all[i - 1]!.level + 1, `"${all[i]!.text}" (h${all[i]!.level}) follows an h${all[i - 1]!.level}`);
  }
});

test('the page has the navigation, a main and the footer', () => {
  assert.match(html, /<nav\b[^>]*aria-label="Main"/);
  assert.equal(html.match(/<main\b/g)?.length, 1);
  assert.match(html, /<footer\b/);
  for (const href of ['/#how', '/#benchmark', '/#sell', '/#faq']) assert.ok(hrefs(html).includes(href), `the navigation links to ${href}`);
  for (const id of ['how', 'benchmark', 'sell', 'faq']) assert.match(html, new RegExp(`\\bid="${id}"`));
});

test('the styles are in stylesheets, not in style attributes', () => {
  assert.doesNotMatch(html, /\sstyle="/);
});

test('nothing is loaded from another site: no script, stylesheet, font, image or frame', () => {
  // A canonical or sitemap link names an address and loads nothing, so it is not counted.
  const loads = [...html.matchAll(/<(script|link|img|iframe|source)\b[^>]*\b(?:src|href|srcset)="([^"]+)"[^>]*>/g)]
    .filter((m) => !/\brel="(canonical|sitemap)"/.test(m[0]))
    .map((m) => m[2]!);
  assert.ok(loads.length > 0, 'no script, stylesheet or icon was found, so the test is reading the page wrong');
  for (const url of loads) assert.ok(!/^(https?:)?\/\//.test(url), `the page loads ${url}`);
  for (const file of readdirSync(join(DIST, '_astro')).filter((name) => name.endsWith('.css'))) {
    const css = readFileSync(join(DIST, '_astro', file), 'utf8');
    for (const m of css.matchAll(/url\(([^)]+)\)/g)) assert.ok(!/^['"]?(https?:)?\/\//.test(m[1]!), `${file} loads ${m[1]}`);
    assert.doesNotMatch(css, /@import\s+url\(\s*['"]?https?:/);
  }
});

test('every font face is served from the site with font-display: swap', () => {
  const css = readdirSync(join(DIST, '_astro'))
    .filter((name) => name.endsWith('.css'))
    .map((name) => readFileSync(join(DIST, '_astro', name), 'utf8'))
    .join('\n');
  const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
  assert.ok(faces.length > 0, 'no @font-face at all');
  const families = new Set<string>();
  for (const face of faces) {
    assert.match(face, /font-display:\s*swap/, face.slice(0, 120));
    families.add(face.match(/font-family:\s*['"]?([^;'"]+)/)![1]!);
  }
  assert.ok(families.has('Space Grotesk') && families.has('JetBrains Mono') && families.has('Archivo Variable'), [...families].join(', '));
});

test('no analytics, tracker or cookie', () => {
  const pages = [html, page('/docs/')];
  for (const built of pages) {
    assert.doesNotMatch(built, /google-analytics|googletagmanager|gtag\(|plausible|segment\.com|hotjar|mixpanel|posthog|clarity\.ms/i);
    assert.doesNotMatch(built, /document\.cookie/);
  }
  for (const script of ['landing.ts', 'run.ts']) assert.doesNotMatch(readFileSync(join(SITE, 'src', 'scripts', script), 'utf8'), /cookie|localStorage|fetch\(/, script);
});

test('the copy buttons copy the commands the page shows', () => {
  const commands = Object.fromEntries([...html.matchAll(/<span id="([a-z-]+-command)"[^>]*>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]));
  // While the version in the tree is a beta, the install line names npm's beta tag: a plain install gives the older release, which the quickstart it leads to does not describe.
  const { version } = JSON.parse(readFileSync(join(SITE, '..', 'packages', 'cli', 'package.json'), 'utf8')) as { version: string };
  const install = `npm i -g @withanchor/cli${version.includes('-beta.') ? '@beta' : ''}`;
  assert.deepEqual(commands, { 'skill-command': 'set up https://withanchor.dev/SKILL.md', 'install-command': install });
  const targets = [...html.matchAll(/data-copy-target="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(targets, ['skill-command', 'install-command']);
});

test('the hero shows the version as text, not as an image from another site', () => {
  const badge = html.match(/data-badge="version"[^>]*>(\d+\.\d+\.\d+[^<]*)</);
  assert.ok(badge, 'no version badge');
  const cli = JSON.parse(readFileSync(join(SITE, '..', 'packages', 'cli', 'package.json'), 'utf8')) as { version: string };
  // The tests build offline, so the version is the one in package.json.
  assert.equal(badge[1], cli.version);
});

test('the star count is shown only once there are stars', () => {
  assert.equal(starsToShow(0), null);
  assert.equal(starsToShow(12), 12);
  for (const odd of [-1, 1.5, '12', null, undefined, Number.NaN]) assert.equal(starsToShow(odd), null, String(odd));
  // The tests build offline, so the stars were not read and are not on the page.
  assert.doesNotMatch(html, /data-badge="stars"/);
});

test("the agent icons are the makers' own files, each with its source written down, and nothing in them runs", () => {
  const dir = join(SITE, 'src', 'assets', 'agents');
  const sources = readFileSync(join(dir, 'SOURCES.md'), 'utf8');
  const icons = readdirSync(dir).filter((name) => name.endsWith('.svg'));
  assert.ok(icons.length >= 3, 'fewer than three agent icons');
  const row = /class="hero__agents"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
  for (const name of icons) {
    const svg = readFileSync(join(dir, name), 'utf8');
    const line = sources.split('\n').find((l) => l.startsWith(`| \`${name}\` |`));
    assert.ok(line?.includes('Simple Icons') && line.includes('| CC0 1.0 |'), `${name} has no source in SOURCES.md`);
    assert.doesNotMatch(svg, /<script|\son\w+=|href=|<image|<foreignObject/i, `${name} has something in it that loads or runs`);
    // The hero has the icon's own path, with the title taken out and hidden from screen readers.
    const path = /<path d="([^"]{20})/.exec(svg)![1]!;
    assert.ok(row.includes(path), `${name} is not in the hero's row`);
  }
  assert.doesNotMatch(row, /<title>/);
  assert.equal([...row.matchAll(/<svg aria-hidden="true"/g)].length, icons.length);
});
