/**
 * `withanchor send` on a network where funds are real: the same guards the
 * payment server has there.
 *
 * Nothing here is real. The wallet is made up for the test, in a keystore
 * made as the guide makes one; the chain and the facilitator are fakes on
 * this machine; and the folder the ledgers are kept in is a temporary one
 * the test names. A request to any other address fails the test, and the
 * last test checks that the ledgers of this copy of the repository were not
 * touched.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { hardCapFor, Ledger, type Payment } from '@withanchor/core';
import { HOME, LEDGER_REGISTRY, ledgerNameFor, TOTAL_LOCK } from '@withanchor/mcp';
import { runSigner } from '@withanchor/signer';
import { BlockNotReadable, fetchOnNewConnection, networkNamed, WrongChain } from '@withanchor/x402';
import { FakeChain, FakeFacilitator, startFacilitator, type FacilitatorServer } from '@withanchor/x402/testing';
import { runCli, type CliIo } from '../src/index.ts';

const RULE_PASSPHRASE = 'made up for the rule key in this test';
const WALLET_PASSPHRASE = 'made up for the wallet in this test';

const MAINNET = networkNamed('base-mainnet');
const POLYGON = networkNamed('polygon');
const CAP = hardCapFor(MAINNET, 'USDC')!;

const friend = privateKeyToAccount(generatePrivateKey()).address;

const project = mkdtempSync(join(tmpdir(), 'send-real-project-'));
/** Where the keystore for real funds is made, as the guide's `--dir`. */
const funds = mkdtempSync(join(tmpdir(), 'send-real-keystore-'));
/** Where the ledgers of the networks with real funds are kept, for these tests. Never this repository's. */
const ledgers = mkdtempSync(join(tmpdir(), 'send-real-ledgers-'));
const own = mkdtempSync(join(tmpdir(), 'send-real-own-'));
const ledgerPath = join(ledgers, ledgerNameFor(MAINNET));
const recordPath = join(ledgers, LEDGER_REGISTRY, `${MAINNET.name}.json`);
const SETTINGS = '.env.base-mainnet';

/** What this copy of the repository keeps where its own real-funds ledgers are, before any test ran: name, size and time. */
const kept = (): string[] =>
  existsSync(HOME)
    ? readdirSync(HOME)
        .filter((name) => name.endsWith('.ledger.jsonl') || name === TOTAL_LOCK || name === LEDGER_REGISTRY)
        .flatMap((name) => {
          const path = join(HOME, name);
          const entries = statSync(path).isDirectory() ? readdirSync(path).map((inner) => join(path, inner)) : [path];
          return entries.map((entry) => `${entry} ${statSync(entry).size} ${statSync(entry).mtimeMs}`);
        })
        .sort()
    : [];
const KEPT_BEFORE = kept();

/** The fake chain, with the check a reader of a real network has, and a way to hold back what is not final yet. */
class Chain extends FakeChain {
  checks = 0;
  /** What the check throws, when a test wants the endpoint to be wrong. */
  wrong?: Error;
  /** While true, nothing that has settled is shown: it is not in a finalised block yet. */
  notFinalYet = false;
  async check(): Promise<void> {
    this.checks += 1;
    if (this.wrong) throw this.wrong;
  }
  override async authorizationUsed(token: `0x${string}`, authorizer: `0x${string}`, nonce: `0x${string}`): Promise<boolean> {
    return this.notFinalYet ? false : super.authorizationUsed(token, authorizer, nonce);
  }
  override async findAuthorizationUse(token: string, authorizer: string, nonce: string, fromTime: number, toTime: number) {
    return this.notFinalYet ? undefined : super.findAuthorizationUse(token, authorizer, nonce, fromTime, toTime);
  }
  override async authorizationUseIn(token: string, authorizer: string, nonce: string, transaction: string) {
    return this.notFinalYet ? false : super.authorizationUseIn(token, authorizer, nonce, transaction);
  }
}

const chain = new Chain();
const facilitator = new FakeFacilitator(chain);
let relay: FacilitatorServer;
const elsewhere: string[] = [];
const said: string[] = [];
const out: string[] = [];
const err: string[] = [];
const stops: Array<() => void> = [];
const stopped: Promise<number>[] = [];
let io: CliIo;
/** PayAI's address, and how often a request was sent there. */
const PAYAI = 'https://facilitator.payai.network';
let payaiAsked = 0;

