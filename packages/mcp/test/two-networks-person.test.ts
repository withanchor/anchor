/**
 * The commands a person runs, on settings that name two networks, in either
 * order: `approve`, `wallet`, `status` and `receipt`. And `quote`, which
 * reads no settings.
 *
 * What each has to get right is which network it is speaking of. An
 * approval goes beside the rule of the network the payment is on and is good
 * for that payment only. A payment is found in whichever ledger holds it. A
 * command that cannot tell asks for `--network`, and one that only reads
 * leaves both ledgers as they are.
 *
 * Faked: the seller, the facilitator, both chains, and the person, whose
 * passphrase is made up. No network is touched.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Ledger } from '@withanchor/core';
import type { Way } from './both-kit.ts';
import { endChildren, REAL_PROCESS } from './processes.ts';
import { IDS, makeFolder, MODERATO, NAMES, otherWay, personIn, SEPOLIA, startNetworks, startServer, WAYS, type Folder, type Networks, type Person } from './two-networks.ts';

const NETWORKS = { x402: SEPOLIA, mpp: MODERATO };
const TOKENS: Record<Way, string> = { x402: 'USDC', mpp: 'OUSD' };
let n: Networks;
const url = (path = '/report') => n.shop.origin + path;
const locks = (folder: Folder) => WAYS.filter((way) => existsSync(`${folder.ledgers[way]}.lock`));
/** Both ledgers, byte for byte. */
const ledgersOf = (folder: Folder) => WAYS.map((way) => (existsSync(folder.ledgers[way]) ? readFileSync(folder.ledgers[way], 'utf8') : ''));
const approvals = (rule: string) => (existsSync(join(dirname(rule), 'approvals')) ? readdirSync(join(dirname(rule), 'approvals')) : []);

before(async () => {
  n = await startNetworks();
});
after(() => n.close());
beforeEach(() => n.reset());
afterEach(endChildren);

/** A folder whose rules are each in a folder of their own, so that what is written beside one is not beside the other. */
function apart(): Folder {
  const folder = makeFolder(n);
  for (const way of WAYS) {
    const to = join(folder.dir, `rule-${way}`, 'policy.json');
    mkdirSync(dirname(to));
    renameSync(folder.rules[way], to);
    folder.one[way].POLICY_FILE = folder.rules[way] = to;
  }
  return folder;
}

/** Buy with only this wallet full, so that this network is where it is paid or refused. */
async function buy(way: Way, person: Person, settings: Record<string, string>, path = '/report', ...more: string[]) {
  n.onlyFull(way);
  const ran = await person.run(['fetch', url(path), '--max', '0.02', ...more], settings);
  n.reset();
  return ran;
}

// ---- approve ----

for (const first of WAYS) {
  for (const way of WAYS) {
    for (const intent of [[], ['--intent', 'order-1']]) {
      test(`approve, ${NAMES[first]} first: a payment refused on ${NAMES[way]} ${intent.length ? 'with' : 'without'} an intent id is approved, and then paid there, once`, async () => {
        const folder = apart();
        const person = personIn(n, folder);
        const settings = folder.first(first);
        for (const each of WAYS) writeFileSync(folder.rules[each], JSON.stringify(folder.rule(each, { approveAbove: '5000' })));
        n.onlyFull(way);
        const before = n.moved();
        const refused = await person.run(['fetch', url(), '--max', '0.02', ...intent], settings);
        assert.equal(refused.code, 1, refused.err);
        const { id, state } = folder.held(way).at(-1)!;
        assert.equal(state, 'rejected');
        assert.deepEqual(folder.held(otherWay(way)), []);
        assert.ok(refused.err.includes(`npx @withanchor/cli approve ${id}`), refused.err);

        const ledgers = ledgersOf(folder);
        const approved = await person.run(['approve', id], settings);
        assert.equal(approved.code, 0, approved.err);
        // Said before the passphrase is asked for: how much, of what, on which network, under which rule.
        assert.match(approved.before, new RegExp(`^  pay +0\\.01 ${TOKENS[way]} `, 'm'));
        assert.match(approved.before, new RegExp(`^  on +${NAMES[way]}, a test network$`, 'm'));
        assert.ok(approved.before.includes(folder.rule(way).policy.id), approved.before);
        assert.equal(approved.typed, 1);
        assert.deepEqual([approvals(folder.rules[way]).length, approvals(folder.rules[otherWay(way)]).length], [1, 0]);
        const { approval } = JSON.parse(readFileSync(join(dirname(folder.rules[way]), 'approvals', approvals(folder.rules[way])[0]!), 'utf8')) as { approval: { network: string } };
        assert.equal(approval.network, IDS[way]);
        assert.deepEqual(ledgersOf(folder), ledgers, 'an approval writes nothing in a ledger');
        assert.deepEqual(n.moved(), before);

        const paid = await person.run(['fetch', url(), '--max', '0.02', ...intent], settings);
        assert.equal(paid.code, 0, paid.err);
        assert.match(paid.out, /the answer is 42/);
        assert.deepEqual(n.moved(), { ...before, [way]: before[way] + 1 });
        // Good for one payment: another purchase of the same thing is refused again, and so is it from the other wallet.
        for (const only of WAYS) {
          n.onlyFull(only);
          assert.equal((await person.run(['fetch', url(), '--max', '0.02', '--intent', `another-${only}`], settings)).code, 1);
        }
        assert.equal(n.paidInAll(), 1);
        assert.deepEqual(locks(folder), []);
      });
    }
  }
}

