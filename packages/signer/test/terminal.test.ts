/**
 * `withanchor signer` at a real terminal, on macOS and Linux: it goes on
 * when the command has ended, when the terminal is closed, and when Ctrl-C
 * is pressed there.
 *
 * The terminal is a pseudo-terminal with a shell on it (terminal.py), and
 * the test is the person: it types the command, then the passphrase it made
 * up, then goes on using the shell. Everything else is real: the command,
 * under Node and under npx, the signer it starts, the sealed keystore, the
 * port. Nothing touches a network and no port is a default one.
 *
 * Not on Windows: Node has no pseudo-terminal there, and a signer has a
 * window of its own, which a test would put on the screen of whoever runs
 * it. That was tried by hand.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { JOURNAL_FILE, LIMITS_ANSWER, LIMITS_FILE, limitsUnread, LOG_FILE, portTaken, runSigner, signerControl, stateDir } from '../src/index.ts';

const REPO = join(import.meta.dirname, '..', '..', '..');
const PASSPHRASE = 'made up for this test, twice over';
const python = process.platform === 'win32' ? undefined : ['python3', 'python'].find((name) => spawnSync(name, ['-c', 'import pty'], { stdio: 'ignore' }).status === 0);
// Where the checks run there is a Python, and the test may not be passed over in silence.
if (process.env.CI && process.platform !== 'win32') assert.ok(python, 'no Python here to make a terminal with');
const skip = process.platform === 'win32' ? 'Windows has a window of its own, tried by hand' : python === undefined ? 'needs Python for a pseudo-terminal' : false;

const own = mkdtempSync(join(tmpdir(), 'signer-terminal-'));
/** The environment of the person: a state folder of its own, wherever the code looks for one. */
const env = { ...process.env, XDG_STATE_HOME: own, LOCALAPPDATA: own, HOME: own, PS1: '$ ', npm_config_update_notifier: 'false' } as Record<string, string>;
delete env.ENV;
const dir = stateDir(env);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A terminal window with a shell in it. */
function terminal(command: string[] = ['sh', '-i']) {
  const child = spawn(python!, [join(import.meta.dirname, 'terminal.py'), ...command], { cwd: REPO, env, stdio: ['pipe', 'pipe', 'inherit'] });
  let seen = '';
  child.stdout.on('data', (chunk) => (seen += chunk));
  // A terminal that ended by itself just before it is closed takes nothing more. Whatever was not typed for that reason is never seen, which fails the test that waits for it.
  child.stdin.on('error', () => {});
  const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return {
    seen: () => seen,
    type: (text: string) => void child.stdin.write(`${JSON.stringify({ type: text })}\n`),
    async until(what: RegExp, ms = 60_000) {
      const end = Date.now() + ms;
      while (!what.test(seen)) {
        if (Date.now() > end) assert.fail(`never seen: ${what}. The terminal shows:\n${seen}`);
        await sleep(50);
      }
    },
    async close() {
      if (child.exitCode === null) child.stdin.write(`${JSON.stringify({ close: true })}\n`);
      await ended;
    },
  };
}

const infoAt = (port: number) => signerControl({ url: `http://127.0.0.1:${port}` }).info();

/** The processes this test started and has to see end, by the number each wrote in its log. */
const processOf = () => Number(/started, as process (\d+)\n(?![\s\S]*started, as process)/.exec(readFileSync(join(dir, LOG_FILE), 'utf8'))![1]);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
  return !alive(pid);
}

const ports: number[] = [];

before(async () => {
  if (skip) return;
  const lines: string[] = [];
  const code = await runSigner(['init', '--dir', dir], { out: (line) => lines.push(line), secret: async () => PASSPHRASE, line: async () => '', terminal: true, execArgv: [], env, serving: async () => {} });
  assert.equal(code, 0, lines.join('\n'));
});

after(async () => {
  // Whatever a failed test left running, asked at the ports it was given.
  for (const port of ports) await signerControl({ url: `http://127.0.0.1:${port}` }).stop().catch(() => {});
});

