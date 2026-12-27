/**
 * What would ship, if anything were shipped.
 *
 * Nothing is published. Every package is marked private, and this file
 * holds that until someone decides otherwise. It also asks npm what a
 * tarball of each package would hold today, so that the day the flag comes
 * off, what goes out is the source and nothing that was lying beside it:
 * no tests, no notebook, no plan, no ledger, no env file.
 *
 * `npm pack --dry-run` makes no tarball and asks the network for nothing.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO = join(import.meta.dirname, '..', '..', '..');

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  files?: string[];
  exports?: Record<string, string>;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
}
const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;

const ROOT = manifestOf(REPO);
const PACKAGES = readdirSync(join(REPO, 'packages'))
  .filter((name) => existsSync(join(REPO, 'packages', name, 'package.json')))
  .sort()
  .map((name) => ({ name, dir: join(REPO, 'packages', name), manifest: manifestOf(join(REPO, 'packages', name)) }));

/** What each package may ship besides its `src` folder. One file: the fakes `@withanchor/x402/testing` and `@withanchor/mpp/testing` export. */
const BESIDES_SRC: Record<string, string[]> = { x402: ['test/fakes.ts'], mpp: ['test/fakes.ts'] };

/** A name that must never be in a tarball, whatever else is: settings, ledgers, the notebook, anything a key is kept in. */
const NEVER = /(^|\/)\.env|\.jsonl(\.torn|\.pair)?$|NOTES|\.keystore\.json$|\.sealed\.json$|signing-key|\.pem$|(^|\/)\.anchor\/|(^|\/)real-funds\./i;

/** Ask npm what it would pack in `dir`. Undefined when npm cannot be run here. */
function wouldPack(dir: string): string[] | undefined {
  const run = spawnSync('npm pack --dry-run --json --ignore-scripts', {
    cwd: dir,
    shell: true,
    encoding: 'utf8',
    // Nothing of npm's is written to the home of whoever runs the tests, and nothing is looked up.
    env: { ...process.env, npm_config_cache: mkdtempSync(join(tmpdir(), 'npm-cache-')), npm_config_logs_max: '0', npm_config_update_notifier: 'false', npm_config_offline: 'true' },
  });
  if (run.error || run.status !== 0) return undefined;
  try {
    const [packed] = JSON.parse(run.stdout) as [{ files: { path: string }[] }];
    return packed.files.map((file) => file.path.replaceAll('\\', '/')).sort();
  } catch {
    return undefined;
  }
}
const npmRuns = wouldPack(PACKAGES[0].dir) !== undefined;

test('nothing can be published by accident: every package is private, and so is the root', () => {
  assert.equal(ROOT.private, true, 'the root');
  assert.deepEqual(PACKAGES.map((pkg) => pkg.name), ['cli', 'core', 'fetch', 'mcp', 'mpp', 'seller', 'signer', 'x402'], 'a new package needs a line here and a look at what it ships');
  for (const { name, manifest } of PACKAGES) {
    assert.equal(manifest.private, true, name);
    assert.equal(manifest.name, `@withanchor/${name}`);
    assert.equal(manifest.version, ROOT.version, `${name} has the version of the root`);
    // One package depends on exactly the version of another that is beside it.
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@withanchor/')) assert.equal(range, ROOT.version, `${name} -> ${dependency}`);
    }
  }
});


