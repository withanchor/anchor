/**
 * Install the packages from their tarballs, outside the repository, and run
 * the docs' quickstart with what was installed (PLAN-3 task 3.3).
 *
 *   npm run install-check
 *
 * 1. `npm run build`, then `npm pack` each released package.
 * 2. In an empty folder under the system's temporary folder, `npm install`
 *    the eight tarballs. Their dependencies (viem, undici, and the x402 and
 *    Coinbase libraries the seller uses) come from the npm registry, so this
 *    needs the network.
 * 3. Run the installed command as a process: `withanchor --help`,
 *    `--version`, and once on a Node that says it is too old.
 * 4. Run the quickstart's command lines, read from the docs, through the
 *    installed `runCli`, with the installed signer, in a clean folder.
 * 5. Run the installed `withanchor ledger check` on the ledger it left.
 * 6. Selling, which is in beta: the installed `sell init` answers its
 *    questions and writes a seller's file, and the installed command, as a
 *    process, explains `sell init` and `sell start`.
 *
 * What stands in for what, as in packages/cli/test/quickstart.test.ts: a
 * person who types made-up passphrases (the commands refuse to read one from
 * anything but a terminal); a local seller with the quickstart's route, price and
 * recipient, a fake facilitator and a fake chain, taken from this
 * repository's test fakes. Those stand-ins are the far side of the payment.
 * Everything that pays or sells (cli, fetch, mcp, signer, seller, x402, core) is loaded from
 * the folder the tarballs were installed in, and the check fails if any of
 * those is loaded from this repository's source.
 *
 * No real funds, no real chain, no real facilitator, and nothing published.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, isInside, REPO, RELEASED } from './build.ts';

const log = (line: string) => console.log(`install-check: ${line}`);

// Every module loaded from here on, by where it came from.
const loaded = new Set<string>();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url.startsWith('file:')) loaded.add(fileURLToPath(resolved.url));
    return resolved;
  },
});

const npm = (args: string[], cwd: string) => {
  const run = spawnSync(`npm ${args.join(' ')}`, { cwd, shell: true, encoding: 'utf8', env: { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' } });
  if (run.status !== 0) throw new Error(`npm ${args[0]} failed in ${cwd}:\n${run.stderr}`);
  return run.stdout;
};

/**
 * The command lines of the quickstart that runs a seller of its own, in
 * order: the docs page that a clone follows (own-seller.mdx).
 */
