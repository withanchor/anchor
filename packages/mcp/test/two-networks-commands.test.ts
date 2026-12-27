/**
 * The programs beside the payment server that pay from the same settings,
 * on two networks: the `fetch` wrapper and `withanchor fetch`, `send`, and
 * the refund a `receipt` records. Each is a real process.
 *
 * It is here, and not beside each of them, because they share one promise
 * with the server: over the ledgers of both networks, one purchase is paid
 * once, and a ledger that belongs to a pair is not opened by itself.
 *
 * Faked: the seller, the facilitator and both chains (as RPC endpoints on
 * localhost). No network is touched.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Ledger } from '@withanchor/core';
import { openAnchor, PairedLedger, PaymentError } from '@withanchor/fetch';
import { startFacilitator, type FacilitatorServer } from '@withanchor/x402/testing';
import type { Way } from './both-kit.ts';
import { endChildren, REAL_PROCESS } from './processes.ts';
import { IDS, KILL_POINTS, makeFolder, MODERATO, NAMES, otherWay, runProgram, seller, SEPOLIA, startNetworks, startServer, WAYS, type Folder, type Networks, type Ran } from './two-networks.ts';

const CHILD = join(import.meta.dirname, 'wrapper-child.ts');
const CLI = join(import.meta.dirname, '..', '..', 'cli', 'src', 'main.ts');
const NETWORKS = { x402: SEPOLIA, mpp: MODERATO };
let n: Networks;
let relay: FacilitatorServer;
const url = (path = '/report') => n.shop.origin + path;
const locks = (ledgers: Record<Way, string>) => WAYS.filter((way) => existsSync(`${ledgers[way]}.lock`));
const wrapper = (folder: Folder, settings: Record<string, string>, intentId?: string, path?: string) => runProgram(CHILD, [JSON.stringify({ url: url(path), max: '0.02', intentId })], settings, folder.dir);
/** `withanchor <args>` with these settings in a file, as a person has them. */
const cli = (folder: Folder, settings: Record<string, string>, ...args: string[]): Promise<Ran> => {
  const file = join(folder.dir, '.env.test');
  writeFileSync(file, Object.entries({ ...settings, ANCHOR_FACILITATOR_URL: relay.url }).map(([name, value]) => `${name}='${value}'\n`).join(''));
  return runProgram(CLI, [...args, '--env', file], {}, folder.dir).ended;
};

before(async () => {
  n = await startNetworks();
  relay = await startFacilitator(n.facilitator);
});
after(() => {
  relay.close();
  n.close();
});
beforeEach(() => n.reset());
afterEach(endChildren);

for (const way of WAYS) {
  for (const point of KILL_POINTS) {
    for (const intentId of ['order-1', undefined]) {
      test(`the wrapper killed ${point.at}, paying on ${NAMES[way]} ${intentId ? 'with' : 'without'} an intent id, and run again with only the other wallet full: never two`, REAL_PROCESS, async () => {
        const folder = makeFolder(n);
        n.onlyFull(way);
        if (!intentId) n.silence(way);
        const first = wrapper(folder, folder.both, intentId);
        point.arm(n, folder, async () => {
          first.child.kill('SIGKILL');
          await first.ended;
          throw new Error('nobody is there to answer');
        });
        const stopped = await first.ended;
        assert.notEqual(stopped.code, 0, stopped.out);
        assert.equal(stopped.out, '');
        assert.equal(n.paidInAll(), point.movedByThen, stopped.err);
        assert.equal(folder.submittingOnDisk(way), !point.free, stopped.err);
        assert.equal(folder.submittingOnDisk(otherWay(way)), false);

        delete n.shop.onLook;
        delete n.shop.onPaid;
        delete n.shop.onSettled;
        n.onlyFull(otherWay(way));
        const second = await wrapper(folder, folder.both, intentId).ended;
        assert.equal(second.code, 0, second.err);
        const answer = JSON.parse(second.out) as { body?: string; refused?: string; paid?: boolean };
        if (point.free) {
          assert.match(answer.body ?? '', /the answer is 42/, second.err);
          assert.deepEqual(n.moved(), { [way]: 0, [otherWay(way)]: 1 });
        } else {
          // Its money moved or may have, and what it bought is not here.
          assert.equal(answer.paid, true, second.out);
          assert.equal(n.paidInAll(), point.movedByThen, 'nothing was sent by the second process');
          assert.equal(folder.submittingOnDisk(otherWay(way)), false);
        }
        assert.deepEqual(locks(folder.ledgers), []);
      });
    }
  }
}

