/**
 * `withanchor setup --network <the other>` on a setup for one network: the
 * second is added to it, and at every moment before the last write what is on
 * disk is the working setup for one.
 *
 * The second half is about a person who has a profile named for the second
 * network, which is what `setup --network` made before one setup could have
 * two. Its ledger knows what is open and what was paid, so it goes on being
 * the ledger, or nothing is changed.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { parseEnv } from 'node:util';
import { FIRST_PAYMENT } from '@withanchor/cli';
import { intentStatus, Ledger, type SignedPolicy } from '@withanchor/core';
import { loadConfig, openAlone } from '@withanchor/mcp';
import type { Way } from './both-kit.ts';
import { computer, type Computer, endSigners, filesIn, filesOf } from './setup-person.ts';
import { MODERATO, NAMES, type Networks, otherWay, SEPOLIA, startNetworks, WAYS } from './two-networks.ts';

const SLOW = { timeout: 120_000 };
const LISTED = { x402: SEPOLIA, mpp: MODERATO };
const TITLE = { x402: 'Base Sepolia', mpp: 'Tempo Moderato' };
const DOLLAR = 1_000_000n;
/** Everything that has an option, and no payment to wait for. */
const QUIET = ['--accept-rule', '--tool', 'skip', '--wait', '0'];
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

const url = () => `${n.shop.origin}/report`;
const money = (c: Computer, way: Way, units: bigint) => (way === 'x402' ? n.base.rpc.balances : n.tempo.balances).set(c.wallet().toLowerCase(), units);
const settingsOf = (c: Computer, profile = 'test') => join(c.payments, profile, 'settings.env');
const slashes = (path: string) => path.replaceAll('\\', '/');
const configOf = (c: Computer) => loadConfig({ ...(parseEnv(readFileSync(settingsOf(c), 'utf8')) as Record<string, string>) });
const firstIn = (path: string, way: Way) => intentStatus(Ledger.read(path, LISTED[way]), FIRST_PAYMENT);
const buy = (c: Computer, path: string, intent: string, profile = 'test') => c.run(['fetch', `${n.shop.origin}${path}`, '--max', '0.01', '--intent', intent, '--profile', profile]);
const add = (c: Computer, way: Way, args = QUIET, ...more: [string[]?, Parameters<Computer['setup']>[2]?]) => c.run(['setup', '--network', NAMES[way], ...args], ...more);

/** A setup for one network, with its first payment made, unless there is no money. */
async function setUpOne(way: Way, paid = true): Promise<Computer> {
  const c = await computer(n);
  assert.equal((await c.setup([...QUIET, '--network', NAMES[way]])).code, 0);
  if (paid) {
    money(c, way, DOLLAR);
    assert.equal((await c.setup(['--pay-url', url(), '--network', NAMES[way]])).code, 0);
    assert.equal(n.moved()[way], 1);
  }
  return c;
}

