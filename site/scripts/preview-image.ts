/**
 * Draw the link preview image and the home-screen icon:
 * npm run preview-image in site/.
 *
 *   public/og.png                 1200 by 630: the wordmark, the headline and
 *                                 the benchmark, from src/data/preview.ts
 *   public/og.json                what og.png was drawn with, so that a test
 *                                 can tell when the image is out of date
 *   public/apple-touch-icon.png   180 by 180, the mark, from favicon.svg
 *
 * They are drawn in the installed Chrome (as the browser tests are), with the
 * site's own fonts and wordmark, and committed: the build does not draw them.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { preview } from '../src/data/preview.ts';

const SITE = join(import.meta.dirname, '..');
const PUBLIC = join(SITE, 'public');
// Inlined: a page set with setContent may not load file:// fonts.
const font = (pkg: string, file: string) =>
  `data:font/woff2;base64,${readFileSync(join(SITE, 'node_modules', '@fontsource', pkg, 'files', file)).toString('base64')}`;
const wordmark = readFileSync(join(SITE, 'src', 'assets', 'anchor-wordmark-on-dark.svg'), 'utf8');
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

// The stat with its first number in green, as the landing page shows it.
const [first, ...rest] = preview.stat.split(' ');

const card = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @font-face { font-family: 'Space Grotesk'; font-weight: 600; src: url('${font('space-grotesk', 'space-grotesk-latin-600-normal.woff2')}') format('woff2'); }
  @font-face { font-family: 'JetBrains Mono'; font-weight: 400; src: url('${font('jetbrains-mono', 'jetbrains-mono-latin-400-normal.woff2')}') format('woff2'); }
  html, body { margin: 0; }
  body { width: ${preview.width}px; height: ${preview.height}px; background: #0e1116; color: #f4f2ec; box-sizing: border-box; padding: 72px 88px; display: flex; flex-direction: column; justify-content: space-between; }
  .mark svg { height: 64px; width: auto; display: block; }
  h1 { margin: 0; font: 600 84px/1.02 'Space Grotesk'; letter-spacing: -0.04em; max-width: 960px; }
  p { margin: 0; font: 400 30px/1.3 'JetBrains Mono'; color: #c9ced6; }
  b { color: #19c37d; font-weight: 400; }
  .rule { height: 1px; background: #262b33; margin-bottom: 28px; }
</style></head><body>
  <div class="mark">${wordmark}</div>
  <h1>${escape(preview.headline)}</h1>
  <div><div class="rule"></div><p><b>${escape(first!)}</b> ${escape(rest.join(' '))}</p></div>
</body></html>`;

const icon = `<!doctype html><html><head><style>html, body { margin: 0; } svg { width: 180px; height: 180px; display: block; }</style></head>
<body>${readFileSync(join(PUBLIC, 'favicon.svg'), 'utf8')}</body></html>`;

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: preview.width, height: preview.height } });
  await page.setContent(card, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const loaded = await page.evaluate(() => [document.fonts.check("600 84px 'Space Grotesk'"), document.fonts.check("400 30px 'JetBrains Mono'")]);
  if (loaded.includes(false)) throw new Error('the site fonts did not load, so the image would be drawn in a fallback font');
  await page.screenshot({ path: join(PUBLIC, 'og.png') });

  await page.setViewportSize({ width: 180, height: 180 });
  await page.setContent(icon, { waitUntil: 'load' });
  await page.screenshot({ path: join(PUBLIC, 'apple-touch-icon.png'), omitBackground: true });
} finally {
  await browser.close();
}
writeFileSync(join(PUBLIC, 'og.json'), `${JSON.stringify({ headline: preview.headline, stat: preview.stat }, null, 2)}\n`);
console.log('drew public/og.png and public/apple-touch-icon.png');
