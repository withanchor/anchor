/**
 * Build the packages as JavaScript, ready to pack (PLAN-3 task 3.2).
 *
 *   npm run build
 *
 * Node runs TypeScript directly in this repository, but it does not strip
 * types from files inside `node_modules`, so what is published must be
 * JavaScript. This compiles every package's `src` once, with `tsc` and
 * `tsconfig.build.json`, and then lays out one folder per released package
 * under `release/`, which git ignores:
 *
 *   release/<name>/package.json   made from the package's own, see below
 *   release/<name>/dist/src/...   the JavaScript and its type declarations
 *   release/<name>/README.md, LICENSE, NOTICE
 *
 * The package.json in `packages/<name>` is not changed: development keeps
 * running from source, and every package there stays private. The one
 * written here points `exports` and `bin` at `dist`, lists the files it
 * ships, gives every package of ours the exact release version, and leaves
 * out `private`. Nothing here publishes anything; `npm publish` in one of
 * those folders would, and that is for a person to run.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = join(import.meta.dirname, '..');
export const RELEASE = join(REPO, 'release');

/**
 * Whether `target` is `folder` or under it. Not `relative(...).startsWith('..')`
 * alone: on Windows, for a path on another drive, `relative` gives that path
 * whole, which starts with a drive letter. `paths` is for the tests.
 */
export function isInside(folder: string, target: string, paths: typeof nodePath.posix = nodePath): boolean {
  const between = paths.relative(folder, target);
  return between === '' || (between !== '..' && !between.startsWith(`..${paths.sep}`) && !paths.isAbsolute(between));
}

/** The packages released, in the order each can be published: after everything it imports. */
export const RELEASED = ['core', 'x402', 'mpp', 'signer', 'mcp', 'fetch', 'seller', 'cli'] as const;

/**
 * Exports that stay in this repository. `@withanchor/x402/testing` is the fakes the tests use, and needs the x402 seller SDK
 * and express, which are not dependencies. `@withanchor/mpp/testing` is a fake seller and a fake chain, of use to these tests only.
 */
const NOT_RELEASED: Record<string, string[]> = { x402: ['./testing'], mpp: ['./testing'] };

const REPOSITORY_URL = 'git+https://github.com/withanchor/anchor.git';

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  description?: string;
  license?: string;
  keywords?: string[];
  engines?: Record<string, string>;
  type?: string;
  files?: string[];
  exports?: Record<string, string | Record<string, string>>;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  [key: string]: unknown;
}

/** `./src/x.ts` in the source becomes `./dist/src/x.js` and `./dist/src/x.d.ts`. */
const compiledPath = (path: string, ending: '.js' | '.d.ts') => path.replace(/^\.\//, './dist/').replace(/\.ts$/, ending);

/** The package.json that ships, made from the one in `packages/<name>`. */
export function releaseManifest(name: string, source: Manifest, version: string): Manifest {
  const exports: Record<string, Record<string, string>> = {};
  for (const [subpath, target] of Object.entries(source.exports ?? {})) {
    if (NOT_RELEASED[name]?.includes(subpath)) continue;
    if (typeof target !== 'string') throw new Error(`${name}: export ${subpath} is not a plain path`);
    exports[subpath] = { types: compiledPath(target, '.d.ts'), default: compiledPath(target, '.js') };
  }
  const dependencies: Record<string, string> = {};
  for (const [dependency, range] of Object.entries(source.dependencies ?? {})) {
    dependencies[dependency] = dependency.startsWith('@withanchor/') ? version : range;
  }
  const { bin } = source;
  return {
    name: source.name,
    version,
    description: source.description,
    license: source.license,
    keywords: source.keywords,
    homepage: 'https://withanchor.dev',
    repository: { type: 'git', url: REPOSITORY_URL, directory: `packages/${name}` },
    bugs: { url: 'https://github.com/withanchor/anchor/issues' },
    engines: source.engines,
    type: 'module',
    files: ['dist', 'README.md', 'LICENSE', 'NOTICE'],
    exports,
    types: exports['.']?.types,
    // A command's path without "./": npm rewrites one that starts with it when it publishes, and warns that the command was removed.
    ...(bin ? { bin: Object.fromEntries(Object.entries(bin).map(([command, target]) => [command, compiledPath(target, '.js').replace(/^\.\//, '')])) } : {}),
    dependencies,
  };
}

/** In a type declaration, `from './x.ts'` becomes `from './x.js'`, as tsc already did for the JavaScript. */
export function rewriteDeclaration(text: string): string {
  return text.replace(/((?:from|import)\s*\(?\s*['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1$2.js$3');
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** Build into `release` (or another folder, for a test). Returns the folder of each package built. */
export function build(release: string = RELEASE, log: (line: string) => void = console.log): Record<string, string> {
  const compiled = join(release, '.tsc');
  rmSync(release, { recursive: true, force: true });
  const tsc = spawnSync(process.execPath, [join(REPO, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(REPO, 'tsconfig.build.json'), '--outDir', compiled], { cwd: REPO, stdio: 'inherit' });
  if (tsc.status !== 0) throw new Error('tsc failed');

  const built: Record<string, string> = {};
  const root = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as Manifest;
  for (const name of RELEASED) {
    const source = JSON.parse(readFileSync(join(REPO, 'packages', name, 'package.json'), 'utf8')) as Manifest;
    const out = join(release, name);
    mkdirSync(out, { recursive: true });
    cpSync(join(compiled, name), join(out, 'dist'), { recursive: true });
    for (const file of walk(join(out, 'dist')).filter((path) => path.endsWith('.d.ts'))) {
      writeFileSync(file, rewriteDeclaration(readFileSync(file, 'utf8')));
    }
    writeFileSync(join(out, 'package.json'), `${JSON.stringify(releaseManifest(name, source, root.version), null, 2)}\n`);
    for (const file of ['LICENSE', 'NOTICE']) cpSync(join(REPO, file), join(out, file));
    const readme = join(REPO, 'packages', name, 'README.md');
    if (!existsSync(readme)) throw new Error(`packages/${name} has no README.md`);
    cpSync(readme, join(out, 'README.md'));
    log(`built ${relative(REPO, out)} (${source.name}@${root.version})`);
    built[name] = out;
  }
  rmSync(compiled, { recursive: true, force: true });
  return built;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
