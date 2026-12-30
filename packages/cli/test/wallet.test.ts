/**
 * `withanchor wallet`: does the wallet need a refill, yes or no, and where
 * one is sent.
 *
 * The first part runs on a project made by `withanchor init`, as `status`
 * is tested: the person is stood in for with made-up passphrases, the signer
 * is the real one on a port of its own, and the chain is a fake whose one
 * balance a test sets. The second part is a wallet where funds are real,
 * and the third a wallet on Tempo's test network; their signers hold keys
 * made here, and their rules are signed in code.
 *
 * Nothing here touches a network, a faucet, the default signer port or the
 * state folder of whoever runs the tests. Tempo's faucet is a stand-in.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signPolicy, type Policy } from '@withanchor/core';
import { FakeTempo, MODERATO } from '@withanchor/mpp/testing';
import { createKeystore, Journal, KEYSTORE_FILE, listen, Signer, stateDir, writeSealed, type Listening } from '@withanchor/signer';
import { NETWORKS } from '@withanchor/x402';
import { FakeChain } from '@withanchor/x402/testing';
import { CLI_USAGE, FAUCET_URL, INIT_LEDGER, runCli, TEMPO_FAUCET_PAGE, type WalletIo } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const seller = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();

let w: World;
/** The wallet the test signer signs as, once it is running. */
let wallet: string;

async function anchor(...args: string[]) {
  return anchorWith({}, ...args);
}

/** Run a command with something changed in what it is given. */
async function anchorWith(over: Partial<WalletIo>, ...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, { ...w.io, ...over });
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}

/** The lines of the answer that begin with this word. */
const lines = (out: string, word: string): string[] => out.split('\n').filter((text) => text.startsWith(`${word} `));
const line = (out: string, word: string): string => lines(out, word)[0] ?? assert.fail(`no "${word}" line in:\n${out}`);

/** USDC, as the fake chain holds it: 6 decimal places. */
const usdc = (amount: number) => BigInt(Math.round(amount * 1_000_000));

