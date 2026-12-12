/**
 * The hard cap total is one total across every network with real funds, and
 * two payment servers on two of those networks cannot pass it together.
 *
 * Each server counts what the others hold and records its own payment as
 * authorised in one step, taken alone: a lock file in the folder that holds
 * the ledgers says who is in that step. A server that cannot take it does not
 * pay.
 *
 * Nothing in this file signs or sends anything. The two-process test uses the
 * mock provider. Everywhere else the signer fails the test if it is reached,
 * and every seller asks to be paid at an address the rule does not allow, so
 * a payment that got past the caps would still be refused before signing.
 * The ledgers are in temporary folders; the real ones are never opened.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { afterEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { COUNTS_AS_SPENT, Ledger, signPolicy, type Payment } from '@withanchor/core';
import { NETWORKS, networkNamed, type TypedDataSigner, type X402Network } from '@withanchor/x402';
import { FakeChain, FakeRpc } from '@withanchor/x402/testing';
import { Journal, listen, Signer } from '@withanchor/signer';
import { ledgerNameFor, PaymentService, sharedTotal, TOTAL_LOCK } from '../src/index.ts';
import { endChildren, own, REAL_PROCESS, SYNC_LIMIT } from './processes.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const SERVE = join(import.meta.dirname, '..', 'src', 'serve.ts');
const CHILD = join(import.meta.dirname, 'shared-total-child.ts');

const BASE = networkNamed('base-mainnet');
const ARBITRUM = networkNamed('arbitrum-one');
const OPTIMISM = networkNamed('optimism');
const TESTNET = networkNamed('base-sepolia');

const developer = generateKeyPairSync('ed25519');
const allowed = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const hasGit = spawnSync('git', ['-C', REPO, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', timeout: SYNC_LIMIT }).stdout?.trim() === 'true';

// Whatever a test started and left running is ended when it ends, however it ended. See processes.ts.
afterEach(endChildren);

const counted = (payments: readonly Payment[]) => payments.filter((p) => COUNTS_AS_SPENT.has(p.state)).reduce((sum, p) => sum + BigInt(p.request.amount), 0n);

/** A folder of ledgers in which Base mainnet already holds 1.90: one payment of 0.10 is left, on any network, and not two. */
function homeWithOnePaymentLeft(): string {
  const home = tmp('shared-total-');
  const ledger = new Ledger(join(home, ledgerNameFor(BASE)), BASE);
  for (let i = 0; i < 19; i++) {
    const id = randomUUID();
    ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'someone-else', destination: allowed, amount: '100000', asset: 'USDC' });
    ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_earlier', policyVersion: 1 });
    ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
    ledger.transition(id, 'completed', 'reported', { providerRef: '0xearlier' });
  }
  ledger.close();
  return home;
}

/** A rule far looser than the caps, for the one address the sellers here never ask for. */
const rule = () =>
  signPolicy(
    {
      id: 'pol_shared_total',
      version: 1,
      agentId: 'agent',
      asset: 'USDC',
      maxPerPayment: '5000000',
      maxTotal: '100000000',
      allowedDestinations: [allowed],
      notBefore: '2026-01-01T00:00:00Z',
      expiresAt: '2100-01-01T00:00:00Z',
    },
    developer.privateKey,
  );

