/**
 * What the built site tells browsers, search engines and link previews:
 * each page's title and description, the link preview image, the icons,
 * robots.txt, the one sitemap, and the 404 page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIST, SITE, page, headings, hrefs, text } from './html.ts';
import { pages } from '../scripts/links.ts';
import { claims } from '../src/data/claims.ts';
import { preview } from '../src/data/preview.ts';

const ORIGIN = 'https://withanchor.dev';
/** Every page a reader can land on, by path: the landing page and the docs. */
const LISTED = [...pages().keys()].filter((path) => path === '/' || path.startsWith('/docs/')).sort();

/** A tag's attributes, from the first tag in the head that matches. */
function tag(html: string, selector: RegExp): Record<string, string> | undefined {
  const head = html.slice(0, html.indexOf('</head>'));
  const found = [...head.matchAll(/<(meta|link)\b([^>]*)>/g)].map((m) =>
    Object.fromEntries([...m[2]!.matchAll(/([\w:-]+)="([^"]*)"/g)].map((a) => [a[1]!, a[2]!.replace(/&amp;/g, '&').replace(/&quot;/g, '"')])),
  );
  return found.find((attrs) => selector.test(Object.entries(attrs).map(([k, v]) => `${k}=${v}`).join(' ')));
}
const content = (html: string, key: string) => tag(html, new RegExp(`(name|property)=${key.replace(/[:.]/g, '\\$&')}( |$)`))?.content;

/** The width and height a PNG says it has. */
function pngSize(file: string): { width: number; height: number } {
  const bytes = readFileSync(file);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', `${file} is not a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test('every page has its own title and description', () => {
  assert.ok(LISTED.length >= 13, `only ${LISTED.length} pages were found`);
  const titles = new Set<string>();
  for (const path of LISTED) {
    const html = page(path);
    const title = text(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? '');
    const description = content(html, 'description');
    assert.ok(title, `${path} has no title`);
    assert.ok(!titles.has(title), `${path} has the same title as another page: "${title}"`);
    titles.add(title);
    assert.ok(title.includes('Anchor'), `${path}: "${title}" does not say Anchor`);
    assert.doesNotMatch(title, /^Anchor \| Anchor$/);
    assert.ok(description && description.length >= 20, `${path} has no description`);
    assert.equal(content(html, 'og:description'), description, `${path}: the link preview's description is not the page's`);
  }
});

test('every page points at its own address and at the link preview image', () => {
  for (const path of LISTED) {
    const html = page(path);
    assert.equal(tag(html, /rel=canonical/)?.href, `${ORIGIN}${path}`, `${path}: canonical`);
    assert.equal(content(html, 'og:url'), `${ORIGIN}${path}`, `${path}: og:url`);
    assert.equal(content(html, 'og:image'), `${ORIGIN}/og.png`, `${path}: og:image`);
    assert.equal(content(html, 'og:image:width'), '1200');
    assert.equal(content(html, 'og:image:height'), '630');
    assert.equal(content(html, 'og:image:alt'), preview.alt);
    assert.equal(content(html, 'twitter:card'), 'summary_large_image');
    assert.equal(content(html, 'twitter:image'), `${ORIGIN}/og.png`, `${path}: twitter:image`);
    assert.equal(content(html, 'og:site_name'), 'Anchor');
  }
});

test('the link preview image is 1200 by 630, and says what the landing page and the benchmark say', () => {
  assert.deepEqual(pngSize(join(DIST, 'og.png')), { width: 1200, height: 630 });
  // It says the landing page's headline, word for word.
  const h1 = headings(page('/')).find((h) => h.level === 1)?.text;
  assert.equal(preview.headline, h1);
  // And the benchmark's numbers, which claims.ts holds and its own test checks against the results.
  const { anchorPaidTwice, retryingPaidTwice } = claims.benchmark;
  assert.equal(preview.stat, `${anchorPaidTwice} paid twice, against ${retryingPaidTwice}, under injected faults`);
  assert.equal(preview.stat, '0 paid twice, against 86, under injected faults');
  // og.json is what og.png was drawn with: if the text changed and the image was not drawn again, this fails.
  const drawn = JSON.parse(readFileSync(join(SITE, 'public', 'og.json'), 'utf8'));
  assert.deepEqual(drawn, { headline: preview.headline, stat: preview.stat }, 'og.png is out of date: run npm run preview-image in site/');
});

test('the icons are there, at the sizes they say, on every page', () => {
  assert.match(readFileSync(join(DIST, 'favicon.svg'), 'utf8'), /^<svg[^>]*viewBox="0 0 1024 1024"/);
  assert.deepEqual(pngSize(join(DIST, 'favicon-32.png')), { width: 32, height: 32 });
  assert.deepEqual(pngSize(join(DIST, 'apple-touch-icon.png')), { width: 180, height: 180 });
  for (const path of [...LISTED, '/404']) {
    const html = page(path === '/404' ? '404.html' : path);
    const icons = [...html.matchAll(/<link\b[^>]*rel="(?:shortcut )?icon"[^>]*href="([^"]*)"/g), ...html.matchAll(/<link\b[^>]*href="([^"]*)"[^>]*rel="(?:shortcut )?icon"/g)].map((m) => m[1]);
    assert.ok(icons.includes('/favicon.svg'), `${path} has no SVG icon`);
    assert.ok(icons.includes('/favicon-32.png'), `${path} has no PNG icon`);
    assert.equal(tag(html, /rel=apple-touch-icon/)?.href, '/apple-touch-icon.png', `${path}: apple-touch-icon`);
  }
});

test('robots.txt lets every page be read and names the sitemap', () => {
  const robots = readFileSync(join(DIST, 'robots.txt'), 'utf8');
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.doesNotMatch(robots, /^Disallow: \S/m);
  assert.match(robots, new RegExp(`^Sitemap: ${ORIGIN}/sitemap\\.xml$`, 'm'));
});

test('there is one sitemap, and it lists every page and nothing else', () => {
  const sitemap = readFileSync(join(DIST, 'sitemap.xml'), 'utf8');
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  const listed = [...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]!.slice(ORIGIN.length)).sort();
  assert.deepEqual(listed, LISTED);
  assert.ok(!listed.includes('/404'));
  // Starlight's own sitemap files are removed, so that search engines are given one list.
  assert.deepEqual(readdirSync(DIST).filter((name) => /^sitemap/.test(name)), ['sitemap.xml']);
  for (const path of [...LISTED, '/404']) assert.equal(tag(page(path === '/404' ? '404.html' : path), /rel=sitemap/)?.href, '/sitemap.xml', `${path}: rel=sitemap`);
});

test('the 404 page is in the landing page\'s style, says what happened, and leads back', () => {
  const html = page('404.html');
  assert.equal(content(html, 'robots'), 'noindex');
  assert.equal(tag(html, /rel=canonical/), undefined, 'a 404 page has no address of its own');
  assert.deepEqual(headings(html).filter((h) => h.level === 1).map((h) => h.text), ['This page has drifted off']);
  // The landing page's header and footer, not Starlight's.
  assert.match(html, /class="wrap nav/);
  assert.doesNotMatch(html, /starlight|sl-/i);
  const links = hrefs(html);
  for (const href of ['/', '/docs/', '/docs/quickstart/']) assert.ok(links.includes(href), `the 404 page has no link to ${href}`);
  // Its links are checked with the others in links.test.ts.
  assert.ok(existsSync(join(DIST, '404.html')));
});
