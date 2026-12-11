/**
 * The pause, asked over the signer's own listener on 127.0.0.1.
 *
 * What these tests hold it to:
 *
 *   - a paused signer signs nothing and counts nothing, whatever the rule allows;
 *   - anyone who can reach the signer can pause it, but not a web page;
 *   - only a statement signed with the pinned rule key, naming the pause in
 *     force, lifts it. Not one signed with another key, not one for an
 *     earlier pause, not deleting the file while the signer runs;
 *   - a signer started again starts paused, and one whose pause file cannot
 *     be read starts paused too.
 *
 * Real when these run: the listener, the checks, the journal and the pause
 * file on disk, and EIP-712 signing with a throwaway key. No network is
 * touched, and nothing is signed for a network with real funds.
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signPolicy, type SignedPolicy } from '@withanchor/core';
import { Journal, listen, PAUSE_FILE, PauseSwitch, readPauseFile, Signer, signerControl, SignerRefused, signResume, writePauseFile, type SignedResume } from '../src/index.ts';

type Hex = `0x${string}`;
const TEST_NETWORK = 'eip155:84532'; // Base Sepolia

// Made up when the tests run. Nobody's wallet.
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const seconds = () => Math.floor(Date.now() / 1000);

interface World {
  dir: string;
  file: string;
  address: Hex;
  developer: { publicKey: KeyObject; privateKey: KeyObject };
  journal: Journal;
  logs: string[];
  signatures: () => number;
  url: string;
  close: () => void;
}

/** A signer with a throwaway wallet, a throwaway rule key and a pause file of its own, on a free port. `dir`: start again where another left off. */
async function world(from?: { dir: string; developer: World['developer'] }): Promise<World> {
  const dir = from?.dir ?? mkdtempSync(join(tmpdir(), 'signer-pause-'));
  const account = privateKeyToAccount(generatePrivateKey());
  const developer = from?.developer ?? generateKeyPairSync('ed25519');
  const journal = Journal.create(join(dir, `count-${randomBytes(4).toString('hex')}.jsonl`), { key: randomBytes(32), keystoreId: 'keystore-under-test' });
  const logs: string[] = [];
  const file = join(dir, PAUSE_FILE);
  let signatures = 0;
  const signer = new Signer({
    address: account.address,
    signTypedData: (args) => {
      signatures += 1;
      return account.signTypedData(args);
    },
    pinned: developer.publicKey,
    realFunds: false,
    journal,
    pause: new PauseSwitch(file),
    log: (line) => logs.push(line),
  });
  const listening = await listen(signer, { port: 0 });
  return {
    dir,
    file,
    address: account.address,
    developer,
    journal,
    logs,
    signatures: () => signatures,
    url: listening.url,
    close: () => {
      listening.close();
      journal.close();
    },
  };
}

const rule = (w: World): SignedPolicy =>
  signPolicy(
    {
      id: 'pol_pause',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '10000',
      maxTotal: '100000',
      allowedDestinations: [recipient],
      notBefore: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    w.developer.privateKey,
  );

async function post(url: string, path: string, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) {
  const response = await fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as { signature?: string; refused?: string; paused?: { id: string; at: string }; resumed?: boolean } };
}

/** Ask for a signature the rule allows. */
const sign = (w: World) =>
  post(w.url, '/v1/sign', {
    network: TEST_NETWORK,
    authorization: { from: w.address, to: recipient, value: '10000', validAfter: String(seconds() - 600), validBefore: String(seconds() + 60), nonce: `0x${randomBytes(32).toString('hex')}` },
    rule: rule(w),
  });

const info = async (w: World) => (await fetch(`${w.url}/v1/info`)).json() as Promise<{ paused?: { id: string; at: string } }>;
const lift = (pauseId: string, key: KeyObject): SignedResume => signResume({ pauseId, resumedAt: new Date().toISOString() }, key);