before(async () => {
  w = await makeWorld([{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  w.chain.balance = usdc(5);
  process.chdir(w.project);
});

after(async () => {
  process.chdir(home);
  await w.close();
});

// ---- A wallet on a test network.

test('wallet is in the usage; with no settings it says to run init, and it takes no stray argument', async () => {
  assert.match(CLI_USAGE, /^ {2}wallet /m);
  const nowhere = await anchorWith({ cwd: mkdtempSync(join(tmpdir(), 'cli-empty-')) }, 'wallet');
  assert.equal(nowhere.code, 2);
  assert.match(nowhere.err, /wallet: no settings were found: .*Run "npx @withanchor\/cli setup" first/);
  assert.equal(nowhere.out, '');
  for (const wrong of [['extra'], ['--no-such-option'], ['--wait', '0'], ['--wait', '100000'], ['--env']]) {
    const said = await anchor('wallet', ...wrong);
    assert.equal(said.code, 2, wrong.join(' '));
    assert.match(said.err, /^wallet: /, wrong.join(' '));
    assert.doesNotMatch(said.err, /\n\s+at /, 'a stack trace');
  }
});

test('with no signer it does not guess: one sentence says to start it, and no balance is shown', async () => {
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  const rule = await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '500000', '--destination', seller, '--expires-in', '2h');
  assert.equal(rule.code, 0, w.said.join('\n'));

  const { code, out, err } = await anchor('wallet');
  assert.equal(code, 1);
  assert.equal(err, '');
  assert.match(
    out.split('\n')[0]!,
    /^refill {5}NOT KNOWN on base-sepolia: no signer answers at http:\/\/127\.0\.0\.1:\d+, so the wallet is not known\. A person starts it at a terminal: npx @withanchor\/cli signer$/,
  );
  assert.doesNotMatch(out, /holds/);
  assert.doesNotMatch(out, /\n\s+at /, 'a stack trace');
});

test('no: a wallet that holds more than the level, with the address in full, the network, the token and its contract', async () => {
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  wallet = /signs as (0x[0-9a-fA-F]{40})/.exec((await anchor('status')).out)![1]!;

  const { code, out, err } = await anchor('wallet');
  assert.equal(code, 0, err);
  // The first line is the answer. The level is five payments at the rule's most for one: 5 x 0.01.
  assert.equal(out.split('\n')[0], 'refill     NO on base-sepolia: the wallet holds 5 USDC, and a refill is due below 0.05 USDC');
  assert.equal(line(out, 'address'), `address    ${wallet}  (a test wallet)`);
  assert.match(out, /It is the same address on Base and on Tempo\. The money is not: what is sent on one network is held on that network, and cannot pay a seller on another\./);
  assert.match(out, /^base-sepolia, a test network: nothing held here is real money$/m);
  assert.match(out, new RegExp(`^ +token +USDC, the contract ${NETWORKS['base-sepolia']!.token.address}$`, 'm'));
  assert.match(out, /^ +holds +5 USDC$/m);
  assert.match(out, /^ +refill +below 0\.05 USDC: five payments at the most this rule allows for one, 0\.01 USDC$/m);
  // On a test network it names the faucet.
  assert.match(out, new RegExp(`^ +top up +test USDC is handed out free at ${FAUCET_URL.replaceAll('.', '\\.')}: choose Base Sepolia, choose USDC, and paste the address above\\. No ETH is needed$`, 'm'));
  assert.match(out, /Only read: nothing was sent, signed or changed\. Anchor puts no money into a wallet: you send it\./);
  // Never shortened, and nothing about a cap.
  assert.doesNotMatch(out, /0x[0-9a-fA-F]{2,8}(\.\.\.|\u2026)/);
  assert.doesNotMatch(out, /cap/i);
});

test('yes: a wallet that holds less than the level; holding exactly the level is a no', async () => {
  w.chain.balance = usdc(0.04);
  const low = await anchor('wallet');
  assert.equal(low.code, 0, low.err);
  assert.equal(low.out.split('\n')[0], 'refill     YES on base-sepolia: the wallet holds 0.04 USDC, less than the 0.05 USDC it is to be refilled at');

  w.chain.balance = usdc(0.05);
  assert.match((await anchor('wallet')).out, /^refill {5}NO on base-sepolia: the wallet holds 0\.05 USDC, and a refill is due below 0\.05 USDC$/m);

  w.chain.balance = 0n;
  assert.match((await anchor('wallet')).out, /^refill {5}YES on base-sepolia: the wallet holds 0 USDC, less than the 0\.05 USDC it is to be refilled at$/m);
  w.chain.balance = usdc(5);
});

test('a level set in the settings is used in place of the rule\'s; one that is not an amount is refused', async () => {
  const set = await anchorWith({ env: { ...w.io.env, ANCHOR_REFILL_BELOW: '7.5' } }, 'wallet');
  assert.equal(set.code, 0, set.err);
  assert.equal(set.out.split('\n')[0], 'refill     YES on base-sepolia: the wallet holds 5 USDC, less than the 7.5 USDC it is to be refilled at');
  assert.match(set.out, /^ +refill +below 7\.5 USDC: the level your settings set \(ANCHOR_REFILL_BELOW\)$/m);

  const never = await anchorWith({ env: { ...w.io.env, ANCHOR_REFILL_BELOW: '0' } }, 'wallet');
  assert.match(never.out, /^refill {5}NO on base-sepolia: the wallet holds 5 USDC, and your settings ask for no refill \(ANCHOR_REFILL_BELOW is 0\)$/m);

  const wrong = await anchorWith({ env: { ...w.io.env, ANCHOR_REFILL_BELOW: 'plenty' } }, 'wallet');
  assert.equal(wrong.code, 2);
  assert.match(wrong.err, /^wallet: ANCHOR_REFILL_BELOW must be an amount in whole USDC, such as 0\.05/);
});

test('with no rule to work a level out from, it says what the wallet holds and that it cannot say yes or no', async () => {
  const none = await anchorWith({ env: { ...w.io.env, POLICY_FILE: join(w.project, 'no-such-rule.json') } }, 'wallet');
  assert.equal(none.code, 1);
  assert.match(
    none.out.split('\n')[0]!,
    /^refill {5}NOT KNOWN on base-sepolia: the wallet holds 5 USDC, and there is no level to hold that against: no signed rule could be read, and your settings set none\. Sign a rule: npx @withanchor\/cli policy create$/,
  );
  // A set level needs no rule.
  const set = await anchorWith({ env: { ...w.io.env, POLICY_FILE: join(w.project, 'no-such-rule.json'), ANCHOR_REFILL_BELOW: '1' } }, 'wallet');
  assert.equal(set.code, 0);
  assert.match(set.out, /^refill {5}NO on base-sepolia: the wallet holds 5 USDC, and a refill is due below 1 USDC$/m);
});

test('a balance that cannot be read is said as not read, never as nothing', async () => {
  for (const how of ['fails', 'hangs'] as const) {
    w.chain.balanceRead = how;
    const { code, out, err } = await anchorWith({ reach: { ...w.io.reach, readTimeoutMs: 80 } }, 'wallet');
    w.chain.balanceRead = 'ok';
    assert.equal(code, 1, how);
    assert.equal(err, '');
    assert.equal(
      out.split('\n')[0],
      'refill     NOT KNOWN on base-sepolia: what the wallet holds could not be read from the chain just now. It was not read as empty. Run this again in a moment',
      how,
    );
    assert.match(out, /^ +holds +not read$/m, how);
    assert.doesNotMatch(out, /holds 0 |YES|NO on/, how);
    // The address is still the signer's, and still shown.
    assert.equal(line(out, 'address'), `address    ${wallet}  (a test wallet)`);
    assert.doesNotMatch(out, /\n\s+at /, 'a stack trace');
  }
});

test('--json is one line for a program, with the same answer', async () => {
  w.chain.balance = usdc(0.04);
  const { code, out, err } = await anchor('wallet', '--json');
  w.chain.balance = usdc(5);
  assert.equal(code, 0, err);
  assert.equal(out.split('\n').length, 1);
  const said = JSON.parse(out) as { wallets: Record<string, unknown>[] };
  assert.equal(said.wallets.length, 1);
  const { settings, ...rest } = said.wallets[0]!;
  assert.equal(settings, join(w.project, '.env'));
  assert.deepEqual(rest, {
    network: 'base-sepolia',
    network_id: 'eip155:84532',
    real_funds: false,
    asset: 'USDC',
    token: NETWORKS['base-sepolia']!.token.address,
    address: wallet,
    holds: '0.04',
    holds_units: '40000',
    refill_below: '0.05',
    refill_below_units: '50000',
    refill_level_from: 'rule',
    needs_refill: true,
    faucet: FAUCET_URL,
  });

  // What is not known is null and says why. Never a zero.
  w.chain.balanceRead = 'fails';
  const unread = await anchor('wallet', '--json');
  w.chain.balanceRead = 'ok';
  assert.equal(unread.code, 1);
  const [one] = (JSON.parse(unread.out) as { wallets: Record<string, unknown>[] }).wallets;
  assert.equal(one!.needs_refill, null);
  assert.equal(one!.holds, undefined);
  assert.equal(one!.holds_units, undefined);
  assert.match(String(one!.problem), /could not be read from the chain/);
});

/** A wait that takes no time: each pause moves the clock, and `during` runs with the number of the pause. */
function waiting(during: (pause: number) => void) {
  let clock = Date.parse('2026-12-26T12:00:00Z');
  let pauses = 0;
  return {
    now: () => new Date(clock),
    pause: async (ms: number) => {
      clock += ms;
      during(++pauses);
    },
    pauses: () => pauses,
  };
}

test('--wait stays until money arrives, then says how much and ends', async () => {
  w.chain.balance = usdc(0.04);
  // Nothing for two looks; a look that fails; then a payment goes out; then 10 USDC arrive.
  const time = waiting((pause) => {
    w.chain.balanceRead = pause === 3 ? 'fails' : 'ok';
    if (pause === 4) w.chain.balance = usdc(0.03);
    if (pause === 5) w.chain.balance = usdc(10.03);
  });
  const { code, out, err } = await anchorWith(time, 'wallet', '--wait');
  w.chain.balance = usdc(5);
  assert.equal(code, 0, err);
  assert.equal(time.pauses(), 5, 'a look that failed, and a balance that went down, did not end the wait');
  assert.equal(line(out, 'waiting'), 'waiting    for money to arrive, for up to 15 minutes. Ctrl-C stops the wait and changes nothing');
  assert.equal(line(out, 'arrived'), 'arrived    10 USDC on base-sepolia: the wallet now holds 10.03 USDC');
  // The answer before, and the answer now.
  assert.deepEqual(lines(out, 'refill'), [
    'refill     YES on base-sepolia: the wallet holds 0.04 USDC, less than the 0.05 USDC it is to be refilled at',
    'refill     NO on base-sepolia: the wallet holds 10.03 USDC, and a refill is due below 0.05 USDC',
  ]);
});

test('--wait gives up after the time it states, with one plain sentence', async () => {
  const time = waiting(() => {});
  const { code, out, err } = await anchorWith(time, 'wallet', '--wait', '2');
  assert.equal(code, 1);
  assert.equal(err, '');
  assert.equal(line(out, 'waiting'), 'waiting    for money to arrive, for up to 2 minutes. Ctrl-C stops the wait and changes nothing');
  assert.equal(line(out, 'gave up'), 'gave up    after 2 minutes: nothing arrived. Nothing was changed. Money that comes later is not lost: run this again to see it');
  assert.equal(time.pauses(), 24, 'a look every 5 seconds for 2 minutes');
  assert.deepEqual(lines(out, 'arrived'), []);

  // For a program: the same, in the one line.
  const json = await anchorWith(waiting(() => {}), 'wallet', '--wait=1', '--json');
  assert.equal(json.code, 1);
  assert.deepEqual((JSON.parse(json.out) as { waited: unknown }).waited, { outcome: 'gave_up', minutes: 1 });
  const arriving = await anchorWith(waiting((pause) => void (pause === 2 && (w.chain.balance = usdc(6)))), 'wallet', '--wait', '--json');
  w.chain.balance = usdc(5);
  assert.equal(arriving.code, 0);
  assert.deepEqual((JSON.parse(arriving.out) as { waited: unknown }).waited, { outcome: 'arrived', minutes: 15, network: 'base-sepolia', arrived: '1', arrived_units: '1000000', holds: '6', holds_units: '6000000' });
});

test('--wait with no signer does not wait: there is no wallet to watch', async () => {
  const time = waiting(() => {});
  const { code, out } = await anchorWith({ ...time, env: { ...w.io.env, ANCHOR_SIGNER_URL: 'http://127.0.0.1:9' } }, 'wallet', '--wait');
  assert.equal(code, 1);
  assert.equal(time.pauses(), 0);
  assert.match(out, /^refill {5}NOT KNOWN on base-sepolia: no signer answers at http:\/\/127\.0\.0\.1:9,/);
  assert.doesNotMatch(out, /waiting/);
});

test('the address is the signer\'s and never the ledger\'s; the command only reads', async () => {
  // A payment, so that the ledger names a wallet that paid.
  assert.equal((await anchor('fetch', `${w.shop.origin}/report`, '--max', '0.01')).code, 0, w.said.join('\n'));
  const ledger = join(w.project, INIT_LEDGER);
  assert.ok(readFileSync(ledger, 'utf8').toLowerCase().includes(wallet.toLowerCase()));
  const before = { bytes: readFileSync(ledger), changed: statSync(ledger).mtimeMs };
  const transfers = w.chain.transfers;

  assert.equal((await anchor('wallet')).code, 0);
  // With no signer to say whose wallet it is, a file that anything on this machine can write is not believed.
  const gone = await anchorWith({ env: { ...w.io.env, ANCHOR_SIGNER_URL: 'http://127.0.0.1:9' } }, 'wallet');
  assert.equal(gone.code, 1);
  assert.ok(!gone.out.toLowerCase().includes(wallet.toLowerCase()), 'an address was taken from the ledger');

  assert.deepEqual(readFileSync(ledger), before.bytes);
  assert.equal(statSync(ledger).mtimeMs, before.changed);
  assert.equal(w.chain.transfers, transfers);
});

test('a payment that takes the wallet below the level sends one alert to the webhook, and wallet then says yes', async () => {
  const got: { event: string; text: string; wallet?: Record<string, unknown> }[] = [];
  const hook = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      got.push(JSON.parse(text));
      res.writeHead(200).end();
    });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => hook.once('listening', resolve));
  const env = { ...w.io.env, ANCHOR_ALERT_WEBHOOK: `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hooks/made-up-token-for-this-test` };
  const low = () => got.filter((alert) => alert.event === 'wallet.low');
  try {
    // 0.055 before, about 0.045 after a payment of 0.01: the level, 0.05, is crossed. Each `fetch` is a program of its own.
    w.chain.balance = usdc(0.055);
    assert.equal((await anchorWith({ env }, 'fetch', `${w.shop.origin}/report`, '--max', '0.01')).code, 0, w.said.join('\n'));
    assert.equal(low().length, 1, JSON.stringify(got));
    assert.match(low()[0]!.text, new RegExp(`the wallet ${wallet} holds about 0\\.045 USDC after a payment of 0\\.01 USDC, less than the 0\\.05 USDC it is to be refilled at\\..* npx @withanchor/cli wallet$`));
    assert.deepEqual(low()[0]!.wallet, { address: wallet, holds: '0.045', holds_units: '45000', estimated: true, refill_below: '0.05', refill_below_units: '50000', asset: 'USDC' });

    // The next payment finds it below the level already, and tells nobody again.
    w.chain.balance = usdc(0.045);
    assert.equal((await anchorWith({ env }, 'fetch', `${w.shop.origin}/report`, '--max', '0.01')).code, 0, w.said.join('\n'));
    assert.equal(low().length, 1);

    // What the alert points at.
    w.chain.balance = usdc(0.035);
    assert.equal((await anchor('wallet')).out.split('\n')[0], 'refill     YES on base-sepolia: the wallet holds 0.035 USDC, less than the 0.05 USDC it is to be refilled at');
  } finally {
    w.chain.balance = usdc(5);
    hook.closeAllConnections();
    hook.close();
  }
  assert.ok(!w.said.some((said) => said.includes('made-up-token')), 'the webhook URL was printed');
});