for (const first of WAYS) {
  const second = otherWay(first);
  test(`${TITLE[second]} added to ${TITLE[first]}: one typing, every letter of the settings kept, and a payment from each wallet`, SLOW, async () => {
    const c = await setUpOne(first);
    const [settings, other] = [settingsOf(c), join(c.payments, 'test', `policy.${NAMES[second]}.json`)];
    // The person's own line, their own comment, and no line end after the last.
    appendFileSync(settings, '# mine: ask me about anything dear\nANCHOR_REFILL_BELOW=0.10   # a note\n# the end');
    const before = readFileSync(settings, 'utf8');
    const firstRule = readFileSync(join(c.payments, 'test', 'policy.json'), 'utf8');
    const publicKey = join(c.payments, 'test', 'public-key.pem');
    const written = statSync(publicKey).mtimeMs;
    mkdirSync(join(c.project, '.git'));
    writeFileSync(join(c.project, '.gitignore'), 'node_modules/\n');

    // A bare run changes nothing, and names the command.
    const own = filesIn(c.own);
    const bare = await c.run(['setup']);
    assert.equal(bare.code, 0, bare.screen);
    assert.deepEqual(filesIn(c.own), own);
    assert.match(bare.out, new RegExp(`${TITLE[second]} too: +npx @withanchor/cli setup --network ${NAMES[second]} `));

    const ran = await add(c, second);
    assert.equal(ran.code, 0, ran.screen);
    assert.deepEqual([ran.typings.map(({ into }) => into), ran.started], [['command'], []]);
    assert.match(ran.typings[0]!.before, /With the new rule, up to 0\.99 can be spent in all: /);
    // The first rule is checked with that key too: a stop while it was written would take the first network away.
    assert.equal(statSync(publicKey).mtimeMs, written, 'the public key was written again');
    assert.match(ran.out, /RESTART YOUR AGENT TOOL\.[^]*Its entry must start this version, \S+\. If an earlier version of Anchor wrote it, put it right first: npx @withanchor\/cli mcp install <tool>/);
    assert.doesNotMatch(ran.out, /Settings for the payment server|POLICY_FILE=/, 'a person was told to add lines that the command adds');
    const text = readFileSync(settings, 'utf8');
    assert.ok(text.startsWith(`${before}\n`), 'something in the settings is not as it was');
    const config = configOf(c);
    assert.deepEqual([config.network.name, config.second?.network.name, config.second?.policyFile], [NAMES[first], NAMES[second], slashes(other)]);
    assert.equal(readFileSync(join(c.payments, 'test', 'policy.json'), 'utf8'), firstRule);
    assert.deepEqual(readdirSync(c.payments), ['test'], 'a second profile was made');
    assert.match(readFileSync(join(c.project, '.gitignore'), 'utf8'), /^node_modules\/\n[^]*^\*\.ledger\.jsonl\.pair\*$/m);
    assert.equal((JSON.parse(readFileSync(other, 'utf8')) as SignedPolicy).policy.id, `pol_${NAMES[second]}-1`);

    // The second wallet is filled, and each pays. The first payment is not made again.
    assert.deepEqual(n.moved()[second], 0);
    assert.match(ran.out, new RegExp(`paid {5}0\\.01 \\S+ to \\S+, from your ${TITLE[first]} wallet\\. That was on `));
    money(c, second, DOLLAR);
    assert.equal((await buy(c, first === 'x402' ? '/usdc-only' : '/ousd-only', 'one-more')).code, 0);
    assert.equal((await buy(c, first === 'x402' ? '/ousd-only' : '/usdc-only', 'the-other')).code, 0);
    assert.deepEqual(n.moved(), { [first]: 2, [second]: 1 });

    // Again, however it is asked: nothing.
    const after = filesIn(c.own);
    for (const args of [[], ['--network', NAMES[second]], ['--network', NAMES[first]]]) {
      const again = await c.run(['setup', ...args]);
      assert.match(again.out, /Everything is set up already\. Nothing was changed\./);
      assert.deepEqual([again.typings, again.questions], [[], []]);
      assert.deepEqual(filesIn(c.own), after);
    }
  });
}

test('a wallet that is new and empty: the faucet is asked, or its page shown, once, and nothing is waited for or paid', SLOW, async () => {
  for (const first of WAYS) {
    const c = await setUpOne(first);
    const paid = n.paidInAll();
    c.faucetAsked.length = 0;
    const ran = await add(c, otherWay(first), ['--accept-rule'], [], { pause: async () => assert.fail('it waited') });
    assert.equal(ran.code, 0, ran.screen);
    assert.equal(c.faucetAsked.length, first === 'x402' ? 1 : 0);
    assert.equal(ran.out.includes('https://faucet.circle.com\n  2  choose  Base Sepolia, and USDC'), first === 'mpp');
    assert.equal(n.paidInAll(), paid);
    n.reset();
    n.tempo.balance = 0n;
  }
});