test('approve, asked of the real payment server: the command it names to a person for the second network works there', REAL_PROCESS, async () => {
  const folder = makeFolder(n);
  for (const way of WAYS) writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, { approveAbove: '5000' })));
  n.onlyFull('mpp');
  const server = await startServer(folder.both, folder.dir);
  const refused = await server.pay(url(), '0.02', 'order-1');
  assert.equal(refused.state, 'rejected');
  const id = /npx @withanchor\/cli approve ([0-9a-f-]{36})/.exec(JSON.stringify(refused))?.[1];
  assert.ok(id, JSON.stringify(refused));
  const approved = await personIn(n, folder).run(['approve', id], folder.both);
  assert.equal(approved.code, 0, approved.err);
  const paid = await server.pay(url(), '0.02', 'order-1');
  assert.equal(paid.network, IDS.mpp, JSON.stringify(paid));
  assert.deepEqual(n.moved(), { x402: 0, mpp: 1 });
  await server.stop();
});

/** Give the refused payment in one ledger the id of the refused payment in the other. */
function sameId(folder: Folder): string {
  const [id, other] = WAYS.map((way) => folder.held(way).at(-1)!.id) as [string, string];
  writeFileSync(folder.ledgers.mpp, readFileSync(folder.ledgers.mpp, 'utf8').replaceAll(other, id));
  return id;
}

test('one id in both ledgers: approve and receipt ask which network is meant, and --network says it', async () => {
  const folder = apart();
  const person = personIn(n, folder);
  for (const way of WAYS) {
    writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, { approveAbove: '5000' })));
    const refused = await buy(way, person, folder.both, '/report', '--intent', way);
    assert.equal(refused.code, 1, refused.err);
  }
  const id = sameId(folder);
  for (const command of ['approve', 'receipt']) {
    const which = await person.run([command, id], folder.both);
    assert.equal(which.code, 2, which.err);
    assert.match(which.err, /in both ledgers.*--network base-sepolia or --network tempo-moderato/);
    assert.equal(which.typed, 0);
    assert.equal(which.out, '');
  }
  assert.deepEqual(WAYS.map((way) => approvals(folder.rules[way]).length), [0, 0]);
  for (const way of WAYS) {
    const approved = await person.run(['approve', id, '--network', NAMES[way]], folder.both);
    assert.equal(approved.code, 0, approved.err);
    assert.match(approved.before, new RegExp(`^  on +${NAMES[way]},`, 'm'));
    assert.equal(approvals(folder.rules[way]).length, 1);
    const receipt = await person.run(['receipt', id, '--network', NAMES[way]], folder.both);
    assert.match(receipt.err, /is rejected\. No money was paid for it/);
  }
});

test('approve and receipt: a payment that is in neither ledger, or is not on the network named, or may be in a ledger that cannot be read', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  for (const way of WAYS) writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, { approveAbove: '15000' })));
  // No ledger at all yet.
  for (const command of ['approve', 'receipt']) {
    const none = await person.run([command, 'none'], folder.both);
    assert.equal(none.code, 1);
    for (const way of WAYS) assert.ok(none.err.includes(folder.ledgers[way]), none.err);
  }
  assert.equal((await buy('mpp', person, folder.both)).code, 0);
  const { id } = folder.held('mpp')[0]!;
  for (const command of ['approve', 'receipt']) {
    const elsewhere = await person.run([command, id, '--network', 'base-sepolia'], folder.both);
    assert.equal(elsewhere.code, 1);
    assert.match(elsewhere.err, /no payment/);
    const other = await person.run([command, id, '--network', 'base-mainnet'], folder.both);
    assert.equal(other.code, 2, other.err);
    assert.match(other.err, /these settings name base-sepolia and tempo-moderato, and not base-mainnet/);
  }
  writeFileSync(folder.ledgers.x402, 'not a ledger\n');
  for (const command of ['approve', 'receipt']) {
    const unsure = await person.run([command, id], folder.both);
    assert.equal(unsure.code, 1, unsure.err);
    assert.ok(unsure.err.includes(folder.ledgers.x402), unsure.err);
    assert.match(unsure.err, /--network tempo-moderato/);
    assert.equal(unsure.out, '');
  }
  const named = await person.run(['receipt', id, '--network', 'tempo-moderato'], folder.both);
  assert.equal(named.code, 0, named.err);
});