const payments = (): Payment[] => (existsSync(ledgerPath) ? Ledger.read(ledgerPath, MAINNET) : []);
const named = (intent: string) => payments().filter((payment) => payment.request.intentId === intent);
const settles = () => relay.requests.length;
const slash = (path: string) => path.replaceAll('\\', '/');

async function anchor(...args: string[]) {
  out.length = 0;
  err.length = 0;
  const code = await runCli(args, io);
  return { code, out: out.join('\n'), err: err.join('\n'), all: [...out, ...err].join('\n') };
}
const send = (amount: string, intent: string, ...more: string[]) => anchor('send', friend, amount, '--intent', intent, '--env', SETTINGS, ...more);

before(async () => {
  // A facilitator for Base: it takes a transfer for that network and for no other.
  relay = await startFacilitator(facilitator, MAINNET.id);

  // Until a signer is listening, the settings name a port with nothing behind it: never the default one.
  const closed = createServer().listen(0);
  await new Promise((resolve) => closed.once('listening', resolve));
  const nobody = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own, ANCHOR_SIGNER_URL: nobody, ANCHOR_FACILITATOR_URL: relay.url };
  const secret = async (question: string) => (/rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE);
  const signerIo = (serving: (running: { url: string }) => Promise<void>) => ({
    out: (line: string) => void said.push(line),
    secret,
    line: async () => '',
    terminal: true,
    execArgv: ['--disable-sigusr1'],
    env,
    serving,
  });

  io = {
    out: (line) => {
      said.push(line);
      out.push(line);
    },
    err: (line) => {
      said.push(line);
      err.push(line);
    },
    terminal: true,
    secret,
    // The rule below is for real funds, so its total is typed: 3 USDC.
    line: async (question) => (/Type the total, in USDC/.test(question) ? '3' : ''),
    env,
    cwd: project,
    // The signer, in this process, given what the command line would give it. Started, it is left running.
    signer: (args) =>
      args[0] !== 'start'
        ? runSigner(args, signerIo(async () => {}))
        : new Promise<number>((listening) => {
            const run = runSigner([...args, '--port', '0'], signerIo(({ url }) => {
              env.ANCHOR_SIGNER_URL = url;
              listening(0);
              return new Promise<void>((stop) => stops.push(stop));
            }));
            stopped.push(run);
            void run.then((code) => listening(code));
          }),
    reach: {
      chain,
      httpTimeoutMs: 2000,
      submitTimeoutMs: 1500,
      fetch: (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.startsWith(relay.url)) return fetchOnNewConnection(url, init);
        // PayAI, the default where funds are real: reached here as the fake facilitator.
        if (url.startsWith(`${PAYAI}/`)) {
          payaiAsked += 1;
          return fetchOnNewConnection(relay.url + url.slice(PAYAI.length), init);
        }
        elsewhere.push(url);
        return Promise.reject(new Error('a test reached for the network'));
      },
    },
    fundsHome: ledgers,
    sendPollMs: 20,
  };

  // As the guide for real funds has it: a keystore of its own, the signer started with it, and a rule signed with its rule key.
  assert.equal(await runCli(['signer', 'init', '--real-funds', '--dir', funds], io), 0, said.join('\n'));
  assert.equal(await runCli(['signer', 'start', '--dir', funds], io), 0, said.join('\n'));
  mkdirSync(join(project, '.anchor'));
  const policyFile = join(project, '.anchor', 'policy.json');
  const publicKeyFile = join(project, '.anchor', 'public-key.pem');
  // The rule allows more a payment than the hard cap does, so that the cap is what refuses.
  const rule = await anchor(
    'policy', 'create', '--asset', 'USDC', '--max-per-payment', '200000', '--max-total', '3000000', '--destination', friend, '--expires-in', '1h',
    '--signing-key', join(funds, 'rule-key.sealed.json'), '--public-key', publicKeyFile, '--out', policyFile,
  );
  assert.equal(rule.code, 0, said.join('\n'));
  // The settings the guide gives: the network, two paths, and no ledger and no key.
  writeFileSync(join(project, SETTINGS), `ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=${slash(policyFile)}\nPOLICY_PUBLIC_KEY_FILE=${slash(publicKeyFile)}\n`);
});