test('the wrapper on two networks: a purchase paid on either is answered from that ledger, its state is known, and both ledgers are let go', async () => {
  const folder = makeFolder(n);
  for (const way of WAYS) {
    n.onlyFull(way);
    const before = n.moved()[way];
    const anchor = await openAnchor({ env: folder.both });
    const bought = await anchor.fetch(url(), { maxAmount: '0.02', intentId: `order-${way}` });
    assert.equal((await bought.json() as { report: string }).report, 'the answer is 42');
    const { reference } = bought.payment!;
    assert.equal(anchor.state(reference), folder.held(way).at(-1)!.state);
    n.onlyFull(otherWay(way));
    const looks = n.shop.requests.length;
    const again = await anchor.fetch(url(), { maxAmount: '0.02', intentId: `order-${way}` });
    assert.equal(again.payment!.reference, reference);
    assert.equal(n.shop.requests.length, looks, 'the seller was not asked anything');
    // The name belongs to that request, whichever ledger has it.
    await assert.rejects(anchor.fetch(url('/other'), { maxAmount: '0.02', intentId: `order-${way}` }), PaymentError);
    assert.equal(n.shop.requests.length, looks);
    assert.ok(await anchor.kept(reference));
    await anchor.close();
    assert.equal(anchor.state(reference), 'completed', 'the last look at the chain is at both');
    assert.equal(n.moved()[way], before + 1);
    assert.deepEqual(locks(folder.ledgers), []);
  }
});

for (const way of WAYS) {
  test(`the wrapper does not wait for the ${NAMES[way]} ledger: it says who has it, asks no seller, and leaves the other one free`, async () => {
    const folder = makeFolder(n);
    const holder = new Ledger(folder.ledgers[way], NETWORKS[way]);
    await assert.rejects(openAnchor({ env: folder.both }), (error: Error) => error.name === 'LedgerLocked' && error.message.includes(folder.ledgers[way]));
    assert.deepEqual(locks(folder.ledgers), [way]);
    holder.close();
    assert.equal(n.shop.requests.length, 0);
  });

  test(`one network on the ${NAMES[way]} ledger of a pair: the wrapper and withanchor fetch refuse, ask no seller, and say which setting is missing`, REAL_PROCESS, async () => {
    const folder = makeFolder(n);
    n.onlyFull(way);
    const anchor = await openAnchor({ env: folder.both });
    await anchor.fetch(url(), { maxAmount: '0.02', intentId: 'order-1' });
    await anchor.close();
    const asked = n.shop.requests.length;
    const before = readFileSync(folder.ledgers[otherWay(way)], 'utf8');
    for (const alone of WAYS) {
      await assert.rejects(openAnchor({ env: folder.one[alone] }), (error: Error) => error instanceof PairedLedger && /ANCHOR_SECOND_NETWORK/.test(error.message));
    }
    // The purchase is in the ledger this one does not name: it is the one that would have been paid twice.
    n.onlyFull(otherWay(way));
    const ran = await cli(folder, folder.one[otherWay(way)], 'fetch', url(), '--max', '0.02', '--intent', 'order-1');
    assert.equal(ran.code, 2, ran.err);
    assert.match(ran.err, /ANCHOR_SECOND_NETWORK/);
    assert.doesNotMatch(ran.err, /\n\s+at /);
    assert.equal(n.shop.requests.length, asked);
    assert.equal(n.paidInAll(), 1);
    assert.equal(readFileSync(folder.ledgers[otherWay(way)], 'utf8'), before);
    assert.deepEqual(locks(folder.ledgers), []);
  });
}

