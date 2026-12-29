/**
 * `withanchor pause` with more than one signer on the computer: the test
 * wallet's, and the one `setup --real-funds` makes in a folder of its own,
 * on a port of its own.
 *
 * "Stops every payment" is what the command says of itself, so a plain
 * `pause` reaches both, and says which wallet each one is. The wallets, the
 * keys and the passphrases here are made up for the test; the "real funds"
 * keystore holds a key made in this file, and nothing here touches a network
 * or a port that this file did not open.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { createKeystore, Journal, JOURNAL_FILE, KEYSTORE_FILE, noteLimitsRead, PAUSE_FILE, readSealed, RULE_KEY_FILE, runSigner, sealRuleKey, signerControl, stateDir, writeSealed } from '@withanchor/signer';
import { runCli } from '../src/index.ts';
import { makeWorld, RULE_PASSPHRASE, WALLET_PASSPHRASE, type World } from './world.ts';

const home = process.cwd();
let w: World;
let realDir: string;
let realAddress: string;
let testAddress: string;
const stops: Array<() => void> = [];
const ended: Array<Promise<number>> = [];

async function anchor(...args: string[]) {
  w.out.length = 0;
  w.err.length = 0;
  const code = await runCli(args, w.io);
  return { code, out: w.out.join('\n'), err: w.err.join('\n') };
}

/** Start the signer of the real-funds folder, on a port of its own. Answers with its address. */
const startReal = () =>
  new Promise<string>((listening, failed) => {
    const said: string[] = [];
    const run = runSigner(['start', '--dir', realDir, '--port', '0'], {
      out: (line) => said.push(line),
      secret: async () => WALLET_PASSPHRASE,
      line: async () => '',
      terminal: true,
      execArgv: ['--disable-sigusr1'],
      env: w.io.env,
      serving: ({ url }) => {
        listening(url);
        return new Promise<void>((stop) => stops.push(stop));
      },
    });
    ended.push(run);
    void run.then((code) => failed(new Error(`the signer ended with ${code} before it listened: ${said.join(' | ')}`)));
  });

const pausedIn = (dir: string) => existsSync(join(dir, PAUSE_FILE));

before(async () => {
  w = await makeWorld([]);
  process.chdir(w.project);
  // The test wallet, as `init` makes it, with its settings in the project.
  assert.equal((await anchor('init', '--env', '.env')).code, 0, w.said.join('\n'));
  testAddress = String(readSealed(join(stateDir(w.io.env), KEYSTORE_FILE)).about.address);

  // A wallet marked for real funds, where `setup --real-funds` puts one: beside the test wallet's folder, with its own rule key.
  realDir = join(dirname(stateDir(w.io.env)), 'signer-real-funds');
  mkdirSync(realDir, { recursive: true });
  const rule = generateKeyPairSync('ed25519');
  const made = createKeystore({ rulePublicKey: rule.publicKey, realFunds: true }, WALLET_PASSPHRASE);
  writeSealed(join(realDir, KEYSTORE_FILE), made.sealed);
  writeSealed(join(realDir, RULE_KEY_FILE), sealRuleKey(rule.privateKey, RULE_PASSPHRASE));
  Journal.create(join(realDir, JOURNAL_FILE), { key: made.journalKey, keystoreId: made.id }).close();
  noteLimitsRead(realDir, made.sealed.about);
  realAddress = made.address;
});

after(async () => {
  for (const stop of stops) stop();
  await Promise.all(ended);
  process.chdir(home);
  await w.close();
});