for (const [how, command] of [
  ['the command itself', `'${process.execPath}' packages/cli/src/main.ts`],
  ['npx', 'npx --no-install withanchor'],
] as const) {
  test(`typed once at a terminal, through ${how}: it goes on after the command, after Ctrl-C there, and after the terminal`, { skip }, async () => {
    const port = await freePort();
    ports.push(port);
    const at = terminal();
    try {
      at.type(`${command} signer --port ${port}\r`);
      await at.until(/Wallet passphrase, for .*nothing is shown\): /);
      await sleep(300);
      at.type(`${PASSPHRASE}\r`);
      // The command says how it is, and ends: the shell takes the next line.
      await at.until(/signer {5}running at http:\/\/127\.0\.0\.1:\d+, signs as 0x[0-9a-fA-F]{40} \(a test wallet\)/);
      await at.until(/What it does is written in .*signer\.log/);
      at.type('echo back-$((40+2))\r');
      await at.until(/back-42/);
      assert.match(at.seen(), new RegExp(`It goes on until you restart this computer, and holds your wallet key in memory until then\\.\\r\\n +You can close this terminal\\.\\r\\n +Stop it with: npx @withanchor/cli signer stop --port ${port}\\r\\n`));
      assert.ok(!at.seen().includes(PASSPHRASE), 'what was typed was shown');
      assert.equal((at.seen().match(/passphrase, for/g) ?? []).length, 1, 'one typing');
      const pid = processOf();
      const { address } = await infoAt(port);

      // Ctrl-C in that terminal is not for it.
      at.type('\u0003');
      await sleep(300);
      at.type('\u0003');
      await sleep(700);
      assert.equal((await infoAt(port)).address, address);

      // Nothing it says goes to that terminal any more, and typing there is the shell's.
      const shown = at.seen().length;
      await fetch(`http://127.0.0.1:${port}/v1/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await sleep(300);
      assert.equal(at.seen().length, shown, `it wrote to a terminal it had let go of: ${at.seen().slice(shown)}`);
      assert.match(readFileSync(join(dir, LOG_FILE), 'utf8'), /refused: not a signing request \(network is missing\)\n$/);

      await at.close();
      await sleep(1000);
      assert.equal((await infoAt(port)).address, address);
      // It has something to say with no terminal there, says it in the log, and goes on.
      await fetch(`http://127.0.0.1:${port}/v1/sign/tempo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      await sleep(300);
      assert.match(readFileSync(join(dir, LOG_FILE), 'utf8'), /refused: not a request for a Tempo transaction .*\n$/);
      assert.equal((await infoAt(port)).address, address);
      assert.ok(alive(pid));

      // Ended from anywhere, with nobody at a terminal.
      const stop = spawnSync(process.execPath, ['packages/cli/src/main.ts', 'signer', 'stop', '--port', String(port)], { cwd: REPO, env, input: '', encoding: 'utf8' });
      assert.equal(stop.status, 0, stop.stderr);
      assert.match(stop.stdout, /^stopped {4}The signer at /);
      assert.ok(await gone(pid), 'the process is still there');
      assert.equal(await portTaken(port), false);
      assert.match(readFileSync(join(dir, LOG_FILE), 'utf8'), /stopping: it was asked to at its port\n\S+ {2}stopped\n$/);
    } finally {
      await at.close();
    }
  });
}

