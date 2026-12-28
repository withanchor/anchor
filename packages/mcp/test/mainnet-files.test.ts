/**
 * Networks with real funds have their own files: their own env file and,
 * each of them, one ledger that is not a setting. The test network's files
 * do not start a server on one of them, and the other way round. "Mainnet"
 * in the names below is Base mainnet, the first of them; the others are held
 * to the same.
 *
 * The payment server holds no wallet key on any network: a separate signer
 * does. Either wallet variable in a server's environment stops it, and the
 * file the wallet script writes is no longer one a server starts from.
 *
 * Nothing in this file signs or sends anything on mainnet. Every key here is
 * generated for the run, lives in a temporary file or a child process's
 * environment, and is never printed: where an assertion could show one, it
 * shows a fixed message instead. The chain is a fake endpoint on localhost.
 * The real `.env.mainnet` and the real ledgers of those networks are never
 * opened, and the last test checks that they were not touched.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy, TORN_SUFFIX } from '@withanchor/core';
import { NETWORKS, networkNamed } from '@withanchor/x402';
import { FakeRpc } from '@withanchor/x402/testing';
import { ConfigError, countedOnOtherNetworks, fundsHomeFor, HOME, ledgerNameFor, loadConfig, realFundsLedgers, RESPONSES_FOLDER } from '../src/index.ts';
import { endChildren, own, REAL_PROCESS, runToEnd } from './processes.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const SERVE = join(import.meta.dirname, '..', 'src', 'serve.ts');
const SCRIPT = join(REPO, 'examples', 'live', 'new-mainnet-wallet.ts');

const MAINNET = networkNamed('base-mainnet');
const TESTNET = networkNamed('base-sepolia');
/** Every network with real funds, Base mainnet among them. */
const REAL_FUNDS = Object.values(NETWORKS).filter((network) => network.realFunds);
/** The name the one mainnet ledger had before each network had its own. Still never a test network's. */
const OLD_MAINNET_LEDGER = 'mainnet.ledger.jsonl';
const developer = generateKeyPairSync('ed25519');
const seller = privateKeyToAccount(generatePrivateKey()).address;

const KEY_SHAPED = /[0-9a-fA-F]{64}/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
/** Where no signer listens. No server started here reaches a signer a person may be running. */
const NO_SIGNER = 'http://127.0.0.1:9';
const hasGit = runToEnd('git', ['-C', REPO, 'rev-parse', '--is-inside-work-tree']).stdout?.trim() === 'true';

/** The keys from before the signer, out of use since PLAN-3 task 1.1: renamed, never read, never deleted. */
const RETIRED = ['.env.mainnet.retired', '.anchor/signing-key.mainnet.pem.retired'];

/** The real files, as they were before this file ran. */
const REAL = [join(REPO, '.env.mainnet'), ...RETIRED.map((name) => join(REPO, name)), join(REPO, OLD_MAINNET_LEDGER), ...REAL_FUNDS.map((network) => join(REPO, ledgerNameFor(network)))];
const stamp = (path: string) => (existsSync(path) ? `${statSync(path).size}:${statSync(path).mtimeMs}` : 'absent');
const before = REAL.map(stamp);

/** The environment a child starts from: this one, without anything that would configure a payment server. */
function clean(more: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(EVM_PRIVATE_KEY.*|ANCHOR_.*|LEDGER_PATH|POLICY_.*|RPC_URL|RECOVER_EVERY_SECONDS|MAX_CONTENT_BYTES)$/.test(name)) continue;
    env[name] = value;
  }
  return { ...env, ...more };
}