function quickstartLines(): string[] {
  const page = readFileSync(join(REPO, 'site', 'src', 'content', 'docs', 'own-seller.mdx'), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const lines: string[] = [];
  let open: string | undefined;
  for (const line of page) {
    // A code block inside a numbered step is indented.
    const bare = line.trim();
    if (open === undefined && bare.startsWith('```')) open = bare.slice(3).trim();
    else if (open !== undefined && bare === '```') open = undefined;
    else if (open === 'bash' && line.trim() !== '' && !line.trim().startsWith('#')) lines.push(line.trim());
  }
  return lines;
}

/**
 * `origin: 'registry'` (`npm run install-check -- --registry`) skips the build
 * and installs this version of the eight packages from the npm registry
 * instead: the check after publishing, of what anyone would get.
 */
export async function installCheck(origin: 'tarballs' | 'registry' = 'tarballs'): Promise<void> {
  // The folder by its real path. Node names a loaded module by its real path, and the checks below compare those names with this folder.
  // On macOS the temporary folder is reached through a link (/var is /private/var), so the path as given would match none of them.
  const top = realpathSync(mkdtempSync(join(tmpdir(), 'anchor-install-check-')));
  assert.ok(!isInside(REPO, top), 'the check folder is outside the repository');

  // 1. Build and pack, or name the published versions.
  let specs: string[];
  if (origin === 'registry') {
    const { version } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { version: string };
    specs = RELEASED.map((name) => `@withanchor/${name}@${version}`);
    log(`installing from the npm registry: ${specs.join(', ')}`);
  } else {
    const built = build(undefined, log);
    const tarballs = join(top, 'tarballs');
    mkdirSync(tarballs);
    for (const name of RELEASED) npm(['pack', '--silent', '--pack-destination', JSON.stringify(tarballs)], built[name]!);
    const packed = readdirSync(tarballs).sort();
    log(`packed ${packed.join(', ')}`);
    assert.equal(packed.length, RELEASED.length);
    specs = packed.map((file) => JSON.stringify(join(tarballs, file)));
  }

  // 2. Install them in an empty folder.
  const project = join(top, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), `${JSON.stringify({ name: 'install-check', private: true, type: 'module' }, null, 2)}\n`);
  npm(['install', '--no-save', ...specs], project);
  const installed = join(project, 'node_modules', '@withanchor');
  assert.deepEqual(readdirSync(installed).sort(), [...RELEASED].sort());
  for (const name of RELEASED) assert.ok(!existsSync(join(installed, name, 'src')), `${name}: no TypeScript source was installed`);
  log(`installed in ${project}`);

  // 3. The installed command, as a process.
  const bin = join(installed, 'cli', 'dist', 'src', 'main.js');
  const help = spawnSync(process.execPath, [bin, '--help'], { cwd: project, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^usage: withanchor <command>/);
  const version = spawnSync(process.execPath, [bin, '--version'], { cwd: project, encoding: 'utf8' });
  assert.equal(version.stdout.trim(), JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version);
  const shim = join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'withanchor.cmd' : 'withanchor');
  assert.ok(existsSync(shim), 'npm made the withanchor command');
  const viaShim = spawnSync(`${JSON.stringify(shim)} --help`, { cwd: project, encoding: 'utf8', shell: true });
  assert.equal(viaShim.status, 0, viaShim.stderr);
  log(`withanchor --help and --version answer (${version.stdout.trim()})`);
  // On a Node that says it is too old, the installed command says so in one sentence and runs nothing else.
  const older = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process.versions, 'node', { value: '20.20.2' });")}`;
  const refused = spawnSync(process.execPath, ['--import', older, bin, '--version'], { cwd: project, encoding: 'utf8' });
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^withanchor: this is Node 20\.20\.2, and Anchor needs Node 22\.18 or newer; get it from https:\/\/nodejs\.org and run this again\r?\n$/);
  log('withanchor on a Node stated as 20.20.2 says it is too old, and stops');

  // 4. The quickstart, through what was installed.
  const from = (name: string) => pathToFileURL(join(installed, name, 'dist', 'src', 'index.js')).href;
  const cli = (await import(from('cli'))) as { runCli: (args: string[], io: unknown) => Promise<number> };
  const signer = (await import(from('signer'))) as { runSigner: (args: string[], io: unknown) => Promise<number> };
  const x402 = (await import(from('x402'))) as { fetchOnNewConnection: typeof fetch };
  const fakes = await import(pathToFileURL(join(REPO, 'packages', 'x402', 'test', 'fakes.ts')).href);

  const seller = readFileSync(join(REPO, 'examples', 'live', 'seller.ts'), 'utf8');
  const payTo = /const DEFAULT_PAY_TO = '(0x[0-9a-fA-F]{40})';/.exec(seller)?.[1];
  const port = /const DEFAULT_PORT = (\d+);/.exec(seller)?.[1];
  const price = /'GET \/report': \{\s*accepts: \[\{ scheme: 'exact', price: '(\$[0-9.]+)'/.exec(seller)?.[1];
  assert.ok(payTo && port && price, 'the seller script says what it serves');
  const chain = new fakes.FakeChain();
  const shop = await fakes.startSeller(new fakes.FakeFacilitator(chain), [{ path: '/report', price, payTo, body: { report: 'paid content' } }]);
  const sellerAt = `http://localhost:${port}`;

  const work = join(top, 'quickstart');
  const own = join(top, 'state');
  mkdirSync(work);
  mkdirSync(own);
  const RULE = 'made up for the rule key in the install check';
  const WALLET = 'made up for the wallet in the install check';
  const secret = async (question: string) => (/rule/i.test(question) ? RULE : WALLET);
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own, ANCHOR_SIGNER_URL: 'http://127.0.0.1:9' };
  const said: string[] = [];
  const stops: (() => void)[] = [];
  const running: Promise<number>[] = [];
  const io = {
    out: (line: string) => said.push(line),
    err: (line: string) => said.push(line),
    terminal: true,
    secret,
    line: async () => '',
    env,
    cwd: work,
    signer: (args: string[]) =>
      new Promise<number>((listening) => {
        const run = signer.runSigner(['start', ...args, '--port', '0'], {
          out: (line: string) => said.push(line),
          secret,
          line: async () => '',
          terminal: true,
          execArgv: ['--disable-sigusr1'],
          env,
          serving: ({ url }: { url: string }) => {
            env.ANCHOR_SIGNER_URL = url;
            listening(0);
            return new Promise<void>((stop) => stops.push(stop));
          },
        });
        running.push(run);
        void run.then((code) => listening(code));
      }),
    reach: {
      chain,
      fetch: (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return x402.fetchOnNewConnection(url.startsWith(sellerAt) ? shop.origin + url.slice(sellerAt.length) : url, init);
      },
    },
  };

  const home = process.cwd();
  process.chdir(work);
  try {
    for (const line of quickstartLines()) {
      if (line === 'npm install' || line === 'npm run seller') continue;
      assert.ok(line.startsWith('npx @withanchor/cli '), `a quickstart line this check cannot run: ${line}`);
      said.length = 0;
      const code = await cli.runCli(line.split(/\s+/).slice(2), io);
      assert.equal(code, 0, `${line}\n${said.join('\n')}`);
      log(`ran: ${line}`);
      if (line.includes(' fetch ')) assert.ok(said.some((l) => l.includes('paid content')), 'the paid report was printed');
    }
  } finally {
    process.chdir(home);
    for (const stop of stops) stop();
    await Promise.all(running);
    shop.close();
  }
  // The ledger is with the settings init wrote: in the person's own state folder, not in the folder the commands were run in.
  const ledgersIn = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? ledgersIn(join(dir, entry.name)) : entry.name.endsWith('.ledger.jsonl') ? [join(dir, entry.name)] : []));
  const ledgers = ledgersIn(own);
  assert.equal(ledgers.length, 1, 'one ledger');
  assert.deepEqual(ledgersIn(work).filter((path) => !path.includes(`${sep}node_modules${sep}`)), [], 'no ledger in the folder the commands were run in');
  assert.equal(chain.transfers, 1, 'exactly one transfer');

  // 5. The installed ledger check, as a process, from the same folder: with no file named, as the quickstart runs it, and with the file named.
  for (const args of [[], [ledgers[0]!]]) {
    const check = spawnSync(process.execPath, [bin, 'ledger', 'check', ...args], { cwd: work, encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: own, XDG_STATE_HOME: own } });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    // The settings name the ledger with forward slashes, on every platform.
    assert.ok(check.stdout.replaceAll('\\', '/').includes(ledgers[0]!.replaceAll('\\', '/')), check.stdout);
    log(`withanchor ledger check${args.length ? ' <the ledger>' : ''}: ${check.stdout.trim().split('\n').at(-1)}`);
  }

  // 6. Selling (in beta), through what was installed: `sell init` writes a seller's file from its answers, and the command explains `sell init` and `sell start`.
  const answers: [RegExp, string][] = [
    [/^The address of the API/, 'http://127.0.0.1:4030'],
    [/^The address payments go to/, payTo],
    [/^A route to put a price on/, 'GET /v1/fact'],
    [/^Its price in USDC/, '0.01'],
    [/^Another route/, ''],
    [/^Your refund terms/, 'Refunded in full if the API fails after payment.'],
    [/^Where a buyer asks for a refund/, 'mailto:refunds@example.com'],
  ];
  const asked: string[] = [];
  const line = async (question: string) => {
    asked.push(question);
    const known = answers.find(([pattern]) => pattern.test(question));
    if (known) return known[1];
    // Any other question has a default in brackets, which an empty answer takes.
    assert.match(question, /\[[^\]]+\]: $/, `a question the install check has no answer for: ${question}`);
    return '';
  };
  const sellerFile = join(top, 'seller', 'seller.json');
  said.length = 0;
  const sold = await cli.runCli(['sell', 'init', '--config', sellerFile], { ...io, line });
  assert.equal(sold, 0, said.join('\n'));
  const written = JSON.parse(readFileSync(sellerFile, 'utf8')) as { network: string; payTo: string; routes: unknown[] };
  assert.equal(written.network, 'base-sepolia');
  assert.equal(written.payTo, payTo);
  assert.deepEqual(written.routes, [{ method: 'GET', path: '/v1/fact', price: '0.01' }]);
  log(`ran: withanchor sell init (${asked.length} questions answered), which wrote a seller's file for ${written.network}`);
  for (const command of ['init', 'start']) {
    const explained = spawnSync(process.execPath, [bin, 'sell', command, '--help'], { cwd: project, encoding: 'utf8' });
    assert.equal(explained.status, 0, explained.stdout + explained.stderr);
    assert.match(explained.stdout, /sell init/);
    assert.match(explained.stdout, /sell start/);
    log(`withanchor sell ${command} --help answers`);
  }
  assert.ok([...loaded].some((path) => path.startsWith(join(installed, 'seller') + sep)), 'the seller was loaded from the install');

  // Nothing that pays or sells came from this repository's source.
  const source = [...loaded].filter((path) => path.startsWith(join(REPO, 'packages') + sep));
  const paying = source.filter((path) => !/[\\/]packages[\\/](x402|core)[\\/]/.test(path) && !path.includes(`${sep}test${sep}`));
  assert.deepEqual(paying, [], 'cli, fetch, mcp, signer or seller was loaded from the repository');
  const fromInstall = [...loaded].filter((path) => path.startsWith(installed)).length;
  log(`${fromInstall} modules loaded from the install; from this repository only the stand-ins (${source.length} files of the x402 test fakes and what they import)`);
  log(`passed, on ${process.platform} with Node ${process.version}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await installCheck(process.argv.includes('--registry') ? 'registry' : 'tarballs');
