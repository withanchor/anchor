/**
 * `withanchor pause` and `withanchor resume`, from a project made by
 * `withanchor init`, with the signer started as `withanchor signer` starts it.
 *
 * The person is stood in for, with made-up passphrases. The seller is the
 * official seller middleware on localhost; the facilitator and the chain are
 * fakes. Nothing here touches a network or the default signer port.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { Ledger } from '@withanchor/core';
import { PAUSE_FILE, stateDir } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';
import { CLI_USAGE, INIT_LEDGER, runCli } from '../src/index.ts';
import { makeWorld, type World } from './world.ts';

const seller = privateKeyToAccount(generatePrivateKey()).address;
const home = process.cwd();

let w: World;
let url: string;

const payments = () => (existsSync(join(w.project, INIT_LEDGER)) ? Ledger.read(join(w.project, INIT_LEDGER), networkNamed('base-sepolia')) : []);
const pauseFile = () => join(stateDir(w.io.env), PAUSE_FILE);

async function anchor(...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, w.io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}

before(async () => {
  w = await makeWorld([{ path: '/report', price: '$0.01', payTo: seller, body: { report: 'the answer is 42' } }]);
  url = `${w.shop.origin}/report`;
  process.chdir(w.project);
  // An old setup: the settings in the project, in the file named. Every test here runs on one.
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  assert.equal((await anchor('policy', 'create', '--asset', 'USDC', '--max-per-payment', '20000', '--max-total', '100000', '--destination', seller, '--expires-in', '1h')).code, 0, w.said.join('\n'));
});

after(async () => {
  process.chdir(home);
  await w.close();
});

test('pause and resume are in the usage, and what they are given is checked', async () => {
  assert.match(CLI_USAGE, /^ {2}pause /m);
  assert.match(CLI_USAGE, /^ {2}resume /m);
  for (const command of ['pause', 'resume']) {
    const odd = await anchor(command, '--no-such-option');
    assert.equal(odd.code, 2);
    assert.match(odd.err, new RegExp(`^${command}: unknown option --no-such-option`));
    assert.equal((await anchor(command, 'extra')).code, 2);
    assert.equal((await anchor(command, '--env', 'not-there.env')).code, 2);
  }
});

test('with no signer running, pause is written for the next one, which starts paused; resume needs a person', async () => {
  const paused = await anchor('pause');
  assert.equal(paused.code, 0, paused.err);
  assert.match(paused.out, /^paused {5}since /);
  assert.match(paused.out, /No signer answers at .* the next signer started from that folder starts paused/s);
  assert.ok(existsSync(pauseFile()));

  // The signer a person now starts says so, and signs nothing.
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  assert.ok(w.said.some((line) => /^PAUSED {5}since /.test(line)), 'the person starting it is told');
  const refused = await anchor('fetch', url, '--max', '0.01');
  assert.equal(refused.code, 1, 'nothing was paid');
  assert.match(refused.err, /payments are paused, since .* signs nothing until a person resumes it/);
  assert.match(refused.err, /Safe to ask again: nothing was paid\. It will say the same until a person lifts the pause/);
  assert.equal(payments().length, 0, 'and nothing was recorded: there was no attempt');
  assert.equal(w.chain.transfers, 0);

  // Nobody at a terminal: nothing is asked, and it stays paused.
  const unattended = await runCli(['resume'], { ...w.io, terminal: false, secret: () => assert.fail('no passphrase is asked for without a person') });
  assert.equal(unattended, 2);
  assert.match(w.err.at(-1)!, /resume: this needs a person at a terminal/);
  assert.equal((await anchor('fetch', url, '--max', '0.01')).code, 1);

  // A person who types the wrong passphrase lifts nothing.
  const wrong = await runCli(['resume'], { ...w.io, secret: async () => 'not the passphrase that was chosen' });
  assert.equal(wrong, 1);
  assert.equal((await anchor('fetch', url, '--max', '0.01')).code, 1);

  const resumed = await anchor('resume');
  assert.equal(resumed.code, 0, resumed.err);
  assert.match(resumed.out, /^paused {5}since .* on test networks\./m);
  assert.match(resumed.out, /^resumed {4}The signer signs again/m);
  assert.equal(existsSync(pauseFile()), false);

  const paid = await anchor('fetch', url, '--max', '0.01');
  assert.equal(paid.code, 0, paid.err);
  assert.match(paid.out, /42/);
  assert.equal(w.chain.transfers, 1);
});

test('with a signer running, pause stops the next payment at once, and resume when nothing is paused says so', async () => {
  const idle = await anchor('resume');
  assert.equal(idle.code, 0);
  assert.match(idle.out, /^not paused The signer at .* is signing/);

  const before = w.chain.transfers;
  const paused = await anchor('pause');
  assert.equal(paused.code, 0, paused.err);
  assert.match(paused.out, /The signer at http:\/\/127\.0\.0\.1:\d+ signs nothing/);
  assert.ok(existsSync(pauseFile()), 'the signer wrote it down, for a restart');
  assert.ok(w.said.some((line) => /PAUSED: nothing is signed/.test(line)), 'the signer terminal shows it');

  // Pausing again is the same pause.
  assert.equal((await anchor('pause')).code, 0);

  const refused = await anchor('fetch', url, '--max', '0.01', '--intent', 'order-paused');
  assert.equal(refused.code, 1);
  assert.match(refused.err, /payments are paused/);
  assert.equal(w.chain.transfers, before);

  assert.equal((await anchor('resume')).code, 0);
  const paid = await anchor('fetch', url, '--max', '0.01', '--intent', 'order-paused');
  assert.equal(paid.code, 0, paid.err);
  assert.equal(w.chain.transfers, before + 1);
});

test('pause with no signer and no keystore in the folder named says there is nothing there to pause', async () => {
  const nowhere = await runCli(['pause', '--dir', join(w.project, 'no-signer-here')], { ...w.io, env: { ...w.io.env, ANCHOR_SIGNER_URL: 'http://127.0.0.1:9' } });
  assert.equal(nowhere, 1);
  assert.match(w.err.at(-1)!, /there is no keystore in .*no-signer-here, so there is no signer there to pause/);
  assert.equal(existsSync(join(w.project, 'no-signer-here', PAUSE_FILE)), false);
});

test('a profile whose signer does not answer, with its keystore in no folder looked in, is said and not passed over', async () => {
  // A profile for real funds, as a setup with a signer folder of its own leaves it: nothing listens at its port, and its keystore is elsewhere.
  const profile = join(dirname(stateDir(w.io.env)), 'payments', 'base-mainnet');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'settings.env'), `ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=${join(profile, 'policy.json')}\nPOLICY_PUBLIC_KEY_FILE=${join(profile, 'public-key.pem')}\n`);
  try {
    w.out.length = 0;
    w.err.length = 0;
    // The environment names where that signer would be. The test signer is found by its own folder, and takes the pause.
    const code = await runCli(['pause'], { ...w.io, env: { ...w.io.env, ANCHOR_SIGNER_URL: 'http://127.0.0.1:9' } });
    assert.match(w.out.join('\n'), /signs nothing/, 'the signer that runs was paused');
    assert.equal(code, 1, `it ended as if everything were stopped\n${w.out.join('\n')}`);
    assert.match(w.err.join('\n'), /no signer answers at http:\/\/127\.0\.0\.1:9, which your profile "base-mainnet" names.*started now, it starts unpaused.*pause --dir/s);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
  assert.equal((await anchor('resume')).code, 0);
});