test('on a test network that has no faucet a command can ask, --faucet says where a person gets test money', async () => {
  let asked = 0;
  const { code, out } = await anchorWith({ ...waiting(() => {}), reach: { ...w.io.reach, fetch: async () => assert.fail(`a request was made (${++asked})`) } }, 'wallet', '--faucet');
  assert.equal(code, 1);
  assert.equal(line(out, 'faucet'), `faucet     base-sepolia has no faucet a command can ask. A person gets test USDC at ${FAUCET_URL}`);
  assert.doesNotMatch(out, /waiting/);
  assert.equal(asked, 0);
});

test('nothing wallet printed is a passphrase', () => {
  for (const said of w.said) assert.ok(!said.includes(RULE_PASSPHRASE) && !said.includes(WALLET_PASSPHRASE));
});

// ---- Where funds are real, and on Tempo's test network. Signers with keys made here, and rules signed in code.

const developer = generateKeyPairSync('ed25519');
const listening: Listening[] = [];
after(() => {
  for (const signer of listening) signer.close();
});

/** A signer that would fail the test if it were asked to sign anything. */
async function signerFor(realFunds: boolean, key = generatePrivateKey()) {
  const account = privateKeyToAccount(key);
  const journal = Journal.create(join(mkdtempSync(join(tmpdir(), 'cli-wallet-signer-')), 'signatures.journal.jsonl'), { key: randomBytes(32), keystoreId: randomUUID() });
  const signer = await listen(
    new Signer({
      address: account.address,
      signTypedData: () => assert.fail('a signature was asked for'),
      signTempoTransfer: () => assert.fail('a signature was asked for'),
      pinned: developer.publicKey,
      realFunds,
      journal,
    }),
    { port: 0 },
  );
  listening.push(signer);
  return { url: signer.url, address: account.address };
}

