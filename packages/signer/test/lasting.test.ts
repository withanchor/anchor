/**
 * A signer that goes on after its terminal, and the request that ends one.
 *
 * Run in-process, with the terminal stood in for. What a real terminal does
 * is in terminal.test.ts, on macOS and Linux; on Windows it was tried by
 * hand. Every port here is a free one and every passphrase is made up.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signPolicy, type Policy, type SignedPolicy } from '@withanchor/core';
import { JOURNAL_FILE, KEYSTORE_FILE, LOG_FILE, openRuleKey, PAUSE_FILE, portTaken, readSealed, RULE_KEY_FILE, runSigner, signerControl, SignerLog, SignerUnreachable, signResume, startOptions, type SignerIo } from '../src/index.ts';

const RULE_PASSPHRASE = 'the rule is kept by a heron';
const WALLET_PASSPHRASE = 'the wallet is kept by an otter';
const seller = privateKeyToAccount(generatePrivateKey()).address;

const folder = () => join(mkdtempSync(join(tmpdir(), 'signer-lasting-')), 'state');

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

interface Ran {
  /** Settles with the exit code. */
  code: Promise<number>;
  url: string;
  out: string[];
  asked: string[];
  /** How many lines had been shown when the terminal was let go of, or undefined if it was not. */
  leftAt: () => number | undefined;
  /** End it as Ctrl-C does. */
  interrupt: () => void;
}

/** Start one and wait until it serves, or until it has ended without serving. */
async function start(args: string[], over: Partial<SignerIo> & { window?: boolean } = {}): Promise<Ran> {
  const out: string[] = [];
  const asked: string[] = [];
  let left: number | undefined;
  let interrupt = () => {};
  let url = '';
  let code!: Promise<number>;
  await new Promise<void>((ready) => {
    code = runSigner(args, {
      out: (line) => out.push(line),
      secret: async (question) => {
        asked.push(question);
        return /rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE;
      },
      line: async () => '',
      terminal: true,
      execArgv: ['--disable-sigusr1'],
      lasting: {
        window: over.window ?? false,
        leave: (dir) => {
          assert.ok(isAbsolute(dir) && existsSync(join(dir, KEYSTORE_FILE)), `not the signer's own folder, named whole: ${dir}`);
          left = out.length;
        },
      },
      env: {},
      serving: (running) => {
        url = running.url;
        ready();
        return new Promise<void>((resolve) => (interrupt = resolve));
      },
      ...over,
    });
    void code.then(() => ready());
  });
  return { code, url, out, asked, leftAt: () => left, interrupt: () => interrupt() };
}

async function made(): Promise<string> {
  const dir = folder();
  const ran = await start(['init', '--dir', dir]);
  assert.equal(await ran.code, 0, ran.out.join('\n'));
  return dir;
}

const ruleIn = (dir: string, over: Partial<Policy> = {}): SignedPolicy =>
  signPolicy(
    {
      id: 'pol_lasting',
      version: 1,
      agentId: 'agent_1',
      asset: 'USDC',
      maxPerPayment: '10000',
      maxTotal: '100000',
      allowedDestinations: [seller],
      notBefore: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      ...over,
    },
    openRuleKey(readSealed(join(dir, RULE_KEY_FILE)), RULE_PASSPHRASE),
  );

