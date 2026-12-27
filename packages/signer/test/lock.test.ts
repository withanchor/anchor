/**
 * One signer for each keystore: a second one does not start while the first
 * is alive, and always can once it is not, however it ended.
 *
 * The signers here are run in this process with the terminal stood in for,
 * but for the ones that are killed, which are processes. Every port is a
 * free one and every passphrase is made up.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signPolicy, type SignedPolicy } from '@withanchor/core';
import { JOURNAL_FILE, openRuleKey, readLine, readSealed, RULE_KEY_FILE, runSigner, signerControl, signerIn, SignerLocked, takeSignerLock, type SignerIo } from '../src/index.ts';

const RULE_PASSPHRASE = 'the rule is kept by a plover';
const WALLET_PASSPHRASE = 'the wallet is kept by a badger';
const seller = privateKeyToAccount(generatePrivateKey()).address;
const SLOW = { timeout: 60_000 };

const io = (over: Partial<SignerIo> = {}): SignerIo => ({
  out: () => {},
  secret: async (question) => (/rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE),
  line: async () => '',
  terminal: true,
  execArgv: ['--disable-sigusr1'],
  env: {},
  serving: async () => {},
  ...over,
});

/** One keystore, made once. Each test has a copy of its folder. */
const original = join(mkdtempSync(join(tmpdir(), 'signer-lock-')), 'state');
let made: Promise<number> | undefined;
async function keystore(): Promise<string> {
  made ??= runSigner(['init', '--dir', original], io());
  assert.equal(await made, 0);
  const dir = join(mkdtempSync(join(tmpdir(), 'signer-lock-')), 'state');
  cpSync(original, dir, { recursive: true });
  return dir;
}

const locks = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith('signer-')) : []);

interface Ran {
  code: Promise<number>;
  url: string;
  out: string[];
  asked: () => number;
  stop: () => void;
}

const stops: Array<() => void> = [];
// Whatever a failed test left running would keep this file from ending.
after(() => stops.forEach((stop) => stop()));

/** Start one and wait until it serves, or has ended without. */
async function start(dir: string, port = 0, over: Partial<SignerIo> = {}): Promise<Ran> {
  const out: string[] = [];
  let asked = 0;
  let url = '';
  let stop = () => {};
  let code!: Promise<number>;
  await new Promise<void>((ready) => {
    code = runSigner(
      ['start', '--dir', dir, '--port', String(port)],
      io({
        out: (line) => out.push(line),
        secret: async () => {
          asked += 1;
          return WALLET_PASSPHRASE;
        },
        serving: (running) => {
          url = running.url;
          ready();
          return new Promise<void>((resolve) => (stop = resolve));
        },
        ...over,
      }),
    );
    void code.then(() => ready());
  });
  stops.push(() => stop());
  return { code, url, out, asked: () => asked, stop: () => stop() };
}