/** A folder with a settings file for one network, and a rule for its token signed in code. */
function settingsFor(network: string, asset: string, signerUrl: string, more: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-wallet-'));
  mkdirSync(join(dir, '.anchor'));
  const policy: Policy = {
    id: 'pol_wallet',
    version: 1,
    agentId: 'cli',
    asset,
    maxPerPayment: '20000', // 0.02, so the level is 0.1
    maxTotal: '1000000',
    allowedDestinations: [seller],
    notBefore: '2026-01-01T00:00:00Z',
    expiresAt: '2100-01-01T00:00:00Z',
  };
  writeFileSync(join(dir, '.anchor', 'policy.json'), JSON.stringify(signPolicy(policy, developer.privateKey)));
  writeFileSync(join(dir, '.anchor', 'public-key.pem'), developer.publicKey.export({ type: 'spki', format: 'pem' }));
  const file = join(dir, 'settings.env');
  writeFileSync(file, [`ANCHOR_NETWORK=${network}`, `POLICY_FILE=${join(dir, '.anchor', 'policy.json')}`, `POLICY_PUBLIC_KEY_FILE=${join(dir, '.anchor', 'public-key.pem')}`, `ANCHOR_SIGNER_URL=${signerUrl}`, ...more, ''].join('\n'));
  return { dir, file };
}