async function ask(url: string, rule: SignedPolicy) {
  const { address } = await signerControl({ url }).info();
  const authorization = { from: address, to: seller, value: '10000', validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 60), nonce: `0x${randomBytes(32).toString('hex')}` };
  const response = await fetch(`${url}/v1/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ network: 'eip155:84532', authorization, rule }) });
  return { status: response.status, body: (await response.json()) as { signature?: string; refused?: string } };
}

const post = (url: string, path: string, headers: Record<string, string>, body = '{}') => fetch(url + path, { method: 'POST', headers, body });
const JSON_TYPE = { 'content-type': 'application/json' };
const counted = (dir: string) => readFileSync(join(dir, JOURNAL_FILE), 'utf8').trimEnd().split('\n').length - 1;

test('one typing starts it. Once it listens it lets go of the terminal, and what it does from there is in the log', async () => {
  const dir = await made();
  // The folder is named from the one it is started in, which it leaves.
  const ran = await start(['start', '--lasting', '--dir', dir.startsWith(process.cwd().slice(0, 3)) ? relative(process.cwd(), dir) : dir, '--port', '0']);
  assert.equal(ran.asked.length, 1, 'one passphrase, once');
  assert.match(ran.asked[0]!, /^Wallet passphrase/);
  assert.equal(ran.leftAt(), ran.out.length, 'the terminal was let go of after the last line shown there');
  assert.match(ran.out.at(-1)!, /^listening  http:\/\/127\.0\.0\.1:\d+  \(this machine only\)\. Stop with: npx @withanchor\/cli signer stop --port \d+$/);

  const shown = ran.out.length;
  assert.equal((await ask(ran.url, ruleIn(dir))).status, 200);
  assert.equal((await ask(ran.url, ruleIn(dir, { allowedDestinations: [privateKeyToAccount(generatePrivateKey()).address] }))).status, 403);
  await signerControl({ url: ran.url }).stop();
  assert.equal(await ran.code, 0);
  assert.equal(ran.out.length, shown, 'nothing is said at a terminal that was let go of');

  const log = readFileSync(join(dir, LOG_FILE), 'utf8');
  const lines = log.trimEnd().split('\n');
  for (const line of lines) assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z {2}/);
  // What the terminal shows when one starts, then each decision, then the end.
  for (const what of [/ started, as process \d+$/, / wallet {5}0x[0-9a-fA-F]{40}/, / rule key {3}/, / count {6}no signature counted yet$/, / listening {2}http/, / signed: 0\.01 USDC to /, / refused: 10000 to /, / stopping: it was asked to at its port$/, / stopped$/]) {
    assert.ok(lines.some((line) => what.test(line)), `the log has no line like ${what}`);
  }
  assert.ok(!log.includes(WALLET_PASSPHRASE) && !log.includes(RULE_PASSPHRASE), 'a passphrase is in the log');
  assert.ok(!/0x[0-9a-fA-F]{64}/.test(log), 'something the length of a key is in the log');
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, LOG_FILE)).mode & 0o777, 0o600, 'only its owner can read the log');
});

test('a signer that stays in its terminal says there what it does, as before, and keeps no log', async () => {
  const dir = await made();
  for (const form of [[], ['--here']]) {
    const ran = await start(['start', '--dir', dir, '--port', '0', ...form]);
    assert.equal(ran.leftAt(), undefined);
    assert.match(ran.out.at(-1)!, /Stop with Ctrl-C\.$/);
    assert.equal((await ask(ran.url, ruleIn(dir))).status, 200);
    assert.match(ran.out.at(-1)!, /  signed: /);
    ran.interrupt();
    assert.equal(await ran.code, 0);
    assert.equal(ran.out.at(-1), 'stopped');
  }
  assert.equal(existsSync(join(dir, LOG_FILE)), false);
});

test('in a window of its own: what it is and when to close it come before the passphrase is asked for', async () => {
  const dir = await made();
  const seen: string[] = [];
  const ran = await start(['start', '--lasting', '--dir', dir, '--port', '0'], {
    window: true,
    out: (line) => seen.push(line),
    secret: async () => {
      seen.push('ASKED');
      return WALLET_PASSPHRASE;
    },
  });
  const before = seen.slice(0, seen.indexOf('ASKED'));
  assert.match(before[0]!, /^Anchor signer\./);
  assert.equal(before[1], 'If you did not just run "withanchor signer" or "withanchor setup" yourself, close this window.');
  const after = seen.slice(seen.indexOf('ASKED')).join('\n');
  assert.match(after, /until you restart this computer or close this window/);
  assert.ok(after.includes(join(dir, LOG_FILE)), 'the window says where the log is');
  // Text selected in a Windows console holds up whatever writes to it. So nothing is written there once it serves.
  const shown = seen.length;
  assert.equal((await ask(ran.url, ruleIn(dir))).status, 200);
  assert.equal(seen.length, shown);
  ran.interrupt();
  assert.equal(await ran.code, 0);

  // Started any other way, it does not speak of a window.
  const plain = await start(['start', '--lasting', '--dir', dir, '--port', '0']);
  assert.ok(!plain.out.join('\n').includes('window'));
  plain.interrupt();
  await plain.code;
});

test('nothing starts without a terminal, in either form', async () => {
  const dir = await made();
  for (const form of ['--lasting', '--here']) {
    const ran = await start(['start', form, '--dir', dir, '--port', '0'], { terminal: false });
    assert.equal(await ran.code, 2);
    assert.equal(ran.url, '');
    assert.equal(ran.asked.length, 0);
    assert.match(ran.out.join('\n'), /needs a person at a terminal/);
  }
  assert.equal(existsSync(join(dir, LOG_FILE)), false);
});

test('stop: the signer ends, its count is closed and whole, its port is free, and no passphrase was asked for', async () => {
  const dir = await made();
  const port = await freePort();
  for (const form of ['--lasting', '--here']) {
    const ran = await start(['start', form, '--dir', dir, '--port', String(port)]);
    assert.equal(ran.url, `http://127.0.0.1:${port}`);
    assert.equal(await portTaken(port), true);
    const before = counted(dir);
    assert.equal((await ask(ran.url, ruleIn(dir))).status, 200);
    const asked = ran.asked.length;

    const control = signerControl({ url: ran.url });
    await control.stop();
    assert.equal(await ran.code, 0, 'it ended by itself');
    assert.equal(ran.asked.length, asked);
    assert.equal(await portTaken(port), false, 'the port is free');
    await assert.rejects(control.info(), SignerUnreachable);
    assert.equal(counted(dir), before + 1);
  }
  // The count opens for the next one, on the same port, with everything it held.
  const next = await start(['start', '--dir', dir, '--port', String(port)]);
  assert.match(next.out.join('\n'), /2 signatures counted/);
  next.interrupt();
  assert.equal(await next.code, 0);
});