after(async () => {
  for (const stop of stops) stop();
  await Promise.all(stopped);
  relay.close();
});

beforeEach(() => {
  facilitator.mode = 'ok';
  chain.notFinalYet = false;
  delete chain.wrong;
  delete relay.answer;
});

test('where funds are real a transfer must have a name: with no --intent nothing is sent and nothing is opened', async () => {
  const ran = await anchor('send', friend, '0.01', '--env', SETTINGS);
  assert.equal(ran.code, 2, ran.all);
  assert.match(ran.err, /^send: on base-mainnet funds are real, and a transfer there must have a name: give it one with --intent/);
  assert.match(ran.err, /Nothing was sent/);
  assert.equal(ran.out, '');
  assert.equal(settles(), 0);
  assert.equal(existsSync(ledgerPath), false, 'no ledger was made');
  assert.equal(existsSync(join(ledgers, LEDGER_REGISTRY)), false, 'and nothing was registered');
});

test('an endpoint that is another chain, or cannot be read at the finalised block, stops the transfer before anything is signed', async () => {
  for (const [wrong, pattern] of [
    [new WrongChain('the RPC endpoint is for chain 84532, not base-mainnet (8453)'), /the RPC endpoint is for chain 84532/],
    [new BlockNotReadable('the RPC endpoint for base-mainnet could not be read at the finalized block'), /could not be read at the finalized block/],
  ] as const) {
    chain.wrong = wrong;
    const checks = chain.checks;
    const ran = await send('0.01', 'refund-checked');
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err, pattern);
    assert.match(ran.err, /Nothing was sent/);
    assert.equal(chain.checks, checks + 1, 'the endpoint was asked');
    assert.equal(settles(), 0);
    assert.equal(named('refund-checked').length, 0, 'and nothing was recorded');
  }
});

test('a transfer where funds are real: the endpoint is checked, it is sent once, and it is in the ledger of its network and on the record', async () => {
  const checks = chain.checks;
  const ran = await send('0.01', 'refund-1', '--label', 'refund-1');
  assert.equal(ran.code, 0, ran.all);
  assert.match(ran.out, new RegExp(`^send: sent 0\\.01 USDC to ${friend} on base-mainnet \\(REAL FUNDS\\) for refund-1$`, 'm'));
  assert.match(ran.out, /Confirmed on the chain/);
  assert.ok(chain.checks > checks, 'the endpoint was checked before the transfer');
  assert.equal(settles(), 1);
  assert.equal(chain.transfers, 1);

  // What the facilitator was handed is for Base and its USDC, and for nobody but the recipient.
  const { paymentRequirements } = relay.requests[0]!.body;
  assert.equal(paymentRequirements.network, MAINNET.id);
  assert.equal(paymentRequirements.asset, MAINNET.token.address);
  assert.equal(paymentRequirements.payTo, friend);
  assert.equal(paymentRequirements.amount, '10000');

  // The ledger is the network's own, in the folder for real funds: not a setting, and not in the project.
  const [payment] = named('refund-1');
  assert.equal(payment!.state, 'completed');
  assert.equal(payment!.provider, 'x402-transfer');
  assert.equal(payment!.request.resource, 'transfer:refund-1');
  assert.deepEqual(readdirSync(project).filter((name) => name.endsWith('.jsonl')), []);
  // And the registry holds it at its whole length: if it goes missing or gets shorter, nothing is paid.
  const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { ledger: string; network: string; bytes: number };
  assert.equal(record.ledger, ledgerNameFor(MAINNET));
  assert.equal(record.network, MAINNET.id);
  assert.equal(record.bytes, statSync(ledgerPath).size, 'what this run wrote is on record before the command ends');

  // Asked again by its name: nothing is sent.
  const again = await send('0.01', 'refund-1', '--label', 'refund-1');
  assert.equal(again.code, 0, again.all);
  assert.match(again.out, /already sent: 0\.01 USDC .* on base-mainnet \(REAL FUNDS\).*Nothing was sent now/);
  assert.equal(settles(), 1);
  assert.equal(chain.transfers, 1);
});