/** A signed rule and the developer's public key, in a new folder. */
function files() {
  const dir = tmp('mainnet-files-');
  const policyFile = join(dir, 'policy.json');
  const publicKeyFile = join(dir, 'public-key.pem');
  const signed = signPolicy(
    {
      id: 'pol_mainnet_files',
      version: 1,
      agentId: 'agent',
      asset: 'USDC',
      maxPerPayment: '50000',
      maxTotal: '1000000',
      allowedDestinations: [seller],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );
  writeFileSync(policyFile, JSON.stringify(signed, null, 2));
  writeFileSync(publicKeyFile, developer.publicKey.export({ type: 'spki', format: 'pem' }));
  return { dir, policyFile, publicKeyFile };
}

/** A local port with nothing listening. */
async function deadRpc(): Promise<string> {
  const server = createServer().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

// ---------------------------------------------------------------------------
// The wallet script
// ---------------------------------------------------------------------------

const runScript = (cwd: string, args: string[] = []) => runToEnd(process.execPath, [SCRIPT, ...args], { cwd, env: clean() });

// Whatever a test started and left running is ended when it ends, however it ended. See processes.ts.
afterEach(endChildren);
const keyIn = (path: string) => /^EVM_PRIVATE_KEY_MAINNET=(0x[0-9a-fA-F]{64})$/m.exec(readFileSync(path, 'utf8'))?.[1] as `0x${string}` | undefined;

test('the wallet script output contains an address and no key', REAL_PROCESS, () => {
  const dir = tmp('wallet-');
  const target = join(dir, 'mainnet.env');
  const made = runScript(dir, [target]);
  assert.equal(made.status, 0, made.stderr);

  // Standard output is the address and nothing else.
  assert.match(made.stdout.trim(), ADDRESS);
  const everything = made.stdout + made.stderr;
  assert.ok(!KEY_SHAPED.test(everything), 'the output contains something shaped like a key');
  assert.ok(!/PRIVATE KEY=|KEY_MAINNET=0x/.test(everything));

  // The key is in the file, under the mainnet variable only, and it is the key of the printed address.
  const key = keyIn(target);
  assert.ok(key, 'the file holds the key under EVM_PRIVATE_KEY_MAINNET');
  assert.ok(privateKeyToAccount(key).address === made.stdout.trim(), 'the printed address is not the address of the key in the file');
  assert.ok(!everything.includes(key) && !everything.toLowerCase().includes(key.slice(2).toLowerCase()), 'the key was printed');
  const text = readFileSync(target, 'utf8');
  assert.match(text, /^ANCHOR_NETWORK=base-mainnet$/m);
  assert.ok(!/^\s*EVM_PRIVATE_KEY\s*=/m.test(text), 'the test wallet\'s variable is not in a mainnet file');
  assert.equal(text.match(/EVM_PRIVATE_KEY_MAINNET=/g)!.length, 1);

  // The file names mainnet. A payment server does not start from it: it holds
  // a wallet key, and the server takes none. The refusal does not quote it.
  const env = Object.fromEntries(text.split('\n').filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  assert.equal(env.ANCHOR_NETWORK, 'base-mainnet');
  const f = files();
  assert.throws(() => loadConfig({ ...env, POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile }, dir), (error: Error) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, /^EVM_PRIVATE_KEY_MAINNET is set\. The payment server holds no wallet key/);
    assert.ok(!error.message.includes(key.slice(2)), 'the refusal quoted the key');
    return true;
  });
});

test('the wallet script never replaces a wallet, and never writes into a test-network file', REAL_PROCESS, () => {
  const dir = tmp('wallet-');
  const target = join(dir, 'mainnet.env');
  const first = runScript(dir, [target]);
  assert.equal(first.status, 0, first.stderr);
  const written = readFileSync(target, 'utf8');

  // A second run on the same file: refused, the file untouched, nothing key-shaped said.
  const again = runScript(dir, [target]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already holds a mainnet wallet/);
  assert.equal(again.stdout, '');
  assert.ok(!KEY_SHAPED.test(again.stdout + again.stderr), 'the refusal contains something shaped like a key');
  assert.ok(readFileSync(target, 'utf8') === written, 'the file was changed');

  // A file that already exists without a wallet keeps its lines and gains the key.
  const partial = join(dir, 'partial.env');
  writeFileSync(partial, '# mine\nRPC_URL=https://rpc.example/base\n');
  const added = runScript(dir, [partial]);
  assert.equal(added.status, 0, added.stderr);
  assert.match(readFileSync(partial, 'utf8'), /^# mine\nRPC_URL=https:\/\/rpc\.example\/base\n/);
  assert.ok(keyIn(partial));
  assert.match(readFileSync(partial, 'utf8'), /^ANCHOR_NETWORK=base-mainnet$/m);

  // A file that names another network with real funds is that network's file: it gains the key and keeps its network.
  for (const network of REAL_FUNDS) {
    const named = join(dir, `${network.name}.env`);
    writeFileSync(named, `ANCHOR_NETWORK=${network.name}\n`);
    const kept = runScript(dir, [named]);
    assert.equal(kept.status, 0, `${network.name}: ${kept.stderr}`);
    assert.ok(keyIn(named), network.name);
    assert.deepEqual(readFileSync(named, 'utf8').match(/^ANCHOR_NETWORK=.*$/gm), [`ANCHOR_NETWORK=${network.name}`], network.name);
    assert.ok(!KEY_SHAPED.test(kept.stdout + kept.stderr), 'the output contains something shaped like a key');
  }

  // A test-network env file is not a place for a mainnet key.
  for (const [name, content] of [
    ['test-key.env', `EVM_PRIVATE_KEY=${generatePrivateKey()}\n`],
    ['test-network.env', 'ANCHOR_NETWORK=base-sepolia\n'],
    ['no-such-network.env', 'ANCHOR_NETWORK=dogecoin\n'],
  ] as const) {
    const testFile = join(dir, name);
    writeFileSync(testFile, content);
    const refused = runScript(dir, [testFile]);
    assert.equal(refused.status, 1, name);
    assert.match(refused.stderr, /test-network env file/, name);
    assert.ok(!KEY_SHAPED.test(refused.stdout + refused.stderr), 'the refusal contains something shaped like a key');
    assert.ok(readFileSync(testFile, 'utf8') === content, 'the file was changed');
  }

  // Each run makes a different wallet.
  const other = runScript(dir, [join(dir, 'other.env')]);
  assert.notEqual(other.stdout.trim(), first.stdout.trim());
});

test('with no argument the wallet script writes .env.mainnet in the folder it is run from', REAL_PROCESS, () => {
  // Run from a temporary folder, never from the repository.
  const dir = tmp('wallet-cwd-');
  const made = runScript(dir);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout.trim(), ADDRESS);
  assert.ok(keyIn(join(dir, '.env.mainnet')));
});

test('the wallet script will not write a key into a file git could commit', { ...REAL_PROCESS, skip: !hasGit && 'git is not available' }, () => {
  const dir = tmp('wallet-git-');
  assert.equal(runToEnd('git', ['init', '-q'], { cwd: dir }).status, 0);

  const exposed = runScript(dir, ['.env.mainnet']);
  assert.equal(exposed.status, 1);
  assert.match(exposed.stderr, /not ignored by git/);
  assert.equal(existsSync(join(dir, '.env.mainnet')), false, 'nothing was written');

  writeFileSync(join(dir, '.gitignore'), '.env.*\n');
  const hidden = runScript(dir, ['.env.mainnet']);
  assert.equal(hidden.status, 0, hidden.stderr);
  assert.ok(keyIn(join(dir, '.env.mainnet')));
});

// ---------------------------------------------------------------------------
// Git
// ---------------------------------------------------------------------------

test('the mainnet env file and the ledger of every network with real funds are ignored by git', { ...REAL_PROCESS, skip: !hasGit && 'not a git checkout' }, () => {
  const ignored = (path: string) => runToEnd('git', ['-C', REPO, 'check-ignore', '-q', path]).status === 0;
  assert.equal(HOME.replace(/[\\/]+$/, '').toLowerCase(), REPO.replace(/[\\/]+$/, '').toLowerCase(), 'the server keeps those ledgers at the root of the repository');
  // Installed from npm there is no repository: the ledgers go to the per-user state folder the signer uses too, never into node_modules.
  const installed = join(tmp('installed-'), 'node_modules', '@withanchor', 'mcp', 'dist', 'src');
  assert.equal(fundsHomeFor(installed, { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, 'win32', 'C:\\Users\\dev'), 'C:\\Users\\dev\\AppData\\Local\\Anchor\\funds');
  assert.equal(fundsHomeFor(installed, {}, 'win32', 'C:\\Users\\dev'), 'C:\\Users\\dev\\AppData\\Local\\Anchor\\funds');
  assert.equal(fundsHomeFor(installed, { XDG_STATE_HOME: '/home/dev/state' }, 'linux', '/home/dev'), '/home/dev/state/anchor/funds');
  assert.equal(fundsHomeFor(installed, {}, 'darwin', '/Users/dev'), '/Users/dev/.local/state/anchor/funds');
  // From this checkout's source it is the root of the repository, whatever the environment says.
  const fromSource = fundsHomeFor(join(REPO, 'packages', 'mcp', 'src'), { LOCALAPPDATA: 'elsewhere', XDG_STATE_HOME: 'elsewhere' });
  assert.equal(fromSource.replace(/[\\/]+$/, '').toLowerCase(), REPO.replace(/[\\/]+$/, '').toLowerCase());
  assert.equal(ledgerNameFor(MAINNET), 'base-mainnet.ledger.jsonl');
  const ledgers = [...REAL_FUNDS.map(ledgerNameFor), OLD_MAINNET_LEDGER];
  assert.equal(new Set(ledgers).size, REAL_FUNDS.length + 1, 'every network has a ledger name of its own');

  assert.equal(ignored('.env.mainnet'), true, '.env.mainnet');
  for (const name of ledgers) assert.equal(ignored(name), true, name);
  // And what a crash left unfinished in one, which is kept beside it and holds what the ledger holds.
  for (const name of ledgers) assert.equal(ignored(name + TORN_SUFFIX), true, name + TORN_SUFFIX);
  // And what was paid for: the responses the server keeps, whatever they are called.
  for (const name of ['3f2b6c1e-8d4a-4b7f-9a10-5c2e7d9f0b61.json', 'anything.bin', 'deeper/still.html']) {
    assert.equal(ignored(`${RESPONSES_FOLDER.replaceAll('\\', '/')}/${name}`), true, name);
  }
  assert.equal(RESPONSES_FOLDER.replaceAll('\\', '/'), '.anchor/responses');
  // The check tells the two apart: these are not ignored.
  assert.equal(ignored('README.md'), false);
  assert.equal(ignored('.env.example'), false);

  // Named in .gitignore in so many words, not only caught by a pattern someone might narrow.
  const rules = readFileSync(join(REPO, '.gitignore'), 'utf8').split(/\r?\n/);
  assert.ok(rules.includes('.env.mainnet'));
  for (const name of ledgers) assert.ok(rules.includes(name), `${name} is not named in .gitignore`);
  assert.ok(rules.includes('.anchor/responses/'), 'the folder of paid responses is not named in .gitignore');

  // The retired keys too: ignored, named in so many words, and caught by a pattern for anything else retired.
  for (const name of RETIRED) assert.equal(ignored(name), true, name);
  assert.equal(ignored('anything.retired'), true, 'a file renamed .retired');
  for (const name of [...RETIRED, '*.retired']) assert.ok(rules.includes(name), `${name} is not named in .gitignore`);

  // And none is tracked.
  const tracked = runToEnd('git', ['-C', REPO, 'ls-files', '--', '.env.mainnet', ...RETIRED, ...ledgers]).stdout;
  assert.equal(tracked.trim(), '');
});

test('no test reads a retired key: none names one but this file, which only looks at its size and time', () => {
  const named: string[] = [];
  for (const pkg of readdirSync(join(REPO, 'packages'))) {
    const tests = join(REPO, 'packages', pkg, 'test');
    if (!existsSync(tests)) continue;
    for (const file of readdirSync(tests)) {
      if (file === 'mainnet-files.test.ts' || !/\.ts$/.test(file)) continue;
      const text = readFileSync(join(tests, file), 'utf8');
      if (/\.retired\b/.test(text) || text.includes('signing-key.mainnet')) named.push(`${pkg}/test/${file}`);
    }
  }
  assert.deepEqual(named, []);
});

// ---------------------------------------------------------------------------
// The settings
// ---------------------------------------------------------------------------

test('a network with real funds that is configured but untested stops the server, unless ALLOW_UNTESTED_NETWORKS=1', () => {
  const f = files();
  const home = tmp('home-');
  const base = { POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile };
  for (const network of REAL_FUNDS.filter((n) => n.support === 'untested')) {
    for (const allow of [undefined, '', '0', 'true', 'yes']) {
      const env = { ...base, ANCHOR_NETWORK: network.name, ...(allow === undefined ? {} : { ALLOW_UNTESTED_NETWORKS: allow }) };
      assert.throws(() => loadConfig(env, home), (error: Error) => {
        assert.ok(error instanceof ConfigError, network.name);
        assert.match(error.message, new RegExp(`${network.name} is configured but untested`));
        assert.match(error.message, /set ALLOW_UNTESTED_NETWORKS=1/);
        return true;
      });
    }
    assert.equal(loadConfig({ ...base, ANCHOR_NETWORK: network.name, ALLOW_UNTESTED_NETWORKS: '1' }, home).network, network);
  }
  // The test network needs no such setting.
  assert.equal(loadConfig(base, home).network, TESTNET);
});

test('on mainnet the ledger is not a setting, and no wallet variable is taken on any network', () => {
  const f = files();
  const home = tmp('home-');
  const mainnetKey = generatePrivateKey();
  const testKey = generatePrivateKey();
  const base = { POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile };
  const mainnet = { ...base, ANCHOR_NETWORK: 'base-mainnet', ALLOW_UNTESTED_NETWORKS: '1' };
  const noKey = (error: Error) => {
    assert.ok(error instanceof ConfigError);
    assert.ok(!error.message.includes(mainnetKey.slice(2)) && !error.message.includes(testKey.slice(2)), 'a refusal quoted a key');
    return true;
  };

  // The ledger: one fixed file, in a place no setting chooses.
  const config = loadConfig(mainnet, home);
  assert.equal(config.ledgerPath, join(home, 'base-mainnet.ledger.jsonl'));
  assert.deepEqual(Object.keys(config).sort(), ['ledgerPath', 'maxContentBytes', 'maxResponseBytes', 'network', 'policyFile', 'publicKeyFile', 'recoverEveryMs', 'responsesDir', 'rpcUrl', 'signerUrl']);
  assert.ok(!KEY_SHAPED.test(JSON.stringify(config)), 'the configuration carries no key');
  for (const path of ['other.ledger.jsonl', join(home, 'fresh.ledger.jsonl'), join(home, 'base-mainnet.ledger.jsonl'), join(home, 'mainnet.ledger.jsonl')]) {
    assert.throws(() => loadConfig({ ...mainnet, LEDGER_PATH: path }, home), /LEDGER_PATH is set.*not a setting/, path);
  }

  // The wallet: there is none here. A wallet variable stops the server where
  // funds are real, whichever of the two it is and whatever it holds.
  const testnet = { ...base };
  for (const settings of [mainnet, testnet]) {
    assert.throws(() => loadConfig({ ...settings, EVM_PRIVATE_KEY_MAINNET: mainnetKey }, home), /EVM_PRIVATE_KEY_MAINNET is set\. The payment server holds no wallet key/);
    assert.throws(() => loadConfig({ ...settings, EVM_PRIVATE_KEY_MAINNET: mainnetKey }, home), noKey);
    assert.throws(() => loadConfig({ ...settings, EVM_PRIVATE_KEY: testKey }, home), /EVM_PRIVATE_KEY is set\. The payment server holds no wallet key/);
    assert.throws(() => loadConfig({ ...settings, EVM_PRIVATE_KEY: testKey }, home), noKey);
    assert.throws(() => loadConfig({ ...settings, EVM_PRIVATE_KEY: testKey, EVM_PRIVATE_KEY_MAINNET: mainnetKey }, home), noKey);
    assert.throws(() => loadConfig({ ...settings, EVM_PRIVATE_KEY_MAINNET: '0x1234' }, home), /EVM_PRIVATE_KEY_MAINNET is set/);
  }

  // On the test network the ledger is still a setting.
  assert.equal(loadConfig({ ...testnet, LEDGER_PATH: 'somewhere.ledger.jsonl' }, home).ledgerPath, 'somewhere.ledger.jsonl');
  assert.equal(loadConfig(testnet, home).ledgerPath, 'mcp.ledger.jsonl');
  // The ledger names of the networks with real funds are not available to it, nor the name the mainnet ledger once had.
  const taken = [...REAL_FUNDS.map(ledgerNameFor), OLD_MAINNET_LEDGER];
  for (const name of taken) {
    for (const path of [name, join(home, name), `./${name.toUpperCase().replace('.LEDGER.JSONL', '.ledger.jsonl')}`]) {
      assert.throws(() => loadConfig({ ...testnet, LEDGER_PATH: path }, home), /the ledger of a network with real funds/, path);
    }
  }
});

test('every network with real funds has a ledger of its own, and takes no wallet variable', () => {
  const f = files();
  const home = tmp('home-');
  const mainnetKey = generatePrivateKey();
  const testKey = generatePrivateKey();
  const base = { POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile };
  assert.deepEqual(REAL_FUNDS.map((network) => network.name).sort(), ['arbitrum-one', 'avalanche', 'base-mainnet', 'ethereum', 'optimism', 'polygon']);

  const paths = new Set<string>();
  for (const network of REAL_FUNDS) {
    const env = { ...base, ANCHOR_NETWORK: network.name, ALLOW_UNTESTED_NETWORKS: '1' };
    const config = loadConfig(env, home);
    assert.equal(config.network, network);
    assert.equal(config.rpcUrl, network.rpcUrl);
    assert.equal(config.ledgerPath, join(home, `${network.name}.ledger.jsonl`));
    paths.add(config.ledgerPath);

    // The ledger is not a setting on any of them, not even to name another network's.
    for (const path of ['fresh.ledger.jsonl', join(home, ledgerNameFor(network)), join(home, ledgerNameFor(MAINNET))]) {
      assert.throws(() => loadConfig({ ...env, LEDGER_PATH: path }, home), /LEDGER_PATH is set.*not a setting/, `${network.name}: ${path}`);
    }
    // No wallet on any of them: either variable stops the server.
    assert.throws(() => loadConfig({ ...env, EVM_PRIVATE_KEY_MAINNET: mainnetKey }, home), /EVM_PRIVATE_KEY_MAINNET is set\. The payment server holds no wallet key/, network.name);
    assert.throws(() => loadConfig({ ...env, EVM_PRIVATE_KEY: testKey }, home), /EVM_PRIVATE_KEY is set\. The payment server holds no wallet key/, network.name);
    assert.throws(() => loadConfig({ ...env, EVM_PRIVATE_KEY: testKey }, home), ConfigError, network.name);
  }
  assert.equal(paths.size, REAL_FUNDS.length, 'no two networks share a ledger');

  // The list of them, as the server builds it for a home.
  assert.deepEqual(
    realFundsLedgers(home).map((entry) => [entry.network.name, entry.path]).sort(),
    REAL_FUNDS.map((network) => [network.name, join(home, `${network.name}.ledger.jsonl`)]).sort(),
  );
  assert.equal(readdirSync(home).length, 0, 'loading the settings made no file');
});

// ---------------------------------------------------------------------------
// One total across the networks with real funds
// ---------------------------------------------------------------------------

/** Write a finished payment into a ledger by hand. No test here makes a payment of its own on such a network. */
function recordPaid(ledger: Ledger, amount: string, state: 'completed' | 'unknown' | 'failed' | 'rejected' = 'completed', policyId = 'pol_mainnet_files'): void {
  const id = randomUUID();
  ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'someone-else', destination: seller, amount, asset: 'USDC' });
  if (state === 'rejected') return void ledger.transition(id, 'rejected', 'reported', { note: 'no' });
  ledger.transition(id, 'authorized', 'reported', { policyId, policyVersion: 1 });
  ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
  if (state === 'completed') ledger.transition(id, 'completed', 'reported', { providerRef: '0xearlier' });
  else ledger.transition(id, state, state === 'failed' ? 'verified' : 'reported');
}