test('setup typed at a terminal: a line answered to it, the passphrase twice to the signer, a line to it again, and the shell has the terminal back', { skip }, async () => {
  // Two programs read from one terminal in turn. What is typed for one must not go to the other.
  const port = await freePort();
  ports.push(port);
  const fresh = mkdtempSync(join(tmpdir(), 'signer-terminal-setup-'));
  const at = terminal();
  try {
    // The chain is a port with nothing behind it, so no network is asked what the wallet holds.
    at.type(`XDG_STATE_HOME='${fresh}' HOME='${fresh}' RPC_URL=http://127.0.0.1:9 '${process.execPath}' packages/cli/src/main.ts setup --network base-sepolia --port ${port} --wait 0\r`);
    await at.until(/Press Enter to take this rule, or type c to change it: /);
    await sleep(300);
    at.type('\r');
    await at.until(/New passphrase \(.*nothing is shown\): /);
    await sleep(300);
    at.type(`${PASSPHRASE}\r`);
    await at.until(/The passphrase again: /);
    await sleep(300);
    at.type(`${PASSPHRASE}\r`);
    await at.until(/Its number, or Enter for none now: /);
    await sleep(300);
    at.type('\r');
    await at.until(/how it stands[\s\S]*Done\.\r\n[\s\S]*Keep two things: /);
    at.type('echo back-$((40+3))\r');
    await at.until(/back-43/);
    assert.ok(!at.seen().includes(PASSPHRASE), 'what was typed was shown');
    const { address } = await infoAt(port);
    assert.ok(at.seen().includes(address));

    // The terminal closes, and the signer that setup left goes on.
    await at.close();
    await sleep(1000);
    assert.equal((await infoAt(port)).address, address);
  } finally {
    await at.close();
  }
});

test('setup for both networks typed at a terminal: both rules and their sum before one passphrase, and Ctrl-C at a later question leaves the signer and both rules', { skip }, async () => {
  const port = await freePort();
  ports.push(port);
  const fresh = mkdtempSync(join(tmpdir(), 'signer-terminal-both-'));
  const at = terminal();
  try {
    at.type(`XDG_STATE_HOME='${fresh}' HOME='${fresh}' '${process.execPath}' packages/cli/src/main.ts setup --port ${port} --wait 0\r`);
    await at.until(/Together they allow up to 1\.00: 0\.50 USDC on Base Sepolia and 0\.50 OUSD on Tempo Moderato\.[\s\S]*Press Enter to take these rules, or type c to change them: /);
    await sleep(300);
    at.type('\r');
    await at.until(/New passphrase \(.*nothing is shown\): /);
    await sleep(300);
    at.type(`${PASSPHRASE}\r`);
    await at.until(/The passphrase again: /);
    await sleep(300);
    at.type(`${PASSPHRASE}\r`);
    // Left here, before the wallet's money is looked at, so that no network is asked: the second one has no address of its own to be given.
    await at.until(/Its number, or Enter for none now: /);
    await sleep(300);
    at.type('\u0003');
    await at.until(/setup: stopped\. What was made stays, and the signer goes on\./);
    at.type('echo back-$((40+3))\r');
    await at.until(/back-43/);
    assert.ok(!at.seen().includes(PASSPHRASE), 'what was typed was shown');
    assert.ok(at.seen().includes((await infoAt(port)).address));
    const made = readdirSync(join(stateDir({ XDG_STATE_HOME: fresh, HOME: fresh }), '..', 'payments', 'test')).sort();
    assert.deepEqual(made, ['policy.json', 'policy.tempo-moderato.json', 'public-key.pem', 'settings.env']);
  } finally {
    await at.close();
  }
});

test('started by a script: a later Ctrl-C there does not reach it, and at its end it leaves that terminal as it is', { skip }, async () => {
  // A shell at a prompt keeps Ctrl-C from what it started before. A script does not: all it starts is in one group, and only a session of its own keeps the signer out.
  const port = await freePort();
  ports.push(port);
  const at = terminal([
    'sh',
    '-c',
    `trap : INT; '${process.execPath}' packages/cli/src/main.ts signer --port ${port}; stty -echo -icanon; echo ready-$((1+2)); sleep 60; echo woke-$((2+2)); read line; stty -a | tr "\\n" " "; echo done-$((4+4))`,
  ]);
  try {
    await at.until(/Wallet passphrase, for .*nothing is shown\): /);
    await sleep(300);
    at.type(`${PASSPHRASE}\r`);
    await at.until(/ready-3/);
    const pid = processOf();
    await sleep(300);
    at.type('\u0003');
    await at.until(/woke-4/, 20_000);
    await sleep(500);
    await infoAt(port);
    assert.ok(alive(pid), 'Ctrl-C in the script ended the signer');

    // The script has the terminal in a mode of its own, and the signer that was started in it ends.
    await signerControl({ url: `http://127.0.0.1:${port}` }).stop();
    assert.ok(await gone(pid));
    await sleep(300);
    at.type('\r');
    await at.until(/done-8/);
    const now = at.seen().slice(at.seen().indexOf('woke-4'));
    assert.match(now, /[ ;]-echo[ ;]/, 'the signer put the terminal back as it had found it');
    assert.match(now, /[ ;]-icanon[ ;]/);
  } finally {
    await at.close();
  }
});