/** Run `wallet` with nothing of the first part's world in it. */
async function walletWith(over: Partial<WalletIo>, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  // A state folder of its own, and empty: never the one of whoever runs the tests.
  const own = mkdtempSync(join(tmpdir(), 'cli-wallet-own-'));
  const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text), env: { LOCALAPPDATA: own, XDG_STATE_HOME: own }, cwd: mkdtempSync(join(tmpdir(), 'cli-wallet-cwd-')), ...over };
  const code = await runCli(['wallet', ...args], io as never);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('where funds are real: this network only, this token only, no faucet, and nothing is paid', async () => {
  const signer = await signerFor(true);
  const chain = new FakeChain();
  chain.balance = usdc(4.76);
  const base = NETWORKS['base-mainnet']!;
  const { file } = settingsFor('base-mainnet', 'USDC', signer.url);

  const { code, out, err } = await walletWith({ reach: { chain } }, '--env', file);
  assert.equal(code, 0, err);
  assert.equal(out.split('\n')[0], 'refill     NO on base-mainnet: the wallet holds 4.76 USDC, and a refill is due below 0.1 USDC');
  assert.equal(line(out, 'address'), `address    ${signer.address}  (a wallet for REAL FUNDS)`);
  assert.match(out, /^base-mainnet, where FUNDS ARE REAL$/m);
  assert.match(out, new RegExp(`^ +token +USDC, the contract ${base.token.address}$`, 'm'));
  assert.match(
    out,
    /^ +top up +send USDC on base-mainnet only, and this token only: the contract above\. USDC sent on another network, or another token sent here, does not reach this balance\. Send a small amount first and see it arrive$/m,
  );
  assert.match(out, /Only read: nothing was sent, signed or changed\. Anchor puts no money into a wallet: you send it\./);
  assert.doesNotMatch(out, /faucet|test money|cap\b|caps\b/i);
  // It names no place to buy the token.
  assert.doesNotMatch(out, /https?:\/\/(?!127\.0\.0\.1)/);
  assert.equal(chain.transfers, 0);
  assert.equal(chain.balanceReads, 1);

  // There is no faucet where funds are real, and nothing is asked of anybody.
  const faucet = await walletWith({ reach: { chain, fetch: async () => assert.fail('a request was made') } }, '--env', file, '--faucet');
  assert.equal(faucet.code, 1);
  assert.equal(line(faucet.out, 'faucet'), 'faucet     there is no faucet on base-mainnet: funds are real there');

  // A test wallet's signer is not the wallet for a network with real funds: its address is not offered as a place to send money.
  const testSigner = await signerFor(false);
  const mixed = await walletWith({ reach: { chain } }, '--env', settingsFor('base-mainnet', 'USDC', testSigner.url).file);
  assert.equal(mixed.code, 1);
  assert.match(mixed.out.split('\n')[0]!, /^refill {5}NOT KNOWN on base-mainnet: the signer at http:\/\/127\.0\.0\.1:\d+ holds a test wallet, and on base-mainnet funds are real\. It pays nothing here, so its address is not shown as a place to send money$/);
  assert.ok(!mixed.out.includes(testSigner.address));
});

