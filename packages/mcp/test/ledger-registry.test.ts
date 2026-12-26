/**
 * A ledger with real funds that has gone missing is not an empty ledger.
 *
 * The hard caps count what the ledgers hold. A ledger that is deleted, or cut
 * short, takes its payments out of the count, and before the registry a
 * server could not tell that from a ledger that had never been written. Now
 * each such ledger is registered when it is first made, with how long it is,
 * and a registered ledger that is missing or shorter than recorded means no
 * payment on any network with real funds.
 *
 * Nothing in this file signs or sends anything. The signer fails the test if
 * it is reached, and every seller asks to be paid at an address the rule does
 * not allow. The ledgers are in temporary folders; the real ones are never
 * opened.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, signPolicy } from '@withanchor/core';
import { NETWORKS, networkNamed, type TypedDataSigner, type X402Network } from '@withanchor/x402';
import { FakeChain, FakeRpc } from '@withanchor/x402/testing';
import { Journal, listen, Signer } from '@withanchor/signer';
import {
  assertLedgersAsRecorded,
  guardedByRegistry,
  LEDGER_REGISTRY,
  LedgerNotAsRecorded,
  ledgerNameFor,
  PaymentService,
  recordLedgerSize,
  registerLedgers,
  sharedTotal,
  TOTAL_LOCK,
} from '../src/index.ts';
import { runToEnd } from './processes.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const SERVE = join(import.meta.dirname, '..', 'src', 'serve.ts');

const BASE = networkNamed('base-mainnet');
const ARBITRUM = networkNamed('arbitrum-one');
const TESTNET = networkNamed('base-sepolia');

const developer = generateKeyPairSync('ed25519');
const allowed = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const hasGit = runToEnd('git', ['-C', REPO, 'rev-parse', '--is-inside-work-tree']).stdout?.trim() === 'true';

const ledgerOf = (home: string, network: X402Network) => join(home, ledgerNameFor(network));
const recordOf = (home: string, network: X402Network) => join(home, LEDGER_REGISTRY, `${network.name}.json`);
const record = (home: string, network: X402Network) => JSON.parse(readFileSync(recordOf(home, network), 'utf8')) as { ledger: string; network: string; registered: string; bytes: number; recorded: string };

/** Write `count` finished payments of 0.10 into a network's ledger, as a server would have. */
function writePayments(home: string, network: X402Network, count: number): void {
  const ledger = new Ledger(ledgerOf(home, network), network);
  for (let i = 0; i < count; i++) {
    const id = randomUUID();
    ledger.create(id, { idempotencyKey: randomUUID(), agentId: 'someone', destination: allowed, amount: '100000', asset: 'USDC' });
    ledger.transition(id, 'authorized', 'reported', { policyId: 'pol_earlier', policyVersion: 1 });
    ledger.transition(id, 'submitting', 'reported', { provider: 'x402' });
    ledger.transition(id, 'completed', 'reported', { providerRef: '0xearlier' });
  }
  ledger.close();
}

/** What the check says, or undefined when it has nothing to say. */
function refusal(home: string): string | undefined {
  try {
    assertLedgersAsRecorded(home);
    return undefined;
  } catch (error) {
    assert.ok(error instanceof LedgerNotAsRecorded, `expected LedgerNotAsRecorded, got ${String(error)}`);
    return error.message;
  }
}

