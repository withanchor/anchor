/**
 * Run tests against the built JavaScript instead of the source (PLAN-3 task 3.2).
 *
 *   npm run build
 *   npm run test:dist
 *
 * The tests import `../src/x.ts` and `@withanchor/<name>`, which in this
 * repository lead to `packages/<name>/src/x.ts`. Loaded with `--import`, this
 * sends every such file to its compiled twin, `release/<name>/dist/src/x.js`,
 * so the same tests run on what would be published. A file with no twin is a
 * failure, not a quiet fall back to the source.
 */
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isInside } from './build.ts';

const REPO = join(import.meta.dirname, '..');
const PACKAGES = join(REPO, 'packages');
const RELEASE = join(REPO, 'release');

/** The compiled twin of a source file of ours, or undefined for anything else. */
export function twinOf(path: string): string | undefined {
  if (!isInside(PACKAGES, path)) return undefined;
  const inside = relative(PACKAGES, path);
  if (!inside.endsWith('.ts')) return undefined;
  const [name, folder, ...rest] = inside.split(sep);
  if (folder !== 'src' || !name) return undefined;
  return join(RELEASE, name, 'dist', 'src', ...rest).replace(/\.ts$/, '.js');
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (!resolved.url.startsWith('file:')) return resolved;
    const twin = twinOf(fileURLToPath(resolved.url));
    if (twin === undefined) return resolved;
    if (!existsSync(twin)) throw new Error(`${relative(REPO, twin)} is not built. Run npm run build first`);
    return { ...resolved, url: pathToFileURL(twin).href, format: 'module' };
  },
});