test('each package names what it ships: its source, and everything it exports is in that', () => {
  for (const { name, manifest } of PACKAGES) {
    assert.deepEqual(manifest.files, ['src', ...(BESIDES_SRC[name] ?? [])], `${name}: "files"`);
    const reachable = [...Object.values(manifest.exports ?? {}), ...Object.values(manifest.bin ?? {})];
    assert.ok(reachable.length > 0, `${name} exports nothing`);
    for (const target of reachable) {
      const path = target.replace(/^\.\//, '');
      assert.ok(manifest.files!.some((entry) => path === entry || path.startsWith(`${entry}/`)), `${name} exports ${target}, which it does not ship`);
      assert.ok(existsSync(join(REPO, 'packages', name, path)), `${name} exports ${target}, which is not there`);
    }
    for (const [command, target] of Object.entries(manifest.bin ?? {})) {
      // A checkout on Windows may end its lines with CRLF; what is checked here is that the line is there.
      assert.match(readFileSync(join(REPO, 'packages', name, target), 'utf8'), /^#!\/usr\/bin\/env node\r?\n/, `the ${command} command has no first line that says how to run it`);
    }
  }
  // The root is a workspace and is never the thing shipped. If it is packed all the same, it is this much.
  assert.deepEqual(ROOT.files, ['README.md', 'SECURITY.md']);
});

test('what npm would pack from each package is its source and nothing that lay beside it', { skip: !npmRuns && 'npm cannot be run here' }, () => {
  for (const { name, dir } of PACKAGES) {
    const packed = wouldPack(dir)!;
    assert.ok(packed, name);
    assert.ok(packed.includes('package.json'));
    assert.ok(packed.includes('src/index.ts'), `${name} ships no src/index.ts`);
    const allowed = new Set(['package.json', 'README.md', 'LICENSE', ...(BESIDES_SRC[name] ?? [])]);
    for (const path of packed) {
      assert.ok(path.startsWith('src/') || allowed.has(path), `${name} would ship ${path}`);
      assert.doesNotMatch(path, NEVER, `${name} would ship ${path}`);
    }
    // Every source file is there: the list is not narrower than the folder.
    const count = (folder: string): number => readdirSync(folder, { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? count(join(folder, entry.name)) : 1), 0);
    assert.equal(packed.filter((path) => path.startsWith('src/')).length, count(join(dir, 'src')), `${name}: every file under src`);
  }
});

test('what npm would pack from the root is three files, whatever else is in the folder', { skip: !npmRuns && 'npm cannot be run here' }, () => {
  // The root folder holds the notebook, ledgers of live runs and files that are not in git at all.
  // npm does not read git's exclude file, so without a list in package.json it would pack what git never tracked.
  const packed = wouldPack(REPO)!;
  assert.ok(packed);
  const allowed = new Set(['package.json', 'README.md', 'SECURITY.md', 'LICENSE']);
  for (const path of packed) {
    assert.ok(allowed.has(path), `the root would ship ${path}`);
    assert.doesNotMatch(path, NEVER);
  }
  assert.ok(packed.includes('README.md') && packed.includes('SECURITY.md') && packed.includes('package.json'));
});

// ---------------------------------------------------------------------------
// What `npm run build` makes: the packages as JavaScript (PLAN-3 task 3.2)
// ---------------------------------------------------------------------------

const { build, isInside, RELEASED } = await import('../../../scripts/build.ts');

test('a path is inside a folder only when it is under it, on another drive included', async () => {
  const { posix, win32 } = await import('node:path');
  // On a Windows runner the repository may be on D: and the temporary folder on C:. `relative` then gives an absolute path, not one starting with "..".
  assert.equal(isInside('D:\\a\\anchor\\anchor', 'C:\\Users\\runner\\AppData\\Local\\Temp\\check', win32), false);
  assert.equal(isInside('D:\\a\\anchor\\anchor', 'D:\\a\\anchor\\anchor\\packages\\core\\src\\state.ts', win32), true);
  assert.equal(isInside('D:\\a\\anchor\\anchor', 'D:\\a\\anchor\\other', win32), false);
  assert.equal(isInside('/home/dev/anchor', '/tmp/check', posix), false);
  assert.equal(isInside('/home/dev/anchor', '/home/dev/anchor/packages/core', posix), true);
  assert.equal(isInside('/home/dev/anchor', '/home/dev/anchor', posix), true);
  assert.equal(isInside('/home/dev/anchor', '/home/dev/anchor..else/x', posix), false);
  assert.equal(isInside('/home/dev/anchor', '/home/dev/anchor/..data/x', posix), true, 'a name that starts with two dots is a name');
});
const built = build(join(mkdtempSync(join(tmpdir(), 'release-')), 'release'), () => {});

test('the build makes the eight released packages, each a public package at the release version, pointing at JavaScript', () => {
  assert.deepEqual(Object.keys(built), ['core', 'x402', 'mpp', 'signer', 'mcp', 'fetch', 'seller', 'cli']);
  assert.deepEqual([...RELEASED], ['core', 'x402', 'mpp', 'signer', 'mcp', 'fetch', 'seller', 'cli'], 'each after everything it imports');
  for (const [name, dir] of Object.entries(built)) {
    const manifest = manifestOf(dir) as Manifest & Record<string, unknown>;
    assert.equal(manifest.name, `@withanchor/${name}`);
    assert.equal(manifest.version, ROOT.version);
    assert.equal(manifest.private, undefined, `${name}: the release manifest is publishable`);
    assert.deepEqual(manifest.files, ['dist', 'README.md', 'LICENSE', 'NOTICE']);
    assert.equal(manifest.license, 'Apache-2.0');
    assert.deepEqual(manifest.engines, { node: '>=22.18' });
    assert.deepEqual(manifest.repository, { type: 'git', url: 'git+https://github.com/withanchor/anchor.git', directory: `packages/${name}` });
    assert.ok(typeof manifest.description === 'string' && (manifest.keywords as string[]).length > 0);
    for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@withanchor/')) assert.equal(range, ROOT.version, `${name} -> ${dependency} is the exact release version`);
    }
    // Every export and command is compiled JavaScript that is there, with its types beside it.
    const exports = manifest.exports as unknown as Record<string, { types: string; default: string }>;
    assert.ok(!('./testing' in exports), `${name} ships no test helpers`);
    for (const [subpath, { types, default: js }] of Object.entries(exports)) {
      assert.match(js, /^\.\/dist\/src\/.+\.js$/, `${name} ${subpath}`);
      assert.ok(existsSync(join(dir, js)) && existsSync(join(dir, types)), `${name} ${subpath}`);
    }
    for (const [command, target] of Object.entries(manifest.bin ?? {})) {
      // Without "./": npm rewrites a bin path that starts with it when it publishes, and says the command "was invalid and removed".
      assert.match(target, /^dist\/src\/.+\.js$/);
      assert.match(readFileSync(join(dir, target), 'utf8'), /^#!\/usr\/bin\/env node\n/, `the ${command} command says how to run it`);
    }
  }
});

test('npm finds nothing to correct in a built manifest, so what is published is what the build wrote', { skip: !npmRuns && 'npm cannot be run here' }, () => {
  for (const [name, dir] of Object.entries(built)) {
    // A copy of the manifest alone, in a folder of its own: `npm pkg fix` rewrites the file it is given.
    const copy = mkdtempSync(join(tmpdir(), 'release-fix-'));
    writeFileSync(join(copy, 'package.json'), readFileSync(join(dir, 'package.json'), 'utf8'));
    const run = spawnSync('npm pkg fix --ignore-scripts', {
      cwd: copy,
      shell: true,
      encoding: 'utf8',
      env: { ...process.env, npm_config_cache: mkdtempSync(join(tmpdir(), 'npm-cache-')), npm_config_logs_max: '0', npm_config_update_notifier: 'false', npm_config_offline: 'true' },
    });
    assert.equal(run.status, 0, `${name}: npm pkg fix failed: ${run.stderr}`);
    assert.deepEqual(manifestOf(copy), manifestOf(dir), `${name}: npm would change the manifest when publishing`);
  }
});

test('the built entry file still loads on an old Node, and says there that the Node is too old (release 0.2.0 plan, step 0.1)', async () => {
  const { Script } = await import('node:vm');
  const { startedOn, tooOld } = await import('./stated-node.ts');
  const main = join(built.cli!, manifestOf(built.cli!).bin!.withanchor!);
  const text = readFileSync(main, 'utf8');
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // What tsc adds to a file that imports and exports nothing. Node 12.17 and newer read the file as a module, where it means nothing.
  assert.match(text, /\nexport \{\};\n$/);
  // Without that line the file parses as a script: it has no static import, no other export and no top-level await.
  assert.doesNotThrow(() => new Script(text.replace(/\nexport \{\};\n$/, '\n'), { filename: main }));
  assert.deepEqual(code.match(/\bimport\s*\([^)]*\)/g), ['import("./run.js")'], 'one load, of the command');
  assert.doesNotMatch(code, /\bawait\b|\?\?|\?\./);
  assert.ok(existsSync(join(main, '..', 'run.js')), 'the command it loads is beside it');
  // The command is not loaded here: the build is outside the repository and has no dependencies installed. Nothing but the check runs.
  for (const found of ['22.17.1', '20.20.2', '18.20.8', '12.22.12']) {
    const run = startedOn(found, main, ['--version']);
    assert.equal(run.stderr, `${tooOld(found)}\n`, found);
    assert.equal(run.stdout, '', found);
    assert.equal(run.status, 1, found);
  }
});

test('no compiled file still imports a .ts file, in its code or its types', () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
  for (const [name, dir] of Object.entries(built)) {
    for (const file of walk(join(dir, 'dist'))) {
      assert.match(file, /\.(js|d\.ts)$/, `${name} ships ${file}`);
      assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:from|import)\s*\(?\s*['"]\.{1,2}\/[^'"]+\.ts['"]/, `${file} imports a .ts file`);
    }
  }
});