test('stopped after each write: the setup for one works as before, and the same command goes on to the end', SLOW, async () => {
  const seen: string[] = [];
  const c = await setUpOne('x402');
  mkdirSync(join(c.project, '.git'));
  const old = readFileSync(settingsOf(c), 'utf8');
  const start = join(c.root, 'start');
  cpSync(join(c.payments, 'test'), start, { recursive: true });
  let bought = 0;
  for (const stop of ['rule', 'ignore lines', 'settings unfinished', 'settings']) {
    const ran = await add(c, 'mpp', QUIET, [], { wrote: (what: string) => { seen.push(what); if (what === stop) throw new Error(`stopped after ${what}`); } } as never).catch((error: Error) => error);
    assert.match((ran as Error).message, new RegExp(`^stopped after ${stop}$`));
    if (stop !== 'settings') {
      // As it was: the same settings, one network, and it pays. The first ledger was not tied to another.
      assert.equal(readFileSync(settingsOf(c), 'utf8'), old);
      assert.equal(configOf(c).second, undefined);
      assert.equal((await buy(c, '/usdc-only', `after-${stop.replaceAll(' ', '-')}`)).code, 0);
      assert.equal(n.moved().x402, 1 + ++bought);
      assert.ok(!existsSync(join(c.payments, 'test', 'anchor.ledger.jsonl.pair')));
    }
    const next = await add(c, 'mpp');
    assert.equal(next.code, 0, next.screen);
    assert.deepEqual(next.typings, [], 'the rule that was signed was asked for again');
    assert.equal(configOf(c).second?.network.name, 'tempo-moderato');
    assert.deepEqual(readdirSync(join(c.payments, 'test')).filter((name) => /unfinished|replaced/.test(name)), []);
    assert.equal(readFileSync(settingsOf(c), 'utf8').split('ANCHOR_SECOND_NETWORK').length, 2, 'the lines are there twice');
    // Back to the setup for one, for the next stop.
    rmSync(join(c.payments, 'test'), { recursive: true });
    cpSync(start, join(c.payments, 'test'), { recursive: true });
    rmSync(join(c.project, '.gitignore'), { force: true });
  }
  assert.deepEqual([...new Set(seen)], ['rule', 'ignore lines', 'settings unfinished', 'settings']);
});

test('left at the passphrase, or settings that cannot be written: nothing is changed, and it is said', SLOW, async () => {
  const c = await setUpOne('x402', false);
  const before = filesIn(c.own);
  const left = await add(c, 'mpp', QUIET, [], { secret: async () => 'not the passphrase' });
  assert.notEqual(left.code, 0);
  assert.deepEqual(filesIn(c.own), before);

  // The settings cannot be written: something that is no file has the name they are written under first.
  const inTheWay = `${settingsOf(c)}.unfinished`;
  mkdirSync(inTheWay);
  const ran = await add(c, 'mpp');
  assert.equal(ran.code, 1, ran.screen);
  assert.match(ran.err, /the settings could not be written \(\w+\)\. .*settings\.env is as it was, for one network\. Put that right and run this again/);
  assert.equal(configOf(c).second, undefined);
  rmSync(inTheWay, { recursive: true });
  const next = await add(c, 'mpp');
  assert.deepEqual([next.code, next.typings, configOf(c).second?.network.name], [0, [], 'tempo-moderato']);
});

test('settings with CRLF keep it, in the new lines too', SLOW, async () => {
  const c = await setUpOne('x402', false);
  const crlf = readFileSync(settingsOf(c), 'utf8').replaceAll('\n', '\r\n');
  writeFileSync(settingsOf(c), crlf);
  assert.equal((await add(c, 'mpp')).code, 0);
  const text = readFileSync(settingsOf(c), 'utf8');
  assert.ok(text.startsWith(crlf) && !/[^\r]\n/.test(text));
  assert.equal(configOf(c).second?.network.name, 'tempo-moderato');
});