const ruleIn = (dir: string, maxTotal: string): SignedPolicy =>
  signPolicy(
    { id: 'pol_lock', version: 1, agentId: 'agent', asset: 'USDC', maxPerPayment: '10000', maxTotal, allowedDestinations: [seller], notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    openRuleKey(readSealed(join(dir, RULE_KEY_FILE)), RULE_PASSPHRASE),
  );

async function sign(url: string, rule: SignedPolicy): Promise<number> {
  const { address } = await signerControl({ url }).info();
  const authorization = { from: address, to: seller, value: '10000', validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 60), nonce: `0x${randomBytes(32).toString('hex')}` };
  return (await fetch(`${url}/v1/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ network: 'eip155:84532', authorization, rule }) })).status;
}

/** A port that something holds until `close`. */
async function heldPort(): Promise<{ port: number; close: () => Promise<unknown> }> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Leave a lock behind, as a signer that made it and is not here any more. */
function leave(dir: string, over: Record<string, unknown> = {}, text?: string): string {
  const path = join(dir, `signer-${randomBytes(8).toString('hex')}.lock`);
  writeFileSync(path, text ?? JSON.stringify({ pid: process.pid, port: 1, taken: new Date().toISOString(), host: hostname(), platform: process.platform, ...over }));
  return path;
}

test('a second signer on one keystore, on another port, does not start: it is told before a passphrase is asked for', SLOW, async () => {
  const dir = await keystore();
  // Room in the rule for one payment. Two signers would each sign one.
  const rule = ruleIn(dir, '10000');
  const first = await start(dir);
  assert.equal(await sign(first.url, rule), 200);

  const second = await start(dir);
  assert.equal(second.url, '', 'a second signer runs on the same keystore');
  assert.equal(await second.code, 1);
  assert.equal(second.asked(), 0, 'a passphrase was asked for');
  const { port } = new URL(first.url);
  assert.match(second.out.join('\n'), new RegExp(`a signer runs on this keystore already: process ${process.pid}, at port ${port}, .*npx @withanchor/cli signer stop --port ${port}\\.`));
  assert.equal(await sign(first.url, rule), 403, 'the first one goes on, with its count');

  await signerControl({ url: first.url }).stop();
  assert.equal(await first.code, 0);
  assert.deepEqual(locks(dir), [], 'the lock goes with the signer');
  const next = await start(dir);
  assert.match(next.out.join('\n'), /1 signature counted/, 'the count opens');
  assert.equal(await sign(next.url, rule), 403);
  next.stop();
  assert.equal(await next.code, 0);
});

test('two started at once, both past the first look: never both run, and nothing is left in the way', SLOW, async () => {
  const dir = await keystore();
  let waiting = 0;
  let go!: () => void;
  const both = new Promise<void>((resolve) => (go = resolve));
  const secret = async () => {
    if (++waiting === 2) go();
    await both;
    return WALLET_PASSPHRASE;
  };
  const ran = await Promise.all([start(dir, 0, { secret }), start(dir, 0, { secret })]);
  const running = ran.filter((one) => one.url !== '');
  assert.ok(running.length <= 1, 'two signers run on one keystore');
  for (const one of ran) if (one.url === '') assert.match(one.out.join('\n'), /a signer runs on this keystore already/);
  for (const one of running) one.stop();
  await Promise.all(ran.map((one) => one.code));
  assert.deepEqual(locks(dir), []);
});

test('the lock is held while the count is still being asked about, and let go of when the answer is no', SLOW, async () => {
  const dir = await keystore();
  writeFileSync(join(dir, 'moved'), readFileSync(join(dir, JOURNAL_FILE)));
  rmSync(join(dir, JOURNAL_FILE));
  let other: SignerLocked | undefined;
  const ran = await start(dir, 0, {
    line: async () => {
      other = await signerIn(dir);
      return 'no';
    },
  });
  assert.equal(await ran.code, 1);
  assert.ok(other instanceof SignerLocked, 'a second signer could have started on a count that was about to be made');
  assert.deepEqual(locks(dir), []);
});

test('Ctrl-C at that question, or the end of its terminal, ends the signer and lets go of port and lock', SLOW, async () => {
  const dir = await keystore();
  rmSync(join(dir, JOURNAL_FILE));
  for (const what of ['\u0003', undefined]) {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
    const ran = await start(dir, 0, {
      line: (question) => {
        setTimeout(() => (what === undefined ? input.end() : input.write(what)), 20);
        return readLine(question, input, output);
      },
    });
    assert.equal(await ran.code, 1);
    assert.equal(ran.out.at(-1), 'signer: stopped');
    assert.deepEqual(locks(dir), []);
    assert.equal(existsSync(join(dir, JOURNAL_FILE)), false);
  }
  // And an answer is still an answer.
  const input = new PassThrough();
  const answer = readLine('? ', input, new PassThrough());
  input.write('start from zero\n');
  assert.equal(await answer, 'start from zero');
});

test('a signer that is killed leaves its lock behind, and the next one starts', SLOW, async () => {
  const dir = await keystore();
  // A process with the real lock and the real port, killed where it stands.
  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', `
      const { holdPort, takeSignerLock } = await import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)});
      const held = await holdPort({ port: 0 });
      await takeSignerLock(process.argv[1], held.port);
      console.log('held');
      setInterval(() => {}, 1000);`, dir],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  await new Promise((resolve) => child.stdout.once('data', resolve));
  assert.equal(locks(dir).length, 1);
  const during = await start(dir);
  assert.equal(await during.code, 1);
  assert.equal(during.asked(), 0);

  const ended = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await ended;
  assert.equal(locks(dir).length, 1, 'it had no chance to remove it');
  const next = await start(dir);
  assert.notEqual(next.url, '', next.out.join('\n'));
  assert.equal(locks(dir).length, 1, 'the one left behind is gone, and this signer has its own');
  next.stop();
  assert.equal(await next.code, 0);
  assert.deepEqual(locks(dir), []);
});

test('a lock left behind whose process id another program has now: the port says that no signer is there', SLOW, async () => {
  const dir = await keystore();
  const { port, close } = await heldPort();
  await close();
  leave(dir, { port }); // this process has the id, and nobody has the port
  const ran = await start(dir);
  assert.notEqual(ran.url, '', ran.out.join('\n'));
  ran.stop();
  assert.equal(await ran.code, 0);

  // And when the new signer is given the very port the old one had.
  leave(dir, { port });
  const same = await start(dir, port);
  assert.notEqual(same.url, '', same.out.join('\n'));
  same.stop();
  assert.equal(await same.code, 0);
  assert.deepEqual(locks(dir), []);
});

test('a lock is never taken from a process that is there and has its port, however old the lock is or quiet the port', SLOW, async () => {
  const dir = await keystore();
  const { port, close } = await heldPort(); // it takes the port and never answers
  const path = leave(dir, { port, taken: '2020-01-01T00:00:00.000Z' });
  const ran = await start(dir);
  assert.equal(await ran.code, 1);
  assert.equal(ran.asked(), 0);
  assert.ok(existsSync(path));
  await assert.rejects(takeSignerLock(dir, 1), SignerLocked);
  assert.deepEqual(locks(dir).map((name) => join(dir, name)), [path], 'the one that was refused left its own behind');
  await close();
});

test('a lock that cannot be judged is left where it is, and the person is told which file it is', SLOW, async () => {
  for (const [over, text, why] of [
    [{ host: 'another-machine' }, undefined, /on another machine or system \(another-machine/],
    [{ platform: 'plan9' }, undefined, /on another machine or system/],
    [{}, '', /does not say whose it is/],
    [{}, '{"pid":0,"port":4025}', /does not say whose it is/],
    [{ host: 'line\nbreak' }, undefined, /does not say whose it is/],
  ] as Array<[Record<string, unknown>, string | undefined, RegExp]>) {
    const dir = await keystore();
    const path = leave(dir, over, text);
    const ran = await start(dir);
    assert.equal(await ran.code, 1);
    assert.equal(ran.asked(), 0);
    const said = ran.out.join('\n');
    assert.match(said, why);
    assert.ok(said.includes(`remove the file ${path} yourself`), said);
    assert.ok(existsSync(path));
  }
});

test('a start that fails after the lock was taken lets go of it', SLOW, async () => {
  const dir = await keystore();
  writeFileSync(join(dir, JOURNAL_FILE), 'not a count\n');
  const ran = await start(dir);
  assert.equal(await ran.code, 1);
  assert.match(ran.out.join('\n'), /the count .* cannot be used/);
  assert.deepEqual(locks(dir), []);
});
