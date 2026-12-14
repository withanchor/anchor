/**
 * No dead link: every link on the landing page, in the docs and in the
 * README leads somewhere, as far as can be known offline (scripts/links.ts).
 * Outside addresses are asked by `npm run check-links -- --online`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, checkAll, checkedPages, readmeLinks, REPO } from '../scripts/links.ts';
import { sidebar } from '../src/data/sidebar.ts';

test('every link on the landing page, in the docs and in the README leads somewhere', () => {
  const results = checkAll();
  assert.ok(results.length > 300, `read ${results.length} links`);
  const dead = results.filter((r) => !r.verdict.ok).map((r) => `${r.link.from}: ${r.link.href} (${'why' in r.verdict ? r.verdict.why : ''})`);
  assert.deepEqual(dead, []);
});

test('the check reads every docs page, and finds a dead link when there is one', () => {
  const site = checkedPages();
  for (const page of ['/', '/404', ...sidebar.flatMap((group) => group.items.map((item) => item.link as string))]) {
    assert.ok(site.has(page), `${page} was not read`);
  }
  for (const href of ['/docs/nowhere/', '/docs/rules/#no-such-heading', 'https://withanchor.dev/docs/missing', 'https://github.com/withanchor/anchor/blob/main/no-such-file.md', 'https://github.com/withanchor/anchor/blob/main/real-funds.registry']) {
    assert.equal(check({ from: '/', href }, site).ok, false, `${href} was taken for a live link`);
  }
  assert.equal(check({ from: 'README.md', href: 'NO-SUCH-FILE.md' }, site).ok, false);
  assert.equal(check({ from: '/', href: '/docs/mainnet/#networks' }, site).ok, true);
});

test('the README points at the docs on withanchor.dev, and every docs link it has is a page', () => {
  const docs = readmeLinks().filter((link) => link.href.startsWith('https://withanchor.dev/docs'));
  assert.ok(docs.length >= 10, `${docs.length} docs links`);
  const site = checkedPages();
  for (const link of docs) assert.ok(check(link, site).ok, link.href);
  // No link into the old README's sections, and no docs left behind in it.
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /\]\(#/);
  assert.ok(readme.split('\n').length < 150, 'the README is the short one');
});

test('the landing page sends its readers to the docs pages', () => {
  const html = checkedPages().get('/')!;
  const linked = (name: string) => html.match(new RegExp(`href="([^"]+)"[^>]*data-link="${name}"`))?.[1];
  assert.equal(linked('method'), '/docs/benchmark/');
  assert.equal(linked('quickstart'), '/docs/quickstart/');
  assert.equal(linked('record'), '/docs/mainnet/#networks');
  assert.equal(linked('sell'), '/docs/sell/');
  assert.equal(linked('facilitators'), '/docs/facilitators/');
  assert.match(html, /href="\/docs\/"[^>]*>Read the docs/);
});