test('with no facilitator set, a transfer where funds are real goes to PayAI, as before: the network decides the default', async () => {
  const set = io.env.ANCHOR_FACILITATOR_URL;
  delete io.env.ANCHOR_FACILITATOR_URL;
  try {
    const before = settles();
    const ran = await send('0.01', 'default-facilitator-on-base');
    assert.equal(ran.code, 0, ran.all);
    assert.equal(payaiAsked, 1, 'the one request went to PayAI');
    assert.equal(settles(), before + 1);
  } finally {
    io.env.ANCHOR_FACILITATOR_URL = set;
  }
});

test('a transfer the chain has not finalised yet is exit 3 and says to ask again by its name; asked again later, nothing is sent', async () => {
  chain.notFinalYet = true;
  const before = settles();
  const ran = await send('0.01', 'refund-2', '--wait', '0');
  assert.equal(ran.code, 3, ran.all);
  assert.equal(ran.out, '');
  assert.match(ran.err, /the facilitator reported the transfer, and the chain does not show it yet/);
  assert.match(ran.err, /On base-mainnet the chain is read at the finalized block, which trails the newest by minutes/);
  assert.match(ran.err, /Do not send this again any other way/);
  assert.equal(named('refund-2')[0]!.state, 'submitted');
  assert.equal(settles(), before + 1);

  // Still not final: asked again, it stays open and nothing is sent.
  const still = await send('0.01', 'refund-2', '--wait', '0');
  assert.equal(still.code, 3, still.all);
  assert.match(still.err, /Nothing was sent now/);
  assert.equal(settles(), before + 1);

  chain.notFinalYet = false;
  const later = await send('0.01', 'refund-2');
  assert.equal(later.code, 0, later.all);
  assert.match(later.out, /already sent: .*Nothing was sent now/);
  assert.match(later.out, /Confirmed on the chain/);
  assert.equal(settles(), before + 1, 'one request to the facilitator in all three runs');
  assert.equal(named('refund-2').length, 1);
});

test('the hard cap refuses an amount the rule would allow', async () => {
  const before = settles();
  const ran = await send('0.15', 'too-much');
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /nothing was sent: the rule refused it: .*hard cap/);
  assert.match(ran.err, /0\.1 USDC/);
  assert.equal(named('too-much')[0]!.state, 'rejected');
  assert.equal(settles(), before);
  assert.equal(CAP.maxPerPayment, '100000');
});

test('a signer from before 0.2.0 refuses by its own limits: send says that it is an old one, and what a person does', async () => {
  // Stands between: it answers as the signer does, and refuses to sign in the words the published versions have.
  const there = io.env.ANCHOR_SIGNER_URL!;
  const old = createServer((req, res) => {
    if (req.url === '/v1/info') return void fetch(`${there}/v1/info`).then(async (info) => res.setHeader('content-type', 'application/json').end(await info.text()));
    res.statusCode = 403;
    res.setHeader('content-type', 'application/json').end(JSON.stringify({ refused: 'amount would pass the hard cap of 2 USDC in total on eip155:8453 (1.995 USDC already counted)' }));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => old.once('listening', resolve));
  io.env.ANCHOR_SIGNER_URL = `http://127.0.0.1:${(old.address() as AddressInfo).port}`;
  try {
    const before = settles();
    const ran = await send('0.01', 'old-signer');
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /^send: nothing was sent: could not sign the authorisation: signer refused: amount would pass the hard cap of 2 USDC in total/);
    assert.match(
      ran.err,
      /^ *The signer that is running is from an earlier version of Anchor and holds to that version's own limits, 0\.10 USDC a payment and 2\.00 USDC in all, so a person has to stop it with Ctrl\+C in the terminal it runs in, and start it again there: npx @withanchor\/cli signer$/m,
    );
    assert.equal(named('old-signer')[0]!.state, 'failed');
    assert.equal(settles(), before);
  } finally {
    io.env.ANCHOR_SIGNER_URL = there;
    old.closeAllConnections();
    await new Promise((resolve) => old.close(resolve));
  }
});

test('with no signer for real funds answering, nothing is sent or recorded', async () => {
  const there = io.env.ANCHOR_SIGNER_URL;
  const closed = createServer().listen(0);
  await new Promise((resolve) => closed.once('listening', resolve));
  io.env.ANCHOR_SIGNER_URL = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
  await new Promise((resolve) => closed.close(resolve));
  try {
    const before = settles();
    const ran = await send('0.01', 'no-signer');
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /^send: nothing was sent: /);
    assert.equal(named('no-signer').length, 0);
    assert.equal(settles(), before);
  } finally {
    io.env.ANCHOR_SIGNER_URL = there;
  }
});

