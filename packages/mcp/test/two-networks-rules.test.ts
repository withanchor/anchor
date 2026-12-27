/**
 * The commands that sign a rule, on settings that name two networks, in
 * either order: `rule`, `allow`, `policy create` and `policy show`, and the
 * lines that send a person to them.
 *
 * What each has to get right: a person sees everything that is about to be
 * signed, whole, with the sum of it, before the one passphrase that signs
 * it. `rule` takes a new id on each network and `allow` the next version of
 * the same one. A stop between the two files leaves two rules that both
 * work. And a command that cannot tell which network is meant signs nothing.
 *
 * Faked: the seller, the facilitator, both chains, and the person, whose
 * passphrase is made up. No network is touched.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { Policy } from '@withanchor/core';
import type { Way } from './both-kit.ts';
import { endChildren, REAL_PROCESS } from './processes.ts';
import { makeFolder, NAMES, otherWay, personIn, seller, startNetworks, startServer, stranger, WAYS, type Folder, type Networks, type Person } from './two-networks.ts';

const TOKENS: Record<Way, string> = { x402: 'USDC', mpp: 'OUSD' };
const TITLES: Record<Way, string> = { x402: 'Base Sepolia', mpp: 'Tempo Moderato' };
/** The command itself, as an agent tool runs it. */
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'src', 'main.ts');
let n: Networks;
const url = (path = '/report') => n.shop.origin + path;
const ruleIn = (folder: Folder, way: Way): Policy => (JSON.parse(readFileSync(folder.rules[way], 'utf8')) as { policy: Policy }).policy;
const files = (folder: Folder) => WAYS.map((way) => readFileSync(folder.rules[way], 'utf8'));
const kept = (folder: Folder, way: Way) => readdirSync(dirname(folder.rules[way])).filter((name) => name.startsWith(`${basename(folder.rules[way])}.replaced-`));
const put = (folder: Folder, way: Way, over: Partial<Policy>) => writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, over)));
/** Two rules as `rule` signs them: with an end near enough to be written as a length of time. */
const WEEK = { notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 7 * 86_400_000 - 60_000).toISOString() };

before(async () => {
  n = await startNetworks();
});
after(() => n.close());
beforeEach(() => n.reset());
afterEach(endChildren);

/** Buy with only this wallet full. */
async function buy(way: Way, person: Person, settings: Record<string, string>, path = '/report', ...more: string[]) {
  n.onlyFull(way);
  const ran = await person.run(['fetch', url(path), '--max', '0.02', ...more], settings);
  n.reset();
  return ran;
}

// ---- rule ----

for (const first of WAYS) {
  test(`rule, ${NAMES[first]} first: both rules are shown whole with their sum, one passphrase signs both, and each takes a new id`, async () => {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(first);
    for (const way of WAYS) put(folder, way, { ...WEEK, maxTotal: '500000' });
    const old = { x402: ruleIn(folder, 'x402'), mpp: ruleIn(folder, 'mpp') };
    assert.equal((await buy('mpp', person, settings)).code, 0);

    const signed = await person.run(['rule', '--accept-rule'], settings);
    assert.equal(signed.code, 0, signed.err);
    assert.equal(signed.typed, 1);
    const at = WAYS.map((way) => {
      const next = ruleIn(folder, way);
      // A new id: a new total. The same terms as before.
      assert.notEqual(next.id, old[way].id);
      assert.match(next.id, new RegExp(`^pol_${NAMES[way]}-\\d+$`));
      assert.deepEqual([next.version, next.asset, next.maxPerPayment, next.maxTotal, next.allowedDestinations], [1, TOKENS[way], '20000', '500000', [seller]]);
      assert.equal(kept(folder, way).length, 1);
      // Whole, before the prompt.
      const shown = signed.before.indexOf(`${TITLES[way]}, test money.`);
      assert.ok(shown >= 0, signed.before);
      const whole = signed.before.slice(shown, signed.before.indexOf('its name', shown) + 200);
      for (const part of [`up to 0.02 ${TOKENS[way]}`, `up to 0.50 ${TOKENS[way]}`, seller, next.id]) assert.ok(whole.includes(part), `${part}: ${whole}`);
      // What the old one still allows is said for each.
      assert.ok(signed.before.includes(`on top of what ${old[way].id} has left`), signed.before);
      return shown;
    });
    assert.ok(first === 'x402' ? at[0]! < at[1]! : at[1]! < at[0]!, 'in the order of the settings');
    const parts = [first, otherWay(first)].map((way) => `0.50 ${TOKENS[way]} on ${TITLES[way]}`).join(' and ');
    assert.ok(signed.before.includes(`Two wallets, two rules. Together they allow up to 1.00: ${parts}.`), signed.before);
    // 0.50 and 0.49 are left under the old ones, and both are obeyed until they end.
    assert.match(signed.before, /With both new rules, up to 1\.99 can be spent in all/);

    for (const way of WAYS) {
      const paid = await buy(way, person, settings, '/report', '--intent', `new-${way}`);
      assert.equal(paid.code, 0, paid.err);
      assert.equal(folder.held(way).at(-1)!.policyId, ruleIn(folder, way).id);
    }
  });

  test(`rule --network, ${NAMES[first]} first: that rule is signed and the other file is not touched`, async () => {
    for (const way of WAYS) {
      const folder = makeFolder(n);
      const person = personIn(n, folder);
      for (const each of WAYS) put(folder, each, WEEK);
      const other = readFileSync(folder.rules[otherWay(way)], 'utf8');
      const old = ruleIn(folder, way);
      const signed = await person.run(['rule', '--accept-rule', '--max-total', '0.30', '--network', NAMES[way]], folder.first(first));
      assert.equal(signed.code, 0, signed.err);
      assert.equal(signed.typed, 1);
      assert.equal(ruleIn(folder, way).maxTotal, '300000');
      assert.notEqual(ruleIn(folder, way).id, old.id);
      assert.equal(readFileSync(folder.rules[otherWay(way)], 'utf8'), other);
      assert.deepEqual(kept(folder, otherWay(way)), []);
      assert.doesNotMatch(signed.out, new RegExp(TOKENS[otherWay(way)]));
    }
  });
}

