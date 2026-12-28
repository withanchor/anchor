/**
 * `withanchor signer` and `withanchor signer stop`: how the command starts a
 * signer that goes on, what it checks before and after, and how one is
 * ended.
 *
 * The signer here runs in this process and the way it is started is stood
 * in for, so that both systems' ways are held on every system. The real
 * start at a real terminal is in packages/signer/test/terminal.test.ts.
 * Every port is a free one: the default ports may belong to real signers.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, before, test } from 'node:test';
import { LIMITS_ANSWER, LIMITS_FILE, portTaken, runSigner, signerControl, stateDir, type SignerIo } from '@withanchor/signer';
import { CLI_USAGE, runCli, type CliIo } from '../src/index.ts';
import { runSignerProcess, signerCommand, windowCommand, type SignerProcessIo, type Started } from '../src/signer-process.ts';

const PASSPHRASE = 'made up for this test, twice over';
const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');

const own = mkdtempSync(join(tmpdir(), 'cli-signer-'));
const env = { LOCALAPPDATA: own, XDG_STATE_HOME: own };
const dir = stateDir(env);
const other = join(own, 'another');

const signerIo = (over: Partial<SignerIo> = {}): SignerIo => ({
  out: () => {},
  secret: async () => PASSPHRASE,
  line: async () => '',
  terminal: true,
  execArgv: ['--disable-sigusr1'],
  lasting: { window: false, leave: () => {} },
  env,
  serving: () => new Promise(() => {}),
  ...over,
});

before(async () => {
  for (const folder of [dir, other]) assert.equal(await runSigner(['init', '--dir', folder], signerIo()), 0);
});

/** The ports the tests were given. Each signer is ended with the test that started it: a keystore has one at a time. */
const running: number[] = [];
afterEach(async () => {
  for (const port of running.splice(0)) await ended(port).catch(() => {});
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  running.push(port);
  return port;
}

/** End the one at this port and wait until it is gone: a keystore has one signer, so the next is started after it. */
async function ended(port: number): Promise<void> {
  await signerControl({ url: `http://127.0.0.1:${port}` }).stop();
  for (let i = 0; i < 100 && (await portTaken(port)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
}

interface Calls {
  here: string[][];
  lasting: string[][];
  dirs: string[];
  letGo: number;
  ended: number;
}

/** The command's own side, with the start stood in for: a signer in this process, or whatever `launch` gives. */
function world(over: Partial<SignerProcessIo> = {}, launch?: (args: string[]) => Promise<number>) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Calls = { here: [], lasting: [], dirs: [], letGo: 0, ended: 0 };
  const io: SignerProcessIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: true,
    env,
    cwd: own,
    platform: 'linux',
    here: async (args) => {
      calls.here.push(args);
      return 7;
    },
    lasting: (args, dir): Started => {
      calls.dirs.push(dir);
      calls.lasting.push(args);
      return { ended: (launch ?? ((given) => runSigner(given, signerIo())))(args), letGo: () => void calls.letGo++, end: () => void calls.ended++ };
    },
    ...over,
  };
  return { io, calls, out: () => out.join('\n'), err: () => err.join('\n') };
}

const cli = async (args: string[], over: Partial<CliIo> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (line: string) => out.push(line), err: (line: string) => err.push(line), terminal: false, secret: () => assert.fail('a passphrase was asked for'), line: () => assert.fail('something was asked'), env, cwd: own, signer: async () => assert.fail('a signer was started'), ...over } as unknown as CliIo);
  return { code, out: out.join('\n'), err: err.join('\n') };
};

test('plain "withanchor signer" starts one that goes on, checks it, and says until when, how to stop it and where its log is', async () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const port = await freePort();
    const w = world({ platform });
    assert.equal(await runSignerProcess(['--port', String(port)], w.io), 0, w.err());
    assert.deepEqual(w.calls.lasting, [['start', '--lasting', '--dir', dir, '--port', String(port)]]);
    assert.deepEqual(w.calls.dirs, [dir], 'its own folder, which its window is opened from');
    assert.deepEqual([w.calls.here.length, w.calls.letGo, w.calls.ended], [0, 1, 0]);
    const { address } = await signerControl({ url: `http://127.0.0.1:${port}` }).info();
    assert.match(w.out(), new RegExp(`^signer {5}running at http://127\\.0\\.0\\.1:${port}, signs as ${address} \\(a test wallet\\)$`, 'm'));
    assert.match(w.out(), /goes on until you restart this computer, and holds your wallet key in memory until then/);
    assert.match(w.out(), new RegExp(`Stop it with: npx @withanchor/cli signer stop --port ${port}$`, 'm'));
    assert.ok(w.out().includes(join(dir, 'signer.log')));
    if (platform === 'win32') {
      assert.match(w.out(), /^A window named "Anchor signer" is open\. Type your wallet passphrase there, and not here\.$/m);
      assert.match(w.out(), /Closing the window named "Anchor signer" stops it/);
    } else {
      assert.match(w.out(), /You can close this terminal/);
      assert.ok(!/window/.test(w.out()));
    }
    // Again, with that one running: nothing is started, and nothing is asked.
    const again = world({ platform });
    assert.equal(await runSignerProcess(['start', '--port', String(port)], again.io), 0);
    assert.deepEqual([again.calls.lasting.length, again.calls.here.length], [0, 0]);
    assert.match(again.out(), /^signer {5}running already at .*Nothing was started$/m);
    await ended(port);
  }
});