/** A computer as `setup --network tempo-moderato` left it before one setup could have two: the default setup for Base Sepolia, and a profile named for Tempo Moderato, with a payment of its own. */
async function withEarlier(state: 'paid' | 'open' | 'nothing' = 'paid', alsoDefault = true) {
  const c = await computer(n);
  assert.equal((await c.setup([...QUIET, '--network', 'tempo-moderato'])).code, 0);
  const at = join(c.payments, 'tempo-moderato');
  renameSync(join(c.payments, 'test'), at);
  const text = readFileSync(join(at, 'settings.env'), 'utf8');
  writeFileSync(join(at, 'settings.env'), text.replaceAll(/([\\/])payments\1test\1/g, '$1payments$1tempo-moderato$1'));
  const profile = { at, settings: join(at, 'settings.env'), ledger: join(at, 'anchor.ledger.jsonl'), rule: join(at, 'policy.json'), key: join(at, 'public-key.pem') };
  if (state !== 'nothing') {
    money(c, 'mpp', DOLLAR);
    if (state === 'open') {
      n.silence('mpp');
      n.hang('mpp', 'moved');
    }
    // Only the answer that never comes is given up on soon. A payment that is to be made has the time a slow machine takes.
    const ran = await c.setup(['--network', 'tempo-moderato', '--pay-url', url()], [], state === 'open' ? { reach: { submitTimeoutMs: 700 } } : {});
    assert.equal(ran.code, state === 'open' ? 3 : 0, ran.screen);
    n.mppShop.mode = 'ok';
  }
  if (alsoDefault) assert.equal((await c.setup([...QUIET, '--network', 'base-sepolia'])).code, 0);
  return { c, profile };
}

test('a profile for the second network: its rule and its ledger become the second here, with what is open and what was paid', SLOW, async () => {
  for (const state of ['paid', 'open', 'nothing'] as const) {
    n.reset();
    n.tempo.balance = 0n;
    const { c, profile } = await withEarlier(state);
    const [rule, settings, sent] = [readFileSync(profile.rule, 'utf8'), readFileSync(profile.settings, 'utf8'), n.shop.count('mpp')];
    const had = Ledger.read(profile.ledger, MODERATO).map(({ id }) => id);
    // The first wallet is full, and the seller takes it: a first payment that is open or made is not made there.
    money(c, 'x402', DOLLAR);
    const ran = await add(c, 'mpp', ['--accept-rule', '--pay-url', url()], [], { reach: { submitTimeoutMs: 700 } });
    assert.equal(ran.code, state === 'open' ? 3 : 0, ran.screen);
    assert.deepEqual(ran.typings, [], 'a rule in force was signed again');
    const config = configOf(c);
    assert.deepEqual([config.second?.policyFile, config.second?.ledgerPath], [profile.rule, profile.ledger].map(slashes));
    assert.deepEqual([readFileSync(profile.rule, 'utf8'), readFileSync(profile.settings, 'utf8')], [rule, settings]);
    assert.deepEqual(readdirSync(join(c.payments, 'test')).filter((name) => name.includes('tempo')), [], 'there is a second ledger or rule for the same network');
    assert.match(ran.out, /Your earlier setup for Tempo Moderato, .*settings\.env, becomes a part of this one/);
    assert.match(ran.out, /If an agent tool has an entry of its own for Tempo Moderato, .*remove that entry\. The two cannot run at one moment/);
    assert.equal(/One payment in its ledger is open\./.test(ran.out), state === 'open');

    const base = firstIn(join(c.payments, 'test', 'anchor.ledger.jsonl'), 'x402').payments;
    if (state === 'nothing') assert.equal(base.length, 1);
    else {
      assert.deepEqual([base.length, n.shop.count('mpp'), n.moved().x402], [0, sent, 0], 'it was paid again');
      assert.deepEqual(Ledger.read(profile.ledger, MODERATO).map(({ id }) => id), had);
    }
    // Again: the same files, and still nothing more is sent.
    const paid = n.paidInAll();
    assert.equal((await c.run(['setup'], [], { reach: { submitTimeoutMs: 700 } })).code, ran.code);
    assert.equal(n.paidInAll(), paid);
    // Once the ledgers are tied, the old profile's own settings do not pay from the one.
    if (state !== 'paid') {
      const alone = await buy(c, '/ousd-only', 'by-the-old-profile', 'tempo-moderato');
      assert.notEqual(alone.code, 0);
      assert.equal(n.paidInAll(), paid);
    }
    await endSigners();
  }
});