test('rule: one set of answers is for both, and is shown again for both before the passphrase', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  for (const way of WAYS) put(folder, way, WEEK);
  const signed = await person.run(['rule'], folder.both, { answers: ['c', '0.03', '0.20', '2d', '0.01', stranger, ''] });
  assert.equal(signed.code, 0, signed.err);
  assert.equal(signed.typed, 1);
  for (const way of WAYS) {
    const { maxPerPayment, maxTotal, approveAbove, allowedDestinations } = ruleIn(folder, way);
    assert.deepEqual([maxPerPayment, maxTotal, approveAbove, allowedDestinations.map((one) => one.toLowerCase())], ['30000', '200000', '10000', [stranger.toLowerCase()]]);
  }
  assert.match(signed.before, /Together they allow up to 0\.40: 0\.20 USDC on Base Sepolia and 0\.20 OUSD on Tempo Moderato/);
});

test('rule: two rules that differ are not made the same without being asked. The person names the network, or the terms for both', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  put(folder, 'x402', { ...WEEK, allowedDestinations: [seller, stranger] });
  put(folder, 'mpp', { ...WEEK, maxTotal: '400000' });
  const before = files(folder);
  const refused = await person.run(['rule', '--accept-rule'], folder.both);
  assert.equal(refused.code, 1);
  assert.equal(refused.typed, 0);
  assert.match(refused.err, /differ in the most in all and in who may be paid/);
  assert.match(refused.err, /--network base-sepolia or --network tempo-moderato/);
  assert.match(refused.err, /Nothing was signed/);
  assert.deepEqual(files(folder), before);
  // Everything they differ in is said for both.
  const signed = await person.run(['rule', '--accept-rule', '--max-total', '0.60', '--destination', seller], folder.both);
  assert.equal(signed.code, 0, signed.err);
  for (const way of WAYS) assert.deepEqual([ruleIn(folder, way).maxTotal, ruleIn(folder, way).allowedDestinations.length], ['600000', 1]);
});

