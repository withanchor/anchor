/**
 * `withanchor setup` for both test networks: a new machine, every way of
 * running it again, and a first payment that is made once whichever ledger
 * has it.
 *
 * What is real and what is stood in for is said in setup-person.ts. The
 * wallet is made by the signer's own first run, both rules are signed by it,
 * and the payment goes through the wrapper and both ledgers. Tempo's faucet
 * is never asked for real.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { loadConfig } from '@withanchor/mcp';
import { halfMadeForTwo, Interrupted, JOURNAL_FILE, KEYSTORE_FILE, SETUP_NOTE_FILE, signerControl } from '@withanchor/signer';
import { type Way } from './both-kit.ts';
import { computer, type Computer, endSigner, endSigners, filesIn, filesOf } from './setup-person.ts';
import { NAMES, type Networks, startNetworks, WAYS } from './two-networks.ts';

const SLOW = { timeout: 120_000 };
let n: Networks;
before(async () => {
  n = await startNetworks();
});
after(() => n.close());
afterEach(endSigners);
beforeEach(() => {
  n.reset();
  n.tempo.balance = 0n;
});

/** A person who types one that is refused, and then presses Ctrl-C. */
const leaving = () => {
  const answers = ['short'];
  return async () => answers.shift() ?? Promise.reject(new Interrupted('interrupted'));
};
const url = () => `${n.shop.origin}/report`;
const money = (c: Computer, way: Way, units: bigint) => (way === 'x402' ? n.base.rpc.balances : n.tempo.balances).set(c.wallet().toLowerCase(), units);

test('a new machine: three questions and two typings, both rules shown with their sum before the first, and one payment from the wallet that is filled first', SLOW, async (t) => {
  const c = await computer(n);
  const ran = await c.setup(['--pay-url', url()], ['', '4', '']);
  assert.equal(ran.code, 0, ran.screen);
  t.diagnostic(ran.screen);
  assert.deepEqual([ran.questions.length, ran.typings.map(({ into }) => into)], [3, ['signer', 'signer']]);

  // Everything a person agrees to was there before they typed: each rule whole, and the sum. The command showed it, and the signer again.
  const sum = 'Two wallets, two rules. Together they allow up to 1.00: 0.50 USDC on Base Sepolia and 0.50 OUSD on Tempo Moderato.';
  for (const part of ['Base Sepolia, test money.', 'Tempo Moderato, test money.', 'pol_base-sepolia-1, version 1', 'pol_tempo-moderato-1, version 1', sum]) {
    assert.equal(ran.typings[0]!.before.split(part).length - 1, 2, `${part} was not shown twice before the passphrase`);
  }
  assert.ok(ran.typings[0]!.before.indexOf(sum) < ran.typings[0]!.before.indexOf('Press Enter to take these rules'), 'the sum came after the question');

  // One signer, by its options, with whole paths.
  const f = filesOf(c);
  assert.equal(ran.started.length, 1);
  const given = ran.started[0]!;
  const option = (name: string) => given[given.indexOf(name) + 1];
  assert.deepEqual([given[0], option('--network'), option('--second-network')], ['first-run', 'base-sepolia', 'tempo-moderato']);
  assert.deepEqual([option('--rule'), option('--second-rule'), option('--rule-number'), option('--second-rule-number')], [f.rules.x402, f.rules.mpp, '1', '1']);

  // One settings file that names both, and one entry in one tool.
  const config = loadConfig(Object.fromEntries(readFileSync(f.settings, 'utf8').split('\n').filter((line) => /^[A-Z]/.test(line)).map((line) => line.split(/=(.*)/s) as [string, string])));
  assert.deepEqual([config.network.name, config.second?.network.name], ['base-sepolia', 'tempo-moderato']);
  assert.equal(config.signerUrl, `http://127.0.0.1:${c.port}`);
  assert.deepEqual(Object.keys(filesIn(c.project)), ['.cursor/mcp.json']);
  assert.deepEqual(readdirSync(c.payments), ['test'], 'a second profile was made');
  assert.deepEqual([f.rule('x402').id, f.rule('x402').asset, f.rule('mpp').id, f.rule('mpp').asset], ['pol_base-sepolia-1', 'USDC', 'pol_tempo-moderato-1', 'OUSD']);

  // Money: Tempo's faucet asked once, the page for Base shown, and the first of the two is enough.
  assert.deepEqual(c.faucetAsked, [c.wallet()]);
  assert.ok(ran.out.includes(`  1  open    https://faucet.circle.com\n  2  choose  Base Sepolia, and USDC\n  3  paste   ${c.wallet()}\n`), ran.out);
  assert.match(ran.out, /Money on either network is enough\./);
  assert.deepEqual(n.moved(), { x402: 0, mpp: 1 });
  assert.equal(f.first('mpp').completed?.state, 'completed');
  assert.equal(f.first('x402').payments.length, 0);
  for (const way of WAYS) assert.ok(existsSync(`${f.ledgers[way]}.pair`), `${way} has no pair file`);

  // The last screen: the address once, a line for each wallet and each rule, the sum, every file, each step by hand.
  const end = ran.out.slice(ran.out.indexOf('\nThe files:\n'));
  assert.ok(end.indexOf('\nEach step by hand:\n') < end.indexOf('\nDone.\n'), 'how things stand is not the last thing said');
  assert.equal(end.split(c.wallet()).length - 1, 1, 'the address is not there once');
  assert.match(end, /\n {11}Base Sepolia {4}EMPTY\. Fill it at: https:\/\/faucet\.circle\.com, choosing Base Sepolia and USDC\n {11}Tempo Moderato {2}Holds 999999\.9\d+ OUSD\n/);
  assert.match(end, /\n {2}rules {4}Base Sepolia {4}0\.01 a payment, 0\.50 in all, any seller, until .*\n {11}Tempo Moderato {2}0\.01 a payment, 0\.50 in all, any seller, until .*\n {11}Together they allow up to 1\.00: 0\.50 USDC on Base Sepolia and 0\.50 OUSD on Tempo Moderato\n/);
  assert.match(end, /\n {2}paid {5}0\.01 OUSD to 127\.0\.0\.1:\d+, from your Tempo Moderato wallet\. It answered: .*\. That amount is the most it could cost, with any network fee\n/);
  assert.ok(end.includes('The two ledgers belong together'), end);
  for (const path of [f.settings, f.rules.x402, f.rules.mpp, f.ledgers.x402, f.ledgers.mpp, join(c.dir, KEYSTORE_FILE)]) assert.ok(end.includes(`\n  ${path}\n`), `the last screen does not name ${path}`);
  for (const way of WAYS) assert.ok(end.includes(`policy create --network ${NAMES[way]} `), end);

  // ---- Again: nothing is asked, started, written or paid, and the faucet is not asked.
  const [own, project] = [filesIn(c.own), filesIn(c.project)];
  for (const args of [[], ['--network', 'base-sepolia'], ['--network', 'tempo-moderato']]) {
    const again = await c.setup(args);
    assert.equal(again.code, 0, again.screen);
    assert.deepEqual([again.questions, again.typings, again.started], [[], [], []]);
    assert.match(again.out, /Everything is set up already\. Nothing was changed\./);
    assert.match(again.out, /paid {5}0\.01 OUSD to \S+, from your Tempo Moderato wallet\. That was on /);
    assert.deepEqual([filesIn(c.own), filesIn(c.project)], [own, project]);
  }
  assert.deepEqual([n.paidInAll(), c.faucetAsked.length], [1, 1]);
});