test('what the other networks with real funds have counted is read from their ledgers, and only read', () => {
  const home = tmp('home-');
  const ARBITRUM = networkNamed('arbitrum-one');
  const POLYGON = networkNamed('polygon');

  // No ledger anywhere yet: nothing is counted, and asking creates no file.
  for (const network of REAL_FUNDS) assert.deepEqual(countedOnOtherNetworks(network, home)(), [], network.name);
  assert.equal(readdirSync(home).length, 0);

  // 1.20 on Base mainnet and 0.70 on Polygon, with some that never counted.
  const onBase = new Ledger(join(home, ledgerNameFor(MAINNET)), MAINNET);
  for (let i = 0; i < 12; i++) recordPaid(onBase, '100000');
  recordPaid(onBase, '100000', 'failed');
  const onPolygon = new Ledger(join(home, ledgerNameFor(POLYGON)), POLYGON);
  for (let i = 0; i < 6; i++) recordPaid(onPolygon, '100000');
  recordPaid(onPolygon, '100000', 'unknown');
  recordPaid(onPolygon, '100000', 'rejected');
  const stamps = () => readdirSync(home).sort().map((name) => `${name}:${readFileSync(join(home, name), 'utf8').length}`);
  const before = stamps();

  const total = (network: (typeof REAL_FUNDS)[number]) =>
    countedOnOtherNetworks(network, home)()
      .filter((p) => p.state === 'completed' || p.state === 'unknown')
      .reduce((sum, p) => sum + BigInt(p.request.amount), 0n);
  assert.equal(total(ARBITRUM), 1_900_000n, 'from Arbitrum, both are elsewhere');
  assert.equal(total(MAINNET), 700_000n, 'from Base mainnet, its own ledger is not elsewhere');
  assert.equal(total(POLYGON), 1_200_000n);
  assert.deepEqual(stamps(), before, 'reading wrote nothing and made no file');

  // It is read again each time it is asked: a payment made meanwhile on another network is seen.
  const fromArbitrum = countedOnOtherNetworks(ARBITRUM, home);
  assert.equal(fromArbitrum().length, 21);
  recordPaid(onBase, '50000');
  assert.equal(fromArbitrum().length, 22);
  onBase.close();
  onPolygon.close();

  // A test network has no such total, and its own ledger is never one of these.
  assert.deepEqual(countedOnOtherNetworks(TESTNET, home)(), []);

  // A file under one network's name that belongs to another is not counted as anything: the count fails.
  const crossed = tmp('home-');
  new Ledger(join(crossed, ledgerNameFor(POLYGON)), MAINNET).close();
  assert.throws(() => countedOnOtherNetworks(ARBITRUM, crossed)(), /belongs to the network eip155:8453/);
  // Seen from Polygon itself that file is its own ledger, not one of the others, so this count is not what refuses it.
  assert.deepEqual(countedOnOtherNetworks(POLYGON, crossed)(), []);
});