test('where funds are real, a signer that says another wallet than the keystore holds is not believed', async () => {
  // The person's keystore for real funds, where `setup --real-funds` keeps it. Its address is in the clear.
  const own = mkdtempSync(join(tmpdir(), 'cli-wallet-own-'));
  const env = { LOCALAPPDATA: own, XDG_STATE_HOME: own };
  const folder = join(stateDir(env), '..', 'signer-real-funds');
  mkdirSync(folder, { recursive: true });
  const key = generatePrivateKey();
  const made = createKeystore({ walletKey: key, rulePublicKey: developer.publicKey, realFunds: true }, 'made up for this test');
  writeSealed(join(folder, KEYSTORE_FILE), made.sealed);
  const chain = new FakeChain();
  chain.balance = usdc(1);

  // Something else answers at the port the settings name, as a signer for real funds, with a wallet of its own.
  const other = await signerFor(true);
  const fooled = await walletWith({ env, reach: { chain } }, '--env', settingsFor('base-mainnet', 'USDC', other.url).file);
  assert.equal(fooled.code, 1, fooled.out);
  assert.ok(!fooled.out.includes(other.address), `an address that is not the keystore's was shown as the place to send money:\n${fooled.out}`);
  assert.match(fooled.out.split('\n')[0]!, /^refill {5}NOT KNOWN on base-mainnet: the signer at http:\/\/127\.0\.0\.1:\d+ says it holds another wallet than your keystore for real funds/);
  assert.ok(fooled.out.includes(folder), 'the keystore it was checked against is not named');
  assert.equal(chain.balanceReads, 0, 'the balance of a wallet that is not the person\'s was read');
  const json = JSON.parse((await walletWith({ env, reach: { chain } }, '--env', settingsFor('base-mainnet', 'USDC', other.url).file, '--json')).out) as { address?: string | null };
  assert.ok(!JSON.stringify(json).includes(other.address));

  // The keystore's own signer is believed as before.
  const mine = await signerFor(true, key);
  assert.equal(mine.address, made.address);
  const fine = await walletWith({ env, reach: { chain } }, '--env', settingsFor('base-mainnet', 'USDC', mine.url).file);
  assert.equal(fine.code, 0, fine.err);
  assert.equal(line(fine.out, 'address'), `address    ${mine.address}  (a wallet for REAL FUNDS)`);
  assert.doesNotMatch(fine.out, /not checked/);

  // With no keystore to check against (a signer in a folder of its own), the address is shown, and that it was not checked is said.
  const bare = mkdtempSync(join(tmpdir(), 'cli-wallet-own-'));
  const unchecked = await walletWith({ env: { LOCALAPPDATA: bare, XDG_STATE_HOME: bare }, reach: { chain } }, '--env', settingsFor('base-mainnet', 'USDC', mine.url).file);
  assert.equal(unchecked.code, 0, unchecked.err);
  assert.match(unchecked.out, /not checked against a keystore/);

  // A program that reads the answer is told the same as a person: checked, or only what the signer says.
  const asJson = async (own: Record<string, string>) =>
    (JSON.parse((await walletWith({ env: own, reach: { chain } }, '--env', settingsFor('base-mainnet', 'USDC', mine.url).file, '--json')).out) as { networks?: Array<{ address?: string; address_checked?: boolean }> } & { address?: string; address_checked?: boolean });
  const found = (answer: unknown): Array<{ address?: string; address_checked?: boolean }> => {
    const all: Array<{ address?: string; address_checked?: boolean }> = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (typeof value === 'object' && value !== null) {
        if ('address' in value) all.push(value as { address?: string; address_checked?: boolean });
        Object.values(value).forEach(walk);
      }
    };
    walk(answer);
    return all;
  };
  assert.deepEqual(found(await asJson(env)).map((one) => one.address_checked), [true]);
  assert.deepEqual(found(await asJson({ LOCALAPPDATA: bare, XDG_STATE_HOME: bare })).map((one) => one.address_checked), [false]);
});

