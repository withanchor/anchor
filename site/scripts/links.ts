/**
 * Every link on the site and in the README, and whether it leads somewhere.
 *
 * Read from the built site (dist/), so that what is checked is what is
 * served: the landing page and every docs page, every `href` and `src`.
 * And from the repository's README.md, its Markdown links and its HTML.
 *
 * Offline, a link is checked where its target is known without the network:
 *
 *   on this site       /path or https://withanchor.dev/path: the page is in
 *                      dist/, and a #fragment is an id on that page
 *   in the repository  https://github.com/withanchor/anchor/blob|tree/main/<path>,
 *                      or a relative link in the README: the file is one git
 *                      tracks or would track (not ignored)
 *
 * Anything else is outside: npm, the faucet, badges, x402.org. Those are
 * fetched only with `node scripts/check-links.ts --online`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export const SITE = join(import.meta.dirname, '..');
export const DIST = join(SITE, 'dist');
export const REPO = join(SITE, '..');
export const SITE_ORIGIN = 'https://withanchor.dev';
export const GITHUB = 'https://github.com/withanchor/anchor';

export interface Link {
  /** Where the link is: a page path such as /docs/rules/, or README.md. */
  from: string;
  href: string;
}

export type Verdict = { ok: true; kind: 'site' | 'repository' | 'mail' } | { ok: true; kind: 'outside' } | { ok: false; why: string };

const decode = (text: string) => text.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');

/** Every HTML page in dist/, by the path it is served at. */
export function pages(): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.html')) {
        const served = `/${relative(DIST, path).split(sep).join('/')}`.replace(/index\.html$/, '').replace(/\.html$/, '');
        found.set(served, readFileSync(path, 'utf8'));
      }
    }
  };
  walk(DIST);
  return found;
}

/** The landing page, the docs and the 404 page: the pages a reader reaches. */
export function checkedPages(): Map<string, string> {
  return new Map([...pages()].filter(([path]) => path === '/' || path === '/404' || path.startsWith('/docs/')));
}

export function linksIn(path: string, html: string): Link[] {
  return [...html.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((m) => ({ from: path, href: decode(m[1]!) }));
}

export function readmeLinks(): Link[] {
  const text = readFileSync(join(REPO, 'README.md'), 'utf8');
  const markdown = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!);
  const html = [...text.matchAll(/\s(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1]!);
  return [...markdown, ...html].map((href) => ({ from: 'README.md', href }));
}

let files: Set<string> | undefined;
/** The files git tracks, or would track: not ignored. */
export function repositoryFiles(): Set<string> {
  files ??= new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean));
  return files;
}

function inRepository(path: string): boolean {
  const clean = decodeURIComponent(path).replace(/\/$/, '');
  const all = repositoryFiles();
  return clean === '' || all.has(clean) || [...all].some((file) => file.startsWith(`${clean}/`));
}

/** The ids on a page, for its #fragments. */
function ids(html: string): Set<string> {
  return new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => decode(m[1]!)));
}

export function check(link: Link, site: Map<string, string>): Verdict {
  const { href, from } = link;
  if (href.startsWith('mailto:')) return /^mailto:[^@\s]+@[^@\s]+\.[a-z]+$/.test(href) ? { ok: true, kind: 'mail' } : { ok: false, why: 'not an address' };

  // On this site.
  let local: string | undefined;
  if (href.startsWith(SITE_ORIGIN)) local = href.slice(SITE_ORIGIN.length) || '/';
  else if (href.startsWith('/') && !href.startsWith('//')) local = href;
  else if (href.startsWith('#') && from !== 'README.md') local = `${from}${href}`;
  if (local !== undefined) {
    const [path, fragment] = local.split('#') as [string, string | undefined];
    const page = path.endsWith('/') ? path : site.has(`${path}/`) ? `${path}/` : path;
    const html = site.get(page) ?? pages().get(page);
    if (html === undefined) {
      // A file the site serves as it is: an asset, the sitemap, SKILL.md.
      if (existsSync(join(DIST, path)) && statSync(join(DIST, path)).isFile()) return fragment ? { ok: false, why: `${path} is a file, with no #${fragment}` } : { ok: true, kind: 'site' };
      return { ok: false, why: `${path} is not on the site` };
    }
    if (fragment && !ids(html).has(decodeURIComponent(fragment))) return { ok: false, why: `${page} has no #${fragment}` };
    return { ok: true, kind: 'site' };
  }

  // In the repository.
  const github = new RegExp(`^${GITHUB.replace(/[.]/g, '\\.')}(?:/(blob|tree)/main/([^#?]+))?/?(?:[#?].*)?$`).exec(href);
  if (github) {
    if (github[2] === undefined) return { ok: true, kind: 'repository' };
    return inRepository(github[2]) ? { ok: true, kind: 'repository' } : { ok: false, why: `${github[2]} is not in the repository` };
  }
  if (href.startsWith(`${GITHUB}/`)) {
    // The repository's own pages on GitHub: actions, the workflow badge, the watch page, the private form for a security report.
    const rest = href.slice(GITHUB.length + 1);
    if (rest === 'actions' || rest === 'subscription' || rest === 'security/advisories/new') return { ok: true, kind: 'repository' };
    // The page that offers the issue forms: there only while the repository has forms to offer.
    if (rest === 'issues/new/choose') return inRepository('.github/ISSUE_TEMPLATE/config.yml') ? { ok: true, kind: 'repository' } : { ok: false, why: 'the repository has no issue forms to choose from' };
    const workflow = /^actions\/workflows\/([\w.-]+)(?:\/badge\.svg)?$/.exec(rest);
    if (workflow) return inRepository(`.github/workflows/${workflow[1]}`) ? { ok: true, kind: 'repository' } : { ok: false, why: `there is no workflow ${workflow[1]}` };
    return { ok: false, why: `this check does not know ${href}` };
  }
  if (from === 'README.md' && !/^[a-z]+:/.test(href)) {
    if (href.startsWith('#')) return { ok: false, why: 'the README has no sections to link to within itself' };
    return inRepository(href) ? { ok: true, kind: 'repository' } : { ok: false, why: `${href} is not in the repository` };
  }
  if (/^https?:\/\//.test(href)) return { ok: true, kind: 'outside' };
  return { ok: false, why: 'not a link this check knows how to read' };
}

/** Every link, checked offline. */
export function checkAll(): { link: Link; verdict: Verdict }[] {
  const site = checkedPages();
  const links = [...[...site].flatMap(([path, html]) => linksIn(path, html)), ...readmeLinks()];
  return links.map((link) => ({ link, verdict: check(link, site) }));
}