test('stop is refused from a web page, and by another name, method or type; the signer goes on', async () => {
  const dir = await made();
  const ran = await start(['start', '--lasting', '--dir', dir, '--port', '0']);
  const refusals: Array<[number, Promise<Response>]> = [
    [403, post(ran.url, '/v1/stop', { ...JSON_TYPE, origin: 'http://localhost:3000' })],
    [403, post(ran.url, '/v1/stop', { ...JSON_TYPE, origin: 'null' })],
    [403, post(ran.url, '/v1/stop', { ...JSON_TYPE, origin: ran.url })],
    // What a page can send without being asked about it first.
    [415, post(ran.url, '/v1/stop', { 'content-type': 'text/plain' })],
    [415, post(ran.url, '/v1/stop', { 'content-type': 'application/x-www-form-urlencoded' }, 'a=1')],
    [400, post(ran.url, '/v1/stop', JSON_TYPE, 'stop')],
    [405, fetch(`${ran.url}/v1/stop`)],
  ];
  for (const [status, response] of refusals) assert.equal((await response).status, status);
  // Under another name, as DNS rebinding would have it.
  const { port } = new URL(ran.url);
  const answer = await new Promise<string>((resolve, reject) => {
    let text = '';
    const socket = connect(Number(port), '127.0.0.1', () => socket.write(`POST /v1/stop HTTP/1.1\r\nhost: signer.example:${port}\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`));
    socket.on('data', (chunk) => (text += chunk));
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
  });
  assert.match(answer, /^HTTP\/1\.1 403 /);

  assert.equal((await ask(ran.url, ruleIn(dir))).status, 200, 'it still signs');
  ran.interrupt();
  assert.equal(await ran.code, 0);
});