// ---------------------------------------------------------------------------
// The real process
// ---------------------------------------------------------------------------

test('the server refuses to start from an env file that holds a wallet key, on any network', REAL_PROCESS, async () => {
  const f = files();
  const rpc = await deadRpc();
  const testKey = generatePrivateKey();
  const ledgerPath = join(f.dir, 'test.ledger.jsonl');
  // The server's own env file on the test network: its settings, and no key.
  const serverEnvFile = join(f.dir, '.env.server');
  const serverSettings = [`ANCHOR_SIGNER_URL=${NO_SIGNER}`, `POLICY_FILE=${f.policyFile}`, `POLICY_PUBLIC_KEY_FILE=${f.publicKeyFile}`, `LEDGER_PATH=${ledgerPath}`, `RPC_URL=${rpc}`, ''].join('\n').replaceAll('\\', '/');
  writeFileSync(serverEnvFile, serverSettings);
  // The env file of the test scripts, as .env.example lays it out: the same, and a test wallet's key.
  const testEnvFile = join(f.dir, '.env');
  writeFileSync(testEnvFile, `EVM_PRIVATE_KEY=${testKey}\nPAY_TO=${seller}\n${serverSettings}`);
  const start = (envFiles: string[], more: Record<string, string> = {}) =>
    runToEnd(process.execPath, [...envFiles.map((file) => `--env-file=${file}`), MAIN], { env: clean(more), input: '' });
  const quiet = (child: { stdout: string; stderr: string }) => {
    assert.equal(child.stdout, '');
    assert.ok(!child.stderr.includes(testKey.slice(2)), 'the refusal contains the key');
    assert.ok(!KEY_SHAPED.test(child.stderr), 'the refusal contains something shaped like a key');
  };

  // The server's own file starts a test-network server.
  const asTest = start([serverEnvFile]);
  assert.equal(asTest.status, 0, asTest.stderr);
  assert.match(asTest.stderr, /on base-sepolia \(eip155:84532\)/);
  quiet(asTest);
  const ledgerAsLeft = readFileSync(ledgerPath, 'utf8');

  // The scripts' file does not: it holds a key. Refused before anything is opened.
  const withKey = start([testEnvFile]);
  assert.equal(withKey.status, 1, withKey.stderr);
  assert.match(withKey.stderr, /not started: EVM_PRIVATE_KEY is set\. The payment server holds no wallet key/);
  assert.doesNotMatch(withKey.stderr, /serving the tools/);
  assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerAsLeft, 'the ledger was not opened');
  quiet(withKey);

  // The same file with mainnet asked for: refused the same way.
  const asMainnet = start([testEnvFile], { ANCHOR_NETWORK: 'base-mainnet' });
  assert.equal(asMainnet.status, 1, asMainnet.stderr);
  assert.match(asMainnet.stderr, /not started: EVM_PRIVATE_KEY is set\. The payment server holds no wallet key/);
  assert.doesNotMatch(asMainnet.stderr, /REAL FUNDS|serving the tools/);
  quiet(asMainnet);

  // The same, with the network written into the file itself.
  const edited = join(f.dir, '.env.edited');
  writeFileSync(edited, readFileSync(testEnvFile, 'utf8') + 'ANCHOR_NETWORK=base-mainnet\n');
  const fromFile = start([edited]);
  assert.equal(fromFile.status, 1, fromFile.stderr);
  assert.match(fromFile.stderr, /not started: EVM_PRIVATE_KEY is set/);
  quiet(fromFile);

  // A mainnet env file as the wallet script writes it, with a key in it: refused on mainnet and on the test network.
  const mainnetKey = generatePrivateKey();
  const mainnetEnvFile = join(f.dir, '.env.mainnet');
  const mainnetSettings = ['ANCHOR_NETWORK=base-mainnet', 'ALLOW_UNTESTED_NETWORKS=1', `ANCHOR_SIGNER_URL=${NO_SIGNER}`, `POLICY_FILE=${f.policyFile}`, `POLICY_PUBLIC_KEY_FILE=${f.publicKeyFile}`, `RPC_URL=${rpc}`, ''].join('\n').replaceAll('\\', '/');
  writeFileSync(mainnetEnvFile, `EVM_PRIVATE_KEY_MAINNET=${mainnetKey}\n${mainnetSettings}`);
  for (const more of [{}, { ANCHOR_NETWORK: 'base-sepolia' }] as Array<Record<string, string>>) {
    const crossed = start([mainnetEnvFile], more);
    assert.equal(crossed.status, 1, crossed.stderr);
    assert.match(crossed.stderr, /not started: EVM_PRIVATE_KEY_MAINNET is set\. The payment server holds no wallet key/);
    assert.doesNotMatch(crossed.stderr, /REAL FUNDS|serving the tools/);
    assert.ok(!crossed.stderr.includes(mainnetKey.slice(2)), 'the refusal contains the key');
    assert.equal(crossed.stdout, '');
  }

  // Both files at once: refused, whichever network is named.
  for (const network of ['base-mainnet', 'base-sepolia']) {
    const both = start([testEnvFile, mainnetEnvFile], { ANCHOR_NETWORK: network });
    assert.equal(both.status, 1, both.stderr);
    assert.match(both.stderr, /not started: EVM_PRIVATE_KEY(_MAINNET)? is set/);
    quiet(both);
  }

  // A mainnet env file, with no key, that tries to choose its ledger.
  const chosen = join(f.dir, '.env.chosen');
  writeFileSync(chosen, mainnetSettings + `LEDGER_PATH=${join(f.dir, 'fresh.ledger.jsonl').replaceAll('\\', '/')}\n`);
  const fresh = start([chosen]);
  assert.equal(fresh.status, 1, fresh.stderr);
  assert.match(fresh.stderr, /not started: LEDGER_PATH is set/);
  assert.equal(existsSync(join(f.dir, 'fresh.ledger.jsonl')), false);
});