test('the wait ends with money on either network, and a faucet that gives nothing keeps nobody', SLOW, async () => {
  for (const way of WAYS) {
    const c = await computer(n);
    const before = n.moved();
    let looks = 0;
    const lines: Array<string | undefined> = [];
    const ran = await c.setup(['--accept-rule', '--tool', 'skip', '--pay-url', url()], [], { faucetGives: false, progress: (line) => lines.push(line), pause: async () => { if (++looks === 3) money(c, way, 50_000n); } });
    assert.equal(ran.code, 0, ran.screen);
    assert.equal(looks, 3);
    assert.match(lines[0]!, /the wallet holds 0\.00 USDC on Base Sepolia, the wallet holds 0\.00 OUSD on Tempo Moderato/);
    assert.equal(n.moved()[way] - before[way], 1);
    assert.equal(filesOf(c).first(way).completed?.state, 'completed');
    assert.match(ran.out, way === 'x402' ? /Base Sepolia {4}Holds 0\.05 USDC\n {11}Tempo Moderato {2}EMPTY\. Fill it with: npx @withanchor\/cli wallet --faucet --network tempo-moderato\n/ : /Base Sepolia {4}EMPTY\./);
  }
});

test('no money: set up all the same, not paid, and the next run pays once', SLOW, async () => {
  const c = await computer(n);
  const ran = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0']);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual(c.faucetAsked, [], 'nothing waits, so nothing is asked');
  assert.doesNotMatch(ran.out, /ledgers belong together/, 'there is no ledger yet');
  assert.match(ran.out, /payment {2}NOT MADE\. There is no test money in the wallet yet\.\n +Make it later with: npx @withanchor\/cli setup --pay-url <url>\n +<url> is anything sold over x402 on Base Sepolia or over MPP on Tempo Moderato for 0\.01 USDC or OUSD or less\n/);
  money(c, 'x402', 1_000_000n);
  const next = await c.setup(['--pay-url', url()]);
  assert.match(next.out, /paid {5}0\.01 USDC to \S+, from your Base Sepolia wallet/);
  assert.deepEqual([n.moved(), c.faucetAsked], [{ x402: 1, mpp: 0 }, []]);
});

