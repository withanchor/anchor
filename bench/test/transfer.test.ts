/**
 * A transfer, killed at every point on its way, and a seeded run of transfers
 * through every fault: the chaos run.
 *
 * What is shown: whatever a transfer's process is killed doing, the lives
 * after it reach the state the chain shows, and no life sends a signed
 * authorisation a second time. Across the chaos run, every transfer asked
 * for is made exactly once: no duplicate, nothing paid and not recorded,
 * nothing recorded and not paid, nothing left open.
 *
 * Real in these tests: the payer (transfer.ts) is a separate process and
 * every kill is a real kill; it writes a real ledger file, talks HTTP to a
 * facilitator's `/settle` on localhost and reads the chain over JSON-RPC.
 * Counts come from the fake chain's own record of the transfers it made.
 *
 * Faked: the facilitator and the chain. Waiting out an authorisation is the
 * fake chain's clock moved on an hour, and the payer's clock with it. No
 * network is touched, and nothing here says how PayAI, x402.org or Base
 * Sepolia behave.
 */
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger, NEEDS_RECOVERY, type Payment, type State } from '@withanchor/core';
import { networkNamed, nonceFor, TRANSFER_RESOURCE } from '@withanchor/x402';
import { FakeFacilitator, NETWORK, startFacilitator, type FacilitatorServer } from '@withanchor/x402/testing';
import { spread } from '../schedule.ts';
import { runLife, type Life } from '../supervisor.ts';
import { BenchChain } from '../world.ts';

const PAYER = fileURLToPath(new URL('../transfer.ts', import.meta.url));
const TESTNET = networkNamed('base-sepolia');
const AMOUNT = '10000'; // 0.01 USDC
// Nobody holds a key for this address and nothing real is ever sent to it.
const RECIPIENT = '0x00000000000000000000000000000000000B0b01';
const home = mkdtempSync(join(tmpdir(), 'anchor-transfer-'));

/**
 * Something the facilitator's side does to one transfer. Each takes effect
 * once, on the first `/settle` request after it is armed.
 *
 *   kill-received-dropped  the payer is killed once the facilitator has its
 *                          request, and the facilitator then drops it
 *   kill-received-late     the same, and the facilitator settles it afterwards
 *   kill-executed          the payer is killed once the facilitator has
 *                          settled, before it answers
 *   refused                answered HTTP 200 with no success and no
 *                          transaction, as PayAI answered on 2026-12-12
 *   says-settled           answered with a success and a transaction hash,
 *                          and no transfer is made
 *   answer-lost            settled, and the connection is cut with no answer
 *   hangs-unsent           never settled and never answered
 *   hangs-sent             settled and never answered
 *   pending                settled, and answered "settlement_pending" with
 *                          the transaction
 *   error-unsent           answered HTTP 500, and nothing is settled
 *   redirect               answered with a redirect, and nothing is settled
 */
type WorldFault = 'none' | 'kill-received-dropped' | 'kill-received-late' | 'kill-executed' | 'refused' | 'says-settled' | 'answer-lost' | 'hangs-unsent' | 'hangs-sent' | 'pending' | 'error-unsent' | 'redirect';

class FaultyFacilitator extends FakeFacilitator {
  /** Say it settled, with a transaction hash, and make no transfer. */
  noTransfer = false;
  override async settle(payload: any) {
    if (!this.noTransfer) return super.settle(payload);
    this.settleCalls += 1;
    return { success: true, transaction: `0x${'0'.repeat(64)}`, network: NETWORK, payer: payload.payload.authorization.from };
  }
}

/** One wallet, one ledger, one facilitator and one chain: everything a run of transfers needs, shared with no other. */
class Scene {
  readonly chain: BenchChain;
  readonly facilitator: FaultyFacilitator;
  readonly relay: FacilitatorServer;
  readonly ledger: string;
  /** The payer process alive now, if there is one. The supervisor sets it. */
  payer?: ChildProcess;
  /** Every life any payer has had here, in order. */
  readonly lives: Life[] = [];
  /** Set while the facilitator still has work in hand for a payer it has killed. */
  private busy?: Promise<void>;
  private readonly key = generatePrivateKey(); // A throwaway wallet for the fake chain.
  private readonly budget: string;