test('on mainnet the real process keeps one ledger, and checks the chain can be read at a finalised block before serving', REAL_PROCESS, async () => {
  // The real entry point keeps the mainnet ledger at the root of the
  // repository. This test must never open that file, so it starts the same
  // server code through an entry of its own that keeps it in a temporary
  // folder. Where the ledger lives is given in code; no setting reaches it.
  const entryDir = tmp('entry-');
  const entry = join(entryDir, 'entry.ts');
  writeFileSync(entry, `import { serve } from ${JSON.stringify(pathToFileURL(SERVE).href)};\nawait serve({ env: process.env, home: process.argv[2] });\n`);

  const f = files();
  const start = (home: string, rpcUrl: string, more: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = own(spawn(process.execPath, [entry, home], {
        env: clean({ ANCHOR_NETWORK: 'base-mainnet', ALLOW_UNTESTED_NETWORKS: '1', ANCHOR_SIGNER_URL: NO_SIGNER, POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, RPC_URL: rpcUrl, ...more }),
      }));
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end();
    });
  const noKey = (text: string) => assert.ok(!KEY_SHAPED.test(text), 'the log contains something shaped like a key');

  const rpc = await new FakeRpc().start();
  try {
    rpc.chainId = 8453;

    // An endpoint that is mainnet and has a finalised block: it starts, and says what it checked.
    const home = tmp('home-');
    const started = await start(home, rpc.url);
    assert.equal(started.status, 0, started.stderr);
    assert.ok(started.stderr.includes('on base-mainnet (eip155:8453), REAL FUNDS'), 'the log names the network');
    assert.match(started.stderr, /holds no wallet key/);
    assert.match(started.stderr, /limits on base-mainnet: your signed rule alone\. Anchor 0\.1\.0 and the 0\.2\.0 betas also stopped at 0\.10 USDC a payment and 2\.00 USDC in all; this version does not/);
    assert.match(started.stderr, /the rule's total is one total across every network with real funds; 0 USDC of it is counted on the others so far/);
    assert.match(started.stderr, /can be read at the finalized block/);
    assert.deepEqual([...new Set(rpc.tagsAsked())], ['finalized'], 'the only block it asked for was the finalised one');
    assert.deepEqual([...new Set(rpc.requests.map((r) => r.method))].sort(), ['eth_chainId', 'eth_getBlockByNumber'], 'it only read');
    noKey(started.stderr);

    // Its ledger is the one fixed file, bound to mainnet, and holds no payment.
    const ledgerPath = join(home, 'base-mainnet.ledger.jsonl');
    assert.ok(started.stderr.includes(`ledger ${ledgerPath}`));
    const ledger = new Ledger(ledgerPath, MAINNET);
    assert.equal(ledger.all().length, 0);
    ledger.close();
    assert.throws(() => new Ledger(ledgerPath, TESTNET), /belongs to the network eip155:8453/);
    assert.equal((await start(home, rpc.url)).status, 0, 'and it starts again on the same ledger');

    // Asked to use another ledger, it does not start, and makes none.
    const elsewhere = join(tmp('elsewhere-'), 'fresh.ledger.jsonl');
    const moved = await start(home, rpc.url, { LEDGER_PATH: elsewhere });
    assert.equal(moved.status, 1, moved.stderr);
    assert.match(moved.stderr, /not started: LEDGER_PATH is set/);
    assert.equal(existsSync(elsewhere), false);

    // An endpoint with no finalised block to give.
    rpc.noFinalizedTag = true;
    const refused = await start(tmp('home-'), rpc.url);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /not started: the RPC endpoint for base-mainnet could not be read at the finalized block/);
    assert.equal(refused.stdout, '');
    assert.ok(!refused.stderr.includes(rpc.url), 'the endpoint is not named: its URL can carry an access key');
    noKey(refused.stderr);
    rpc.noFinalizedTag = false;

    // An endpoint for the test network, given to the mainnet server.
    rpc.chainId = 84532;
    const crossed = await start(tmp('home-'), rpc.url);
    assert.equal(crossed.status, 1, crossed.stderr);
    assert.match(crossed.stderr, /not started: the RPC endpoint answers for chain 84532, but base-mainnet is chain 8453/);

    // No endpoint at all.
    const dead = await deadRpc();
    const alone = await start(tmp('home-'), dead);
    assert.equal(alone.status, 1, alone.stderr);
    assert.match(alone.stderr, /not started: the RPC endpoint for base-mainnet could not be read/);
    assert.ok(!alone.stderr.includes(dead));
  } finally {
    rpc.close();
  }
});