test('with settings for one network, --network may name that one and no other', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  for (const args of [['status'], ['wallet'], ['receipt', 'none'], ['approve', 'none']]) {
    const same = await person.run([...args, '--network', 'tempo-moderato'], folder.one.mpp);
    assert.deepEqual(same, { ...(await person.run(args, folder.one.mpp)) });
    const other = await person.run([...args, '--network', 'base-sepolia'], folder.one.mpp);
    assert.equal(other.code, 2);
    assert.match(other.err, new RegExp(`^${args[0]}: these settings name tempo-moderato only, and not base-sepolia`));
    assert.equal(other.out, '');
  }
});

// ---- wallet ----

for (const first of WAYS) {
  test(`wallet, ${NAMES[first]} first: both balances under one address, each held against its own level`, async () => {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(first);
    n.onlyFull('mpp');
    const { code, out } = await person.run(['wallet'], settings);
    assert.equal(code, 0, out);
    const [one, two] = out.split('\n');
    const says = { x402: 'refill     YES on base-sepolia: the wallet holds 0 USDC', mpp: 'refill     NO on tempo-moderato: the wallet holds 1000 OUSD' };
    assert.ok(one!.startsWith(says[first]) && two!.startsWith(says[otherWay(first)]), out);
    assert.equal(out.match(/0x[0-9a-fA-F]{40} {2}\(a test wallet\)/g)?.length, 1, 'one address, said once');
    assert.match(out, /It is the same address on Base and on Tempo/);

    // The level of one is not the level of the other, and each names the setting it came from.
    const levels = await person.run(['wallet'], { ...settings, ANCHOR_SECOND_REFILL_BELOW: '2000' });
    assert.match(levels.out, new RegExp(`${NAMES[first]}[^]*below 0\\.1 ${TOKENS[first]}: five payments[^]*${NAMES[otherWay(first)]}[^]*below 2000 ${TOKENS[otherWay(first)]}: the level your settings set \\(ANCHOR_SECOND_REFILL_BELOW\\)`));
    const own = await person.run(['wallet'], { ...settings, ANCHOR_REFILL_BELOW: '0' });
    assert.match(own.out, new RegExp(`${NAMES[first]}[^]*never: your settings ask for none \\(ANCHOR_REFILL_BELOW is 0\\)[^]*${NAMES[otherWay(first)]}[^]*below 0\\.1 ${TOKENS[otherWay(first)]}: five payments`));

    const json = JSON.parse((await person.run(['wallet', '--json'], settings)).out) as { wallets: Array<{ network: string; holds: string; needs_refill: boolean }> };
    assert.deepEqual(json.wallets.map(({ network, holds, needs_refill }) => [network, holds, needs_refill]), [first, otherWay(first)].map((way) => (way === 'mpp' ? [NAMES.mpp, '1000', false] : [NAMES.x402, '0', true])));
    const narrowed = await person.run(['wallet', '--network', NAMES[otherWay(first)]], settings);
    assert.ok(!narrowed.out.includes(`on ${NAMES[first]}`), narrowed.out);
    assert.ok(narrowed.out.includes(`on ${NAMES[otherWay(first)]}`), narrowed.out);
    assert.deepEqual(ledgersOf(folder), ['', '']);
  });
}

test('wallet --wait ends when either wallet has money; with --network, when that one has', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  for (const way of WAYS) {
    n.onlyFull('x402');
    n.base.rpc.balances.clear();
    const arrives = { pause: async () => n.onlyFull(way) };
    const came = await person.run(['wallet', '--wait', '1'], folder.both, arrives);
    assert.equal(came.code, 0, came.out);
    assert.match(came.out, new RegExp(`^arrived    1000 ${TOKENS[way]} on ${NAMES[way]}:`, 'm'));

    n.base.rpc.balances.clear();
    n.tempo.balances.clear();
    const elsewhere = await person.run(['wallet', '--wait', '1', '--network', NAMES[otherWay(way)]], folder.both, arrives);
    assert.equal(elsewhere.code, 1);
    assert.match(elsewhere.out, /^gave up /m);
  }
});