test('rule stopped between the two files: one new rule and one old, both pay, status says which, and the command can be run again', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  for (const way of WAYS) put(folder, way, WEEK);
  const old = ruleIn(folder, 'mpp');
  // The second file cannot be written.
  chmodSync(folder.rules.mpp, 0o444);
  const stopped = await person.run(['rule', '--accept-rule'], folder.both);
  chmodSync(folder.rules.mpp, 0o666);
  assert.equal(stopped.code, 1, stopped.err);
  assert.match(stopped.err, /tempo-policy\.json could not be written/);
  assert.match(stopped.err, /rule --env \.env\.server --network tempo-moderato/);
  const next = ruleIn(folder, 'x402');
  assert.match(next.id, /^pol_base-sepolia-\d+$/);
  assert.deepEqual(ruleIn(folder, 'mpp'), old);

  const status = await person.run(['status'], folder.both);
  assert.equal(status.code, 0, status.err);
  assert.ok(status.out.includes(next.id) && status.out.includes(old.id), status.out);
  for (const way of WAYS) {
    const paid = await buy(way, person, folder.both, '/report', '--intent', `between-${way}`);
    assert.equal(paid.code, 0, paid.err);
    assert.equal(folder.held(way).at(-1)!.policyId, ruleIn(folder, way).id);
  }
  const again = await person.run(['rule', '--accept-rule', '--network', NAMES.mpp], folder.both);
  assert.equal(again.code, 0, again.err);
  assert.notEqual(ruleIn(folder, 'mpp').id, old.id);
  assert.equal(ruleIn(folder, 'x402').id, next.id);
});

test('rule: when a file does not hold the rule that was shown, on either network, the command does not say it is done', async () => {
  for (const way of WAYS) {
    const folder = makeFolder(n);
    for (const each of WAYS) put(folder, each, WEEK);
    const said: string[] = [];
    // Written over by another program, between the signing and the last look.
    const out = (line: string) => {
      said.push(line);
      if (line.startsWith('signed rule')) put(folder, way, WEEK);
    };
    const changed = await personIn(n, folder).run(['rule', '--accept-rule'], folder.both, { out });
    assert.equal(changed.code, 1);
    assert.match(changed.err, new RegExp(`is not the one that was shown.*policy show --network ${NAMES[way]}`));
    assert.ok(!said.some((line) => /uses it from the next payment/.test(line)));
  }
});

// ---- allow ----

for (const first of WAYS) {
  test(`allow, ${NAMES[first]} first: a seller that sells both ways is added to both rules, from one answer of its own and with one passphrase`, async () => {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(first);
    const old = { x402: ruleIn(folder, 'x402'), mpp: ruleIn(folder, 'mpp') };
    for (const way of WAYS) assert.equal((await buy(way, person, settings, '/stranger')).code, 1);
    n.shop.reset();
    const signed = await person.run(['allow', url('/stranger')], settings);
    assert.equal(signed.code, 0, signed.err);
    assert.equal(n.shop.count('look'), 1);
    assert.equal(signed.typed, 1);
    for (const way of WAYS) {
      // The next version of the same id, with the address and nothing else.
      assert.deepEqual(ruleIn(folder, way), { ...old[way], version: 2, allowedDestinations: [seller, stranger], notBefore: '2026-01-01T00:00:00.000Z', expiresAt: '2100-01-01T00:00:00.000Z' });
      assert.equal(kept(folder, way).length, 1);
      assert.ok(signed.before.includes(`asks 0.01 ${TOKENS[way]} on ${TITLES[way]}`), signed.before);
      assert.ok(signed.before.includes(old[way].id), signed.before);
    }
    assert.equal(signed.before.split(`${stranger}   ADDED`).length, 3);
    assert.match(signed.before, /Together they allow up to 2\.00: 1\.00 \w+ on [\w ]+ and 1\.00 \w+ on [\w ]+\./);
    for (const way of WAYS) assert.equal((await buy(way, person, settings, '/stranger', '--intent', `allowed-${way}`)).code, 0);
    // And once more: nothing is needed, and nobody types.
    const again = await person.run(['allow', url('/stranger')], settings);
    assert.deepEqual([again.code, again.typed], [0, 0], again.err);
  });

  test(`allow, ${NAMES[first]} first: a seller that sells one way is added to that rule only`, async () => {
    for (const [way, path] of [['x402', '/usdc-only'], ['mpp', '/ousd-only']] as const) {
      const folder = makeFolder(n);
      const other = readFileSync(folder.rules[otherWay(way)], 'utf8');
      const signed = await personIn(n, folder).run(['allow', url(path)], folder.first(first));
      assert.equal(signed.code, 0, signed.err);
      assert.equal(signed.typed, 1);
      assert.deepEqual([ruleIn(folder, way).version, ruleIn(folder, way).allowedDestinations], [2, [seller, stranger]]);
      assert.equal(readFileSync(folder.rules[otherWay(way)], 'utf8'), other);
      assert.doesNotMatch(signed.out, new RegExp(TOKENS[otherWay(way)]));
    }
  });
}

