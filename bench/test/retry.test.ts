/**
 * Anchor's payer making a payment again, and when it must not.
 *
 * Asked for the same payment a second time, the payer makes a new one only
 * if its ledger shows the last one as failed on the chain's evidence. It
 * makes three in all and no more. While the chain has not ruled, and once a
 * payment has completed, asking again sends nothing.
 *
 * Real in these tests: the payer is a separate process and is really killed;
 * it writes a real ledger file and reads the chain over JSON-RPC. Faked: the
 * facilitator and the chain. Waiting out an authorisation is the fake chain's
 * clock moved on an hour, and the payer's clock with it.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';
import { Ledger, type Payment } from '@withanchor/core';
import { networkNamed, nonceFor } from '@withanchor/x402';
import { runPayment } from '../supervisor.ts';
import { PRICE, startWorld, type World, type WorldFault } from '../world.ts';

const ANCHOR = fileURLToPath(new URL('../anchor.ts', import.meta.url));
const TESTNET = networkNamed('base-sepolia');
const key = generatePrivateKey(); // A throwaway wallet for the fake chain.
const home = mkdtempSync(join(tmpdir(), 'anchor-retry-'));

let world: World;
before(async () => {
  world = await startWorld({ lanes: 1 });
});
after(() => world.close());

/** One intended payment with a ledger of its own, and a way to ask for it as often as wanted. */
function intent(name: string) {
  const ledger = join(home, `${name}.ledger.jsonl`);
  const lane = world.lanes[0]!;
  return {
    /** Ask the payer for this payment. The budget is one payment's worth, however often it is asked. */
    async ask(fault: WorldFault = 'none', pauseAt?: string) {
      lane.begin(fault);
      const outcome = await runPayment(lane, (life) => ({
        script: ANCHOR,
        args: ['--ledger', ledger, '--url', lane.url, '--pay-to', world.payTo, '--amount', PRICE, '--intent', name, '--budget', PRICE, ...(pauseAt && life === 1 ? ['--pause-at', pauseAt] : [])],
        env: { EVM_PRIVATE_KEY: key, RPC_URL: world.rpcUrl, BENCH_CLOCK_AHEAD_S: String(world.chain.ahead) },
        ledger: { path: ledger, network: TESTNET },
      }));
      return { said: outcome.result, kills: outcome.lives.filter((life) => life.killed).length, transfers: [...lane.transfers] };
    },
    payments: (): Payment[] => Ledger.read(ledger, TESTNET),
  };
}

/** Wait out every authorisation signed so far. */
const wait = () => world.chain.skip(3600);
const endedBy = (payment: Payment) => payment.history.filter((event) => event.kind === undefined).at(-1)!;

test('a payment the chain has not ruled on is not made again, however often it is asked for', async () => {
  const payment = intent('not-yet');
  // Killed with the intent on disk and nothing sent. Started again at once: the authorisation has not expired.
  const first = await payment.ask('none', 'intent');
  assert.equal(first.kills, 1);
  assert.match(first.said, /^unknown, nothing sent/);
  const second = await payment.ask();
  assert.match(second.said, /^unknown, nothing sent/);

  assert.deepEqual(payment.payments().map((made) => [made.request.idempotencyKey, made.state]), [['not-yet', 'unknown']]);
  assert.equal(first.transfers.length + second.transfers.length, 0);
});

test('once the chain shows it failed, asking again makes one new payment under a new key, and asking after that sends nothing', async () => {
  const payment = intent('made-again');
  await payment.ask('none', 'intent');
  wait();

  const again = await payment.ask();
  assert.match(again.said, /^submitted, attempt 2$/);
  assert.equal(again.transfers.length, 1, 'the second attempt moved the money, once');

  const [failed, made] = payment.payments();
  assert.deepEqual([failed!.request.idempotencyKey, failed!.state], ['made-again', 'failed']);
  assert.equal(endedBy(failed!).source, 'verified', 'the first attempt was ended by the chain, not by a guess');
  assert.equal(made!.request.idempotencyKey, 'made-again#2');
  assert.equal(again.transfers[0]!.nonce, nonceFor(made!.id), 'the transfer is the second attempt\'s');

  wait();
  const third = await payment.ask();
  assert.match(third.said, /^completed, attempt 2, nothing sent/);
  assert.equal(third.transfers.length, 0);
  assert.deepEqual(payment.payments().map((p) => p.state), ['failed', 'completed']);
});

test('three attempts are made and no more, and all three fit a budget of one payment', async () => {
  const payment = intent('three');
  // Each time the facilitator says it settled and makes no transfer, and each time the chain later shows that.
  assert.match((await payment.ask('no-transfer')).said, /^submitted$/);
  wait();
  assert.match((await payment.ask('no-transfer')).said, /^submitted, attempt 2$/);
  wait();
  assert.match((await payment.ask('no-transfer')).said, /^submitted, attempt 3$/);
  wait();

  const fourth = await payment.ask();
  assert.match(fourth.said, /^failed, attempt 3, nothing sent/);
  assert.equal(fourth.transfers.length, 0);
  const made = payment.payments();
  assert.deepEqual(made.map((p) => p.request.idempotencyKey), ['three', 'three#2', 'three#3']);
  assert.ok(made.every((p) => p.state === 'failed' && endedBy(p).source === 'verified'));
  assert.equal(new Set(made.map((p) => nonceFor(p.id))).size, 3, 'each attempt is a payment of its own, with its own nonce');
});

test('a payment that completed is never made again', async () => {
  const payment = intent('paid-once');
  // Killed once the payment had settled. Its next life learns from the chain that it was paid.
  const first = await payment.ask('kill-after-send');
  assert.equal(first.kills, 1);
  assert.match(first.said, /^completed, nothing sent/);
  wait();
  const later = await payment.ask();
  assert.match(later.said, /^completed, nothing sent/);

  assert.deepEqual(payment.payments().map((p) => [p.request.idempotencyKey, p.state]), [['paid-once', 'completed']]);
  assert.equal(first.transfers.length + later.transfers.length, 1);
});
