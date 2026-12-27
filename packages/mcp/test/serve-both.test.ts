/**
 * The payment server on two networks, as the real process an agent tool
 * starts: killed at a point of a payment and started again with the wallets
 * the other way round, started beside other servers, and standing by.
 *
 * What is counted everywhere is the transfers of both chains, added up.
 *
 * Faked: the seller, the facilitator and both chains (as RPC endpoints on
 * localhost). No network is touched.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Ledger } from '@withanchor/core';
import type { Way } from './both-kit.ts';
import { endChildren, REAL_PROCESS } from './processes.ts';
import { IDS, KILL_POINTS, makeFolder, MODERATO, NAMES, otherWay, runProgram, SEPOLIA, startNetworks, startServer, WAYS, type Networks, type Running } from './two-networks.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const NETWORKS = { x402: SEPOLIA, mpp: MODERATO };
let n: Networks;
const url = (path = '/report') => n.shop.origin + path;
const locks = (ledgers: Record<Way, string>) => WAYS.filter((way) => existsSync(`${ledgers[way]}.lock`));

before(async () => {
  n = await startNetworks();
});
after(() => n.close());
beforeEach(() => n.reset());
afterEach(endChildren);

// ---------- Killed, and started again with the wallets the other way round ----------

for (const way of WAYS) {
  for (const point of KILL_POINTS) {
    for (const intentId of ['order-1', undefined]) {
      test(`the server killed ${point.at}, paying on ${NAMES[way]} ${intentId ? 'with' : 'without'} an intent id, and started again with only the other wallet full: never two`, REAL_PROCESS, async () => {
        const folder = makeFolder(n);
        n.onlyFull(way);
        // With no id a payment that is confirmed may be bought again, so there the chain does not confirm it yet.
        if (!intentId) n.silence(way);
        const first = await startServer(folder.both, folder.dir);
        point.arm(n, folder, async () => {
          await first.kill();
          throw new Error('nobody is there to answer');
        });
        await assert.rejects(first.pay(url(), '0.02', intentId), first.log());
        assert.equal(n.paidInAll(), point.movedByThen, first.log());
        assert.equal(folder.submittingOnDisk(way), !point.free);
        assert.equal(folder.submittingOnDisk(otherWay(way)), false);

        delete n.shop.onLook;
        delete n.shop.onPaid;
        delete n.shop.onSettled;
        n.onlyFull(otherWay(way));
        const second = await startServer(folder.both, folder.dir);
        const answer = await second.pay(url(), '0.02', intentId);
        const about = `${JSON.stringify(answer)}\n${second.log()}`;
        if (point.free) {
          assert.equal(answer.network, IDS[otherWay(way)], about);
          assert.equal(answer.state, 'submitted', about);
          assert.deepEqual(n.moved(), { [way]: 0, [otherWay(way)]: 1 });
        } else {
          assert.equal(answer.network, IDS[way], about);
          assert.equal(answer.replayed, true, about);
          if (point.movedByThen === 1 && intentId) assert.equal(answer.state, 'completed', about);
          else assert.ok(answer.state === 'unknown' || answer.state === 'submitted', about);
          assert.equal(n.paidInAll(), point.movedByThen, 'nothing was sent by the second process');
          assert.equal(folder.submittingOnDisk(otherWay(way)), false);
        }
        await second.stop();
        assert.deepEqual(locks(folder.ledgers), []);
      });
    }
  }
}

// ---------- Beside other programs ----------

for (const way of WAYS) {
  test(`the ${NAMES[way]} ledger is held elsewhere: the server stands by over both, pays nothing on either, leaves the other ledger free, and pays once it can hold the two`, REAL_PROCESS, async () => {
    const folder = makeFolder(n);
    const holder = new Ledger(folder.ledgers[way], NETWORKS[way]);
    const server = await startServer(folder.both, folder.dir);
    assert.match((await server.call('quote', { url: url() })).text, /0\.01/);
    const asked = n.shop.requests.length;
    const refused = await server.pay(url(), '0.02', 'order-1');
    assert.equal(refused.state, 'not_paid');
    assert.match(refused.reason!, new RegExp(`has this ledger open, the one for ${NAMES[way]}, and .*Nothing is paid on either network without both ledgers\\.`));
    assert.equal(n.shop.requests.length, asked, 'no seller was asked');
    assert.equal(n.paidInAll(), 0);
    // The one that was free is free still, for whoever comes for it.
    const other = otherWay(way);
    assert.equal(existsSync(`${folder.ledgers[other]}.lock`), false);
    holder.close();
    const paid = await server.pay(url(), '0.02', 'order-1');
    assert.equal(paid.state, 'submitted', server.log());
    assert.equal(n.paidInAll(), 1);
    assert.deepEqual(locks(folder.ledgers), [...WAYS]);
    await server.stop();
    assert.deepEqual(locks(folder.ledgers), []);
  });
}

test('two servers started at the same moment, five times over: one pays, the other stands by, neither keeps one ledger, and one purchase is paid once', { timeout: 240_000 }, async () => {
  for (let round = 0; round < 5; round++) {
    n.reset();
    const folder = makeFolder(n);
    const servers = await Promise.all([startServer(folder.both, folder.dir), startServer(folder.both, folder.dir)]);
    const logs = () => servers.map((server) => server.log()).join('\n---\n');
    const paying = await Promise.all(servers.map((server) => server.pay(url(), '0.02', 'order-1')));
    // Both starts can fail to get the pair. At a pay one of them has to come to hold it: nobody is stuck.
    for (let more = 0; more < 5 && paying.every(({ state }) => state === 'not_paid'); more++) paying.push(await servers[more % 2]!.pay(url(), '0.02', 'order-1'));
    assert.ok(paying.some(({ state }) => state !== 'not_paid'), `${JSON.stringify(paying)}\n${logs()}`);
    assert.equal(n.paidInAll(), 1, logs());
    // Whoever holds a ledger holds both.
    const holders = WAYS.map((way) => /"pid":\s*(\d+)/.exec(readFileSync(`${folder.ledgers[way]}.lock`, 'utf8'))?.[1]);
    assert.ok(holders[0] !== undefined && holders[0] === holders[1], String(holders));
    const [writer, waiting] = String(servers[0]!.pid) === holders[0] ? servers : [servers[1]!, servers[0]!];
    await writer!.stop();
    const next = await waiting!.pay(url('/other'), '0.02', 'order-2');
    assert.equal(next.state, 'submitted', logs());
    // And it knows the purchase the other one paid.
    assert.equal((await waiting!.pay(url(), '0.02', 'order-1')).replayed, true);
    assert.equal(n.paidInAll(), 2);
    await waiting!.stop();
    assert.deepEqual(locks(folder.ledgers), []);
  }
});

for (const way of WAYS) {
  test(`taking over: the writer is killed with a payment open on ${NAMES[way]}, the wallets change places, and the one standing by asks the chain first and pays nothing twice`, REAL_PROCESS, async () => {
    const folder = makeFolder(n);
    n.onlyFull(way);
    const writer = await startServer(folder.both, folder.dir);
    const waiting = await startServer(folder.both, folder.dir);
    await waiting.says(/pays nothing, on either network/);
    KILL_POINTS[3]!.arm(n, folder, async () => {
      await writer.kill();
      throw new Error('nobody is there to answer');
    });
    await assert.rejects(writer.pay(url(), '0.02', 'order-1'));
    delete n.shop.onSettled;
    assert.equal(n.paidInAll(), 1);
    n.onlyFull(otherWay(way));
    const answer = await waiting.pay(url(), '0.02', 'order-1');
    assert.equal(answer.network, IDS[way], waiting.log());
    assert.equal(answer.state, 'completed', 'the chain was asked before anything was answered');
    assert.equal(n.paidInAll(), 1);
    assert.match(waiting.log(), /This one is now its writer/);
  });

  test(`taking over: the rule for ${NAMES[way]} is read again, and one that cannot be used leaves neither ledger held`, REAL_PROCESS, async () => {
    const folder = makeFolder(n);
    const writer = await startServer(folder.both, folder.dir);
    const waiting = await startServer(folder.both, folder.dir);
    await waiting.says(/pays nothing, on either network/);
    const good = readFileSync(folder.rules[way], 'utf8');
    const edited = JSON.parse(good) as { policy: { maxTotal: string } };
    edited.policy.maxTotal = '999000000';
    writeFileSync(folder.rules[way], JSON.stringify(edited));
    await writer.stop();
    const refused = await waiting.pay(url(), '0.02', 'order-1');
    assert.equal(refused.state, 'not_paid', JSON.stringify(refused));
    assert.match(refused.reason!, /could not take over the ledger/);
    assert.ok(refused.reason!.includes(NAMES[way]), refused.reason);
    assert.deepEqual(locks(folder.ledgers), [], 'both were let go');
    assert.equal(n.paidInAll(), 0);
    // A new rule for that network that allows less than the price: it is the one that is used.
    writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, { version: 2, maxPerPayment: '1' })));
    n.onlyFull(way);
    const under = await waiting.pay(url(), '0.02', 'order-1');
    assert.notEqual(under.state, 'submitted', JSON.stringify(under));
    assert.equal(n.paidInAll(), 0);
    writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, { version: 3 })));
    assert.equal((await waiting.pay(url(), '0.02', 'order-2')).state, 'submitted', waiting.log());
    assert.equal(n.paidInAll(), 1);
  });
}

// ---------- One network, on a ledger that belongs to a pair ----------

for (const way of WAYS) {
  test(`a one-network server on the ${NAMES[way]} ledger of a pair does not start, says which setting is missing, and the two-network one still does`, REAL_PROCESS, async () => {
    const folder = makeFolder(n);
    const both = await startServer(folder.both, folder.dir);
    for (const each of WAYS) assert.ok(existsSync(`${folder.ledgers[each]}.pair`), 'on disk before anything is paid');
    // While the pair is held it does not stand by either: it would never be right to take over.
    const early = await runProgram(MAIN, [], folder.one[way], folder.dir).ended;
    assert.notEqual(early.code, 0);
    await both.stop();
    const before = readFileSync(folder.ledgers[way], 'utf8');
    const ran = await runProgram(MAIN, [], folder.one[way], folder.dir).ended;
    assert.equal(ran.code, 1, ran.err);
    assert.match(ran.err, /ANCHOR_SECOND_NETWORK/);
    assert.ok(ran.err.includes(NAMES[otherWay(way)]), ran.err);
    // The folder's real name: a temporary folder is often reached by another one (`RUNNER~1` on Windows, `/var` on a Mac).
    assert.ok(ran.err.includes(realpathSync.native(folder.ledgers[otherWay(way)])), ran.err);
    assert.doesNotMatch(ran.err, /\n\s+at /, 'a sentence, not a stack');
    assert.equal(readFileSync(folder.ledgers[way], 'utf8'), before);
    assert.deepEqual(locks(folder.ledgers), []);
    const again = await startServer(folder.both, folder.dir);
    assert.equal((await again.pay(url(), '0.02')).state, 'submitted', again.log());
    await again.stop();
  });

  test(`a one-network server that stood by on the ${NAMES[way]} ledger does not take it over once it belongs to a pair`, REAL_PROCESS, async () => {
    const folder = makeFolder(n);
    const holder = new Ledger(folder.ledgers[way], NETWORKS[way]);
    const alone = await startServer(folder.one[way], folder.dir);
    await alone.says(/pays nothing until/);
    holder.close();
    const both = await startServer(folder.both, folder.dir);
    assert.equal((await both.pay(url(), '0.02', 'order-1')).state, 'submitted', both.log());
    await both.stop();
    const refused = await alone.pay(url(), '0.02', 'order-1');
    assert.equal(refused.state, 'not_paid');
    assert.match(refused.reason!, /could not take over the ledger/);
    // The agent is not told how the file is removed. The person's log is.
    assert.doesNotMatch(JSON.stringify(refused), /\.pair/);
    assert.match(alone.log(), /\.pair/);
    assert.equal(n.paidInAll(), 1);
    assert.equal(existsSync(`${folder.ledgers[way]}.lock`), false);
  });
}

test('a two-network server whose ledger names another partner does not start', REAL_PROCESS, async () => {
  const [folder, other] = [makeFolder(n), makeFolder(n)];
  await (await startServer(folder.both, folder.dir)).stop();
  const ran = await runProgram(MAIN, [], { ...folder.both, ANCHOR_SECOND_LEDGER_PATH: other.ledgers.mpp }, folder.dir).ended;
  assert.equal(ran.code, 1, ran.err);
  assert.ok(ran.err.includes(realpathSync.native(folder.ledgers.mpp)), ran.err);
  assert.equal(existsSync(`${other.ledgers.mpp}.pair`), false);
  assert.deepEqual([...locks(folder.ledgers), ...locks(other.ledgers)], []);
});

test('a start that was stopped between the two pair files is put right by the next two-network start', REAL_PROCESS, async () => {
  for (const missing of WAYS) {
    const folder = makeFolder(n);
    await (await startServer(folder.both, folder.dir)).stop();
    const file = `${folder.ledgers[missing]}.pair`;
    const was = readFileSync(file, 'utf8');
    rmSync(file);
    await (await startServer(folder.both, folder.dir)).stop();
    assert.equal(readFileSync(file, 'utf8'), was);
  }
});

// ---------- The start ----------

test('the start: one rule that has ended is said and the other network is paid on; both ended, or a file that cannot be used, and it does not start', REAL_PROCESS, async () => {
  const ended = { expiresAt: '2026-02-01T00:00:00Z' };
  for (const way of WAYS) {
    n.reset();
    const folder = makeFolder(n);
    writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, ended)));
    const server = await startServer(folder.both, folder.dir);
    assert.match(server.log(), new RegExp(`${NAMES[way]}: rule: it has ended`));
    const paid = await server.pay(url(), '0.02');
    assert.equal(paid.network, IDS[otherWay(way)], server.log());
    await server.stop();

    for (const bad of ['not json', JSON.stringify(folder.rule(otherWay(way))), undefined]) {
      const each = makeFolder(n);
      if (bad === undefined) rmSync(each.rules[way]);
      else writeFileSync(each.rules[way], bad);
      const ran = await runProgram(MAIN, [], each.both, each.dir).ended;
      assert.equal(ran.code, 1, ran.err);
      assert.ok(ran.err.includes(NAMES[way]) && ran.err.includes(each.rules[way]), ran.err);
      assert.deepEqual(locks(each.ledgers), []);
    }
  }
  const folder = makeFolder(n);
  for (const way of WAYS) writeFileSync(folder.rules[way], JSON.stringify(folder.rule(way, ended)));
  const ran = await runProgram(MAIN, [], folder.both, folder.dir).ended;
  assert.equal(ran.code, 1, ran.err);
  assert.match(ran.err, /have both ended/);
  assert.deepEqual(locks(folder.ledgers), []);
});

test('a second network with real funds, or beside one, does not start, and no ledger is made', REAL_PROCESS, async () => {
  for (const which of ['ANCHOR_NETWORK', 'ANCHOR_SECOND_NETWORK']) {
    const folder = makeFolder(n);
    // Its own state folder: whatever this program does wrong, it does not do it in the person's.
    const own = mkdtempSync(join(tmpdir(), 'two-networks-own-'));
    // With the first network's own refusals out of the way, so that what stops it is the second network.
    const { LEDGER_PATH: _ledger, RPC_URL: _rpc, ...settings } = folder.both;
    const given = which === 'ANCHOR_NETWORK' ? settings : folder.both;
    const ran = await runProgram(MAIN, [], { ...given, [which]: 'base-mainnet', LOCALAPPDATA: own, XDG_STATE_HOME: own }, folder.dir).ended;
    assert.equal(ran.code, 1, ran.err);
    assert.match(ran.err, /ANCHOR_SECOND_NETWORK/);
    assert.match(ran.err, /test network|real funds/);
    for (const way of WAYS) assert.equal(existsSync(folder.ledgers[way]), false);
  }
});

test('what an agent is told names both networks, over the same three tools', REAL_PROCESS, async () => {
  const folder = makeFolder(n);
  const server: Running = await startServer(folder.both, folder.dir);
  const { tools } = await server.client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['pay', 'quote', 'read']);
  const pay = tools.find(({ name }) => name === 'pay')!.description!;
  for (const word of [/one on Base/, /one on Tempo/, /never from both/]) assert.match(pay, word);
  assert.match(server.client.getInstructions()!, /MPP|Tempo/);
  assert.match(JSON.stringify(tools.find(({ name }) => name === 'pay')!.inputSchema), /The most to pay, in dollars: USDC on Base Sepolia or OUSD on Tempo Moderato, whichever wallet pays, as a decimal string/);
  await server.stop();
});