test('allow stopped between the two files: run again, it adds the seller to the rule that lacks it and leaves the other one', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  chmodSync(folder.rules.mpp, 0o444);
  const stopped = await person.run(['allow', url('/stranger')], folder.both);
  chmodSync(folder.rules.mpp, 0o666);
  assert.equal(stopped.code, 1);
  assert.match(stopped.err, /Run the same command again/);
  assert.deepEqual(WAYS.map((way) => ruleIn(folder, way).version), [2, 1]);
  const again = await person.run(['allow', url('/stranger')], folder.both);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(WAYS.map((way) => ruleIn(folder, way).version), [2, 2]);
});

test('allow: a rule that has the seller, or lets any seller be paid, is left as it is, and the other one is signed', async () => {
  for (const over of [{ allowedDestinations: [seller, stranger] }, { anySeller: true as const, allowedDestinations: [] }]) {
    for (const way of WAYS) {
      const folder = makeFolder(n);
      put(folder, otherWay(way), over);
      const other = readFileSync(folder.rules[otherWay(way)], 'utf8');
      const signed = await personIn(n, folder).run(['allow', url('/stranger')], folder.both);
      assert.equal(signed.code, 0, signed.err);
      assert.equal(ruleIn(folder, way).version, 2);
      assert.equal(readFileSync(folder.rules[otherWay(way)], 'utf8'), other);
      assert.match(signed.before, /Nothing is needed on /);
    }
  }
  // Any seller under both: nobody is asked anything.
  const folder = makeFolder(n);
  for (const way of WAYS) put(folder, way, { anySeller: true, allowedDestinations: [] });
  n.shop.reset();
  const nothing = await personIn(n, folder).run(['allow', url('/stranger')], folder.both);
  assert.deepEqual([nothing.code, nothing.typed, n.shop.count('look')], [0, 0, 0], nothing.err);
});

test('allow: a rule that cannot take a seller is said so, and the other one is signed. With none that can, nothing is', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  put(folder, 'mpp', { expiresAt: '2026-06-01T00:00:00Z' });
  const ended = readFileSync(folder.rules.mpp, 'utf8');
  const signed = await person.run(['allow', url('/stranger')], folder.both);
  assert.equal(signed.code, 0, signed.err);
  assert.equal(ruleIn(folder, 'x402').version, 2);
  assert.equal(readFileSync(folder.rules.mpp, 'utf8'), ended);
  assert.match(signed.before, /has ended/);
  assert.match(signed.before, /rule --env \.env\.server --network tempo-moderato/);
  const none = await person.run(['allow', url('/ousd-only')], folder.both);
  assert.equal(none.code, 1);
  assert.match(none.err, /has ended/);
  assert.equal(none.typed, 0);
});

test('allow --network: that rule only, and a seller that is not paid there is not added anywhere', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  const [base] = files(folder);
  assert.equal((await person.run(['allow', url('/stranger'), '--network', NAMES.mpp], folder.both)).code, 0);
  assert.deepEqual([readFileSync(folder.rules.x402, 'utf8'), ruleIn(folder, 'mpp').version], [base, 2]);
  const elsewhere = await person.run(['allow', url('/ousd-only'), '--network', NAMES.x402], folder.both);
  assert.deepEqual([elsewhere.code, elsewhere.typed], [1, 0]);
  assert.match(elsewhere.err, /is paid on tempo-moderato, and this rule is for base-sepolia/);
  assert.match(elsewhere.err, /--network tempo-moderato/);
  assert.doesNotMatch(elsewhere.err, /cli setup/);
  assert.equal(readFileSync(folder.rules.x402, 'utf8'), base);
});

// ---- Only a person ----

test('without a person at a terminal, or with a passphrase that is not the one, neither rule is signed', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  for (const way of WAYS) put(folder, way, WEEK);
  const before = files(folder);
  const create = ['policy', 'create', '--asset', 'OUSD', '--max-per-payment', '1', '--max-total', '2', '--destination', seller, '--expires-in', '1d', '--replace', '--network', NAMES.mpp];
  n.shop.reset();
  for (const args of [['rule', '--accept-rule'], ['rule', '--accept-rule', '--network', NAMES.mpp], ['allow', url('/stranger')], create]) {
    const nobody = await person.run(args, folder.both, { terminal: false });
    assert.deepEqual([nobody.code, nobody.typed], [2, 0], args.join(' '));
    // Said by the command itself, before it reads or shows anything. `policy create` asks for a person again where it signs.
    assert.match(nobody.err, args === create ? /^policy: policy create needs a person at a terminal/ : new RegExp(`^${args[0]}: this needs a person at a terminal`));
    assert.equal(nobody.out, '');
  }
  assert.equal(n.shop.count('look'), 0);
  for (const args of [['rule', '--accept-rule'], ['allow', url('/stranger')]]) {
    let asked = 0;
    const wrong = await person.run(args, folder.both, { secret: async () => `not the passphrase ${(asked += 1)}` });
    assert.deepEqual([wrong.code, asked], [1, 1], args.join(' '));
  }
  assert.deepEqual(files(folder), before);
  assert.deepEqual(WAYS.flatMap((way) => kept(folder, way)), []);
});