test('on Tempo: the token is OUSD, the balance is the one on Tempo, and two networks are two answers', async () => {
  const tempo = await new FakeTempo().start();
  try {
    const signer = await signerFor(false);
    tempo.balances.set(signer.address.toLowerCase(), 20_000n); // 0.02 OUSD
    const onTempo = settingsFor('tempo-moderato', 'OUSD', signer.url, [`RPC_URL=${tempo.url}`]);
    // What an x402 network's reader would say. On Tempo it is not what is read.
    const base = new FakeChain();
    base.balance = usdc(3);

    const one = await walletWith({ reach: { chain: base } }, '--env', onTempo.file);
    assert.equal(one.code, 0, one.err);
    assert.equal(one.out.split('\n')[0], 'refill     YES on tempo-moderato: the wallet holds 0.02 OUSD, less than the 0.1 OUSD it is to be refilled at');
    assert.match(one.out, new RegExp(`^ +token +OUSD, the contract ${MODERATO.token.address}$`, 'm'));
    assert.match(one.out, new RegExp(`^ +top up +test OUSD comes from Tempo's faucet \\(${TEMPO_FAUCET_PAGE.replaceAll('.', '\\.')}\\)\\. This command asks it for you when it is run with --faucet$`, 'm'));
    assert.doesNotMatch(one.out, /faucet\.circle\.com|USDC/);

    // Both networks, one signer: two answers first, one address, and each balance under its own network.
    const onBase = settingsFor('base-sepolia', 'USDC', signer.url);
    const both = await walletWith({ reach: { chain: base } }, '--env', onBase.file, '--env', onTempo.file);
    assert.equal(both.code, 0, both.err);
    assert.deepEqual(both.out.split('\n').slice(0, 2), [
      'refill     NO on base-sepolia: the wallet holds 3 USDC, and a refill is due below 0.1 USDC',
      'refill     YES on tempo-moderato: the wallet holds 0.02 OUSD, less than the 0.1 OUSD it is to be refilled at',
    ]);
    assert.deepEqual(lines(both.out, 'address'), [`address    ${signer.address}  (a test wallet)`]);
    assert.ok(both.out.indexOf('base-sepolia, a test network') < both.out.indexOf('3 USDC', both.out.indexOf('base-sepolia, a test network')));
    assert.ok(both.out.indexOf('tempo-moderato, a test network') < both.out.lastIndexOf('0.02 OUSD'));
  } finally {
    tempo.close();
  }
});