test('a signer for real funds with no note that its limits were read: the question is asked at this terminal, first, and a wrong answer leaves nothing running', { skip }, async () => {
  // A keystore of its own, made here, that holds nothing. What makes it one for real funds is a word in it.
  const fresh = mkdtempSync(join(tmpdir(), 'signer-terminal-limits-'));
  const its = stateDir({ XDG_STATE_HOME: fresh, HOME: fresh });
  const said: string[] = [];
  const code = await runSigner(['init', '--real-funds', '--dir', its], { out: (line) => said.push(line), secret: async () => PASSPHRASE, line: async () => '', terminal: true, execArgv: [], env, serving: async () => {} });
  assert.equal(code, 0, said.join('\n'));
  rmSync(join(its, LIMITS_FILE));
  const port = await freePort();
  ports.push(port);
  const line = `XDG_STATE_HOME='${fresh}' HOME='${fresh}' '${process.execPath}' packages/cli/src/main.ts signer --port ${port}\r`;
  const at = terminal();
  try {
    at.type(line);
    await at.until(/The fixed limits are gone\.[\s\S]*Type "my rules are the limit" to go on: /);
    await sleep(300);
    at.type('yes\r');
    await at.until(/signer: not started\. Nothing was signed and nothing was changed/);
    at.type('echo back-$((40+4))\r');
    await at.until(/back-44/);
    assert.ok(!at.seen().includes('passphrase'), 'the passphrase was asked for');
    assert.equal(await portTaken(port), false);
    assert.equal(limitsUnread(its), true);

    at.type(line);
    await at.until(/not started[\s\S]*Type "my rules are the limit" to go on: /);
    await sleep(300);
    at.type(`${LIMITS_ANSWER}\r`);
    await at.until(/Wallet passphrase, for .*nothing is shown\): /);
    await sleep(300);
    at.type(`${PASSPHRASE}\r`);
    await at.until(/signer {5}running at http:\/\/127\.0\.0\.1:\d+, signs as 0x[0-9a-fA-F]{40} \(a wallet for REAL FUNDS\)/);
    at.type('echo back-$((40+5))\r');
    await at.until(/back-45/);
    assert.ok(!at.seen().includes(PASSPHRASE), 'what was typed was shown');
    assert.equal(limitsUnread(its), false);
    assert.equal((await infoAt(port)).realFunds, true);
  } finally {
    await at.close();
  }
});

test('Ctrl-C at the prompt, a wrong passphrase and a terminal closed at the prompt each leave nothing running', { skip }, async () => {
  const count = readFileSync(join(dir, JOURNAL_FILE), 'utf8');
  const port = await freePort();
  ports.push(port);
  const line = `'${process.execPath}' packages/cli/src/main.ts signer --port ${port}\r`;
  const signers = () => spawnSync('ps', ['-A', '-o', 'args'], { encoding: 'utf8' }).stdout.split('\n').filter((args) => args.includes(`--port ${port}`) && args.includes('--lasting'));

  const at = terminal();
  try {
    at.type(line);
    await at.until(/Wallet passphrase, for .*nothing is shown\): /);
    await sleep(300);
    assert.equal(signers().length, 1, 'the signer is there, asking');
    at.type('\u0003');
    await sleep(500);
    at.type('echo after-$((1+1))\r');
    await at.until(/after-2/);
    assert.deepEqual(signers(), []);

    at.type(line);
    await at.until(/(Wallet passphrase, for [\s\S]*){2}nothing is shown\): /);
    await sleep(300);
    at.type('not the passphrase at all\r');
    await at.until(/signer: .*(does not open|passphrase|damaged)/i);
    at.type('echo after-$((2+1))\r');
    await at.until(/after-3/);
    assert.deepEqual(signers(), []);
    assert.ok(!at.seen().includes('not the passphrase at all'));

    at.type(line);
    await at.until(/(Wallet passphrase, for [\s\S]*){3}nothing is shown\): /);
    await sleep(300);
    assert.equal(signers().length, 1);
  } finally {
    await at.close();
  }
  for (let i = 0; i < 50 && signers().length > 0; i++) await sleep(100);
  assert.deepEqual(signers(), [], 'a signer went on asking at a terminal that is gone');
  assert.equal(await portTaken(port), false);
  assert.equal(readFileSync(join(dir, JOURNAL_FILE), 'utf8'), count);
});

