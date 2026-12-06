/**
 * The naive payer, the baseline the benchmark compares Anchor with.
 *
 * Real in these tests: the payer is a separate process and is really killed;
 * it pays with the official x402 client against the official seller
 * middleware on localhost, over HTTP.
 *
 * Faked: the facilitator and the chain. No network is touched.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { runPayment } from '../supervisor.ts';
import { PRICE, startWorld, type World } from '../world.ts';

const NAIVE = fileURLToPath(new URL('../naive.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// A throwaway wallet for the fake chain. It holds nothing anywhere.
const key = generatePrivateKey();
const buyer = privateKeyToAccount(key).address;

let world: World;
before(async () => {
  world = await startWorld({ lanes: 1 });
});
after(() => world.close());

const pay = (fault: 'none' | 'kill-after-send') => {
  const lane = world.lanes[0]!;
  lane.begin(fault);
  return runPayment(lane, () => ({ script: NAIVE, args: ['--url', lane.url], env: { EVM_PRIVATE_KEY: key } }));
};

test('with no fault, the naive payer pays once', async () => {
  const before = world.chain.log.length;
  const outcome = await pay('none');

  assert.equal(outcome.lives.length, 1);
  assert.match(outcome.result, /^paid 0x[0-9a-f]{64}$/);
  const made = world.chain.log.slice(before);
  assert.equal(made.length, 1);
  assert.deepEqual([made[0]!.from.toLowerCase(), made[0]!.to, made[0]!.value], [buyer.toLowerCase(), world.payTo, PRICE]);
});

test('the process dies after sending, before the response: the naive payer makes two transfers for one intended payment', async () => {
  const before = world.chain.log.length;
  const outcome = await pay('kill-after-send');

  // One intended payment, two lives of the payer: the first was killed once
  // the seller had settled and before it answered; the second ran to its end.
  assert.deepEqual(outcome.lives.map((life) => life.killed), [true, false]);
  assert.deepEqual(outcome.lives[0]!.lines, [], 'the first life died before it could say anything');
  assert.match(outcome.result, /^paid 0x[0-9a-f]{64}$/);

  // The chain, not the payer, says how often the money moved.
  const made = world.chain.log.slice(before);
  assert.equal(made.length, 2, 'two transfers for one intended payment');
  for (const transfer of made) {
    assert.deepEqual([transfer.from.toLowerCase(), transfer.to, transfer.value], [buyer.toLowerCase(), world.payTo, PRICE]);
  }
  assert.notEqual(made[0]!.nonce, made[1]!.nonce, 'the second attempt used a new nonce, so the token contract took both');

  // The payer's own word covers one of them. It never learns of the other.
  assert.equal(outcome.result, `paid ${made[1]!.transaction}`);
});

test('the naive payer is not part of any package', () => {
  const packages = join(ROOT, 'packages');
  for (const name of readdirSync(packages)) {
    const manifest = readFileSync(join(packages, name, 'package.json'), 'utf8');
    assert.ok(!manifest.includes('bench'), `packages/${name}/package.json names the benchmark`);
    for (const file of readdirSync(join(packages, name, 'src'), { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts')) continue;
      const source = readFileSync(join(packages, name, 'src', file), 'utf8');
      assert.ok(!/from\s+'[^']*bench\//.test(source), `packages/${name}/src/${file} imports from the benchmark`);
    }
  }
  assert.ok(!/^export\s/m.test(readFileSync(NAIVE, 'utf8')), 'bench/naive.ts exports nothing: it is run, never imported');
});