  private constructor(name: string, chain: BenchChain, facilitator: FaultyFacilitator, relay: FacilitatorServer, transfers: number) {
    this.chain = chain;
    this.facilitator = facilitator;
    this.relay = relay;
    this.ledger = join(home, `${name}.ledger.jsonl`);
    // Exactly what the transfers asked for cost, however many attempts each takes.
    this.budget = String(BigInt(transfers) * BigInt(AMOUNT));
  }

  static async start(name: string, transfers = 1): Promise<Scene> {
    const chain = await new BenchChain().start();
    const facilitator = new FaultyFacilitator(chain);
    const scene = new Scene(name, chain, facilitator, await startFacilitator(facilitator), transfers);
    chain.rpc.balances.set(privateKeyToAccount(scene.key).address.toLowerCase(), 10n ** 12n);
    return scene;
  }

  /** Arm one fault for the next `/settle` request, and clear whatever was armed before. */
  begin(fault: WorldFault): void {
    const { facilitator, relay } = this;
    facilitator.mode = 'ok';
    facilitator.noTransfer = false;
    delete relay.answer;
    delete relay.at;
    const onceAt = (when: 'received' | 'executed', act: () => void | Promise<void>) => {
      relay.at = async (point) => {
        if (point !== when) return;
        delete relay.at;
        await act();
      };
    };
    const cut = () => {
      throw new Error('the facilitator drops the connection');
    };
    if (fault === 'kill-received-dropped') onceAt('received', async () => (await this.killPayer(), cut()));
    if (fault === 'kill-received-late') {
      // The facilitator goes on to settle once the payer is dead. A life is
      // not over, for the test, until it has.
      let settled!: () => void;
      this.busy = new Promise<void>((resolve) => (settled = resolve));
      relay.at = async (point) => {
        if (point === 'received') return this.killPayer();
        delete relay.at;
        settled();
      };
    }
    if (fault === 'kill-executed') onceAt('executed', () => this.killPayer());
    if (fault === 'answer-lost') onceAt('executed', cut);
    if (fault === 'says-settled') facilitator.noTransfer = true;
    if (fault === 'hangs-unsent') facilitator.mode = 'hang_before_execute';
    if (fault === 'hangs-sent') facilitator.mode = 'hang_after_execute';
    if (fault === 'pending') facilitator.mode = 'pending';
    if (fault === 'refused') {
      facilitator.mode = 'refuse';
      facilitator.refuseReason = 'batch_send_failed:stale_pending_nonce';
    }
    if (fault === 'error-unsent') relay.answer = { status: 500, body: '{"error":"internal"}' };
    if (fault === 'redirect') relay.answer = { status: 307, body: '', headers: { location: `${relay.url}/settle` } };
  }

  /** Kill the payer process outright and wait until it is gone. */
  private async killPayer(): Promise<void> {
    const child = this.payer;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = once(child, 'exit');
    child.kill('SIGKILL');
    await gone;
  }

  /** One life of the payer: to send the transfer for `intent`, or only to recover. */
  async life(intent: string | undefined, how: { recover?: boolean; pauseAt?: string } = {}): Promise<Life> {
    const args = ['--ledger', this.ledger, '--facilitator', this.relay.url];
    if (how.recover) args.push('--recover');
    else args.push('--to', RECIPIENT, '--amount', AMOUNT, '--budget', this.budget);
    if (intent !== undefined) args.push('--intent', intent);
    if (how.pauseAt !== undefined) args.push('--pause-at', how.pauseAt);
    const env = { EVM_PRIVATE_KEY: this.key, RPC_URL: this.chain.rpc.url, BENCH_CLOCK_AHEAD_S: String(this.chain.ahead), BENCH_HTTP_TIMEOUT_MS: '1500' };
    const life = await runLife(this, { script: PAYER, args, env, ledger: { path: this.ledger, network: TESTNET } });
    this.lives.push(life);
    if (life.killed && this.busy) {
      await this.busy;
      this.busy = undefined;
    }
    return life;
  }

  /** Wait out every authorisation signed so far. */
  wait(): void {
    this.chain.skip(3600);
  }

  payments(): Payment[] {
    return Ledger.read(this.ledger, TESTNET);
  }

  /** The nonce of the authorisation each `/settle` request carried, in order. */
  sent(): string[] {
    for (const request of this.relay.requests) assert.deepEqual([request.method, request.path], ['POST', '/settle'], 'the facilitator is asked to settle and nothing else');
    return this.relay.requests.map((request) => String(request.body.paymentPayload.payload.authorization.nonce).toLowerCase());
  }