test('a write to the closed terminal does not end a process that let go of it, and at its end it leaves that terminal as it is', { skip }, async () => {
  // The signer's own way of letting go, in a program with no key that writes to its terminal all the same, as a warning of Node's would.
  const out = join(own, 'let-go.txt');
  const script = join(own, 'let-go.mjs');
  writeFileSync(
    script,
    `import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { leaveTerminal } from ${JSON.stringify(pathToFileURL(join(REPO, 'packages/signer/src/prompt.ts')).href)};
process.on('exit', (code) => appendFileSync(${JSON.stringify(out)}, 'exit ' + code + '\\n'));
process.stdin.setRawMode(true);
process.stdin.setRawMode(false);
process.stderr.write('here\\n');
leaveTerminal();
createServer((req, res) => {
  if (req.url === '/end') { res.end('ending'); setTimeout(() => process.exit(0), 50); return; }
  process.stderr.write('to a terminal that may be gone\\n');
  console.error('and again');
  console.log('and on the other stream');
  res.end('wrote');
}).listen(Number(process.argv[2]), '127.0.0.1', () => appendFileSync(${JSON.stringify(out)}, 'up\\n'));
`,
  );
  const get = async (port: number, path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { connection: 'close' } })).text();
  const up = async (times: number) => {
    for (let i = 0; i < 200 && (!existsSync(out) || readFileSync(out, 'utf8').split('up\n').length - 1 < times); i++) await sleep(50);
  };
  /** Start it in a session of its own from the shell of this terminal, as the command does. */
  const launch = (port: number) => `'${process.execPath}' -e "require('child_process').spawn(process.execPath, ['${script}', '${port}'], { stdio: 'inherit', detached: true }).unref()"\r`;

  // Closed, then written to, more than once.
  const first = await freePort();
  const closing = terminal();
  closing.type(launch(first));
  await closing.until(/here/);
  await up(1);
  await closing.close();
  await sleep(500);
  for (let i = 0; i < 3; i++) {
    assert.equal(await get(first, '/write'), 'wrote');
    await sleep(200);
  }
  assert.equal(await get(first, '/end'), 'ending');

  // Not closed: another program has the terminal in a mode of its own when this one ends.
  const second = await freePort();
  const staying = terminal();
  try {
    staying.type(launch(second));
    await up(2);
    await sleep(300);
    staying.type('stty -echo -icanon; stty -a | tr "\\n" " "; echo set-$((3+4))\r');
    await staying.until(/set-7/);
    assert.equal(await get(second, '/end'), 'ending');
    await sleep(800);
    staying.type('stty -a | tr "\\n" " "; echo after-$((4+4))\r');
    await staying.until(/after-8/);
    const now = staying.seen().slice(staying.seen().lastIndexOf('set-7'));
    assert.match(now, /[ ;]-echo[ ;]/, 'the mode another program had set was undone');
    assert.match(now, /[ ;]-icanon[ ;]/);
  } finally {
    await staying.close();
  }
  assert.equal(readFileSync(out, 'utf8'), 'up\nexit 0\nup\nexit 0\n');
});