test('--faucet on Tempo\'s test network asks Tempo\'s faucet once, for this wallet, then waits for the money', async () => {
  const tempo = await new FakeTempo().start();
  try {
    const signer = await signerFor(false);
    tempo.balances.set(signer.address.toLowerCase(), 0n);
    const { file } = settingsFor('tempo-moderato', 'OUSD', signer.url, [`RPC_URL=${tempo.url}`]);
    const asked: { url: string; body: { method: string; params: unknown[] } }[] = [];
    // The stand-in for Tempo's public endpoint: it takes the one call, and the money is there two looks later.
    const faucet = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      asked.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return Response.json({ jsonrpc: '2.0', id: 1, result: [`0x${'ab'.repeat(32)}`] });
    };
    const time = waiting((pause) => void (pause === 2 && tempo.balances.set(signer.address.toLowerCase(), 1_000_000_000_000n)));

    const { code, out, err } = await walletWith({ ...time, reach: { fetch: faucet as typeof fetch } }, '--env', file, '--faucet');
    assert.equal(code, 0, err);
    assert.deepEqual(asked, [{ url: MODERATO.rpcUrl, body: { jsonrpc: '2.0', id: 1, method: 'tempo_fundAddress', params: [signer.address] } }]);
    assert.equal(line(out, 'faucet'), `faucet     Tempo's faucet was asked for test OUSD for ${signer.address} on tempo-moderato. Test money: it is worth nothing`);
    assert.equal(line(out, 'waiting'), 'waiting    for money to arrive, for up to 2 minutes. Ctrl-C stops the wait and changes nothing');
    assert.equal(line(out, 'arrived'), 'arrived    1000000 OUSD on tempo-moderato: the wallet now holds 1000000 OUSD');

    // For a program: the same, in the one line.
    tempo.balances.set(signer.address.toLowerCase(), 0n);
    const again = waiting((pause) => void (pause === 1 && tempo.balances.set(signer.address.toLowerCase(), 5_000_000n)));
    const json = await walletWith({ ...again, reach: { fetch: faucet as typeof fetch } }, '--env', file, '--faucet', '--json');
    assert.equal(json.code, 0, json.err);
    assert.equal(json.out.split('\n').length, 1);
    const said = JSON.parse(json.out) as { wallets: { holds: string; needs_refill: boolean }[]; faucet_asked: { network: string; asked: boolean }[]; waited: { outcome: string; arrived: string } };
    assert.deepEqual(said.faucet_asked.map(({ network, asked }) => ({ network, asked })), [{ network: 'tempo-moderato', asked: true }]);
    assert.deepEqual({ outcome: said.waited.outcome, arrived: said.waited.arrived }, { outcome: 'arrived', arrived: '5' });
    assert.deepEqual({ holds: said.wallets[0]!.holds, needs_refill: said.wallets[0]!.needs_refill }, { holds: '5', needs_refill: false });
    tempo.balances.set(signer.address.toLowerCase(), 0n);

    // A faucet that says no, and one that does not answer: said in a sentence, nothing is waited for, and no balance is made up.
    for (const [answer, why] of [
      [async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method does not exist' } }), 'it did not take the request'],
      [async () => new Response('busy', { status: 503 }), 'it did not take the request'],
      [async () => Promise.reject(new Error('getaddrinfo ENOTFOUND rpc.moderato.tempo.xyz')), 'it did not answer'],
    ] as const) {
      const quiet = waiting(() => {});
      const failed = await walletWith({ ...quiet, reach: { fetch: answer as typeof fetch } }, '--env', file, '--faucet');
      assert.equal(failed.code, 1);
      assert.equal(line(failed.out, 'faucet'), `faucet     Tempo's faucet could not be asked just now: ${why}. Nothing was changed. Its own page: ${TEMPO_FAUCET_PAGE}`);
      assert.equal(quiet.pauses(), 0);
      assert.deepEqual(lines(failed.out, 'arrived'), []);
      assert.doesNotMatch(failed.out, /ENOTFOUND|\n\s+at /);
    }
  } finally {
    tempo.close();
  }
});