test('a first payment that is open in either ledger is asked about and not sent again, with the other wallet full; once the chain shows it, it is reported', SLOW, async () => {
  for (const way of WAYS) {
    for (const moved of ['moved', 'nothing moved'] as const) {
      n.reset();
      n.tempo.balance = 0n;
      const c = await computer(n);
      const f = filesOf(c);
      const quick = { reach: { submitTimeoutMs: 700 } };
      assert.equal((await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0'])).code, 0);
      money(c, way, 1_000_000n);
      n.silence(way);
      n.hang(way, moved);
      const first = await c.setup(['--pay-url', url()], [], quick);
      assert.equal(first.code, 3, first.screen);
      assert.match(first.out, new RegExp(`payment {2}sent from your ${way === 'x402' ? 'Base Sepolia' : 'Tempo Moderato'} wallet, and not confirmed yet: 0\\.01 .*Do not pay again`));
      assert.ok(f.first(way).open, 'it is not open');

      // The other wallet is full now, and the seller would take the money: nothing is sent, whatever is asked for.
      n.facilitator.mode = 'ok';
      n.mppShop.mode = 'ok';
      money(c, way === 'x402' ? 'mpp' : 'x402', 1_000_000n);
      const paid = n.shop.count('x402') + n.shop.count('mpp');
      for (const args of [[], ['--pay-url', url()], ['--pay-url', `${n.shop.origin}/other`], ['--network', NAMES[way === 'x402' ? 'mpp' : 'x402']]]) {
        const again = await c.setup(args, [], quick);
        assert.equal(again.code, 3, again.screen);
        assert.equal(n.shop.count('x402') + n.shop.count('mpp'), paid, `it was sent again with ${args.join(' ')}`);
      }
      assert.equal(n.paidInAll(), moved === 'moved' ? 1 : 0);
      assert.equal(f.first('x402').payments.length + f.first('mpp').payments.length, 1);
    }
  }
});

test('one rule gone or ended: only that one is signed again, with the sum, and with --network it is the one that is named', SLOW, async () => {
  const c = await computer(n);
  const f = filesOf(c);
  assert.equal((await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0'])).code, 0);
  const first = readFileSync(f.rules.x402, 'utf8');
  rmSync(f.rules.mpp);
  const ran = await c.setup(['--accept-rule', '--wait', '0']);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual([ran.typings.length, ran.typings[0]!.into], [1, 'command']);
  assert.match(ran.typings[0]!.before, /With the new rule, up to 1\.00 can be spent in all: 0\.50 USDC on Base Sepolia and 0\.50 OUSD on Tempo Moderato\./);
  assert.equal(readFileSync(f.rules.x402, 'utf8'), first);
  assert.equal(f.rule('mpp').id, 'pol_tempo-moderato-1', 'nothing was signed for under that id, and no file has it');

  // Both have ended, and one is named: that one is signed, and the other is said to have none.
  const later = { now: () => new Date(Date.now() + 14 * 86_400_000) };
  const one = await c.setup(['--accept-rule', '--wait', '0', '--network', 'tempo-moderato'], [], later);
  assert.equal(one.code, 0, one.screen);
  assert.deepEqual([f.rule('x402').id, f.rule('mpp').id], ['pol_base-sepolia-1', 'pol_tempo-moderato-2']);
  assert.match(one.out, /rules {4}Base Sepolia {4}none in force: pol_base-sepolia-1 ended on .*\. Sign one with: npx @withanchor\/cli rule --network base-sepolia\n/);

  // A new one for each beside those in force: one typing, and what all of them come to.
  const both = await c.setup(['--accept-rule', '--new-rule', '--max-total', '1', '--wait', '0']);
  assert.equal(both.code, 0, both.screen);
  assert.equal(both.typings.length, 1);
  assert.match(both.typings[0]!.before, /With both new rules, up to 3\.50 can be spent in all: /);
  assert.deepEqual([f.rule('x402').id, f.rule('mpp').id], ['pol_base-sepolia-2', 'pol_tempo-moderato-3']);
});

test('leaving at the passphrase: nothing is made, and rules of a wallet that is gone are back in their places; taken to the end they are kept, and their numbers are not used again', SLOW, async () => {
  const c = await computer(n);
  const f = filesOf(c);
  assert.equal((await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0'])).code, 0);
  await endSigner(c.port);
  // The signer's folder is lost, and the settings and rules are not.
  renameSync(c.dir, join(c.root, 'lost'));
  const before = filesIn(c.own);
  const left = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0'], [], { secret: leaving() });
  assert.equal(left.code, 1);
  assert.match(left.err, /Nothing was made/);
  assert.deepEqual(filesIn(c.own), before);

  const old = readFileSync(f.rules.mpp, 'utf8');
  const ran = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0']);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual([f.rule('x402').id, f.rule('mpp').id], ['pol_base-sepolia-2', 'pol_tempo-moderato-2']);
  const kept = readdirSync(join(c.payments, 'test')).find((name) => name.startsWith('policy.tempo-moderato.json.replaced-'));
  assert.equal(readFileSync(join(c.payments, 'test', kept!), 'utf8'), old);
  assert.match(ran.out, /moved {6}.*policy\.tempo-moderato\.json, which no signer here obeys, to /);
});

test('a setup for two that stopped part-way, then one for one network: told what to do before a window opens, and doing it works', SLOW, async () => {
  const c = await computer(n);
  const stopped = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0'], [], {});
  assert.equal(stopped.code, 0);
  await endSigner(c.port);
  // As a stop before the last file leaves it: the note is there, and there is no log. It is made with the signer's own first run, stopped at the count.
  rmSync(c.own, { recursive: true });
  const { runSigner } = await import('@withanchor/signer');
  const f = filesOf(c);
  await runSigner(stopped.started[0]!.filter((arg) => arg !== '--lasting'), {
    out: () => {}, line: async () => '', secret: async () => 'made up for a setup that stops', terminal: true, execArgv: ['--disable-sigusr1'], env: c.env, serving: async () => {}, wrote: (what) => { if (what === JOURNAL_FILE) throw new Error('stopped'); },
  });
  assert.ok(halfMadeForTwo(c.dir) && existsSync(join(c.dir, SETUP_NOTE_FILE)));
  const left = filesIn(c.own);

  for (const network of Object.values(NAMES)) {
    const one = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0', '--network', network]);
    assert.equal(one.code, 1);
    assert.deepEqual([one.started, one.typings, filesIn(c.own)], [[], [], left], 'a signer was started, or something was moved');
    assert.match(one.err, /an earlier setup for two test networks stopped part-way.*First run "npx @withanchor\/cli setup" with no --network, and type "start again".*leave it when it asks for the passphrase, and then run this one again/s);
  }
  // As it says: for both, "start again", and left at the passphrase.
  const both = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0'], ['start again'], { secret: leaving() });
  assert.equal(both.code, 1);
  assert.ok(!existsSync(join(c.dir, SETUP_NOTE_FILE)));
  const one = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0', '--network', 'base-sepolia']);
  assert.equal(one.code, 0, one.screen);
  assert.ok(!existsSync(f.rules.mpp));
  assert.doesNotMatch(readFileSync(f.settings, 'utf8'), /ANCHOR_SECOND/);
  assert.ok((await signerControl({ url: `http://127.0.0.1:${c.port}` }).info()).address);
});

test('Windows: the person is sent to the window, for both rules', SLOW, async () => {
  const c = await computer(n);
  const ran = await c.setup(['--accept-rule', '--tool', 'skip', '--wait', '0'], [], { platform: 'win32' });
  assert.equal(ran.code, 0, ran.screen);
  assert.match(ran.out, /A window named "Anchor signer" is open\. It shows these rules again\. Type your new passphrase there, and not here\./);
});

test('wrong terms, or a terminal with one of the second network\'s settings: said, and nothing made', SLOW, async () => {
  const c = await computer(n);
  for (const args of [['--max-per-payment', '1'], ['--expires-in', 'never']]) assert.equal((await c.setup(args)).code, 2);
  const set = await c.setup(['--accept-rule'], [], { env: { ...c.env, ANCHOR_SECOND_NETWORK: 'tempo-moderato' } });
  assert.match(set.err, /ANCHOR_SECOND_NETWORK is set in this terminal's environment/);
  assert.deepEqual(readdirSync(c.own), []);
  writeFileSync(join(c.project, '.env'), 'PORT=1\n');
  // The home folder and the project are as they were through all of it.
  assert.deepEqual([filesIn(c.home), Object.keys(filesIn(c.project))], [{}, ['.env']]);
});