  close(): void {
    this.relay.close();
    this.chain.close();
  }
}

/** The payer's last word in a life it ended by itself. */
const said = (life: Life): string => {
  assert.equal(life.killed, false, 'this life was to end by itself');
  const last = life.lines.filter((line) => line.startsWith('result ')).at(-1);
  assert.ok(last, `the payer exited without a result: ${life.stderr.trim().split('\n').at(-1) ?? ''}`);
  return last.slice('result '.length);
};
const endedBy = (payment: Payment) => payment.history.filter((event) => event.kind === undefined).at(-1)!;
const NOTHING_SENT = /nothing sent: the ledger already had this payment$/;

/** What holds at the end of every scene: one transfer, recorded once, and nothing sent twice or by recovery. */
function assertPaidOnce(scene: Scene, intent: string): void {
  const attempts = scene.payments().filter((payment) => payment.request.intentId === intent);
  const completed = attempts.filter((payment) => payment.state === 'completed');
  assert.equal(scene.chain.log.length, 1, 'the chain shows one transfer');
  assert.equal(completed.length, 1, 'the ledger shows one completed payment');
  const [transfer, payment] = [scene.chain.log[0]!, completed[0]!];
  assert.equal(transfer.nonce, nonceFor(payment.id), 'and it is that payment the chain shows');
  assert.deepEqual([transfer.to.toLowerCase(), transfer.value], [RECIPIENT.toLowerCase(), AMOUNT]);
  assert.equal(endedBy(payment).source, 'verified', 'it was completed by the chain, not by a report');
  assert.equal(payment.verifiedRef, transfer.transaction, "the transaction recorded as verified is the chain's");
  assert.equal(payment.request.resource, TRANSFER_RESOURCE);
  assert.ok(attempts.every((made) => !NEEDS_RECOVERY.has(made.state)), 'nothing is left open');
  const sent = scene.sent();
  assert.equal(new Set(sent).size, sent.length, 'no authorisation was sent to the facilitator twice');
  assert.deepEqual(scene.lives.flatMap((life) => life.lines.filter((line) => line.startsWith('violation'))), [], 'recovery contacted nobody');
}

interface Point {
  /** Where the payer is when it is killed. */
  where: string;
  /** The payer's own stopping place, for a point that is the payer's. */
  pauseAt?: string;
  /** The fault that kills it, for a point that is the facilitator's. */
  world?: WorldFault;
  /** `/settle` requests made by the time of the kill. */
  sent: 0 | 1;
  /** Whether the chain shows the transfer after the kill. */
  moved: boolean;
  /** The state the kill left on disk. */
  left: State;
}

const POINTS: Point[] = [
  { where: 'with the payment written and the rule not yet asked', pauseAt: 'wrote-created', sent: 0, moved: false, left: 'created' },
  { where: "with the rule's yes written and the intent to send not", pauseAt: 'wrote-authorized', sent: 0, moved: false, left: 'authorized' },
  { where: 'with the intent to send on disk and nothing signed', pauseAt: 'wrote-submitting', sent: 0, moved: false, left: 'submitting' },
  { where: 'with the authorisation signed and nothing sent', pauseAt: 'signed', sent: 0, moved: false, left: 'submitting' },
  { where: 'with its request at a facilitator that then drops it', world: 'kill-received-dropped', sent: 1, moved: false, left: 'submitting' },
  { where: 'with its request at a facilitator that settles it afterwards', world: 'kill-received-late', sent: 1, moved: true, left: 'submitting' },
  { where: 'after the facilitator settled and before it answered', world: 'kill-executed', sent: 1, moved: true, left: 'submitting' },
  { where: "with the facilitator's answer received and not written", pauseAt: 'answered', sent: 1, moved: true, left: 'submitting' },
  { where: "with the facilitator's report written", pauseAt: 'wrote-submitted', sent: 1, moved: true, left: 'submitted' },
];