test('while a payment server holds the ledger, nothing is sent', async () => {
  const held = new Ledger(ledgerPath, MAINNET);
  try {
    const before = settles();
    const ran = await send('0.01', 'held');
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err, /Nothing was sent/);
    assert.equal(settles(), before);
  } finally {
    held.close();
  }
  assert.equal(named('held').length, 0);
});

test('a lock left behind by a server that was counting the total refuses the transfer, and nothing removes it', async () => {
  const lock = join(ledgers, TOTAL_LOCK);
  writeFileSync(lock, `${JSON.stringify({ pid: 2 ** 30, started: '2026-01-01T00:00:00.000Z', taken: '2026-01-01T00:00:01.000Z' })}\n`);
  try {
    const before = settles();
    const ran = await send('0.01', 'locked');
    assert.equal(ran.code, 1, ran.all);
    assert.match(ran.err, /nothing was sent: .*the lock file .* is there/);
    assert.equal(named('locked')[0]!.state, 'rejected');
    assert.equal(settles(), before);
    assert.ok(existsSync(lock), 'the lock is still there: removing it is a person\'s to do');
  } finally {
    unlinkSync(lock);
  }
});

test('the total is one total across the networks with real funds: what another network has counted leaves no room here', async () => {
  // Another network's ledger, with nearly the whole total spent in it.
  const other = new Ledger(join(ledgers, ledgerNameFor(POLYGON)), POLYGON);
  const spent = (BigInt(CAP.maxTotal) - 25_000n).toString();
  for (let left = BigInt(spent); left > 0n; left -= BigInt(CAP.maxPerPayment)) {
    const id = randomUUID();
    const amount = left < BigInt(CAP.maxPerPayment) ? left.toString() : CAP.maxPerPayment;
    other.create(id, { idempotencyKey: randomUUID(), agentId: 'agent', destination: friend, amount, asset: 'USDC' });
    other.transition(id, 'authorized', 'reported', { policyId: 'pol_other', policyVersion: 1 });
    other.transition(id, 'submitting', 'reported', { provider: 'x402' });
    other.transition(id, 'completed', 'verified', { providerRef: `0x${'ab'.repeat(32)}` });
  }
  other.close();

  const before = settles();
  // What this network has counted so far, and 0.01 more, would pass the total.
  const ran = await send('0.01', 'no-room');
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /nothing was sent: the rule refused it: .*hard cap/);
  assert.match(ran.err, /2 USDC/);
  assert.equal(named('no-room')[0]!.state, 'rejected');
  assert.equal(settles(), before);
});

test('a registered ledger that has gone missing stops every transfer, before anything is opened or sent', async () => {
  // The other network's ledger was registered by the run above. Now it is gone.
  const otherPath = join(ledgers, ledgerNameFor(POLYGON));
  assert.ok(existsSync(join(ledgers, LEDGER_REGISTRY, `${POLYGON.name}.json`)), 'the earlier run registered it');
  const aside = `${otherPath}.aside`;
  renameSync(otherPath, aside);
  try {
    const before = settles();
    const length = statSync(ledgerPath).size;
    const ran = await send('0.01', 'missing');
    assert.equal(ran.code, 2, ran.all);
    assert.match(ran.err, /^send: .*polygon\.ledger\.jsonl/);
    assert.match(ran.err, /Nothing was sent/);
    assert.equal(settles(), before);
    assert.equal(statSync(ledgerPath).size, length, 'this network\'s ledger was not written');
    assert.equal(existsSync(otherPath), false, 'and no empty ledger was made in place of the missing one');
  } finally {
    renameSync(aside, otherPath);
  }
});

test('nothing printed is a passphrase, nothing reached for the network, and the ledgers of this copy of the repository are as they were', () => {
  const everything = said.join('\n');
  assert.ok(!everything.includes(RULE_PASSPHRASE) && !everything.includes(WALLET_PASSPHRASE));
  assert.deepEqual(elsewhere, []);
  assert.deepEqual(kept(), KEPT_BEFORE);
});