test('the real process on another network with real funds: its own ledger, and what the others hold under the rule counted', REAL_PROCESS, async () => {
  const entryDir = tmp('entry-');
  const entry = join(entryDir, 'entry.ts');
  writeFileSync(entry, `import { serve } from ${JSON.stringify(pathToFileURL(SERVE).href)};\nawait serve({ env: process.env, home: process.argv[2] });\n`);

  const f = files();
  const start = (network: string, home: string, rpcUrl: string, more: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = own(spawn(process.execPath, [entry, home], {
        env: clean({ ANCHOR_NETWORK: network, ALLOW_UNTESTED_NETWORKS: '1', ANCHOR_SIGNER_URL: NO_SIGNER, POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, RPC_URL: rpcUrl, ...more }),
      }));
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end();
    });

  const ARBITRUM = networkNamed('arbitrum-one');
  const rpc = await new FakeRpc().start();
  try {
    // One home, as the repository is one folder. Base mainnet already holds 1.96 there.
    const home = tmp('home-');
    const basePath = join(home, 'base-mainnet.ledger.jsonl');
    const onBase = new Ledger(basePath, MAINNET);
    for (const amount of ['60000', ...Array<string>(19).fill('100000')]) recordPaid(onBase, amount);
    // Another rule's payments are not this rule's.
    recordPaid(onBase, '5000000', 'completed', 'pol_other');
    onBase.close();
    const baseBefore = readFileSync(basePath, 'utf8');

    rpc.chainId = ARBITRUM.chainId;
    const started = await start('arbitrum-one', home, rpc.url);
    assert.equal(started.status, 0, started.stderr);
    assert.ok(started.stderr.includes('on arbitrum-one (eip155:42161), REAL FUNDS'), 'the log names the network');
    assert.match(started.stderr, /limits on arbitrum-one: your signed rule alone\./);
    assert.match(started.stderr, /one total across every network with real funds; 1\.96 USDC of it is counted on the others so far/);
    assert.match(started.stderr, /can be read at the finalized block/);
    assert.deepEqual([...new Set(rpc.tagsAsked())], ['finalized']);
    assert.deepEqual([...new Set(rpc.requests.map((r) => r.method))].sort(), ['eth_chainId', 'eth_getBlockByNumber'], 'it only read');
    assert.ok(!KEY_SHAPED.test(started.stderr), 'the log contains something shaped like a key');

    // Its ledger is its own file, bound to Arbitrum. The Base ledger beside it was read and not written.
    const ledgerPath = join(home, 'arbitrum-one.ledger.jsonl');
    assert.ok(started.stderr.includes(`ledger ${ledgerPath}`));
    const ledger = new Ledger(ledgerPath, ARBITRUM);
    assert.equal(ledger.all().length, 0);
    ledger.close();
    assert.throws(() => new Ledger(ledgerPath, MAINNET), /belongs to the network eip155:42161/);
    assert.equal(readFileSync(basePath, 'utf8'), baseBefore);
    // Beside the two ledgers there is now the registry, with a record for each: the one this
    // server made, and the Base one from before, which it found and registered.
    assert.deepEqual(readdirSync(home).sort(), ['arbitrum-one.ledger.jsonl', 'base-mainnet.ledger.jsonl', 'real-funds.registry']);
    assert.deepEqual(readdirSync(join(home, 'real-funds.registry')).sort(), ['arbitrum-one.json', 'base-mainnet.json']);

    // The Base endpoint given to the Arbitrum server: refused, as on Base.
    rpc.chainId = 8453;
    const crossed = await start('arbitrum-one', tmp('home-'), rpc.url);
    assert.equal(crossed.status, 1, crossed.stderr);
    assert.match(crossed.stderr, /not started: the RPC endpoint answers for chain 8453, but arbitrum-one is chain 42161/);
    rpc.chainId = ARBITRUM.chainId;

    // No setting moves its ledger, and a wallet variable stops it.
    const elsewhere = join(tmp('elsewhere-'), 'fresh.ledger.jsonl');
    const moved = await start('arbitrum-one', home, rpc.url, { LEDGER_PATH: elsewhere });
    assert.equal(moved.status, 1, moved.stderr);
    assert.match(moved.stderr, /not started: LEDGER_PATH is set/);
    assert.equal(existsSync(elsewhere), false);
    const testWallet = await start('arbitrum-one', home, rpc.url, { EVM_PRIVATE_KEY: generatePrivateKey() });
    assert.equal(testWallet.status, 1, testWallet.stderr);
    assert.match(testWallet.stderr, /not started: EVM_PRIVATE_KEY is set/);
    const realWallet = await start('arbitrum-one', home, rpc.url, { EVM_PRIVATE_KEY_MAINNET: generatePrivateKey() });
    assert.equal(realWallet.status, 1, realWallet.stderr);
    assert.match(realWallet.stderr, /not started: EVM_PRIVATE_KEY_MAINNET is set\. The payment server holds no wallet key/);

    // Another network's ledger that cannot be counted: it does not start, and opens no ledger of its own.
    const broken = tmp('home-');
    new Ledger(join(broken, 'polygon.ledger.jsonl'), MAINNET).close();
    const uncounted = await start('arbitrum-one', broken, rpc.url);
    assert.equal(uncounted.status, 1, uncounted.stderr);
    assert.match(uncounted.stderr, /not started: .*polygon\.ledger\.jsonl belongs to the network eip155:8453/);
    assert.deepEqual(readdirSync(broken), ['polygon.ledger.jsonl']);
  } finally {
    rpc.close();
  }
});

test('none of this touched the real mainnet files', () => {
  assert.deepEqual(REAL.map(stamp), before, 'the real .env.mainnet or a real ledger of a network with real funds was created or changed by a test');
});