test('stop: nothing is signed or counted for a request that comes after it', async () => {
  const dir = await made();
  const ran = await start(['start', '--lasting', '--dir', dir, '--port', '0']);
  const { port } = new URL(ran.url);
  const { address } = await signerControl({ url: ran.url }).info();
  const rule = ruleIn(dir);
  const body = JSON.stringify({ network: 'eip155:84532', authorization: { from: address, to: seller, value: '10000', validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 60), nonce: `0x${randomBytes(32).toString('hex')}` }, rule });
  // A request that is held open: its last byte is sent once the stop has been answered.
  let text = '';
  const socket = connect(Number(port), '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  socket.on('data', (chunk) => (text += chunk));
  const ended = new Promise((resolve) => socket.once('close', resolve));
  socket.write(`POST /v1/sign HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body.slice(0, -1)}`);
  await signerControl({ url: ran.url }).info(); // the held request has reached it by now
  await signerControl({ url: ran.url }).stop();
  socket.write(body.slice(-1));
  await ended;
  assert.match(text, /^HTTP\/1\.1 503 /);
  assert.match(text, /the signer is stopping/);
  assert.equal(await ran.code, 0);
  assert.equal(counted(dir), 0);
});

test('stop: a request that is never finished does not keep the signer up', async () => {
  const dir = await made();
  const ran = await start(['start', '--lasting', '--dir', dir, '--port', '0']);
  const socket = connect(Number(new URL(ran.url).port), '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  socket.on('error', () => {});
  socket.write(`POST /v1/sign HTTP/1.1\r\nhost: ${new URL(ran.url).host}\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{`);
  await signerControl({ url: ran.url }).info();
  await signerControl({ url: ran.url }).stop();
  assert.equal(await ran.code, 0);
  socket.destroy();
});

test('a pause survives a stop and a start, and is still lifted only by a statement signed with the rule key', async () => {
  const dir = await made();
  const first = await start(['start', '--lasting', '--dir', dir, '--port', '0']);
  const pause = await signerControl({ url: first.url }).pause();
  await signerControl({ url: first.url }).stop();
  assert.equal(await first.code, 0);
  assert.ok(existsSync(join(dir, PAUSE_FILE)));

  const second = await start(['start', '--lasting', '--dir', dir, '--port', '0']);
  assert.ok(second.out.some((line) => line.startsWith(`PAUSED     since ${pause.at}`)), 'whoever starts it is told');
  const control = signerControl({ url: second.url });
  assert.deepEqual((await control.info()).paused, pause);
  const refused = await ask(second.url, ruleIn(dir));
  assert.equal(refused.status, 403);
  assert.match(refused.body.refused ?? '', /the signer is paused/);
  assert.equal(counted(dir), 0);
  await control.resume(signResume({ pauseId: pause.id, resumedAt: new Date().toISOString() }, openRuleKey(readSealed(join(dir, RULE_KEY_FILE)), RULE_PASSPHRASE)));
  assert.equal((await ask(second.url, ruleIn(dir))).status, 200);
  await control.stop();
  assert.equal(await second.code, 0);
});

test('a port that is taken is said before a passphrase is asked for', async () => {
  const dir = await made();
  const other = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => other.once('listening', resolve));
  const { port } = other.address() as AddressInfo;
  const ran = await start(['start', '--lasting', '--dir', dir, '--port', String(port)]);
  assert.equal(await ran.code, 1);
  assert.equal(ran.asked.length, 0);
  assert.match(ran.out.join('\n'), new RegExp(`something listens at 127\\.0\\.0\\.1:${port} already.*signer stop --port ${port}`));
  // And one that is taken while it is typed is said then, and is not a signer that runs.
  await new Promise((resolve) => other.close(resolve));
  const late = createServer();
  const raced = await start(['start', '--lasting', '--dir', dir, '--port', String(port)], {
    secret: async () => {
      late.listen(port, '127.0.0.1');
      await new Promise((resolve) => late.once('listening', resolve));
      return WALLET_PASSPHRASE;
    },
  });
  assert.equal(await raced.code, 1);
  assert.equal(raced.leftAt(), undefined, 'the terminal was let go of by a signer that never listened');
  assert.match(raced.out.join('\n'), /something listens at/);
  late.close();
});