test('--here stays in this terminal, and what the signer would refuse is left for it to refuse there', async () => {
  const port = await freePort();
  const cases: Array<[string[], Partial<SignerProcessIo>]> = [
    [['--here', '--port', String(port)], {}],
    [['start', '--here'], {}],
    [['init'], {}],
    [['init', '--dir', 'x', '--import'], {}],
    [['--no-such-option'], {}],
    [['--port', 'x'], {}],
    [['--lasting', '--port', String(port)], {}],
    [['--port', String(port)], { terminal: false }],
    [['--port', String(port), '--dir', 'nothing-here'], {}],
  ];
  for (const [args, over] of cases) {
    const w = world(over);
    assert.equal(await runSignerProcess(args, w.io), 7, args.join(' '));
    assert.deepEqual(w.calls.here, [args]);
    assert.equal(w.calls.lasting.length, 0, args.join(' '));
  }
});

test('a port that is another signer\'s, or another program\'s, or not known: nothing is started', async () => {
  const port = await freePort();
  const one = world();
  assert.equal(await runSignerProcess(['--port', String(port), '--dir', other], one.io), 0);
  const w = world();
  assert.equal(await runSignerProcess(['--port', String(port)], w.io), 1);
  assert.match(w.err(), /another signer is at .* It signs as 0x[0-9a-fA-F]{40} \(a test wallet\), and the keystore in .* is for 0x[0-9a-fA-F]{40}\. Nothing was started/);
  assert.equal(w.calls.lasting.length, 0);

  const server = createServer((_req, res) => res.end('{}')).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const taken = (server.address() as AddressInfo).port;
  const x = world();
  assert.equal(await runSignerProcess(['--port', String(taken)], x.io), 1);
  assert.match(x.err(), /something listens at/);
  assert.equal(x.calls.lasting.length, 0);
  server.closeAllConnections();
  server.close();

  const y = world();
  assert.equal(await runSignerProcess(['--port', '0'], y.io), 2);
  assert.match(y.err(), /needs a port you know/);
  assert.equal(y.calls.lasting.length, 0);
});

test('a signer that runs on this keystore at another port: nothing is started, and no window opens to say so', async () => {
  const port = await freePort();
  const first = world();
  assert.equal(await runSignerProcess(['--port', String(port)], first.io), 0, first.err());
  const w = world({ platform: 'win32' });
  assert.equal(await runSignerProcess(['--port', String(await freePort())], w.io), 1);
  assert.deepEqual([w.calls.here.length, w.calls.lasting.length], [0, 0]);
  assert.match(w.err(), new RegExp(`a signer runs on this keystore already: .*at port ${port}, .*signer stop --port ${port}`));
});

test('a signer that ends without listening is not said to run', async () => {
  for (const [platform, code, expected] of [['linux', 1, 1], ['linux', 2, 2], ['win32', 0, 1]] as const) {
    const port = await freePort();
    const w = world({ platform }, async () => code);
    assert.equal(await runSignerProcess(['--port', String(port)], w.io), expected);
    assert.ok(!/running/.test(w.out()));
    assert.equal(w.calls.letGo, 0);
    if (platform === 'win32') assert.match(w.err(), /not started/);
  }
});

