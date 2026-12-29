/**
 * Draw the link preview image and the home-screen icon:
 * npm run preview-image in site/.
 *
 *   public/og.png                 1200 by 630: the name, the headline and the
 *                                 benchmark, from src/data/preview.ts
 *   public/og.json                what og.png was drawn with, so that a test
 *                                 can tell when the image is out of date
 *   public/apple-touch-icon.png   180 by 180, the mark, from favicon.svg
 *
 * They are drawn in the installed Chrome (as the browser tests are), with the
 * site's own fonts, and committed: the build does not draw them.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { RETRYING_PAYER } from '../src/data/benchmark-marks.ts';
import { preview } from '../src/data/preview.ts';

const SITE = join(import.meta.dirname, '..');
const PUBLIC = join(SITE, 'public');
// Inlined: a page set with setContent may not load file:// fonts.
const font = (pkg: string, file: string) =>
  `data:font/woff2;base64,${readFileSync(join(SITE, 'node_modules', pkg, 'files', file)).toString('base64')}`;
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

const [first, ...rest] = preview.stat.split(' ');

/** A payer's purchases, a mark for each, as the page's benchmark draws them: paid once in green, twice in red, never as an outline. */
const ACROSS = 40;
const marks = (payer: string) => [...payer]
  .map((mark, i) => {
    const [x, y] = [(i % ACROSS) * 21, Math.floor(i / ACROSS) * 21];
    if (mark === '2') return `<rect x="${x}" y="${y}" width="9" height="9" rx="1.5" fill="#ff4b2b"/><rect x="${x + 5}" y="${y + 5}" width="9" height="9" rx="1.5" fill="#ff4b2b"/>`;
    if (mark === '0') return `<rect x="${x + 0.75}" y="${y + 0.75}" width="12.5" height="12.5" rx="2" fill="none" stroke="#7fae98" stroke-width="1.5"/>`;
    return `<rect x="${x}" y="${y}" width="14" height="14" rx="2" fill="#19c37d"/>`;
  })
  .join('');

const card = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @font-face { font-family: 'Archivo Variable'; font-weight: 100 900; font-stretch: 62% 125%; src: url('${font('@fontsource-variable/archivo', 'archivo-latin-wdth-normal.woff2')}') format('woff2'); }
  @font-face { font-family: 'Space Grotesk'; font-weight: 500; src: url('${font('@fontsource/space-grotesk', 'space-grotesk-latin-500-normal.woff2')}') format('woff2'); }
  @font-face { font-family: 'Space Grotesk'; font-weight: 600; src: url('${font('@fontsource/space-grotesk', 'space-grotesk-latin-600-normal.woff2')}') format('woff2'); }
  html, body { margin: 0; }
  body { width: ${preview.width}px; height: ${preview.height}px; background: #19c37d; color: #0e1116; display: flex; flex-direction: column; }
  .top { flex: 1; padding: 48px 76px 0; display: flex; flex-direction: column; gap: 34px; }
  .name { font: 600 44px/1 'Space Grotesk'; letter-spacing: -0.03em; }
  h1 { margin: 0; font: 800 122px/0.9 'Archivo Variable'; font-stretch: 122%; letter-spacing: -0.035em; max-width: 1060px; }
  .under { background: #052a1c; color: #f4f2ec; padding: 30px 76px 34px; }
  p { margin: 0 0 22px; font: 500 30px/1.2 'Space Grotesk'; }
  b { color: #19c37d; font-weight: 600; }
  .payers { display: grid; grid-template-columns: 1fr 1fr; gap: 48px; font: 500 22px/1 'Space Grotesk'; }
  svg { display: block; width: 100%; height: auto; margin-top: 14px; }
</style></head><body>
  <div class="top"><div class="name">anchor.</div><h1>${escape(preview.headline)}</h1></div>
  <div class="under"><p><b>${escape(first!)}</b> ${escape(rest.join(' '))}</p>
    <div class="payers">
      <div>Anchor<svg viewBox="0 0 833 98">${marks('1'.repeat(RETRYING_PAYER.length))}</svg></div>
      <div>A payer that retries<svg viewBox="0 0 833 98">${marks(RETRYING_PAYER)}</svg></div>
    </div></div>
</body></html>`;

const icon = `<!doctype html><html><head><style>html, body { margin: 0; } svg { width: 180px; height: 180px; display: block; }</style></head>
<body>${readFileSync(join(PUBLIC, 'favicon.svg'), 'utf8')}</body></html>`;

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: preview.width, height: preview.height } });
  await page.setContent(card, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const loaded = await page.evaluate(() => [document.fonts.check("800 122px 'Archivo Variable'"), document.fonts.check("500 30px 'Space Grotesk'")]);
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