test('a paused signer signs nothing and counts nothing; resumed with the rule key, it signs again', async () => {
  const w = await world();
  try {
    assert.equal((await sign(w)).status, 200, 'it signs before it is paused');
    assert.equal((await info(w)).paused, undefined);

    const paused = await post(w.url, '/v1/pause', {});
    assert.equal(paused.status, 200);
    assert.match(paused.body.paused!.id, /^pause_/);
    assert.deepEqual((await info(w)).paused, paused.body.paused, 'whoever asks is told');
    assert.deepEqual(JSON.parse(readFileSync(w.file, 'utf8')), paused.body.paused, 'and it is on disk for the next start');

    const refused = await sign(w);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.signature, undefined);
    assert.match(refused.body.refused!, /the signer is paused, since .*nothing is signed until a person resumes it with: npx @withanchor\/cli resume/);
    assert.equal(w.signatures(), 1, 'the key was not used');
    assert.equal(w.journal.entries.length, 1, 'and nothing was counted: a refusal is not a signature');

    const resumed = await post(w.url, '/v1/resume', lift(paused.body.paused!.id, w.developer.privateKey));
    assert.equal(resumed.status, 200);
    assert.equal((await info(w)).paused, undefined);
    assert.equal(existsSync(w.file), false, 'the file is gone with the pause');
    assert.equal((await sign(w)).status, 200);
    assert.equal(w.signatures(), 2);
    assert.ok(w.logs.some((line) => line.startsWith('PAUSED')) && w.logs.some((line) => line.startsWith('resumed')), 'the person at the signer reads both');
  } finally {
    w.close();
  }
});

test('pausing again while paused changes nothing: it is the same pause', async () => {
  const w = await world();
  try {
    const first = await post(w.url, '/v1/pause', {});
    const second = await post(w.url, '/v1/pause', {});
    assert.deepEqual(second.body.paused, first.body.paused);
    assert.equal(w.logs.filter((line) => line.startsWith('PAUSED')).length, 1);
  } finally {
    w.close();
  }
});

test('nothing but a statement signed with the pinned rule key, for this pause, lifts it', async () => {
  const w = await world();
  try {
    const { id } = (await post(w.url, '/v1/pause', {})).body.paused!;
    const still = async (why: string) => {
      assert.equal((await info(w)).paused?.id, id, why);
      assert.equal((await sign(w)).status, 403, why);
    };
    const refused = async (body: unknown, reason: RegExp, why: string) => {
      const answer = await post(w.url, '/v1/resume', body);
      assert.equal(answer.status, 403, why);
      assert.match(answer.body.refused!, reason, why);
      await still(why);
    };

    // Whoever can reach the signer and cannot sign a rule: an agent beside the payment server.
    const another = generateKeyPairSync('ed25519').privateKey;
    await refused(lift(id, another), /not signed by the key this signer obeys/, 'signed with another key');
    await refused({ resume: { pauseId: id, resumedAt: new Date().toISOString() }, signature: '' }, /not a signed statement|not signed by the key/, 'not signed at all');
    await refused({}, /not a signed statement/, 'nothing');
    await refused([], /not a signed statement/, 'a list');
    await refused(lift('pause_00000000-0000-0000-0000-000000000000', w.developer.privateKey), /lifts another pause/, 'a statement for another pause');
    // A rule signed by the right key is not a statement that lifts a pause.
    await refused({ resume: rule(w).policy, signature: rule(w).signature }, /not a signed statement|not signed by the key/, 'a signed rule in its place');

    // Deleting the file does nothing to a signer that is running.
    rmSync(w.file);
    await still('the file was deleted');

    // And the statement that does lift it lifts it once: it names a pause that is then over.
    const statement = lift(id, w.developer.privateKey);
    assert.equal((await post(w.url, '/v1/resume', statement)).status, 200);
    const again = (await post(w.url, '/v1/pause', {})).body.paused!;
    assert.notEqual(again.id, id, 'a new pause has an id of its own');
    const replayed = await post(w.url, '/v1/resume', statement);
    assert.equal(replayed.status, 403, 'the old statement lifts nothing');
    assert.match(replayed.body.refused!, /lifts another pause/);
    assert.equal((await sign(w)).status, 403);
  } finally {
    w.close();
  }
});