test('the first payment made in both ledgers before they were one setup: both are kept, and neither is made again', SLOW, async () => {
  const { c, profile } = await withEarlier('paid');
  money(c, 'x402', DOLLAR);
  assert.equal((await c.setup(['--network', 'base-sepolia', '--pay-url', url()])).code, 0);
  assert.deepEqual(n.moved(), { x402: 1, mpp: 1 });
  const ran = await add(c, 'mpp', ['--accept-rule', '--pay-url', url()]);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual(n.moved(), { x402: 1, mpp: 1 });
  assert.ok(firstIn(profile.ledger, 'mpp').completed && firstIn(join(c.payments, 'test', 'anchor.ledger.jsonl'), 'x402').completed);
});

test('the first payment completed in one ledger and open in the other: it is said to be open, and nothing is sent', SLOW, async () => {
  const { c, profile } = await withEarlier('open');
  money(c, 'x402', DOLLAR);
  assert.equal((await c.setup(['--network', 'base-sepolia', '--pay-url', url()])).code, 0);
  const [sent, moved] = [n.shop.count('x402') + n.shop.count('mpp'), n.moved()];
  assert.equal((await add(c, 'mpp', ['--accept-rule', '--pay-url', url()], [], { reach: { submitTimeoutMs: 700 } })).code, 3);
  const again = await c.run(['setup'], [], { reach: { submitTimeoutMs: 700 } });
  assert.equal(again.code, 3, again.screen);
  assert.match(again.out, /payment {2}sent from your Tempo Moderato wallet, and not confirmed yet: .*Do not pay again/);
  assert.ok(firstIn(profile.ledger, 'mpp').open);
  assert.deepEqual([n.shop.count('x402') + n.shop.count('mpp'), n.moved()], [sent, moved]);
});

test('only the profile for the second network, and no default setup: a bare setup makes the first network beside it, with its rule and ledger', SLOW, async () => {
  const { c, profile } = await withEarlier('open', false);
  const sent = n.shop.count('mpp');
  money(c, 'x402', DOLLAR);
  const ran = await c.setup([...QUIET, '--pay-url', url()], [], { reach: { submitTimeoutMs: 700 } });
  assert.equal(ran.code, 3, ran.screen);
  assert.deepEqual(ran.typings.map(({ into }) => into), ['command'], 'one rule, for the network that had none');
  const config = configOf(c);
  assert.deepEqual([config.network.name, config.second?.ledgerPath, config.second?.policyFile], ['base-sepolia', slashes(profile.ledger), slashes(profile.rule)]);
  assert.deepEqual([n.shop.count('mpp'), n.moved().x402], [sent, 0]);
  // And named, the profile is what it was: a setup for that network.
  assert.match(readFileSync(profile.settings, 'utf8'), /^ANCHOR_NETWORK=tempo-moderato$/m);
});

test('a profile that is of another key, another signer or two networks, or whose ledger cannot be read: nothing is changed, and it says why', SLOW, async () => {
  const { c, profile } = await withEarlier('paid');
  const kept = join(c.root, 'kept');
  cpSync(profile.at, kept, { recursive: true });
  const setting = (from: RegExp, to: string) => writeFileSync(profile.settings, readFileSync(profile.settings, 'utf8').replace(from, to));
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const cases: Array<[string, () => void, RegExp]> = [
    ['another rule key', () => writeFileSync(profile.key, other), /its rules are signed with another key/],
    ['no rule key', () => rmSync(profile.key), /its public key, .*, cannot be read/],
    ['a signer that does not answer', () => setting(/^ANCHOR_SIGNER_URL=.*$/m, 'ANCHOR_SIGNER_URL=http://127.0.0.1:9'), /names another signer, http:\/\/127\.0\.0\.1:9, which does not answer/],
    ['a ledger that cannot be read', () => writeFileSync(profile.ledger, `{"not":"a ledger"}\n${readFileSync(profile.ledger, 'utf8')}`), /its ledger, .*, cannot be read/],
    ['another wallet', () => writeFileSync(profile.ledger, readFileSync(profile.ledger, 'utf8').replaceAll(new RegExp(c.wallet(), 'gi'), '0x00000000000000000000000000000000000000aa')), /payments in it were made from another wallet, 0x0{38}aa/],
    ['two networks', () => appendFileSync(profile.settings, `ANCHOR_SECOND_NETWORK=base-sepolia\nANCHOR_SECOND_POLICY_FILE=${join(profile.at, 'b.json').replaceAll('\\', '/')}\nANCHOR_SECOND_LEDGER_PATH=${join(profile.at, 'b.jsonl').replaceAll('\\', '/')}\n`), /its settings name two networks/],
  ];
  for (const [name, spoil, why] of cases) {
    spoil();
    const before = filesIn(c.own);
    const ran = await add(c, 'mpp');
    assert.equal(ran.code, 1, `${name}: ${ran.screen}`);
    assert.match(ran.err, why, name);
    assert.match(ran.err, /Nothing was changed/);
    assert.deepEqual([ran.typings, ran.started, filesIn(c.own)], [[], [], before], name);
    rmSync(profile.at, { recursive: true });
    cpSync(kept, profile.at, { recursive: true });
  }
  assert.equal((await add(c, 'mpp')).code, 0, 'put right, it is added');
});