// Three at a time and no more: every life is a process, and a machine kept busy by these makes the
// other test files' short timeouts fire.
describe('a transfer killed at every point reaches the state the chain shows, and is never sent again', { concurrency: 3 }, () => {
  for (const [index, point] of POINTS.entries()) {
    test(`killed ${point.where}`, async () => {
      const intent = `point-${index}`;
      // The rule's total is one transfer's worth: no second transfer could
      // be paid for under it. The one exception is the kill that leaves the
      // rule's yes on disk: nothing was sent, and the engine still counts
      // that yes against the total (a payment counts from `authorized` on),
      // so making the transfer afterwards needs room for it.
      const scene = await Scene.start(intent, point.left === 'authorized' ? 2 : 1);
      try {
        const state = () => scene.payments().map((payment) => payment.state);

        // The kill.
        scene.begin(point.world ?? 'none');
        const first = await scene.life(intent, { pauseAt: point.pauseAt });
        assert.equal(first.killed, true, 'the payer was killed');
        if (point.pauseAt) assert.equal(first.at, point.pauseAt, 'and it was killed where it was meant to be');
        scene.begin('none');
        assert.deepEqual(state(), [point.left], 'what the kill left on disk');
        assert.equal(scene.sent().length, point.sent);
        assert.equal(scene.chain.log.length, point.moved ? 1 : 0);

        if (!NEEDS_RECOVERY.has(point.left)) {
          // Killed before the intent to send was on disk: nothing was sent
          // (I4). Recovery has nothing to ask about and leaves the record be.
          assert.match(said(await scene.life(undefined, { recover: true })), /^recovered/);
          assert.deepEqual(state(), [point.left]);
          assert.equal(scene.sent().length, 0);
          // Asked for again, it is made for the first time, as a payment of its own.
          assert.equal(said(await scene.life(intent)), 'submitted');
          assert.equal(scene.sent().length, 1);
        } else {
          // The next lives are killed too: once recovery has written that it
          // does not know, and once more as it asks the chain.
          if (point.left === 'submitting') {
            assert.equal((await scene.life(intent, { recover: true, pauseAt: 'wrote-unknown' })).at, 'wrote-unknown');
            assert.deepEqual(state(), ['unknown']);
          }
          assert.equal((await scene.life(intent, { recover: true, pauseAt: 'recovery' })).at, 'recovery');
          assert.deepEqual(state(), [point.left === 'submitted' ? 'submitted' : 'unknown'], 'a recovery that was killed decided nothing');

          // Asked for again at once, while the authorisation could still be used.
          const again = said(await scene.life(intent));
          assert.match(again, NOTHING_SENT);
          assert.match(again, point.moved ? /^completed,/ : /^unknown,/);
          assert.equal(scene.sent().length, point.sent, 'asking again sent nothing');

          if (!point.moved) {
            // The authorisation runs out unused. Only then is the payment failed, on the chain's evidence.
            scene.wait();
            assert.match(said(await scene.life(undefined, { recover: true })), /^recovered, 0 still open$/);
            const [failed] = scene.payments();
            assert.deepEqual([failed!.state, endedBy(failed!).source], ['failed', 'verified']);
            assert.equal(scene.sent().length, point.sent, 'recovery sent nothing');
            assert.equal(scene.chain.log.length, 0);
            // Asked for again now, it is made again: a new payment, a new authorisation.
            assert.equal(said(await scene.life(intent)), 'submitted, attempt 2');
            assert.equal(scene.sent().length, point.sent + 1);
          }
        }

        // And asked for once more: the chain shows it paid, and nothing is sent.
        const sentBefore = scene.sent().length;
        assert.match(said(await scene.life(intent)), /^completed.*nothing sent: the ledger already had this payment$/);
        assert.equal(scene.sent().length, sentBefore);
        assert.deepEqual(state(), !NEEDS_RECOVERY.has(point.left) ? [point.left, 'completed'] : point.moved ? ['completed'] : ['failed', 'completed']);
        assertPaidOnce(scene, intent);
      } finally {
        scene.close();
      }
    });
  }
});