test('a signer that is not paused has nothing to lift', async () => {
  const w = await world();
  try {
    const answer = await post(w.url, '/v1/resume', lift('pause_00000000-0000-0000-0000-000000000000', w.developer.privateKey));
    assert.equal(answer.status, 403);
    assert.match(answer.body.refused!, /not paused/);
  } finally {
    w.close();
  }
});

test('a web page cannot pause or resume: an Origin, another Host and a body not sent as JSON are refused', async () => {
  const w = await world();
  try {
    for (const path of ['/v1/pause', '/v1/resume']) {
      assert.equal((await post(w.url, path, {}, { 'content-type': 'application/json', origin: 'https://example.com' })).status, 403, path);
      assert.equal((await post(w.url, path, {}, { 'content-type': 'text/plain' })).status, 415, path);
      assert.equal((await fetch(w.url + path)).status, 405, `${path} with GET`);
    }
    assert.equal((await info(w)).paused, undefined, 'none of that paused it');
  } finally {
    w.close();
  }
});

test('a signer that is stopped and started again starts paused', async () => {
  const first = await world();
  const { id } = (await post(first.url, '/v1/pause', {})).body.paused!;
  first.close();

  const second = await world({ dir: first.dir, developer: first.developer });
  try {
    assert.equal((await info(second)).paused?.id, id, 'the same pause, from its file');
    assert.equal((await sign(second)).status, 403);
    assert.equal(second.signatures(), 0);
    assert.equal((await post(second.url, '/v1/resume', lift(id, second.developer.privateKey))).status, 200);
    assert.equal((await sign(second)).status, 200);
  } finally {
    second.close();
  }
});

test('a pause written while no signer ran holds the next one; a file that cannot be read is still a pause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'signer-pause-'));
  const developer = generateKeyPairSync('ed25519');
  const written = writePauseFile(join(dir, PAUSE_FILE));
  assert.deepEqual(writePauseFile(join(dir, PAUSE_FILE)), written, 'writing it again leaves the one that is there');
  const w = await world({ dir, developer });
  try {
    assert.deepEqual((await info(w)).paused, written);
    assert.equal((await sign(w)).status, 403);
  } finally {
    w.close();
  }

  const garbled = mkdtempSync(join(tmpdir(), 'signer-pause-'));
  writeFileSync(join(garbled, PAUSE_FILE), 'not json at all');
  const g = await world({ dir: garbled, developer });
  try {
    const held = (await info(g)).paused!;
    assert.match(held.id, /^pause_/, 'it is given an id, so that it can be lifted');
    assert.deepEqual(readPauseFile(join(garbled, PAUSE_FILE)), held, 'and the file now says what the signer holds');
    assert.equal((await sign(g)).status, 403);
    assert.equal((await post(g.url, '/v1/resume', lift(held.id, developer.privateKey))).status, 200);
  } finally {
    g.close();
  }
});

test('the client: info says whether it is paused, pause pauses, and a refused statement says why', async () => {
  const w = await world();
  try {
    const control = signerControl({ url: w.url });
    assert.equal((await control.info()).paused, undefined);
    const pause = await control.pause();
    assert.deepEqual((await control.info()).paused, pause);
    await assert.rejects(control.resume(lift(pause.id, generateKeyPairSync('ed25519').privateKey)), (error: Error) => error instanceof SignerRefused && /not signed by the key this signer obeys/.test(error.message));
    await control.resume(lift(pause.id, w.developer.privateKey));
    assert.equal((await control.info()).paused, undefined);
  } finally {
    w.close();
  }
});