/** A seller written by hand: `/on/<network name>` costs 0.05 USDC there, paid to an address no rule here allows. It only ever answers 402. */
async function sellerOnAnyNetwork(): Promise<{ origin: string; close(): void }> {
  const server = createServer((req, res) => {
    const [, on, name] = (req.url ?? '').split('/');
    const network = on === 'on' && name && Object.hasOwn(NETWORKS, name) ? NETWORKS[name] : undefined;
    if (!network) return void res.writeHead(404).end();
    const required = {
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: network.id,
          amount: '50000',
          asset: network.token.address,
          payTo: stranger,
          maxTimeoutSeconds: 300,
          extra: { name: network.token.eip712Name, version: network.token.eip712Version },
        },
      ],
    };
    res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') }).end('{}');
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

// ---------------------------------------------------------------------------
// The lock
// ---------------------------------------------------------------------------

test('the step is taken alone through one lock file, which is gone afterwards', () => {
  const home = tmp('lock-');
  const lock = join(home, TOTAL_LOCK);
  const { exclusive, countedElsewhere } = sharedTotal(ARBITRUM, home);
  assert.ok(exclusive && countedElsewhere);

  let inside = 0;
  const answer = exclusive(() => {
    inside += 1;
    assert.equal(existsSync(lock), true, 'the lock file is there while the section runs');
    // Nobody else gets in meanwhile: not another server in this folder, on any network with real funds.
    for (const network of [OPTIMISM, BASE, ARBITRUM]) {
      assert.throws(() => sharedTotal(network, home, { waitMs: 30 }).exclusive!(() => assert.fail('two were inside at once')), /real-funds\.lock/);
    }
    assert.equal(existsSync(lock), true, 'and being refused did not remove it');
    return 'counted';
  });
  assert.equal(answer, 'counted');
  assert.equal(inside, 1);
  assert.equal(existsSync(lock), false);

  // A section that throws lets go as well, and its error is the caller's.
  assert.throws(() => exclusive(() => assert.fail('from inside')), /from inside/);
  assert.equal(existsSync(lock), false);
  assert.equal(exclusive(() => 2), 2);
  assert.deepEqual(readdirSync(home), [], 'nothing is left in the folder');
});

test('a lock that stays held is waited for, then given up on: the section does not run and the file is left alone', () => {
  const home = tmp('lock-');
  const lock = join(home, TOTAL_LOCK);
  writeFileSync(lock, 'held by a server that is not this one\n');
  let ran = 0;
  const started = Date.now();
  assert.throws(
    () =>
      sharedTotal(ARBITRUM, home, { waitMs: 200 }).exclusive!(() => {
        ran += 1;
      }),
    /the lock file .*real-funds\.lock is there, so another payment server is counting the total, or one stopped while it was/,
  );
  const waited = Date.now() - started;
  assert.ok(waited >= 190 && waited < 5000, `waited ${waited} ms`);
  assert.equal(ran, 0);
  assert.equal(readFileSync(lock, 'utf8'), 'held by a server that is not this one\n', 'someone else\'s lock is never removed or rewritten');

  // Without an argument it still gives up: seconds, not for ever.
  const again = Date.now();
  assert.throws(() => sharedTotal(OPTIMISM, home).exclusive!(() => assert.fail('ran')), /real-funds\.lock/);
  assert.ok(Date.now() - again < 10_000);

  // A folder that is not there cannot hold a lock, and that is not a reason to go ahead without one.
  const nowhere = join(home, 'no-such-folder');
  assert.throws(() => sharedTotal(ARBITRUM, nowhere, { waitMs: 30 }).exclusive!(() => assert.fail('ran')), /real-funds\.lock/);
});

// ---------------------------------------------------------------------------
// A lock that was left behind
// ---------------------------------------------------------------------------

/** The id of a process that has ended. */
function endedProcess(): number {
  const ended = spawnSync(process.execPath, ['-e', ''], { timeout: SYNC_LIMIT });
  assert.equal(ended.status, 0);
  return ended.pid;
}

/** What a server is told when it cannot take the lock in this folder. */
function refusal(home: string): string {
  let message: string | undefined;
  try {
    sharedTotal(ARBITRUM, home, { waitMs: 30 }).exclusive!(() => assert.fail('the section ran'));
  } catch (error) {
    message = (error as Error).message;
  }
  assert.ok(message, 'the lock was taken, and it should not have been');
  return message;
}

test('the lock says which process took it, when that process started, and when it took it', () => {
  const home = tmp('lock-');
  const before = Date.now();
  let said: { pid?: unknown; started?: unknown; taken?: unknown; host?: unknown; platform?: unknown } = {};
  sharedTotal(ARBITRUM, home).exclusive!(() => {
    said = JSON.parse(readFileSync(join(home, TOTAL_LOCK), 'utf8'));
  });
  assert.equal(said.pid, process.pid);
  // Which machine and system, without which the id says nothing.
  assert.equal(said.host, hostname());
  assert.equal(said.platform, process.platform);
  // When this process started, to the second: not when the lock was taken.
  const started = Date.parse(String(said.started));
  const really = Date.now() - process.uptime() * 1000;
  assert.ok(Math.abs(started - really) < 2000, `started ${said.started}`);
  assert.equal(new Date(started).toISOString(), said.started);
  const taken = Date.parse(String(said.taken));
  assert.ok(taken >= before - 1000 && taken <= Date.now() + 1000, `taken ${said.taken}`);
  // The same start time every time: it is the process's, and does not move.
  let again: { started?: unknown } = {};
  sharedTotal(OPTIMISM, home).exclusive!(() => {
    again = JSON.parse(readFileSync(join(home, TOTAL_LOCK), 'utf8'));
  });
  assert.equal(again.started, said.started);
});

test('a lock left by a process that has ended: the refusal names the file, says the process is not running, and says what to do', () => {
  const home = tmp('lock-');
  const lock = join(home, TOTAL_LOCK);
  const pid = endedProcess();
  const left = `${JSON.stringify({ pid, started: '2026-12-01T10:00:00.000Z', taken: '2026-12-01T10:05:00.000Z' })}\n`;
  writeFileSync(lock, left);

  const message = refusal(home);
  assert.ok(message.includes(lock), 'the whole path of the lock file');
  assert.ok(message.includes(`process ${pid}`));
  assert.ok(message.includes('2026-12-01T10:00:00.000Z'), 'when that process started');
  assert.ok(message.includes('2026-12-01T10:05:00.000Z'), 'when it took the lock');
  assert.match(message, /That process is not running/);
  // What to do, and who does it.
  assert.match(message, /remove the file yourself/);
  assert.match(message, /no payment server is running/);
  assert.match(message, /Nothing removes it for you/);
  // It never removes the lock by itself, and does not touch it.
  assert.equal(readFileSync(lock, 'utf8'), left);
  refusal(home);
  refusal(home);
  assert.equal(readFileSync(lock, 'utf8'), left);
  assert.deepEqual(readdirSync(home), [TOTAL_LOCK]);
});

test('a lock whose process is running says so, and does not say it was left behind', REAL_PROCESS, async () => {
  const home = tmp('lock-');
  const lock = join(home, TOTAL_LOCK);
  const other = own(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
  try {
    await new Promise((resolve, reject) => other.once('spawn', resolve).once('error', reject));
    const held = `${JSON.stringify({ pid: other.pid, started: '2026-12-01T10:00:00.000Z', taken: '2026-12-01T10:05:00.000Z' })}\n`;
    writeFileSync(lock, held);
    const message = refusal(home);
    assert.ok(message.includes(lock));
    assert.ok(message.includes(`process ${other.pid}`));
    assert.match(message, /A process with that id is running/);
    assert.doesNotMatch(message, /is not running/);
    // An id is given out again once a process ends, so this is not proof, and the message does not claim it is.
    assert.match(message, /another process may have been given the same id/);
    assert.match(message, /remove the file yourself/);
    assert.equal(readFileSync(lock, 'utf8'), held);
  } finally {
    other.kill();
  }
});

test('a lock taken on another machine or operating system: its process id says nothing here, and the refusal does not judge it', () => {
  // This process's own id is certainly running here. Named by a lock from elsewhere, it is someone else's process.
  const other = process.platform === 'win32' ? 'linux' : 'win32';
  for (const [why, from] of [
    ['another machine', { host: `${hostname()}-elsewhere`, platform: process.platform }],
    ['another operating system', { host: hostname(), platform: other }],
  ] as const) {
    for (const pid of [process.pid, endedProcess()]) {
      const home = tmp('lock-');
      const lock = join(home, TOTAL_LOCK);
      const left = `${JSON.stringify({ pid, started: '2026-12-01T10:00:00.000Z', taken: '2026-12-01T10:05:00.000Z', ...from })}\n`;
      writeFileSync(lock, left);
      const message = refusal(home);
      assert.ok(message.includes(`process ${pid}`), why);
      assert.doesNotMatch(message, /That process is not running|A process with that id is running/, `${why}, process ${pid}`);
      assert.match(message, /remove the file yourself/);
      assert.equal(readFileSync(lock, 'utf8'), left);
    }
  }
  // Taken on another machine, and the message says which.
  const home = tmp('lock-');
  writeFileSync(join(home, TOTAL_LOCK), `${JSON.stringify({ pid: process.pid, host: 'another-machine', platform: process.platform })}\n`);
  assert.match(refusal(home), /on another machine \(another-machine\)/);
});

test('a lock that does not say who took it is still named, and still left alone', () => {
  for (const content of ['', 'held by a server that is not this one\n', '{"pid":"12"}\n', '{"pid":0}\n', '{"pid":-1}\n', '{"pid":1.5}\n', '{"pid":99999999999}\n', '[1,2]\n', 'null\n']) {
    const home = tmp('lock-');
    const lock = join(home, TOTAL_LOCK);
    writeFileSync(lock, content);
    const message = refusal(home);
    assert.ok(message.includes(lock), JSON.stringify(content));
    assert.match(message, /does not say which process took it/, JSON.stringify(content));
    assert.match(message, /remove the file yourself/);
    assert.equal(readFileSync(lock, 'utf8'), content);
  }
  // A lock written before the file said this much: an id and a time on one line.
  const home = tmp('lock-');
  const pid = endedProcess();
  writeFileSync(join(home, TOTAL_LOCK), `${pid} 2026-12-01T10:05:00.000Z\n`);
  const old = refusal(home);
  assert.ok(old.includes(`process ${pid}`));
  assert.ok(old.includes('2026-12-01T10:05:00.000Z'));
  assert.match(old, /That process is not running/);
});

test('on a network without real funds there is no total to share, and no lock', () => {
  const home = tmp('lock-');
  assert.deepEqual(sharedTotal(TESTNET, home), {});
  assert.deepEqual(readdirSync(home), []);
});

test('the lock file is ignored by git, by name', { ...REAL_PROCESS, skip: !hasGit && 'not a git checkout' }, () => {
  assert.equal(TOTAL_LOCK, 'real-funds.lock');
  assert.equal(spawnSync('git', ['-C', REPO, 'check-ignore', '-q', TOTAL_LOCK], { timeout: SYNC_LIMIT }).status, 0);
  assert.ok(readFileSync(join(REPO, '.gitignore'), 'utf8').split(/\r?\n/).includes(TOTAL_LOCK));
});

// ---------------------------------------------------------------------------
// Two servers at the same moment
// ---------------------------------------------------------------------------

/** Start one engine process on a network, for these folders. It says `ready`, takes a start time, and prints its results. */
function engineProcess(network: X402Network, homes: string[]) {
  const child = own(spawn(process.execPath, [CHILD, network.name, ...homes], { stdio: ['pipe', 'pipe', 'pipe'] }));
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const ready = new Promise<void>((resolve, reject) => {
    lines.once('line', (line) => (line === 'ready' ? resolve() : reject(new Error(`expected ready, got ${line}`))));
    child.once('close', (status) => reject(new Error(`the engine process for ${network.name} ended with ${status}: ${stderr}`)));
  });
  const results = () =>
    new Promise<Array<[string, string]>>((resolve, reject) => {
      lines.once('line', (line) => resolve(JSON.parse(line)));
      child.once('close', (status) => status !== 0 && reject(new Error(`the engine process for ${network.name} ended with ${status}: ${stderr}`)));
    });
  return { ready, results, start: (at: number) => child.stdin.end(`${at}\n`) };
}

test('two processes on two networks paying at the same moment do not pass the total together', REAL_PROCESS, async () => {
  // Several times over, each in a folder of its own where exactly one more payment fits.
  const homes = Array.from({ length: 6 }, homeWithOnePaymentLeft);
  const onArbitrum = engineProcess(ARBITRUM, homes);
  const onOptimism = engineProcess(OPTIMISM, homes);
  await Promise.all([onArbitrum.ready, onOptimism.ready]);
  const both = Promise.all([onArbitrum.results(), onOptimism.results()]);
  const at = Date.now() + 300;
  onArbitrum.start(at);
  onOptimism.start(at);
  const [arbitrum, optimism] = await both;

  for (const [round, home] of homes.entries()) {
    const total = [BASE, ARBITRUM, OPTIMISM].reduce((sum, network) => sum + counted(Ledger.read(join(home, ledgerNameFor(network)), network)), 0n);
    assert.ok(total <= 2_000_000n, `round ${round}: both were paid, ${Number(total) / 1e6} USDC is counted and the cap is 2`);
    const states = [arbitrum[round]![0], optimism[round]![0]].sort();
    assert.deepEqual(states, ['completed', 'rejected'], `round ${round}: ${JSON.stringify([arbitrum[round], optimism[round]])}`);
    // The one that came second waited its turn, then counted the first one's payment and was refused by the cap.
    const reason = arbitrum[round]![0] === 'rejected' ? arbitrum[round]![1] : optimism[round]![1];
    assert.match(reason, /would pass the hard cap of 2 USDC in total .* \(2 USDC already counted, 2 USDC of it in other ledgers\)/, `round ${round}`);
    assert.equal(existsSync(join(home, TOTAL_LOCK)), false, `round ${round}: the lock was left behind`);
  }
});

// ---------------------------------------------------------------------------
// The payment service and the real process
// ---------------------------------------------------------------------------

test('a payment service that cannot take the step alone pays nothing', async () => {
  let signatures = 0;
  const mustNotSign: TypedDataSigner = {
    address: privateKeyToAccount(generatePrivateKey()).address,
    signTypedData: () => {
      signatures += 1;
      throw new Error('a signature was asked for where funds are real');
    },
  };
  const shop = await sellerOnAnyNetwork();
  const home = homeWithOnePaymentLeft();
  const ledger = new Ledger(join(home, ledgerNameFor(ARBITRUM)), ARBITRUM);
  const service = new PaymentService({
    signer: mustNotSign,
    chain: new FakeChain(),
    ledger,
    developerPublicKey: developer.publicKey,
    signedPolicy: rule(),
    network: ARBITRUM.id,
    asset: ARBITRUM.token.address,
    assetLabel: ARBITRUM.token.label,
    decimals: ARBITRUM.token.decimals,
    httpTimeoutMs: 5000,
    submitTimeoutMs: 5000,
    recoverEveryMs: 0,
    responsesDir: join(home, '.anchor', 'responses'),
    log: () => {},
    ...sharedTotal(ARBITRUM, home, { waitMs: 100 }),
  });
  try {
    // Another server is in the step, or died in it.
    const lock = join(home, TOTAL_LOCK);
    writeFileSync(lock, 'held\n');
    const refused = await service.pay(`${shop.origin}/on/arbitrum-one`, '0.05');
    assert.equal(refused.state, 'rejected');
    assert.match(refused.reason!, /the hard cap total could not be counted, so nothing is paid on eip155:42161: .*real-funds\.lock/);
    // The caller is told which file, and that removing it is a person's to do.
    assert.ok(refused.reason!.includes(lock));
    assert.match(refused.reason!, /does not say which process took it/);
    assert.match(refused.reason!, /for the person who runs the server: .* remove the file yourself/);
    assert.equal(readFileSync(lock, 'utf8'), 'held\n');

    // With the lock free the count is made: 1.90 elsewhere and 0.05 asked for is within the caps,
    // so what stops this one is the rule, and the lock is let go of.
    rmSync(lock);
    const counted = await service.pay(`${shop.origin}/on/arbitrum-one`, '0.05');
    assert.equal(counted.state, 'rejected');
    assert.match(counted.reason!, /is not on the allowed list/);
    assert.equal(existsSync(lock), false);

    assert.deepEqual(ledger.all().map((p) => [p.state, p.submissions]), [['rejected', 0], ['rejected', 0]]);
    assert.equal(signatures, 0, 'the signer was reached');
  } finally {
    service.stop();
    ledger.close();
    shop.close();
  }
});

test('the real process takes the step alone too: with the lock held, pay is refused and nothing is signed', REAL_PROCESS, async () => {
  // The same server code as the real entry point, with its ledgers in a temporary folder. See mainnet-files.test.ts.
  const dir = tmp('entry-');
  const entry = join(dir, 'entry.ts');
  writeFileSync(entry, `import { serve } from ${JSON.stringify(pathToFileURL(SERVE).href)};\nawait serve({ env: process.env, home: process.argv[2] });\n`);
  const policyFile = join(dir, 'policy.json');
  const publicKeyFile = join(dir, 'public-key.pem');
  writeFileSync(policyFile, JSON.stringify(rule(), null, 2));
  writeFileSync(publicKeyFile, developer.publicKey.export({ type: 'spki', format: 'pem' }));

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(EVM_PRIVATE_KEY.*|ANCHOR_.*|LEDGER_PATH|POLICY_.*|RPC_URL|RECOVER_EVERY_SECONDS|MAX_CONTENT_BYTES)$/.test(name)) continue;
    env[name] = value;
  }

  const home = homeWithOnePaymentLeft();
  const lock = join(home, TOTAL_LOCK);
  const shop = await sellerOnAnyNetwork();
  const rpc = await new FakeRpc().start();
  rpc.chainId = ARBITRUM.chainId;
  // The server holds no key. It asks a signer, and this one is for real funds
  // and fails the test if it is ever asked to sign: every payment below is
  // refused by the server before a signature is asked for.
  let signatures = 0;
  const journal = Journal.create(join(tmp('signer-'), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = await listen(
    new Signer({
      address: privateKeyToAccount(generatePrivateKey()).address,
      signTypedData: () => {
        signatures += 1;
        throw new Error('a signature was asked for where funds are real');
      },
      pinned: developer.publicKey,
      realFunds: true,
      allowUntested: true,
      journal,
    }),
    { port: 0 },
  );
  const child = own(spawn(process.execPath, [entry, home], {
    env: { ...env, ANCHOR_NETWORK: 'arbitrum-one', ALLOW_UNTESTED_NETWORKS: '1', ANCHOR_SIGNER_URL: signer.url, POLICY_FILE: policyFile, POLICY_PUBLIC_KEY_FILE: publicKeyFile, RPC_URL: rpc.url },
  }));
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  const answers = new Map<number, any>();
  const waiting = new Map<number, (answer: any) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    answers.set(message.id, message);
    waiting.get(message.id)?.(message);
  });
  let nextId = 1;
  const ask = (method: string, params: unknown) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return Promise.race([
      new Promise<any>((resolve) => (answers.has(id) ? resolve(answers.get(id)) : waiting.set(id, resolve))),
      closed.then((status) => Promise.reject(new Error(`the server ended with ${status}: ${stderr}`))),
    ]);
  };
  const pay = async () => {
    const answer = await ask('tools/call', { name: 'pay', arguments: { url: `${shop.origin}/on/arbitrum-one`, max_amount: '0.05' } });
    return JSON.parse(answer.result.content[0].text) as { state: string; reason: string };
  };

  try {
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });

    writeFileSync(lock, 'held\n');
    const refused = await pay();
    assert.equal(refused.state, 'rejected');
    assert.match(refused.reason, /the hard cap total could not be counted, so nothing is paid on eip155:42161: .*real-funds\.lock/);
    assert.ok(refused.reason.includes(lock), 'the tool answer names the lock file');
    assert.match(refused.reason, /remove the file yourself/);
    assert.equal(readFileSync(lock, 'utf8'), 'held\n');

    rmSync(lock);
    const counted = await pay();
    assert.equal(counted.state, 'rejected');
    assert.match(counted.reason, /is not on the allowed list/);
    assert.equal(existsSync(lock), false);
  } finally {
    child.stdin.end();
    const status = await closed;
    rpc.close();
    shop.close();
    signer.close();
    journal.close();
    assert.equal(status, 0, stderr);
  }
  assert.equal(signatures, 0, 'the signer was asked to sign where funds are real');
  assert.equal(journal.entries.length, 0);

  // Both are in its ledger as refusals that were never sent; the chain was only read, at the start.
  const mine = Ledger.read(join(home, ledgerNameFor(ARBITRUM)), ARBITRUM);
  assert.deepEqual(mine.map((p) => [p.state, p.submissions]), [['rejected', 0], ['rejected', 0]]);
  assert.deepEqual([...new Set(rpc.requests.map((r) => r.method))].sort(), ['eth_chainId', 'eth_getBlockByNumber']);
  assert.ok(!/[0-9a-fA-F]{64}/.test(stderr), 'the log contains something shaped like a key');
  // The two ledgers and the registry of them. No lock, and nothing else.
  assert.deepEqual(readdirSync(home).sort(), ['arbitrum-one.ledger.jsonl', 'base-mainnet.ledger.jsonl', 'real-funds.registry']);
});
