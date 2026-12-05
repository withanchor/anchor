/**
 * Mainnet has its own files: its own env file, its own wallet variable and
 * one ledger that is not a setting. The test network's files do not start a
 * mainnet server, and the other way round.
 *
 * Nothing in this file signs or sends anything on mainnet. Every key here is
 * generated for the run, lives in a temporary file or a child process's
 * environment, and is never printed: where an assertion could show one, it
 * shows a fixed message instead. The chain is a fake endpoint on localhost.
 * The real `.env.mainnet` and the real mainnet ledger are never opened, and
 * the last test checks that they were not touched.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy } from '@withanchor/core';
import { networkNamed } from '@withanchor/x402';
import { FakeRpc } from '@withanchor/x402/testing';
import { ConfigError, HOME, loadConfig, MAINNET_LEDGER, walletFromEnv } from '../src/index.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const SERVE = join(import.meta.dirname, '..', 'src', 'serve.ts');
const SCRIPT = join(REPO, 'examples', 'live', 'new-mainnet-wallet.ts');

const MAINNET = networkNamed('base-mainnet');
const TESTNET = networkNamed('base-sepolia');
const developer = generateKeyPairSync('ed25519');
const seller = privateKeyToAccount(generatePrivateKey()).address;

const KEY_SHAPED = /[0-9a-fA-F]{64}/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const hasGit = spawnSync('git', ['-C', REPO, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).stdout?.trim() === 'true';

/** The real files, as they were before this file ran. */
const REAL = [join(REPO, '.env.mainnet'), join(REPO, MAINNET_LEDGER)];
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

const runScript = (cwd: string, args: string[] = []) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: clean(), encoding: 'utf8', timeout: 30_000 });
const keyIn = (path: string) => /^EVM_PRIVATE_KEY_MAINNET=(0x[0-9a-fA-F]{64})$/m.exec(readFileSync(path, 'utf8'))?.[1] as `0x${string}` | undefined;