test('withanchor fetch on two networks pays from the wallet that can, and the server afterwards knows the purchase', REAL_PROCESS, async () => {
  const folder = makeFolder(n);
  n.onlyFull('mpp');
  const ran = await cli(folder, folder.both, 'fetch', url(), '--max', '0.02', '--intent', 'order-1');
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.out, /the answer is 42/);
  assert.deepEqual(n.moved(), { x402: 0, mpp: 1 });
  n.onlyFull('x402');
  const server = await startServer(folder.both, folder.dir);
  const answer = await server.pay(url(), '0.02', 'order-1');
  assert.equal(answer.replayed, true);
  assert.equal(answer.network, IDS.mpp);
  assert.equal(n.paidInAll(), 1);
  await server.stop();
});

test('send: one network on a ledger of a pair sends nothing; with both named it sends, and a name used in the other ledger is refused', REAL_PROCESS, async () => {
  const folder = makeFolder(n);
  n.onlyFull('mpp');
  const anchor = await openAnchor({ env: folder.both });
  await anchor.fetch(url(), { maxAmount: '0.02', intentId: 'order-1' });
  await anchor.close();
  assert.deepEqual(n.moved(), { x402: 0, mpp: 1 });
  n.onlyFull('x402');

  const alone = await cli(folder, folder.one.x402, 'send', seller, '0.01', '--intent', 'transfer-1');
  assert.equal(alone.code, 2, alone.err);
  assert.match(alone.err, /ANCHOR_SECOND_NETWORK/);
  assert.match(alone.err, /Nothing was sent/);
  assert.equal(relay.requests.length, 0);

  const used = await cli(folder, folder.both, 'send', seller, '0.01', '--intent', 'order-1');
  assert.equal(used.code, 2, used.err);
  assert.match(used.err, /already the name of a payment on tempo-moderato/);
  assert.equal(relay.requests.length, 0);
  assert.equal(n.paidInAll(), 1);

  const sent = await cli(folder, folder.both, 'send', seller, '0.01', '--intent', 'transfer-1');
  assert.equal(sent.code, 0, sent.err + sent.out);
  assert.deepEqual(n.moved(), { x402: 1, mpp: 1 });
  assert.deepEqual(locks(folder.ledgers), []);

  // The other way round: the server does not buy anything under a transfer's name, from either wallet.
  n.onlyFull('mpp');
  const server = await startServer(folder.both, folder.dir);
  const answer = await server.pay(url(), '0.02', 'transfer-1');
  assert.equal(answer.state, 'not_paid', JSON.stringify(answer));
  assert.equal(n.paidInAll(), 2);
  await server.stop();

  // While the other ledger is held, nothing is sent: what it holds could change.
  const holder = new Ledger(folder.ledgers.mpp, MODERATO);
  const held = await cli(folder, folder.both, 'send', seller, '0.01', '--intent', 'transfer-2');
  holder.close();
  assert.equal(held.code, 2, held.err);
  assert.equal(n.paidInAll(), 2);
  assert.deepEqual(locks(folder.ledgers), []);
});

test('programs that only read a ledger of a pair work with settings for one network', REAL_PROCESS, async () => {
  const folder = makeFolder(n);
  n.onlyFull('x402');
  const anchor = await openAnchor({ env: folder.both });
  const { reference } = (await anchor.fetch(url(), { maxAmount: '0.02' })).payment!;
  await anchor.close();
  const receipt = await cli(folder, folder.one.x402, 'receipt', reference);
  assert.equal(receipt.code, 0, receipt.err);
  const status = await cli(folder, folder.one.x402, 'status');
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /0\.01 USDC/);
  const checked = await runProgram(CLI, ['ledger', 'check', folder.ledgers.x402], {}, folder.dir).ended;
  assert.equal(checked.code, 0, checked.err);
});