test('Ctrl-C while it waits for the passphrase ends what it started, and starts nothing', async () => {
  for (const platform of ['linux', 'win32']) {
    const port = await freePort();
    let end!: (code: number) => void;
    const w = world({ platform }, () => new Promise<number>((resolve) => (end = resolve)));
    const run = runSignerProcess(['--port', String(port)], w.io);
    // It listens for Ctrl-C from the moment it starts one. This hands it that, as the terminal would.
    while (w.calls.lasting.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    process.emit('SIGINT');
    setTimeout(() => end(1), 20);
    assert.equal(await run, 1);
    assert.equal(w.calls.letGo, 0);
    if (platform === 'win32') assert.match(w.err() + w.out(), /If the window named "Anchor signer" is still open, close it|not started/);
  }
});

test('no process is handed a passphrase: not in what is run, and not in what the command asks for', async () => {
  const port = await freePort();
  const w = world({ env: { ...env, ANCHOR_SIGNER_PASSPHRASE: PASSPHRASE } });
  assert.equal(await runSignerProcess(['--port', String(port)], w.io), 0);
  assert.ok(!JSON.stringify(w.calls).includes(PASSPHRASE));
  // The command's side has no way to ask for one at all.
  assert.ok(!('secret' in w.io));
  for (const option of ['--passphrase', '--passphrase-file']) {
    const x = world();
    assert.equal(await runSignerProcess([option, PASSPHRASE], x.io), 7);
    assert.equal(x.calls.lasting.length, 0);
  }
});

test('a signer for real funds that has to ask about its limits: the command says where, and says it runs only once that is answered', async () => {
  // Made here, in a folder of its own, and holds nothing. What makes it one for real funds is a word in it.
  const real = join(own, 'real');
  assert.equal(await runSigner(['init', '--real-funds', '--dir', real], signerIo()), 0);
  rmSync(join(real, LIMITS_FILE));
  const args = async () => ['--dir', real, '--port', String(await freePort())];
  for (const platform of ['linux', 'win32']) {
    const refused = world({ platform });
    assert.equal(await runSignerProcess(await args(), refused.io), 1);
    assert.equal(refused.calls.lasting.length, 1);
    assert.ok(!refused.out().includes('running at'));
    if (platform === 'win32') assert.match(refused.out(), /is open\. It asks you something about your rules first\. Answer that, and type your wallet passphrase, there, and not here\.$/m);
  }
  assert.equal(existsSync(join(real, LIMITS_FILE)), false);
  const answered = world({ platform: 'win32' }, (given) => runSigner(given, signerIo({ line: async () => LIMITS_ANSWER })));
  assert.equal(await runSignerProcess(await args(), answered.io), 0, answered.err());
  assert.match(answered.out(), /running at .*\(a wallet for REAL FUNDS\)/);
  const again = world({ platform: 'win32' });
  // Once: the next one is told of the passphrase alone.
  await ended(running.at(-1)!);
  assert.equal(await runSignerProcess(await args(), again.io), 0, again.err());
  assert.match(again.out(), /is open\. Type your wallet passphrase there, and not here\.$/m);
});

test('Windows: the window is opened by whole paths, and nothing in a path can add to the line', () => {
  const args = ['start', '--lasting', '--dir', 'C:\\Users\\A & B\\it^s (x)\\state\\', '--port', '4999'];
  const run = windowCommand(args, 'C:\\Windows')!;
  const { command: node, args: signer } = signerCommand([]);
  assert.equal(run.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(run.args.slice(0, 3), ['/d', '/s', '/c'], 'no start-up command of cmd.exe\'s own');
  const line = run.args[3]!;
  assert.equal(line, `"start "Anchor signer" /wait "C:\\Windows\\System32\\conhost.exe" "${node}" "--disable-sigusr1" "${signer[1]}" "start" "--lasting" "--dir" "C:\\Users\\A & B\\it^s (x)\\state\\\\" "--port" "4999""`);
  for (const bad of ['C:\\%PATH%', 'C:\\a" & calc "', 'C:\\a\nb']) assert.equal(windowCommand(['--dir', bad], 'C:\\Windows'), undefined, bad);
  for (const root of [undefined, '', 'Windows', '.\\Windows']) assert.equal(windowCommand([], root), undefined, String(root));
});

test('Windows: the line, read by the real cmd.exe, gives the program exactly those arguments', { skip: process.platform === 'win32' ? false : 'needs cmd.exe' }, () => {
  // Without a window: the same quoting, with a program that says what it was given in the place of the console host.
  const args = ['--dir', 'C:\\A & B\\it^s (x) !\\', '--port', '4999'];
  const run = windowCommand(args, process.env.SystemRoot)!;
  const main = signerCommand([]).args[1]!;
  const line = run.args[3]!
    .replace('start "Anchor signer" /wait ', '')
    .replace(/"[^"]*conhost\.exe" /, '')
    .replace(`"${main}"`, '"-e" "console.log(JSON.stringify(process.argv.slice(1)))" "--"');
  const ran = spawnSync(run.command, [...run.args.slice(0, 3), line], { windowsVerbatimArguments: true, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(ran.stdout), args, ran.stderr);
});

test('when a window cannot be opened safely it says so, and how to start it here', async () => {
  const port = await freePort();
  const w = world({ platform: 'win32', lasting: () => undefined });
  assert.equal(await runSignerProcess(['--port', String(port)], w.io), 1);
  assert.match(w.err(), /Nothing was started/);
  assert.match(w.err(), /npx @withanchor\/cli signer --here$/m);
});

test('signer stop: ends the signer at a port, with nobody at a terminal and nothing asked', async () => {
  assert.match(CLI_USAGE, /"withanchor signer stop" ends it/);
  const port = await freePort();
  assert.equal(await runSignerProcess(['--port', String(port)], world().io), 0);
  const stopped = await cli(['signer', 'stop', '--port', String(port)]);
  assert.equal(stopped.code, 0, stopped.err);
  assert.match(stopped.out, new RegExp(`^stopped {4}The signer at http://127\\.0\\.0\\.1:${port} has ended\\. It signed as 0x[0-9a-fA-F]{40} \\(a test wallet\\)\\.$`, 'm'));
  assert.equal(await portTaken(port), false);

  const again = await cli(['signer', 'stop', '--port', String(port)]);
  assert.equal(again.code, 0);
  assert.match(again.out, /^not running No signer answers at .* There is nothing to stop\.$/);

  // Where the settings say it listens, when no port is given.
  assert.equal(await runSignerProcess(['--port', String(port)], world().io), 0);
  const named = await cli(['signer', 'stop'], { env: { ...env, ANCHOR_SIGNER_URL: `http://127.0.0.1:${port}` } });
  assert.equal(named.code, 0, named.err);
  assert.equal(await portTaken(port), false);
});

test('signer stop: it says stopped once the port is free, and not when the signer has only said that it will', async () => {
  const port = await freePort();
  assert.equal(await runSignerProcess(['--port', String(port)], world().io), 0);
  const info = await (await fetch(`http://127.0.0.1:${port}/v1/info`)).text();
  await signerControl({ url: `http://127.0.0.1:${port}` }).stop();
  while (await portTaken(port)) await new Promise((resolve) => setTimeout(resolve, 20));
  // One that takes its time to end, as one with requests in hand does.
  let closed = false;
  const slow = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    if (req.url !== '/v1/stop') return void res.end(info);
    res.end('{"stopping":true}');
    setTimeout(() => {
      closed = true;
      slow.close();
    }, 700);
  }).listen(port, '127.0.0.1');
  await new Promise((resolve) => slow.once('listening', resolve));
  const stopped = await cli(['signer', 'stop', '--port', String(port)]);
  assert.equal(stopped.code, 0, stopped.err);
  assert.match(stopped.out, /^stopped /);
  assert.ok(closed, 'it said stopped with the port still in use');
});

test('signer stop: what is not a signer is left alone, and what it is given is checked', async () => {
  const server = createServer((_req, res) => res.end('{}')).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const left = await cli(['signer', 'stop', '--port', String(port)]);
  assert.equal(left.code, 1);
  assert.match(left.err, /does not answer as a signer does\. It was left alone/);
  server.closeAllConnections();
  server.close();
  for (const args of [['--port', 'x'], ['--port', '0'], ['--port', '65536'], ['--port'], ['--no-such-option'], ['--dir', 'x'], ['now']]) {
    const odd = await cli(['signer', 'stop', ...args], { env: { ...env, ANCHOR_SIGNER_URL: 'http://127.0.0.1:9' } });
    assert.equal(odd.code, 2, args.join(' '));
    assert.match(odd.err, /^signer stop: /);
  }
});

test('as real processes with no terminal: no form starts, and stop still works', async () => {
  const port = await freePort();
  const real = { ...process.env, ...env, HOME: own };
  for (const form of [[], ['start'], ['--here'], ['--lasting']]) {
    const ran = spawnSync(process.execPath, [MAIN, 'signer', ...form, '--port', String(port)], { cwd: own, env: real, input: `${PASSPHRASE}\n`, encoding: 'utf8' });
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /signer: this needs a person at a terminal/);
  }
  assert.equal(await portTaken(port), false);
  assert.equal(await runSignerProcess(['--port', String(port)], world().io), 0);
  // Not spawnSync: the signer is in this process, and has to answer meanwhile.
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [MAIN, 'signer', 'stop', '--port', String(port)], { cwd: own, env: real, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  child.stdout.on('data', (chunk) => (said += chunk));
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 0);
  assert.match(said, /^stopped /);
});