test('the wallet script output contains an address and no key', () => {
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

  // The file it wrote starts a configuration that is mainnet, with that wallet.
  const env = Object.fromEntries(text.split('\n').filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  assert.equal(env.ANCHOR_NETWORK, 'base-mainnet');
  assert.ok(walletFromEnv(env, MAINNET).address === made.stdout.trim());
});

test('the wallet script never replaces a wallet, and never writes into a test-network file', () => {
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

  // A test-network env file is not a place for a mainnet key.
  for (const [name, content] of [
    ['test-key.env', `EVM_PRIVATE_KEY=${generatePrivateKey()}\n`],
    ['test-network.env', 'ANCHOR_NETWORK=base-sepolia\n'],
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

test('with no argument the wallet script writes .env.mainnet in the folder it is run from', () => {
  // Run from a temporary folder, never from the repository.
  const dir = tmp('wallet-cwd-');
  const made = runScript(dir);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout.trim(), ADDRESS);
  assert.ok(keyIn(join(dir, '.env.mainnet')));
});

test('the wallet script will not write a key into a file git could commit', { skip: !hasGit && 'git is not available' }, () => {
  const dir = tmp('wallet-git-');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);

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

test('the mainnet env file and the mainnet ledger are ignored by git', { skip: !hasGit && 'not a git checkout' }, () => {
  const ignored = (path: string) => spawnSync('git', ['-C', REPO, 'check-ignore', '-q', path]).status === 0;
  assert.equal(MAINNET_LEDGER, 'mainnet.ledger.jsonl');
  assert.equal(HOME.replace(/[\\/]+$/, '').toLowerCase(), REPO.replace(/[\\/]+$/, '').toLowerCase(), 'the server keeps the mainnet ledger at the root of the repository');

  assert.equal(ignored('.env.mainnet'), true, '.env.mainnet');
  assert.equal(ignored(MAINNET_LEDGER), true, MAINNET_LEDGER);
  // The check tells the two apart: these are not ignored.
  assert.equal(ignored('README.md'), false);
  assert.equal(ignored('.env.example'), false);

  // Named in .gitignore in so many words, not only caught by a pattern someone might narrow.
  const rules = readFileSync(join(REPO, '.gitignore'), 'utf8').split(/\r?\n/);
  assert.ok(rules.includes('.env.mainnet'));
  assert.ok(rules.includes(MAINNET_LEDGER));

  // And neither is tracked.
  const tracked = spawnSync('git', ['-C', REPO, 'ls-files', '--', '.env.mainnet', MAINNET_LEDGER], { encoding: 'utf8' }).stdout;
  assert.equal(tracked.trim(), '');
});

// ---------------------------------------------------------------------------
// The settings
// ---------------------------------------------------------------------------

test('on mainnet the wallet has its own variable and the ledger is not a setting', () => {
  const f = files();
  const home = tmp('home-');
  const mainnetKey = generatePrivateKey();
  const testKey = generatePrivateKey();
  const base = { POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile };
  const mainnet = { ...base, ANCHOR_NETWORK: 'base-mainnet', EVM_PRIVATE_KEY_MAINNET: mainnetKey };
  const noKey = (error: Error) => {
    assert.ok(error instanceof ConfigError);
    assert.ok(!error.message.includes(mainnetKey.slice(2)) && !error.message.includes(testKey.slice(2)), 'a refusal quoted a key');
    return true;
  };

  // The ledger: one fixed file, in a place no setting chooses.
  const config = loadConfig(mainnet, home);
  assert.equal(config.ledgerPath, join(home, 'mainnet.ledger.jsonl'));
  assert.deepEqual(Object.keys(config).sort(), ['ledgerPath', 'maxContentBytes', 'network', 'policyFile', 'publicKeyFile', 'recoverEveryMs', 'rpcUrl']);
  assert.ok(!JSON.stringify(config).includes(mainnetKey.slice(2)), 'the configuration carries no key');
  for (const path of ['other.ledger.jsonl', join(home, 'fresh.ledger.jsonl'), join(home, 'mainnet.ledger.jsonl')]) {
    assert.throws(() => loadConfig({ ...mainnet, LEDGER_PATH: path }, home), /LEDGER_PATH is set.*not a setting/, path);
  }

  // The wallet: from EVM_PRIVATE_KEY_MAINNET, and from nowhere else.
  assert.ok(walletFromEnv(mainnet, MAINNET).address === privateKeyToAccount(mainnetKey).address);
  assert.throws(() => walletFromEnv({ ...base, ANCHOR_NETWORK: 'base-mainnet' }, MAINNET), /EVM_PRIVATE_KEY_MAINNET is not set/);
  assert.throws(() => walletFromEnv({ ...mainnet, EVM_PRIVATE_KEY_MAINNET: '0x1234' }, MAINNET), noKey);
  // The test wallet's key is never used on mainnet, even if it is the only one there.
  assert.throws(() => walletFromEnv({ ...base, EVM_PRIVATE_KEY: testKey }, MAINNET), noKey);

  // The test wallet's variable in a mainnet environment stops the server, with or without the mainnet one.
  assert.throws(() => loadConfig({ ...mainnet, EVM_PRIVATE_KEY: testKey }, home), /EVM_PRIVATE_KEY is set/);
  assert.throws(() => loadConfig({ ...mainnet, EVM_PRIVATE_KEY: testKey }, home), noKey);
  assert.throws(() => loadConfig({ ...base, ANCHOR_NETWORK: 'base-mainnet', EVM_PRIVATE_KEY: testKey }, home), /EVM_PRIVATE_KEY is set/);

  // And the other way round: the mainnet wallet's variable stops a test-network server.
  const testnet = { ...base, EVM_PRIVATE_KEY: testKey };
  assert.throws(() => loadConfig({ ...testnet, EVM_PRIVATE_KEY_MAINNET: mainnetKey }, home), /EVM_PRIVATE_KEY_MAINNET is set/);
  assert.throws(() => loadConfig({ ...testnet, EVM_PRIVATE_KEY_MAINNET: mainnetKey }, home), noKey);
  assert.throws(() => walletFromEnv({ ...base, EVM_PRIVATE_KEY_MAINNET: mainnetKey }, TESTNET), noKey);

  // On the test network nothing changed: the ledger is a setting, and the wallet is EVM_PRIVATE_KEY.
  assert.equal(loadConfig({ ...testnet, LEDGER_PATH: 'somewhere.ledger.jsonl' }, home).ledgerPath, 'somewhere.ledger.jsonl');
  assert.equal(loadConfig(testnet, home).ledgerPath, 'mcp.ledger.jsonl');
  assert.ok(walletFromEnv(testnet, TESTNET).address === privateKeyToAccount(testKey).address);
  // The mainnet ledger's name is not available to it.
  for (const path of ['mainnet.ledger.jsonl', join(home, 'mainnet.ledger.jsonl'), './MAINNET.ledger.jsonl']) {
    assert.throws(() => loadConfig({ ...testnet, LEDGER_PATH: path }, home), /is the mainnet ledger/, path);
  }
});

// ---------------------------------------------------------------------------
// The real process
// ---------------------------------------------------------------------------

test('the server refuses to start on mainnet using the testnet env file', async () => {
  const f = files();
  const rpc = await deadRpc();
  const testKey = generatePrivateKey();
  const ledgerPath = join(f.dir, 'test.ledger.jsonl');
  // A test-network env file, as .env.example lays it out.
  const testEnvFile = join(f.dir, '.env');
  writeFileSync(
    testEnvFile,
    [`EVM_PRIVATE_KEY=${testKey}`, `PAY_TO=${seller}`, `POLICY_FILE=${f.policyFile}`, `POLICY_PUBLIC_KEY_FILE=${f.publicKeyFile}`, `LEDGER_PATH=${ledgerPath}`, `RPC_URL=${rpc}`, ''].join('\n').replaceAll('\\', '/'),
  );
  const start = (envFiles: string[], more: Record<string, string> = {}) =>
    spawnSync(process.execPath, [...envFiles.map((file) => `--env-file=${file}`), MAIN], { env: clean(more), input: '', encoding: 'utf8', timeout: 20_000 });
  const quiet = (child: { stdout: string; stderr: string }) => {
    assert.equal(child.stdout, '');
    assert.ok(!child.stderr.includes(testKey.slice(2)), 'the refusal contains the key');
    assert.ok(!KEY_SHAPED.test(child.stderr), 'the refusal contains something shaped like a key');
  };

  // The file alone starts a test-network server, as it always did.
  const asTest = start([testEnvFile]);
  assert.equal(asTest.status, 0, asTest.stderr);
  assert.match(asTest.stderr, /on base-sepolia \(eip155:84532\)/);

  // The same file with mainnet asked for: refused, before anything is opened.
  const asMainnet = start([testEnvFile], { ANCHOR_NETWORK: 'base-mainnet' });
  assert.equal(asMainnet.status, 1, asMainnet.stderr);
  assert.match(asMainnet.stderr, /not started: EVM_PRIVATE_KEY is set\. That is the test wallet's variable/);
  assert.doesNotMatch(asMainnet.stderr, /REAL FUNDS|serving the tools/);
  quiet(asMainnet);

  // The same, with the network written into the file itself.
  const edited = join(f.dir, '.env.edited');
  writeFileSync(edited, readFileSync(testEnvFile, 'utf8') + 'ANCHOR_NETWORK=base-mainnet\n');
  const fromFile = start([edited]);
  assert.equal(fromFile.status, 1, fromFile.stderr);
  assert.match(fromFile.stderr, /not started: EVM_PRIVATE_KEY is set/);
  quiet(fromFile);

  // A mainnet env file on the test network: refused the same way.
  const mainnetKey = generatePrivateKey();
  const mainnetEnvFile = join(f.dir, '.env.mainnet');
  writeFileSync(
    mainnetEnvFile,
    ['ANCHOR_NETWORK=base-mainnet', `EVM_PRIVATE_KEY_MAINNET=${mainnetKey}`, `POLICY_FILE=${f.policyFile}`, `POLICY_PUBLIC_KEY_FILE=${f.publicKeyFile}`, `RPC_URL=${rpc}`, ''].join('\n').replaceAll('\\', '/'),
  );
  const crossed = start([mainnetEnvFile], { ANCHOR_NETWORK: 'base-sepolia' });
  assert.equal(crossed.status, 1, crossed.stderr);
  assert.match(crossed.stderr, /not started: EVM_PRIVATE_KEY_MAINNET is set/);
  assert.ok(!crossed.stderr.includes(mainnetKey.slice(2)), 'the refusal contains the key');

  // Both files at once: refused, whichever network is named.
  for (const network of ['base-mainnet', 'base-sepolia']) {
    const both = start([testEnvFile, mainnetEnvFile], { ANCHOR_NETWORK: network });
    assert.equal(both.status, 1, both.stderr);
    assert.match(both.stderr, /not started: EVM_PRIVATE_KEY(_MAINNET)? is set/);
    quiet(both);
  }

  // A mainnet env file that tries to choose its ledger.
  const chosen = join(f.dir, '.env.chosen');
  writeFileSync(chosen, readFileSync(mainnetEnvFile, 'utf8') + `LEDGER_PATH=${join(f.dir, 'fresh.ledger.jsonl').replaceAll('\\', '/')}\n`);
  const fresh = start([chosen]);
  assert.equal(fresh.status, 1, fresh.stderr);
  assert.match(fresh.stderr, /not started: LEDGER_PATH is set/);
  assert.equal(existsSync(join(f.dir, 'fresh.ledger.jsonl')), false);
});

test('on mainnet the real process keeps one ledger, and checks the chain can be read at a finalised block before serving', async () => {
  // The real entry point keeps the mainnet ledger at the root of the
  // repository. This test must never open that file, so it starts the same
  // server code through an entry of its own that keeps it in a temporary
  // folder. Where the ledger lives is given in code; no setting reaches it.
  const entryDir = tmp('entry-');
  const entry = join(entryDir, 'entry.ts');
  writeFileSync(entry, `import { serve } from ${JSON.stringify(pathToFileURL(SERVE).href)};\nawait serve({ env: process.env, home: process.argv[2] });\n`);

  const f = files();
  const mainnetKey = generatePrivateKey();
  const address = privateKeyToAccount(mainnetKey).address;
  const start = (home: string, rpcUrl: string, more: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [entry, home], {
        env: clean({ ANCHOR_NETWORK: 'base-mainnet', EVM_PRIVATE_KEY_MAINNET: mainnetKey, POLICY_FILE: f.policyFile, POLICY_PUBLIC_KEY_FILE: f.publicKeyFile, RPC_URL: rpcUrl, ...more }),
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end();
    });
  const noKey = (text: string) => assert.ok(!text.includes(mainnetKey.slice(2)) && !KEY_SHAPED.test(text), 'the log contains a key');

  const rpc = await new FakeRpc().start();
  try {
    rpc.chainId = 8453;

    // An endpoint that is mainnet and has a finalised block: it starts, and says what it checked.
    const home = tmp('home-');
    const started = await start(home, rpc.url);
    assert.equal(started.status, 0, started.stderr);
    assert.ok(started.stderr.includes(`wallet ${address} on base-mainnet (eip155:8453), REAL FUNDS`), 'the log names the wallet and the network');
    assert.match(started.stderr, /hard caps on base-mainnet: 0\.1 USDC per payment, 2 USDC in total/);
    assert.match(started.stderr, /can be read at the finalized block/);
    assert.deepEqual([...new Set(rpc.tagsAsked())], ['finalized'], 'the only block it asked for was the finalised one');
    assert.deepEqual([...new Set(rpc.requests.map((r) => r.method))].sort(), ['eth_chainId', 'eth_getBlockByNumber'], 'it only read');
    noKey(started.stderr);

    // Its ledger is the one fixed file, bound to mainnet, and holds no payment.
    const ledgerPath = join(home, 'mainnet.ledger.jsonl');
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

test('none of this touched the real mainnet files', () => {
  assert.deepEqual(REAL.map(stamp), before, 'the real .env.mainnet or the real mainnet ledger was created or changed by a test');
});
