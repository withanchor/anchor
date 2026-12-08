/**
 * The hero's badges: the version on npm and the stars on GitHub, as plain
 * text, read once at build time. No image or script from another site is put
 * on the page.
 *
 * If a request fails or takes too long, the build goes on: the version falls
 * back to the one in packages/cli/package.json, and the stars are left out.
 * The stars are left out too while there are none: "★ 0 on GitHub" says
 * nothing worth saying.
 * ANCHOR_SITE_OFFLINE=1 skips both requests (the tests build that way).
 */
import cli from '../../../packages/cli/package.json' with { type: 'json' };

export interface Badges {
  /** The version of @withanchor/cli, without a leading "v". */
  version: string;
  /** Where the version came from. */
  versionFrom: 'npm' | 'package.json';
  /** The repository's stars on GitHub, or null when there are none or they could not be read. */
  stars: number | null;
}

const TIMEOUT_MS = 5000;

/** The star count to show, from what GitHub answered: a whole number above zero, or null for none. */
export function starsToShow(count: unknown): number | null {
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : null;
}

async function json(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'withanchor.dev site build' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

async function read(): Promise<Badges> {
  const fallback: Badges = { version: cli.version, versionFrom: 'package.json', stars: null };
  if (process.env.ANCHOR_SITE_OFFLINE === '1') return fallback;

  const [npm, github] = await Promise.allSettled([
    json('https://registry.npmjs.org/@withanchor/cli/latest'),
    json('https://api.github.com/repos/withanchor/anchor'),
  ]);
  const version = npm.status === 'fulfilled' ? (npm.value as { version?: unknown }).version : undefined;
  const stars = github.status === 'fulfilled' ? (github.value as { stargazers_count?: unknown }).stargazers_count : undefined;
  return {
    version: typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version) ? version : fallback.version,
    versionFrom: typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version) ? 'npm' : 'package.json',
    stars: starsToShow(stars),
  };
}

let once: Promise<Badges> | undefined;

/** The badges, read at most once per build. */
export function badges(): Promise<Badges> {
  once ??= read();
  return once;
}