test('a server that is running while this is done: the settings are added, and nothing is paid until it has ended', SLOW, async () => {
  const c = await setUpOne('x402', false);
  money(c, 'x402', DOLLAR);
  const f = filesOf(c);
  // What a running server for one network is to everybody else: its ledger, held.
  const held = await openAlone(f.ledgers.x402, SEPOLIA);
  try {
    const ran = await add(c, 'mpp', ['--accept-rule', '--pay-url', url()]);
    assert.equal(ran.code, 0, ran.screen);
    assert.equal(configOf(c).second?.network.name, 'tempo-moderato');
    assert.match(ran.out, /payment {2}NOT MADE\. .*anchor\.ledger\.jsonl/);
    assert.match(ran.out, /Make it later with: npx @withanchor\/cli setup --pay-url /);
    assert.deepEqual([n.paidInAll(), n.shop.count('x402'), n.shop.count('mpp')], [0, 0, 0]);
  } finally {
    held.close();
  }
  const next = await c.run(['setup', '--pay-url', url()]);
  assert.equal(next.code, 0, next.screen);
  assert.equal(n.paidInAll(), 1);
});

test('an earlier ledger that belongs to another one is not given a new partner', SLOW, async () => {
  const { c } = await withEarlier('paid');
  assert.equal((await add(c, 'mpp')).code, 0);
  assert.equal((await buy(c, '/ousd-only', 'one')).code, 0);
  // The default setup is lost, its ledger with it, and the Tempo profile is there still.
  renameSync(join(c.payments, 'test'), join(c.root, 'lost'));
  const before = filesIn(c.own);
  const ran = await c.setup(QUIET);
  assert.equal(ran.code, 1, ran.screen);
  assert.match(ran.err, /Nothing was made/);
  assert.deepEqual([ran.typings, ran.started, filesIn(c.own)], [[], [], before]);
});

test('ledgers that belong to another pair are not named here', SLOW, async () => {
  const c = await setUpOne('x402', false);
  const at = join(c.payments, 'test');
  assert.equal((await add(c, 'mpp')).code, 0);
  money(c, 'x402', DOLLAR);
  assert.equal((await buy(c, '/usdc-only', 'one')).code, 0);
  // The person goes back to settings for one, by hand, and moves the second ledger away.
  const text = readFileSync(settingsOf(c), 'utf8');
  writeFileSync(settingsOf(c), text.slice(0, text.indexOf('# A second test network')));
  copyFileSync(join(at, 'tempo-moderato.ledger.jsonl'), join(c.root, 'away.jsonl'));
  for (const name of readdirSync(at)) if (name.startsWith('tempo-moderato.ledger')) rmSync(join(at, name));
  const before = filesIn(c.own);
  const ran = await add(c, 'mpp');
  assert.equal(ran.code, 1, ran.screen);
  assert.match(ran.err, /The settings are as they were, for one network/);
  assert.deepEqual(filesIn(c.own), before);
});