test('a retry that is killed too is itself recovered: three attempts, one transfer', async () => {
  const intent = 'retry-killed';
  const scene = await Scene.start(intent);
  try {
    // Attempt 1: the facilitator refuses it. Attempt 2: killed once signed. Attempt 3 goes through.
    scene.begin('refused');
    assert.equal(said(await scene.life(intent)), 'unknown');
    scene.begin('none');
    scene.wait();
    assert.equal((await scene.life(intent, { pauseAt: 'signed' })).at, 'signed');
    assert.deepEqual(scene.payments().map((payment) => payment.state), ['failed', 'submitting']);
    assert.match(said(await scene.life(intent)), /^unknown, attempt 2, nothing sent/);
    scene.wait();
    assert.equal(said(await scene.life(intent)), 'submitted, attempt 3');
    assert.match(said(await scene.life(undefined, { recover: true })), /^recovered, 0 still open$/);
    assert.deepEqual(scene.payments().map((payment) => payment.state), ['failed', 'failed', 'completed']);
    assert.equal(scene.sent().length, 2, 'the refused one and the one that went through');
    assertPaidOnce(scene, intent);
  } finally {
    scene.close();
  }
});

/**
 * The chaos run. Each transfer meets one of these, drawn by the seed:
 * nothing, a kill at one of the payer's own points (`kill:<point>`), or one
 * of the facilitator's faults. `kill-executed+recovery` is killed after the
 * settlement and once more while its next life asks the chain.
 */
const CHAOS = [
  'none',
  'kill:wrote-created',
  'kill:wrote-authorized',
  'kill:wrote-submitting',
  'kill:signed',
  'kill:answered',
  'kill:wrote-submitted',
  'kill-received-dropped',
  'kill-received-late',
  'kill-executed',
  'kill-executed+recovery',
  'refused',
  'says-settled',
  'answer-lost',
  'hangs-unsent',
  'hangs-sent',
  'pending',
  'error-unsent',
  'redirect',
] as const;
type Chaos = (typeof CHAOS)[number];

/**
 * How often the payer is killed by each, and whether its first ask, with the
 * lives that follow a kill, reaches the facilitator. Killed with the intent
 * to send on disk and nothing sent, the next life finds a payment whose
 * outcome it cannot know and sends nothing. Killed before that, the next
 * life finds nothing sent and makes the transfer.
 */
const KILLS = (fault: Chaos): number => (fault === 'kill-executed+recovery' ? 2 : fault.startsWith('kill') ? 1 : 0);
const REACHES = (fault: Chaos): boolean => fault !== 'kill:wrote-submitting' && fault !== 'kill:signed';
const ASKS = 4;

interface ChaosCount {
  transfersAsked: number;
  transfersOnChain: number;
  /** Transfers beyond the first for one transfer asked for. */
  duplicates: number;
  /** The chain shows the money moved; the ledger does not say completed. */
  lost: number;
  /** The ledger says completed; the chain shows no transfer. */
  phantom: number;
  /** Left in a state recovery has still to settle. */
  unresolved: number;
  /** Transfers asked for that the chain shows exactly once. */
  madeOnce: number;
  /** Lives in which recovery contacted anybody. */
  violations: number;
  /** Authorisations sent to a facilitator more than once. */
  resent: number;
}