// ---- status ----

for (const first of WAYS) {
  test(`status, ${NAMES[first]} first: both rules, both totals and both ledgers, one signer, and what waits for the person on either`, async () => {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(first);
    writeFileSync(folder.rules.x402, JSON.stringify(folder.rule('x402', { maxTotal: '500000' })));
    assert.equal((await buy('x402', person, settings)).code, 0);
    writeFileSync(folder.rules.mpp, JSON.stringify(folder.rule('mpp', { maxTotal: '700000', approveAbove: '5000' })));
    assert.equal((await buy('mpp', person, settings, '/other')).code, 1);
    const ledgers = ledgersOf(folder);

    const { code, out } = await person.run(['status'], settings);
    assert.equal(code, 0);
    const at = (what: string) => (out.includes(what) ? out.indexOf(what) : assert.fail(`${what} is not in:\n${out}`));
    // In the settings' order, each network with everything that is its own below it.
    const parts = { x402: out.slice(at(`network    ${NAMES.x402}`)), mpp: out.slice(at(`network    ${NAMES.mpp}`)) };
    assert.ok(at(`network    ${NAMES[first]}`) < at(`network    ${NAMES[otherWay(first)]}`));
    const part = (way: Way) => parts[way].slice(0, parts[way].indexOf('\n\n'));
    assert.match(part('x402'), /spent      0\.01 USDC of 0\.5 USDC under this rule; 0\.49 USDC left/);
    assert.match(part('mpp'), /spent      0 OUSD of 0\.7 OUSD under this rule; 0\.7 OUSD left/);
    for (const way of WAYS) {
      assert.ok(part(way).includes(folder.rule(way).policy.id));
      assert.ok(part(way).includes(folder.ledgers[way]));
      assert.ok(!part(way).includes(TOKENS[otherWay(way)]), part(way));
    }
    assert.match(part('mpp'), new RegExp(`WAITING FOR YOU: 0\\.01 OUSD[^]*approve ${folder.held('mpp')[0]!.id}`));
    assert.doesNotMatch(part('x402'), /WAITING/);
    assert.equal(out.match(/^signer /gm)?.length, 1);
    assert.equal(out.match(/^wallet /gm)?.length, 2);
    assert.match(out, /holds 1000 USDC on base-sepolia/);
    assert.match(out, /holds 1000 OUSD on tempo-moderato/);
    assert.equal(out.match(/^alerts /gm)?.length, 1);
    assert.deepEqual(ledgersOf(folder), ledgers);

    const narrowed = await person.run(['status', '--network', NAMES.mpp], settings);
    assert.match(narrowed.out, /tempo-moderato/);
    assert.doesNotMatch(narrowed.out, /base-sepolia|USDC/);
  });
}

test('status shows the rest when the rule or the ledger of one network cannot be read', async () => {
  const folder = makeFolder(n);
  const person = personIn(n, folder);
  assert.equal((await buy('mpp', person, folder.both)).code, 0);
  writeFileSync(folder.rules.x402, '{');
  writeFileSync(folder.ledgers.x402, 'not a ledger\n');
  const { code, out } = await person.run(['status'], folder.both);
  assert.equal(code, 0);
  assert.match(out, /rule       none that can be read/);
  assert.match(out, /cannot be read[^]*ledger check/);
  assert.match(out, /spent      0\.01 OUSD of 1 OUSD/);
});

test('status: a rule that has ended and was changed after it was signed is signed again for its own network', async () => {
  for (const way of WAYS) {
    const folder = makeFolder(n);
    const signed = folder.rule(way, { expiresAt: '2026-02-01T00:00:00Z' });
    writeFileSync(folder.rules[way], JSON.stringify({ ...signed, policy: { ...signed.policy, maxTotal: '9000000' } }));
    const { code, out } = await personIn(n, folder).run(['status'], folder.both);
    assert.equal(code, 0);
    const lines = out.split('\n').filter((line) => line.includes('policy create'));
    assert.ok(lines.length > 0, out);
    for (const line of lines) assert.match(line, new RegExp(`policy create --network ${NAMES[way]}`));
  }
});

// ---- receipt ----