test('a rule file or a network that this terminal\'s environment moves away from what the settings file says is not signed for', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  for (const way of WAYS) put(folder, way, WEEK);
  const before = files(folder);
  const own = { LOCALAPPDATA: n.own, XDG_STATE_HOME: n.own };
  const create = ['policy', 'create', '--asset', 'OUSD', '--max-per-payment', '1', '--max-total', '2', '--destination', seller, '--expires-in', '1d', '--replace', '--network', NAMES.mpp];
  for (const [args, env, said] of [
    [['rule', '--accept-rule'], { ANCHOR_SECOND_POLICY_FILE: join(folder.dir, 'elsewhere.json') }, /ANCHOR_SECOND_POLICY_FILE is set in this terminal's environment/],
    [['allow', url('/stranger'), '--network', NAMES.mpp], { ANCHOR_SECOND_POLICY_FILE: join(folder.dir, 'elsewhere.json') }, /ANCHOR_SECOND_POLICY_FILE is set in this terminal's environment/],
    [create, { ANCHOR_SECOND_NETWORK: NAMES.x402, ANCHOR_NETWORK: NAMES.mpp }, /ANCHOR_NETWORK is set in this terminal's environment/],
  ] as Array<[string[], Record<string, string>, RegExp]>) {
    const moved = await person.run(args, folder.both, { env: { ...own, ...env } });
    assert.deepEqual([moved.code, moved.typed], [1, 0], args.join(' '));
    assert.match(moved.err, said);
  }
  assert.deepEqual(files(folder), before);
  assert.ok(!existsSync(join(folder.dir, 'elsewhere.json')));
});

// ---- policy create and policy show ----

for (const first of WAYS) {
  test(`policy, ${NAMES[first]} first: --network says which rule file, and without it that is the first network's`, async () => {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(first);
    const create = (way: Way, ...more: string[]) => ['policy', 'create', '--asset', TOKENS[way], '--max-per-payment', '10000', '--max-total', '30000', '--destination', seller, '--expires-in', '1d', '--id', `pol_by-hand-${way}`, '--replace', ...more];
    assert.equal((await person.run(create(first), settings)).code, 0);
    assert.equal(ruleIn(folder, first).id, `pol_by-hand-${first}`);
    assert.notEqual(ruleIn(folder, otherWay(first)).id, `pol_by-hand-${otherWay(first)}`);
    const second = await person.run(create(otherWay(first), '--network', NAMES[otherWay(first)]), settings);
    assert.equal(second.code, 0, second.err);
    assert.equal(ruleIn(folder, otherWay(first)).id, `pol_by-hand-${otherWay(first)}`);
    assert.ok(second.out.includes(folder.rules[otherWay(first)]), second.out);
    assert.ok((await person.run(['policy', 'show'], settings)).out.includes(`pol_by-hand-${first}`));
    for (const way of WAYS) {
      const shown = await person.run(['policy', 'show', '--network', NAMES[way]], settings);
      assert.equal(shown.code, 0, shown.err);
      assert.ok(shown.out.includes(`pol_by-hand-${way}`), shown.out);
      assert.match(shown.out, /signature +valid/);
    }
    // An address is checked against the network that is meant.
    const wrong = await person.run([...create(otherWay(first), '--network', NAMES[otherWay(first)]), '--destination', '0xSELLER'], settings);
    assert.deepEqual([wrong.code, wrong.typed], [2, 0]);
    assert.match(wrong.err, new RegExp(`is not an address on ${NAMES[otherWay(first)]}`));
  });
}

test('policy --network: a network the settings do not name, or beside a file that is named outright, is refused', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  const before = files(folder);
  const create = ['policy', 'create', '--asset', 'OUSD', '--max-per-payment', '1', '--max-total', '2', '--destination', seller, '--expires-in', '1d', '--replace'];
  for (const command of [create, ['policy', 'show']]) {
    const real = await person.run([...command, '--network', 'base-mainnet'], folder.both);
    assert.deepEqual([real.code, real.typed], [2, 0], command.join(' '));
    assert.match(real.err, /these settings name base-sepolia and tempo-moderato, and not base-mainnet/);
    const one = await person.run([...command, '--network', NAMES.x402], folder.one.mpp);
    assert.match(one.err, /these settings name tempo-moderato only, and not base-sepolia/);
  }
  assert.equal((await person.run([...create, '--out', join(folder.dir, 'x.json'), '--network', NAMES.mpp], folder.both)).code, 2);
  assert.equal((await person.run(['policy', 'show', '--policy', folder.rules.mpp, '--network', NAMES.mpp])).code, 2);
  // A folder that keeps its rule in .anchor/ and names no settings has nothing that says which network a rule is for.
  const none = await person.run([...create, '--network', NAMES.mpp]);
  assert.notEqual(none.code, 0);
  assert.equal(none.typed, 0);
  assert.deepEqual(files(folder), before);
  assert.ok(!existsSync(join(folder.dir, 'x.json')) && !existsSync(join(folder.dir, '.anchor')));
});

// ---- The line a person is sent with ----

test('what needs a new rule, or one more seller, is said with the network, by fetch and by status', REAL_PROCESS, async () => {
  for (const way of WAYS) {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(otherWay(way));
    const allow = `npx @withanchor/cli allow <url> --env .env.server --network ${NAMES[way]}`;
    const rule = `npx @withanchor/cli rule --env .env.server --network ${NAMES[way]}`;
    // Sold on this network only, so that the refusal is this network's.
    const only = way === 'x402' ? '/usdc-only' : '/ousd-only';
    const fetched = await buy(way, person, settings, only);
    assert.equal(fetched.code, 1);
    assert.ok(fetched.err.includes(allow), fetched.err);
    const status = await person.run(['status'], settings);
    assert.ok(status.out.includes(allow), status.out);
    // The line works as it stands, with the URL in it.
    const [, ...line] = allow.split(' ').slice(1);
    const signed = await person.run(line.filter((word) => word !== '--env' && word !== '.env.server').map((word) => (word === '<url>' ? url(only) : word)), settings);
    assert.equal(signed.code, 0, signed.err);
    assert.equal(ruleIn(folder, way).version, 2);
    assert.equal(ruleIn(folder, otherWay(way)).version, 1);
    // The total is used up: a new rule.
    const again = makeFolder(n);
    put(again, way, { maxTotal: '10000', maxPerPayment: '10000', allowedDestinations: [seller, stranger] });
    const buyer = personIn(n, again);
    assert.equal((await buy(way, buyer, again.first(otherWay(way)))).code, 0);
    const spent = await buy(way, buyer, again.first(otherWay(way)), only);
    assert.equal(spent.code, 1);
    assert.ok(spent.err.includes(rule), spent.err);
    assert.ok((await buyer.run(['status'], again.first(otherWay(way)))).out.includes(rule));
  }
});

test('the payment server an agent tool starts names the network in the line for a rule. Started with no settings file, it gives no line', REAL_PROCESS, async () => {
  for (const [way, path] of [['x402', '/usdc-only'], ['mpp', '/ousd-only']] as const) {
    const folder = makeFolder(n);
    // By its real name: Windows may give the folder a short one with a `~`, and a path with that is not written into a line a person runs.
    const file = join(realpathSync.native(folder.dir), '.env.of-the-tool');
    writeFileSync(file, Object.entries(folder.first(otherWay(way))).map(([name, value]) => `${name}='${value}'\n`).join(''));
    const { SystemRoot, TEMP, TMP } = process.env;
    const from = Object.fromEntries(Object.entries({ SystemRoot, TEMP, TMP, LOCALAPPDATA: n.own, XDG_STATE_HOME: n.own }).filter((one): one is [string, string] => one[1] !== undefined));
    const tool = await startServer(from, folder.dir, [CLI, 'mcp', '--env', file]);
    const line = JSON.stringify(await tool.pay(url(path), '0.02', 'order-1'));
    await tool.stop();
    assert.match(line, new RegExp(`npx @withanchor/cli allow <url> --env [^ ]*\\.env\\.of-the-tool --network ${NAMES[way]}`));

    const bare = await startServer(folder.first(otherWay(way)), folder.dir);
    const none = JSON.stringify(await bare.pay(url(path), '0.02', 'order-2'));
    await bare.stop();
    assert.match(none, /npx @withanchor\/cli status/);
    assert.doesNotMatch(none, /cli (rule|allow)/);
  }
});