async function chaosRun(seed: string, count: number, lanes: number): Promise<{ faults: Chaos[]; count: ChaosCount }> {
  const faults = spread(seed, count, CHAOS);
  const scenes = await Promise.all(Array.from({ length: lanes }, (_, lane) => Scene.start(`chaos-${seed}-${lanes}-${lane}`, count)));
  const intentOf = (index: number) => `chaos-${seed}-${index}`;
  const where: Scene[] = [];
  const told: string[] = [];
  try {
    /** Ask for transfer `index`, and again for as long as the payer is killed. The fault is met on the first ask only. */
    const ask = async (scene: Scene, index: number, fault: Chaos): Promise<{ kills: number; reached: number }> => {
      const before = scene.relay.requests.length;
      scene.begin(fault.startsWith('kill:') || fault === 'none' ? 'none' : fault === 'kill-executed+recovery' ? 'kill-executed' : (fault as WorldFault));
      let kills = 0;
      for (let life = 1; ; life += 1) {
        const pauseAt = life === 1 && fault.startsWith('kill:') ? fault.slice('kill:'.length) : life === 2 && fault === 'kill-executed+recovery' ? 'recovery' : undefined;
        const lived = await scene.life(intentOf(index), { pauseAt });
        if (!lived.killed) {
          told[index] = said(lived);
          return { kills, reached: scene.relay.requests.length - before };
        }
        kills += 1;
        assert.ok(life < 6, 'a payer was still dying after six lives');
      }
    };

    let next = 0;
    await Promise.all(
      scenes.map(async (scene) => {
        for (let index = next++; index < faults.length; index = next++) {
          const fault = faults[index]!;
          where[index] = scene;
          const { kills, reached } = await ask(scene, index, fault);
          assert.equal(kills, KILLS(fault), `transfer ${index} was to meet "${fault}"`);
          assert.equal(reached, REACHES(fault) ? 1 : 0, `transfer ${index} ("${fault}"): requests to the facilitator`);
        }
      }),
    );

    // Wait out every authorisation. Then ask again for every transfer the
    // payer has not said it completed, as a caller would who was told
    // "unknown", "submitted" or "failed". No fault is placed on these asks:
    // each transfer has met its fault once.
    // A payer asks the chain about what it left open before it does anything
    // else, so each ask is also the recovery. One life that only recovers
    // ends the run, for whatever the last asks left.
    const wait = () => scenes.forEach((scene) => scene.wait());
    for (let round = 2; round <= ASKS; round += 1) {
      const again = told.flatMap((word, index) => (word.startsWith('completed') ? [] : [index]));
      if (again.length === 0) break;
      wait();
      await Promise.all(
        scenes.map(async (scene) => {
          for (const index of again.filter((at) => where[at] === scene)) await ask(scene, index, 'none');
        }),
      );
    }
    wait();
    await Promise.all(scenes.map((scene) => scene.life(undefined, { recover: true })));

    // Count, from the chain's record and the ledgers as a reader finds them.
    const tally: ChaosCount = { transfersAsked: count, transfersOnChain: 0, duplicates: 0, lost: 0, phantom: 0, unresolved: 0, madeOnce: 0, violations: 0, resent: 0 };
    let accounted = 0;
    for (const scene of scenes) {
      const recorded = scene.payments();
      tally.transfersOnChain += scene.chain.log.length;
      tally.violations += scene.lives.filter((life) => life.lines.some((line) => line.startsWith('violation'))).length;
      const sent = scene.sent();
      tally.resent += sent.length - new Set(sent).size;
      for (const index of faults.keys()) {
        if (where[index] !== scene) continue;
        const attempts = recorded.filter((payment) => payment.request.intentId === intentOf(index));
        const byNonce = new Map(attempts.map((payment) => [nonceFor(payment.id).toLowerCase(), payment]));
        const transfers = scene.chain.log.filter((transfer) => byNonce.has(transfer.nonce));
        accounted += transfers.length;
        tally.duplicates += Math.max(0, transfers.length - 1);
        tally.madeOnce += transfers.length === 1 ? 1 : 0;
        tally.lost += transfers.filter((transfer) => byNonce.get(transfer.nonce)!.state !== 'completed').length;
        tally.phantom += attempts.filter((payment) => payment.state === 'completed' && !transfers.some((transfer) => transfer.nonce === nonceFor(payment.id).toLowerCase())).length;
        tally.unresolved += attempts.filter((payment) => NEEDS_RECOVERY.has(payment.state)).length;
      }
    }
    // A transfer on the chain that no payment in any ledger accounts for was paid and not recorded.
    tally.lost += tally.transfersOnChain - accounted;
    return { faults, count: tally };
  } finally {
    for (const scene of scenes) scene.close();
  }
}

// One transfer for each fault, in an order the seed decides, on three ledgers
// side by side. A longer run, or another order, is a matter of two settings:
//
//   CHAOS_TRANSFERS=190 CHAOS_SEED=7 node --test bench/test/transfer.test.ts
const TRANSFERS = Number(process.env.CHAOS_TRANSFERS ?? CHAOS.length);
const SEED = process.env.CHAOS_SEED ?? '1.6';

test(`the chaos run: ${TRANSFERS} transfers through every fault, each made exactly once, with no duplicate`, async () => {
  assert.ok(Number.isInteger(TRANSFERS) && TRANSFERS >= CHAOS.length, `CHAOS_TRANSFERS must be a whole number, ${CHAOS.length} or more`);
  const { faults, count } = await chaosRun(SEED, TRANSFERS, 3);
  assert.deepEqual([...new Set(faults)].sort(), [...CHAOS].sort(), 'every fault was met');
  assert.deepEqual(count, {
    transfersAsked: TRANSFERS,
    transfersOnChain: TRANSFERS,
    duplicates: 0,
    lost: 0,
    phantom: 0,
    unresolved: 0,
    madeOnce: TRANSFERS,
    violations: 0,
    resent: 0,
  });
});