test('the log: a caller\'s words are one line in it and at the terminal, whatever a rule that nobody signed holds', async () => {
  const dir = await made();
  const forged = '\n2026-01-01T00:00:00.000Z  signed: 1000 USDC\u001b[2J\u202e';
  for (const form of ['--lasting', '--here']) {
    const ran = await start(['start', form, '--dir', dir, '--port', '0']);
    const rule = ruleIn(dir, { id: `pol${forged}` });
    assert.equal((await ask(ran.url, { ...rule, signature: 'AAAA' })).status, 403);
    ran.interrupt();
    assert.equal(await ran.code, 0);
    const text = form === '--here' ? ran.out.join('\n') : readFileSync(join(dir, LOG_FILE), 'utf8');
    const lines = text.split('\n').filter((line) => line.includes('1000 USDC'));
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^\d{4}-\S+Z {2}refused: 10000 to 0x[0-9a-fA-F]{40} under pol\?2026-01-01/, 'the caller made a line of its own');
    assert.ok(!/[^\x20-\x7e\n]/.test(text), 'something that is not plain text was written');
  }
});

test('the log: it is moved aside at its limit, and the two files are the most there is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'signer-log-'));
  const path = join(dir, LOG_FILE);
  const log = new SignerLog(path, 2000);
  for (let i = 0; i < 200; i++) log.write(`line ${i} ${'x'.repeat(60)}`);
  assert.ok(statSync(path).size <= 2000);
  assert.ok(statSync(`${path}.1`).size <= 2000);
  assert.match(readFileSync(path, 'utf8'), /line 199 /);
  assert.ok(!existsSync(`${path}.2`));
  // A very long line is cut, and one that is too long for the limit does not stop the log.
  log.write('y'.repeat(100_000));
  assert.ok(statSync(path).size <= 2000);
  log.write('and on');
  assert.match(readFileSync(path, 'utf8'), /and on\n$/);
});

test('the log: one that cannot be written stops nothing, and the person is told', async () => {
  const dir = await made();
  mkdirSync(join(dir, LOG_FILE)); // a folder where the file would be
  const ran = await start(['start', '--lasting', '--dir', dir, '--port', '0']);
  assert.match(ran.out.join('\n'), /^log {8}.*signer\.log could not be opened \(E[A-Z]+\)/m);
  assert.equal((await ask(ran.url, ruleIn(dir))).status, 200);
  await signerControl({ url: ran.url }).stop();
  assert.equal(await ran.code, 0);
  assert.equal(counted(dir), 1, 'and it was counted');
});

test('the log: one that others could read is closed to them', { skip: process.platform === 'win32' ? 'Windows has no such permissions' : false }, () => {
  const path = join(mkdtempSync(join(tmpdir(), 'signer-log-')), LOG_FILE);
  writeFileSync(path, 'before\n');
  chmodSync(path, 0o644);
  new SignerLog(path).write('after');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.match(readFileSync(path, 'utf8'), /^before\n\S+ {2}after\n$/);
});

test('stop, asked of a signer from before there was one, says how to end it', async () => {
  const old = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"refused":"there is nothing here"}');
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => old.once('listening', resolve));
  const url = `http://127.0.0.1:${(old.address() as AddressInfo).port}`;
  await assert.rejects(signerControl({ url }).stop(), /older signer, which cannot be asked to\. Stop it with Ctrl-C in its terminal/);
  old.close();
});

test('what the command reads of a start is what the signer reads', () => {
  const env = { LOCALAPPDATA: join('C:', 'own'), XDG_STATE_HOME: '/own' };
  assert.equal(startOptions([], env)!.port, 4025);
  assert.deepEqual(startOptions(['--dir', 'here', '--port', '4999'], env), { dir: 'here', port: 4999, here: false, savedPassphrase: false });
  assert.deepEqual(startOptions(['start', '--here', '--dir', 'here', '--port', '4999'], env), { dir: 'here', port: 4999, here: true, savedPassphrase: false });
  assert.equal(startOptions(['start', '--saved-passphrase'], env)!.savedPassphrase, true);
  // Left for the signer to refuse, or to do.
  for (const args of [['init'], ['stop'], ['--nothing'], ['start', 'extra'], ['--port', 'x'], ['--port'], ['start', '--import'], ['--real-funds'], ['--lasting']]) assert.equal(startOptions(args, env), undefined, args.join(' '));
});