const rule = () =>
  signPolicy(
    {
      id: 'pol_registry',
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

/**
 * What a test that failed part-way left running: a seller, a server process,
 * a fake RPC endpoint, a signer. Stopped when the file is done, so that a
 * failure is a failure and not a run that never ends.
 */
const leftRunning: Array<() => void> = [];
after(() => {
  for (const stop of leftRunning) stop();
});

/** A seller written by hand: `/on/<network name>` costs 0.05 USDC there, paid to an address no rule here allows. It only ever answers 402. */
async function sellerOnAnyNetwork(): Promise<{ origin: string; close(): void }> {
  const server = createServer((req, res) => {
    const [, on, name] = (req.url ?? '').split('/');
    const network = on === 'on' && name && Object.hasOwn(NETWORKS, name) ? NETWORKS[name] : undefined;
    if (!network) return void res.writeHead(404).end();
    const required = {
      x402Version: 2,
      accepts: [{ scheme: 'exact', network: network.id, amount: '50000', asset: network.token.address, payTo: stranger, maxTimeoutSeconds: 300, extra: { name: network.token.eip712Name, version: network.token.eip712Version } }],
    };
    res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') }).end('{}');
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    server.close();
  };
  leftRunning.push(close);
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

// ---------------------------------------------------------------------------
// The registry itself
// ---------------------------------------------------------------------------

test('the first-ever ledger: nothing is registered, nothing is refused, and registering it records how long it is', () => {
  const home = tmp('registry-');
  // Nothing at all yet. That is not a missing ledger.
  assert.equal(refusal(home), undefined);
  assert.deepEqual(readdirSync(home), [], 'checking leaves nothing behind');
  assert.deepEqual(registerLedgers(home), [], 'there is no ledger to register');
  assert.deepEqual(readdirSync(home), []);

  writePayments(home, BASE, 2);
  assert.equal(refusal(home), undefined, 'a ledger that is there and not registered yet is not refused');
  assert.deepEqual(registerLedgers(home).map((network) => network.name), ['base-mainnet']);
  const first = record(home, BASE);
  assert.equal(first.ledger, 'base-mainnet.ledger.jsonl');
  assert.equal(first.network, BASE.id);
  assert.equal(first.bytes, statSync(ledgerOf(home, BASE)).size);
  assert.ok(!Number.isNaN(Date.parse(first.registered)));
  assert.equal(refusal(home), undefined);
  // Only the ledger that is there was registered.
  assert.deepEqual(readdirSync(join(home, LEDGER_REGISTRY)), ['base-mainnet.json']);

  // Registering again changes nothing: a record is made once.
  const text = readFileSync(recordOf(home, BASE), 'utf8');
  assert.deepEqual(registerLedgers(home), []);
  assert.equal(readFileSync(recordOf(home, BASE), 'utf8'), text);
});

test('two servers that register a ledger in the same instant: the record made first stands', () => {
  const home = tmp('registry-');
  writePayments(home, BASE, 1);
  // Another server makes the record after this one has looked for it and before this one writes.
  // The clock is asked for in exactly that gap, so the clock is where the other server acts.
  const theirs = `${JSON.stringify({ ledger: 'base-mainnet.ledger.jsonl', network: BASE.id, registered: '2026-12-01T00:00:00.000Z', bytes: 7, recorded: '2026-12-01T00:00:00.000Z' })}\n`;
  let acted = 0;
  const registered = registerLedgers(home, () => {
    acted += 1;
    mkdirSync(join(home, LEDGER_REGISTRY), { recursive: true });
    writeFileSync(recordOf(home, BASE), theirs, { flag: 'wx' });
    return new Date();
  });
  assert.equal(acted, 1, 'the other server acted in the gap');
  assert.deepEqual(registered, [], 'it does not say it registered what another had registered');
  assert.equal(readFileSync(recordOf(home, BASE), 'utf8'), theirs, 'the record made first was written over');
  assert.equal(refusal(home), undefined);
});

test('the record follows the ledger as it grows, and never goes down', () => {
  const home = tmp('registry-');
  writePayments(home, BASE, 1);
  registerLedgers(home);
  const before = record(home, BASE);

  writePayments(home, BASE, 3);
  assert.equal(refusal(home), undefined, 'a ledger longer than recorded is the usual case');
  recordLedgerSize(BASE, home);
  const after = record(home, BASE);
  assert.equal(after.bytes, statSync(ledgerOf(home, BASE)).size);
  assert.ok(after.bytes > before.bytes);
  assert.equal(after.registered, before.registered, 'when it was first registered does not change');

  // Cut short, then asked to record: the record keeps the length it knew.
  truncateSync(ledgerOf(home, BASE), before.bytes);
  recordLedgerSize(BASE, home);
  assert.equal(record(home, BASE).bytes, after.bytes);

  // With no record there is nothing to bring up to date, and none is made here: a ledger is registered at start.
  writePayments(home, ARBITRUM, 1);
  recordLedgerSize(ARBITRUM, home);
  assert.equal(existsSync(recordOf(home, ARBITRUM)), false);
  // On a network without real funds there is no registry.
  recordLedgerSize(TESTNET, home);
  assert.deepEqual(readdirSync(join(home, LEDGER_REGISTRY)), ['base-mainnet.json']);
});

test('a registered ledger that was deleted is refused, and is not made again', () => {
  const home = tmp('registry-');
  writePayments(home, BASE, 2);
  registerLedgers(home);
  const kept = readFileSync(recordOf(home, BASE), 'utf8');
  const bytes = record(home, BASE).bytes;
  const copy = readFileSync(ledgerOf(home, BASE));

  rmSync(ledgerOf(home, BASE));
  const message = refusal(home)!;
  assert.ok(message, 'a deleted ledger was taken for an empty one');
  assert.ok(message.includes(ledgerOf(home, BASE)), 'the whole path of the ledger');
  assert.ok(message.includes(recordOf(home, BASE)), 'the whole path of its record');
  assert.match(message, /is not there, and it was/);
  assert.ok(message.includes(`${bytes} bytes`));
  assert.match(message, /A missing ledger is not an empty one/);
  assert.match(message, /nothing is paid on any network with real funds/);
  assert.match(message, /for the person who runs the server: put the file back/);
  // The check made nothing and changed nothing.
  assert.equal(existsSync(ledgerOf(home, BASE)), false);
  assert.equal(readFileSync(recordOf(home, BASE), 'utf8'), kept);
  // Registering does not paper over it either: the record stays, and the refusal with it.
  assert.deepEqual(registerLedgers(home), []);
  assert.equal(readFileSync(recordOf(home, BASE), 'utf8'), kept);
  assert.ok(refusal(home));

  // An empty file in its place is not the ledger.
  writeFileSync(ledgerOf(home, BASE), '');
  assert.match(refusal(home)!, /is 0 bytes long and was/);

  // Put back, it is as it was.
  writeFileSync(ledgerOf(home, BASE), copy);
  assert.equal(refusal(home), undefined);
});

test('a registered ledger that was cut short is refused, by one byte or by a payment', () => {
  const home = tmp('registry-');
  writePayments(home, BASE, 3);
  registerLedgers(home);
  const whole = readFileSync(ledgerOf(home, BASE));
  const bytes = whole.length;

  for (const cut of [1, 200, bytes - 1]) {
    truncateSync(ledgerOf(home, BASE), bytes - cut);
    const message = refusal(home)!;
    assert.ok(message, `cut by ${cut}`);
    assert.ok(message.includes(ledgerOf(home, BASE)));
    assert.ok(message.includes(`is ${bytes - cut} bytes long and was ${bytes}`), message);
    assert.match(message, /A ledger only grows/);
    assert.match(message, /nothing is paid on any network with real funds/);
    assert.match(message, /for the person who runs the server: put the whole file back/);
    writeFileSync(ledgerOf(home, BASE), whole);
    assert.equal(refusal(home), undefined);
  }
});

test('a record that cannot be read is refused: the length the ledger should have is not known', () => {
  for (const content of ['', 'not json', '[]', '{}', JSON.stringify({ ledger: 'base-mainnet.ledger.jsonl', network: BASE.id, registered: '2026-12-01T00:00:00.000Z', bytes: -1, recorded: '2026-12-01T00:00:00.000Z' }), JSON.stringify({ ledger: 'another.ledger.jsonl', network: BASE.id, registered: '2026-12-01T00:00:00.000Z', bytes: 0, recorded: '2026-12-01T00:00:00.000Z' }), JSON.stringify({ ledger: 'base-mainnet.ledger.jsonl', network: ARBITRUM.id, registered: '2026-12-01T00:00:00.000Z', bytes: 0, recorded: '2026-12-01T00:00:00.000Z' }), JSON.stringify({ ledger: 'base-mainnet.ledger.jsonl', network: BASE.id, registered: '2026-12-01T00:00:00.000Z', bytes: 1.5, recorded: '2026-12-01T00:00:00.000Z' })]) {
    const home = tmp('registry-');
    writePayments(home, BASE, 1);
    registerLedgers(home);
    writeFileSync(recordOf(home, BASE), content);
    const message = refusal(home)!;
    assert.ok(message, JSON.stringify(content));
    assert.ok(message.includes(recordOf(home, BASE)));
    assert.match(message, /cannot be read/);
    // Nothing rewrites it: not the check, not registering, not recording.
    registerLedgers(home);
    recordLedgerSize(BASE, home);
    assert.equal(readFileSync(recordOf(home, BASE), 'utf8'), content);
  }
});

test('an unfinished last line is not counted in the record, so taking it out on the next start is not a ledger cut short', () => {
  const home = tmp('registry-');
  writePayments(home, BASE, 2);
  const whole = statSync(ledgerOf(home, BASE)).size;
  // A writer died part-way through a line.
  appendFileSync(ledgerOf(home, BASE), '{"type":"transition","id":"half a li');
  // Another network's server starts and registers every ledger it finds.
  registerLedgers(home);
  assert.equal(record(home, BASE).bytes, whole, 'only finished lines are recorded');
  // Its own server starts again: the unfinished line is taken out.
  new Ledger(ledgerOf(home, BASE), BASE).close();
  assert.equal(statSync(ledgerOf(home, BASE)).size, whole);
  assert.equal(refusal(home), undefined);
});

test('the registry is ignored by git, by name', { skip: !hasGit && 'not a git checkout' }, () => {
  assert.equal(LEDGER_REGISTRY, 'real-funds.registry');
  assert.equal(runToEnd('git', ['-C', REPO, 'check-ignore', '-q', `${LEDGER_REGISTRY}/base-mainnet.json`]).status, 0);
  assert.ok(readFileSync(join(REPO, '.gitignore'), 'utf8').split(/\r?\n/).includes(`${LEDGER_REGISTRY}/`));
});

// ---------------------------------------------------------------------------
// Before a payment
// ---------------------------------------------------------------------------

test('a payment is refused while any registered ledger is missing or cut short, on this network or another', async () => {
  let signatures = 0;
  const mustNotSign: TypedDataSigner = {
    address: privateKeyToAccount(generatePrivateKey()).address,
    signTypedData: () => {
      signatures += 1;
      throw new Error('a signature was asked for where funds are real');
    },
  };
  const shop = await sellerOnAnyNetwork();
  const home = tmp('registry-');
  writePayments(home, BASE, 2);
  const ledger = new Ledger(ledgerOf(home, ARBITRUM), ARBITRUM);
  registerLedgers(home);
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
    ...guardedByRegistry(sharedTotal(ARBITRUM, home, { waitMs: 100 }), ARBITRUM, home),
  });
  const pay = () => service.pay(`${shop.origin}/on/arbitrum-one`, '0.05');
  try {
    // Everything as recorded: the count is made, and what stops the payment is the rule.
    const registeredAt = record(home, ARBITRUM).bytes;
    const counted = await pay();
    assert.equal(counted.state, 'rejected');
    assert.match(counted.reason!, /is not on the allowed list/);
    // The step recorded this network's own ledger as it was when the step ended: longer
    // than before, and never longer than the file, which has had the refusal written since.
    const afterStep = record(home, ARBITRUM).bytes;
    assert.ok(afterStep > registeredAt, `${afterStep} > ${registeredAt}`);
    assert.ok(afterStep <= statSync(ledgerOf(home, ARBITRUM)).size);

    // Another network's ledger is deleted. Its payments would drop out of the one total.
    const base = readFileSync(ledgerOf(home, BASE));
    rmSync(ledgerOf(home, BASE));
    const missing = await pay();
    assert.equal(missing.state, 'rejected');
    assert.match(missing.reason!, /the hard cap total could not be counted, so nothing is paid on eip155:42161: .*base-mainnet\.ledger\.jsonl is not there, and it was/);
    assert.equal(existsSync(ledgerOf(home, BASE)), false, 'it was not made again');
    assert.equal(existsSync(join(home, TOTAL_LOCK)), false, 'the lock was let go of');

    // Cut short instead.
    writeFileSync(ledgerOf(home, BASE), base.subarray(0, base.length - 300));
    const short = await pay();
    assert.equal(short.state, 'rejected');
    assert.match(short.reason!, /could not be counted.*base-mainnet\.ledger\.jsonl is \d+ bytes long and was \d+/);

    // Put back: the count is made again.
    writeFileSync(ledgerOf(home, BASE), base);
    const again = await pay();
    assert.match(again.reason!, /is not on the allowed list/);

    assert.equal(signatures, 0);
    assert.deepEqual(ledger.all().map((p) => p.state), ['rejected', 'rejected', 'rejected', 'rejected']);
  } finally {
    service.stop();
    ledger.close();
    shop.close();
  }
});

test('on a network without real funds the guard is nothing at all', () => {
  const home = tmp('registry-');
  assert.deepEqual(guardedByRegistry(sharedTotal(TESTNET, home), TESTNET, home), {});
  assert.deepEqual(readdirSync(home), []);
});

// ---------------------------------------------------------------------------
// The real process
// ---------------------------------------------------------------------------

/** Start the server's own code on a network with real funds, with its ledgers in `home`. It holds no key and its signer refuses to sign. */
async function startServer(home: string, network: X402Network) {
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
  const rpc = await new FakeRpc().start();
  rpc.chainId = network.chainId;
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
  const child = spawn(process.execPath, [entry, home], {
    env: { ...env, ANCHOR_NETWORK: network.name, ALLOW_UNTESTED_NETWORKS: '1', ANCHOR_SIGNER_URL: signer.url, POLICY_FILE: policyFile, POLICY_PUBLIC_KEY_FILE: publicKeyFile, RPC_URL: rpc.url },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
  let stopped = false;
  /** Let go of everything this started. Once only, and safe to call when the server has already ended. */
  const stop = () => {
    if (stopped) return;
    stopped = true;
    child.kill();
    rpc.close();
    signer.close();
    journal.close();
  };
  leftRunning.push(stop);
  /** Wait until the log says this, or the server ends. */
  const logged = async (pattern: RegExp) => {
    for (;;) {
      if (pattern.test(stderr)) return true;
      if (child.exitCode !== null) return pattern.test(stderr);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  let nextId = 1;
  /** Ask the server one thing over its standard input and wait for the answer on its standard output. */
  const ask = async (method: string, params: unknown): Promise<any> => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    for (;;) {
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id === id) return message;
      }
      if (child.exitCode !== null) throw new Error(`the server ended: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  return {
    /** Ask to pay for a URL, at most 0.05. */
    pay: async (url: string) => {
      await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
      const answer = await ask('tools/call', { name: 'pay', arguments: { url, max_amount: '0.05' } });
      return JSON.parse(answer.result.content[0].text) as { state: string; reason: string };
    },
    log: () => stderr,
    logged,
    /** End the server's input and wait for it to end. */
    end: async () => {
      child.stdin.end();
      const status = await closed;
      stop();
      assert.equal(signatures, 0, 'the signer was asked to sign where funds are real');
      return status;
    },
  };
}

test('the real process: a first-ever ledger starts and is registered; deleted or cut short, the server does not start and makes no file', async () => {
  const home = tmp('home-');

  // First ever: no ledger, no registry.
  const first = await startServer(home, ARBITRUM);
  assert.equal(await first.logged(/serving the tools quote, pay and read/), true, first.log());
  assert.equal(existsSync(ledgerOf(home, ARBITRUM)), true);
  assert.equal(record(home, ARBITRUM).ledger, 'arbitrum-one.ledger.jsonl');
  assert.match(first.log(), /registered the ledger of arbitrum-one/);
  // A payment the rule refuses: it is written to the ledger, and part of that is written after the step that records the length.
  const shop = await sellerOnAnyNetwork();
  try {
    const refused = await first.pay(`${shop.origin}/on/arbitrum-one`);
    assert.equal(refused.state, 'rejected');
    assert.match(refused.reason, /is not on the allowed list/);
  } finally {
    shop.close();
  }
  assert.ok(record(home, ARBITRUM).bytes < statSync(ledgerOf(home, ARBITRUM)).size, 'the record trails the ledger while the server runs');
  assert.equal(await first.end(), 0, first.log());
  // When it ended it recorded the ledger as it left it.
  assert.equal(record(home, ARBITRUM).bytes, statSync(ledgerOf(home, ARBITRUM)).size);

  // A ledger from before the registry, on another network, is registered by whichever server starts next.
  writePayments(home, BASE, 2);
  const second = await startServer(home, ARBITRUM);
  assert.equal(await second.logged(/serving the tools quote, pay and read/), true, second.log());
  assert.match(second.log(), /registered the ledger of base-mainnet/);
  assert.equal(record(home, BASE).bytes, statSync(ledgerOf(home, BASE)).size);
  // That ledger goes missing while the server runs. It started long ago; it is the payment that is refused.
  const base = readFileSync(ledgerOf(home, BASE));
  rmSync(ledgerOf(home, BASE));
  const shopAgain = await sellerOnAnyNetwork();
  try {
    const missing = await second.pay(`${shopAgain.origin}/on/arbitrum-one`);
    assert.equal(missing.state, 'rejected');
    assert.match(missing.reason, /could not be counted.*base-mainnet\.ledger\.jsonl is not there, and it was/);
  } finally {
    shopAgain.close();
  }
  assert.equal(existsSync(ledgerOf(home, BASE)), false, 'the running server did not make it again');
  writeFileSync(ledgerOf(home, BASE), base);
  assert.equal(await second.end(), 0, second.log());
  writePayments(home, ARBITRUM, 2);
  const whole = readFileSync(ledgerOf(home, ARBITRUM));
  // Written by the test and not by a server, so the record is brought up to date by hand, as a server would have.
  recordLedgerSize(ARBITRUM, home);

  // Its own ledger is deleted. Before the registry this started, with an empty ledger and the count back at zero.
  rmSync(ledgerOf(home, ARBITRUM));
  const deleted = await startServer(home, ARBITRUM);
  assert.equal(await deleted.end(), 1, deleted.log());
  assert.match(deleted.log(), /not started: the ledger .*arbitrum-one\.ledger\.jsonl is not there, and it was/);
  assert.doesNotMatch(deleted.log(), /unexpected error/);
  assert.equal(existsSync(ledgerOf(home, ARBITRUM)), false, 'no empty ledger was made in its place');

  // Cut short.
  writeFileSync(ledgerOf(home, ARBITRUM), whole.subarray(0, whole.length - 250));
  const cut = await startServer(home, ARBITRUM);
  assert.equal(await cut.end(), 1, cut.log());
  assert.match(cut.log(), /not started: the ledger .*arbitrum-one\.ledger\.jsonl is \d+ bytes long and was \d+/);
  assert.equal(statSync(ledgerOf(home, ARBITRUM)).size, whole.length - 250, 'the server did not touch it');

  // Another network's ledger is deleted: this server does not start either, since its total would be short.
  writeFileSync(ledgerOf(home, ARBITRUM), whole);
  rmSync(ledgerOf(home, BASE));
  const other = await startServer(home, ARBITRUM);
  assert.equal(await other.end(), 1, other.log());
  assert.match(other.log(), /not started: the ledger .*base-mainnet\.ledger\.jsonl is not there, and it was/);
  assert.equal(existsSync(ledgerOf(home, BASE)), false);
});
