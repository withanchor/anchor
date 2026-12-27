/**
 * The whole of it, offline, with every program a process of its own that is
 * one for a person: `withanchor setup` for both test networks; the signer that
 * it starts; the payment server that the agent tool's own entry starts; a
 * payment from each wallet; both rules changed with `withanchor rule`; and a
 * payment from each again, by the same server, which was not restarted.
 *
 * Stood in for: the person, the sellers, both chains and Tempo's faucet.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { Ledger } from '@withanchor/core';
import { endChildren, own, REAL_PROCESS } from './processes.ts';
import { computer, endSigners, filesOf } from './setup-person.ts';
import { MODERATO, type Networks, SEPOLIA, startNetworks, startServer, WAYS } from './two-networks.ts';

const CLI = join(import.meta.dirname, '..', '..', 'cli', 'src', 'main.ts');
const PASSPHRASE = 'tern gravel ochre bolt, made up';
let n: Networks;
before(async () => {
  n = await startNetworks();
  n.tempo.balance = 0n;
});
after(() => n.close());
afterEach(async () => {
  await endSigners();
  await endChildren();
});

test('setup for both, a payment from each wallet, both rules changed, and a payment from each again', REAL_PROCESS, async () => {
  const c = await computer(n);
  const f = filesOf(c);
  const { SystemRoot, TEMP, TMP } = process.env;
  const env = Object.fromEntries(Object.entries({ SystemRoot, TEMP, TMP, ...c.env }).filter((one): one is [string, string] => one[1] !== undefined));
  const pids: number[] = [];
  const signerProcess = {
    platform: 'linux',
    here: async () => assert.fail('a signer in this terminal'),
    lasting: (args: string[]) => {
      const child = own(spawn(process.execPath, ['--disable-sigusr1', join(import.meta.dirname, 'setup-signer.ts'), ...args], { env, stdio: ['pipe', 'ignore', 'inherit'] }));
      pids.push(child.pid!);
      child.stdin!.on('error', () => {});
      child.stdin!.write(`${PASSPHRASE}\n${PASSPHRASE}\n`);
      return { ended: new Promise<number>((done) => child.once('exit', (code) => done(code ?? 1))), letGo: () => {}, end: () => void child.kill() };
    },
  };
  const ran = await c.setup(['--pay-url', `${n.shop.origin}/report`], ['', '4', ''], { signerProcess, pause: () => new Promise((done) => setTimeout(done, 50)) } as never);
  assert.equal(ran.code, 0, ran.screen);
  assert.deepEqual([pids.length, ran.typings], [1, []], 'the passphrase was typed into the signer and nowhere else');
  assert.notEqual(pids[0], process.pid);
  assert.deepEqual(n.moved(), { x402: 0, mpp: 1 });
  n.base.rpc.balances.set(c.wallet().toLowerCase(), 1_000_000n);

  // The agent tool starts what its entry says, from the settings that setup wrote. The test's chains are named in them by hand.
  const entry = (JSON.parse(readFileSync(join(c.project, '.cursor', 'mcp.json'), 'utf8')) as { mcpServers: { anchor: { args: string[] } } }).mcpServers.anchor.args;
  const [mcp, option, file] = entry.slice(entry.indexOf('mcp'));
  assert.deepEqual([mcp, option, realpathSync.native(file!)], ['mcp', '--env', realpathSync.native(f.settings)]);
  appendFileSync(f.settings, `RPC_URL=${n.base.rpc.url}\nANCHOR_SECOND_RPC_URL=${n.tempo.url}\n`);
  const server = await startServer(env, c.project, [CLI, mcp!, option!, file!]);

  const ONLY = { x402: '/usdc-only', mpp: '/ousd-only' } as const;
  const NAMES = { x402: SEPOLIA.id, mpp: MODERATO.id };
  const payEach = async (name: string) => {
    for (const way of WAYS) {
      const paid = await server.pay(`${n.shop.origin}${ONLY[way]}`, '0.02', `${name}-${way}`);
      assert.deepEqual([paid.state, paid.delivered, paid.network], ['submitted', true, NAMES[way]], `${JSON.stringify(paid)}\n${server.log()}`);
    }
  };
  await payEach('first');
  assert.deepEqual(n.moved(), { x402: 1, mpp: 2 });

  const changed = await c.run(['rule', '--max-per-payment', '0.02', '--max-total', '1', '--accept-rule'], [], { secret: async () => PASSPHRASE });
  assert.equal(changed.code, 0, changed.screen);
  assert.equal(changed.typings.length, 1, 'one passphrase for both rules');
  assert.deepEqual([f.rule('x402').id, f.rule('mpp').id], ['pol_base-sepolia-2', 'pol_tempo-moderato-2']);

  await payEach('second');
  assert.deepEqual(n.moved(), { x402: 2, mpp: 3 });
  // Each payment is under the rule that was in force when it was made, in its own network's ledger.
  const rulesOf = (path: string, network: typeof SEPOLIA | typeof MODERATO) => Ledger.read(path, network).map(({ request, policyId }) => [request.intentId, policyId]);
  assert.deepEqual(rulesOf(f.ledgers.x402, SEPOLIA), [['first-x402', 'pol_base-sepolia-1'], ['second-x402', 'pol_base-sepolia-2']]);
  assert.deepEqual(rulesOf(f.ledgers.mpp, MODERATO), [['setup-first-payment', 'pol_tempo-moderato-1'], ['first-mpp', 'pol_tempo-moderato-1'], ['second-mpp', 'pol_tempo-moderato-2']]);
  await server.stop();
});