for (const first of WAYS) {
  test(`receipt, ${NAMES[first]} first: a payment in either ledger, by its id and by its transaction`, async () => {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(first);
    for (const way of WAYS) assert.equal((await buy(way, person, settings, '/report', '--intent', way)).code, 0);
    const ledgers = ledgersOf(folder);
    for (const way of WAYS) {
      const payment = folder.held(way)[0]!;
      assert.equal(payment.state, 'completed');
      for (const asked of [payment.id, payment.verifiedRef!]) {
        const { code, out, err } = await person.run(['receipt', asked], settings);
        assert.equal(code, 0, err);
        assert.match(out, new RegExp(`^amount +0\\.01 ${TOKENS[way]} on ${NAMES[way]} `, 'm'));
        assert.ok(out.includes(payment.id));
      }
    }
    assert.deepEqual(ledgersOf(folder), ledgers);
  });

  test(`receipt --refund, ${NAMES[first]} first: a refund of a Base payment is recorded in Base's ledger, with both held; of a Tempo payment none is looked for`, async () => {
    const folder = makeFolder(n);
    const person = personIn(n, folder);
    const settings = folder.first(first);
    for (const way of WAYS) assert.equal((await buy(way, person, settings, '/report', '--intent', way)).code, 0);
    const payment = folder.held('x402')[0]!;
    n.base.rpc.latest = n.base.rpc.finalized += 1;
    const back = n.base.rpc.transfer(n.base.rpc.finalized, { from: payment.request.destination, to: String(payment.providerContext!.payer), value: payment.request.amount });
    const [base, tempo] = ledgersOf(folder);

    // While another program holds either ledger the refund is shown, and is not recorded.
    for (const way of WAYS) {
      const holder = new Ledger(folder.ledgers[way], NETWORKS[way]);
      const shown = await person.run(['receipt', payment.id, '--refund', back], settings);
      holder.close();
      assert.equal(shown.code, 0, shown.err);
      assert.match(shown.out, /NOT RECORDED/);
      assert.deepEqual(ledgersOf(folder), [base, tempo]);
    }

    const recorded = await person.run(['receipt', payment.id, '--refund', back], settings);
    assert.equal(recorded.code, 0, recorded.err);
    assert.match(recorded.out, /^REFUNDED: 0\.01 USDC came back/m);
    assert.ok(recorded.err.includes(`recorded in the ledger ${folder.ledgers.x402}`), recorded.err);
    assert.equal(folder.held('x402')[0]!.refund?.transaction, back);
    const [after, untouched] = ledgersOf(folder);
    assert.ok(after!.startsWith(base!));
    assert.equal(after!.slice(base!.length).trimEnd().split('\n').length, 1, 'one line');
    assert.equal(untouched, tempo);
    assert.deepEqual(locks(folder), []);

    const over = await person.run(['receipt', folder.held('mpp')[0]!.id, '--refund', back], settings);
    assert.equal(over.code, 2);
    assert.match(over.err, /tempo-moderato is paid on over MPP/);
    assert.deepEqual(ledgersOf(folder), [after, untouched]);
  });
}

// ---- quote ----

test('quote: both test networks\' prices from one request, one network with --network, and only the one a seller sells on', async () => {
  const person = personIn(n, makeFolder(n));
  const moved = n.moved();
  const blocks = { x402: [/^price {6}0\.01 USDC \(10000 in the smallest unit\)$/m, /^network {4}base-sepolia /m], mpp: [/^price {6}0\.01 OUSD \(10000 in the smallest unit\)$/m, /^network {4}tempo-moderato /m] };
  for (const [path, more, ways] of [
    ['/report', [], ['x402', 'mpp']], ['/usdc-only', [], ['x402']], ['/ousd-only', [], ['mpp']],
    ['/report', ['--network', NAMES.x402], ['x402']], ['/report', ['--network', NAMES.mpp], ['mpp']],
  ] as Array<[string, string[], Way[]]>) {
    n.shop.reset();
    const asked = await person.run(['quote', url(path), ...more]);
    const what = `${path} ${more.join(' ')}: ${asked.out}${asked.err}`;
    assert.equal(asked.code, 0, what);
    assert.equal(n.shop.count('look'), 1, what);
    for (const way of WAYS) for (const line of blocks[way]) assert.equal(line.test(asked.out), ways.includes(way), what);
    // Each block whole by itself, and one last line.
    assert.equal(asked.out.split('\n\n').length, ways.length, what);
    assert.equal(asked.out.split('Nothing was paid.').length, 2, what);
    assert.ok(asked.out.endsWith('Nothing was paid.'), what);
  }
  // Sold on neither, said once when both say the same.
  n.shop.reset();
  const free = await person.run(['quote', url('/not-there')]);
  assert.deepEqual([free.code, free.out, n.shop.count('look')], [1, '', 1], free.err);
  assert.equal(free.err.match(/HTTP 404/g)?.length, 1, free.err);
  assert.equal((await person.run(['quote', url('/ousd-only'), '--network', NAMES.x402])).code, 1);
  assert.deepEqual(n.moved(), moved);
});