test('what npm would pack from each built package is its JavaScript, its manifest, README, LICENSE and NOTICE, and nothing else', { skip: !npmRuns && 'npm cannot be run here' }, () => {
  for (const [name, dir] of Object.entries(built)) {
    const packed = wouldPack(dir)!;
    assert.ok(packed, name);
    for (const required of ['package.json', 'README.md', 'LICENSE', 'NOTICE', 'dist/src/index.js', 'dist/src/index.d.ts']) assert.ok(packed.includes(required), `${name} does not ship ${required}`);
    for (const path of packed) {
      assert.ok(path.startsWith('dist/src/') || ['package.json', 'README.md', 'LICENSE', 'NOTICE'].includes(path), `${name} would ship ${path}`);
      assert.doesNotMatch(path, NEVER, `${name} would ship ${path}`);
      assert.doesNotMatch(path, /\.test\.|(^|\/)test\/|PLAN|BRIEF|CLAUDE|DECISIONS/i, `${name} would ship ${path}`);
    }
  }
});

test('a released package depends on no package that is not released: an install from npm would fail', () => {
  for (const { name, manifest } of PACKAGES) {
    if (!(RELEASED as readonly string[]).includes(name)) continue;
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (dependency.startsWith('@withanchor/')) assert.ok((RELEASED as readonly string[]).includes(dependency.slice('@withanchor/'.length)), `${name} -> ${dependency}, which is not released`);
    }
  }
});