test('with no signer running, a plain pause is written for both wallets, and each is named with the line that lifts it', async () => {
  const paused = await anchor('pause');
  assert.equal(paused.code, 0, paused.err);
  assert.ok(pausedIn(stateDir(w.io.env)), 'the test wallet\'s folder');
  assert.ok(pausedIn(realDir), 'the folder of the wallet for real funds');
  assert.ok(paused.out.includes(testAddress) && paused.out.includes('a test wallet'), paused.out);
  assert.ok(paused.out.includes(realAddress) && paused.out.includes('REAL FUNDS'), paused.out);
  assert.ok(paused.out.includes(`npx @withanchor/cli resume --dir "${realDir}"`), paused.out);

  // Each is lifted by its own line, with its own key, and the other stays.
  const lifted = await anchor('resume', '--dir', realDir);
  assert.equal(lifted.code, 0, lifted.err);
  assert.equal(pausedIn(realDir), false);
  assert.ok(pausedIn(stateDir(w.io.env)), 'the other pause is not lifted with it');
  assert.equal((await anchor('resume')).code, 0);
  assert.equal(pausedIn(stateDir(w.io.env)), false);
});

test('a pause for the profile of real funds is written in that wallet\'s folder, and never in the test wallet\'s', async () => {
  // The profile as `setup --real-funds` leaves it: it names the network and where the signer listens. Nothing listens there now.
  const profile = join(dirname(stateDir(w.io.env)), 'payments', 'base-mainnet');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'settings.env'), `ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=${join(profile, 'policy.json')}\nPOLICY_PUBLIC_KEY_FILE=${join(profile, 'public-key.pem')}\nANCHOR_SIGNER_URL=${w.io.env.ANCHOR_SIGNER_URL}\n`);
  const own = { ...w.io, env: { ...w.io.env, ANCHOR_SIGNER_URL: undefined } };

  w.out.length = 0;
  assert.equal(await runCli(['pause', '--profile', 'base-mainnet'], own), 0, w.err.join('\n'));
  assert.ok(pausedIn(realDir), w.out.join('\n'));
  assert.equal(pausedIn(stateDir(w.io.env)), false, 'the pause went into the test wallet\'s folder');
  assert.ok(w.out.join('\n').includes(realAddress), w.out.join('\n'));

  // And it is lifted with the same words: the profile finds the folder and the key.
  assert.equal(await runCli(['resume', '--profile', 'base-mainnet'], own), 0, w.err.join('\n'));
  assert.equal(pausedIn(realDir), false);
});

test('with both signers running, a plain pause stops both, the one for real funds included', async () => {
  assert.equal(await w.io.signer([]), 0, w.said.join('\n'));
  const testUrl = w.io.env.ANCHOR_SIGNER_URL!;
  const realUrl = await startReal();
  assert.notEqual(realUrl, testUrl);
  assert.equal((await signerControl({ url: realUrl }).info()).realFunds, true);

  const paused = await anchor('pause');
  assert.equal(paused.code, 0, paused.err);
  assert.ok((await signerControl({ url: testUrl }).info()).paused, 'the test signer signs on');
  assert.ok((await signerControl({ url: realUrl }).info()).paused, `the signer for real funds signs on\n${paused.out}`);
  assert.ok(paused.out.includes(realAddress) && paused.out.includes('REAL FUNDS') && paused.out.includes(realUrl), paused.out);
  assert.ok(paused.out.includes(testAddress), paused.out);

  // Lifted one at a time, each by the line it was given.
  const lifted = await anchor('resume', '--dir', realDir);
  assert.equal(lifted.code, 0, lifted.err);
  assert.equal((await signerControl({ url: realUrl }).info()).paused, undefined);
  assert.ok((await signerControl({ url: testUrl }).info()).paused, 'the test signer was resumed with it');
  assert.equal((await anchor('resume')).code, 0);
  assert.equal((await signerControl({ url: testUrl }).info()).paused, undefined);
});

test('what answers at the port is said, and a keystore it does not sign for is paused on file as well', async () => {
  // The settings name the test signer's port. A person asks for the folder of real funds to be paused there.
  for (const stop of stops.splice(0)) stop(); // the signer for real funds is not running now
  await Promise.all(ended.splice(0));
  const paused = await anchor('pause', '--dir', realDir);
  assert.equal(paused.code, 0, paused.err);
  assert.ok(paused.out.includes(testAddress) && paused.out.includes('a test wallet'), `what was paused is not said\n${paused.out}`);
  assert.ok(pausedIn(realDir), 'the folder that was named has no pause');
  assert.ok(paused.out.includes(realAddress), paused.out);
});
