/**
 * Helpers for the static tests: read a built page and pull out what the
 * tests look at. The site must have been built first (scripts/test.ts does).
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const SITE = join(import.meta.dirname, '..');
export const DIST = join(SITE, 'dist');
export const REPO = join(SITE, '..');

/** The HTML of a built page, by its path on the site ("/", "/docs/"). */
export function page(path: string): string {
  const file = path.endsWith('/') ? join(DIST, path, 'index.html') : join(DIST, path);
  if (!existsSync(file)) throw new Error(`${path} was not built: run the site's tests with npm test, which builds it first`);
  return readFileSync(file, 'utf8');
}

/** Text with tags removed and entities and spaces made plain. */
export function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Every heading, in order: its level and its text. */
export function headings(html: string): { level: number; text: string }[] {
  return [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => ({ level: Number(m[1]), text: text(m[2]!) }));
}

/** Every href on the page. */
export function hrefs(html: string): string[] {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));
}

/** The text of the elements that carry data-claim="<name>". */
export function claimed(html: string, name: string): string[] {
  return [...html.matchAll(new RegExp(`<[a-z0-9]+\\b[^>]*data-claim="${name}"[^>]*>([\\s\\S]*?)<\\/`, 'g'))].map((m) => text(m[1]!));
}
