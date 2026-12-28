/**
 * The signer's two commands, `init` and `start`.
 *
 * Run in-process through `runSigner` with the terminal stood in for: what a
 * person would type is given by the test. Once each as a real process, with
 * no terminal, which is the one thing about a terminal a test can show.
 * Typing a passphrase at a real terminal with nothing echoed is not tested
 * here.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { signPolicy, type Policy, type SignedPolicy } from '@withanchor/core';
import { Interrupted, JOURNAL_FILE, KEYSTORE_FILE, openKeystore, openRuleKey, readSealed, RULE_KEY_FILE, runSigner, stateDir, type SignerIo } from '../src/index.ts';

type Hex = `0x${string}`;

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const RULE_PASSPHRASE = 'the rule is kept by a heron';
const WALLET_PASSPHRASE = 'the wallet is kept by an otter';
const NETWORK = 'eip155:84532';
const recipient = privateKeyToAccount(generatePrivateKey()).address;
const stranger = privateKeyToAccount(generatePrivateKey()).address;
const seconds = () => Math.floor(Date.now() / 1000);

interface Run {
  code: number;
  out: string;
  asked: string[];
}

interface Typed {
  /** What is typed at a prompt with nothing echoed, by what the prompt asks. */
  secret?: (question: string) => string;
  /** What is typed at a prompt that shows it. */
  line?: (question: string) => string;
  terminal?: boolean;
  execArgv?: string[];
  debugger?: boolean;
  env?: Record<string, string | undefined>;
  /** Runs while the signer listens. The signer stops when it returns. */
  while?: (url: string) => Promise<void>;
}

const typedSecret = (question: string) => (/rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE);

async function run(args: string[], typed: Typed = {}): Promise<Run> {
  const out: string[] = [];
  const asked: string[] = [];
  const io: SignerIo = {
    out: (line) => out.push(line),
    secret: async (question) => {
      asked.push(question);
      return (typed.secret ?? typedSecret)(question);
    },
    line: async (question) => {
      asked.push(question);
      return (typed.line ?? (() => ''))(question);
    },
    terminal: typed.terminal ?? true,
    execArgv: typed.execArgv ?? ['--disable-sigusr1'],
    debugger: typed.debugger,
    env: typed.env ?? {},
    serving: async (running) => {
      await typed.while?.(running.url);
    },
  };
  const code = await runSigner(args, io);
  return { code, out: out.join('\n'), asked };
}

const folder = () => mkdtempSync(join(tmpdir(), 'signer-main-'));

const policy = (over: Partial<Policy> = {}): Policy => ({
  id: 'pol_main',
  version: 1,
  agentId: 'agent_1',
  asset: 'USDC',
  maxPerPayment: '10000',
  maxTotal: '20000',
  allowedDestinations: [recipient],
  notBefore: new Date(Date.now() - 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});

/** A rule signed with the rule key that `init` sealed in `dir`. */
const ruleFrom = (dir: string, over: Partial<Policy> = {}): SignedPolicy => signPolicy(policy(over), openRuleKey(readSealed(join(dir, RULE_KEY_FILE)), RULE_PASSPHRASE));

async function ask(url: string, signed: SignedPolicy, over: Record<string, string> = {}) {
  const info = (await (await fetch(`${url}/v1/info`)).json()) as { address: Hex };
  const authorization = {
    from: info.address,
    to: recipient,
    value: '10000',
    validAfter: '0',
    validBefore: String(seconds() + 60),
    nonce: `0x${randomBytes(32).toString('hex')}`,
    ...over,
  };
  const response = await fetch(`${url}/v1/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ network: NETWORK, authorization, rule: signed }) });
  return { status: response.status, body: (await response.json()) as { signature?: string; refused?: string } };
}

test('init: makes the keystore, the sealed rule key and an empty count, and shows nothing secret', async () => {
  const dir = join(folder(), 'state');
  const made = await run(['init', '--dir', dir]);
  assert.equal(made.code, 0, made.out);
  assert.deepEqual(readdirSync(dir).sort(), [JOURNAL_FILE, KEYSTORE_FILE, RULE_KEY_FILE].sort());
  // Each passphrase is asked for twice, and nothing else is asked without echo.
  assert.equal(made.asked.length, 4);

  const address = /0x[0-9a-fA-F]{40}/.exec(made.out)?.[0];
  assert.ok(address, 'the address is not shown');
  assert.match(made.out, /[0-9a-f]{4}( [0-9a-f]{4}){15}/, 'the fingerprint of the pinned key is not shown');
  assert.match(made.out, /test network/);

  const files = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')).join('\n');
  for (const text of [made.out, files]) {
    assert.ok(!text.includes(RULE_PASSPHRASE) && !text.includes(WALLET_PASSPHRASE), 'a passphrase was written or shown');
    assert.ok(!text.includes('PRIVATE KEY'));
  }
  assert.ok(!/0x[0-9a-fA-F]{64}/.test(made.out), 'something the length of a key was shown');
  assert.equal(readSealed(join(dir, KEYSTORE_FILE)).about.address, address);
  assert.equal(readSealed(join(dir, KEYSTORE_FILE)).about.realFunds, false);

  // A second run changes nothing and asks for nothing.
  const before = readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8'));
  const again = await run(['init', '--dir', dir]);
  assert.equal(again.code, 1);
  assert.match(again.out, /already/);
  assert.equal(again.asked.length, 0);
  assert.deepEqual(readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf8')), before);
});

test('init: before the first prompt it says which passphrases are coming and what each protects', async () => {
  /** What the person sees, in order: lines, and `? question` for each prompt. */
  const transcript = async (args: string[]) => {
    const seen: string[] = [];
    const code = await runSigner(args, {
      out: (line) => seen.push(line),
      secret: async (question) => {
        seen.push(`? ${question}`);
        return typedSecret(question);
      },
      line: async () => '',
      terminal: true,
      execArgv: [],
      env: {},
      serving: async () => {},
    });
    const first = seen.findIndex((line) => line.startsWith('? '));
    return { code, seen: seen.join('\n'), before: seen.slice(0, Math.max(first, 0)).join('\n') };
  };

  const dir = join(folder(), 'state');
  const both = await transcript(['init', '--dir', dir]);
  assert.equal(both.code, 0, both.seen);
  assert.match(both.before, /two new passphrases/i);
  assert.match(both.before, /rule passphrase[^\n]*rule key/i);
  assert.match(both.before, /wallet passphrase[^\n]*wallet key/i);
  assert.match(both.before, /different/i);
  assert.match(both.before, /cannot be recovered/i);
  assert.match(both.before, /at least 14 characters/);
  assert.ok(!both.seen.includes(RULE_PASSPHRASE) && !both.seen.includes(WALLET_PASSPHRASE));

  // Around a rule key that is already there: its passphrase is asked for, and only the wallet's is new.
  rmSync(join(dir, KEYSTORE_FILE));
  rmSync(join(dir, JOURNAL_FILE));
  const one = await transcript(['init', '--dir', dir]);
  assert.equal(one.code, 0, one.seen);
  assert.match(one.before, /rule passphrase you chose/i);
  assert.match(one.before, /one new passphrase/i);
  assert.match(one.before, /wallet passphrase[^\n]*wallet key/i);
  assert.match(one.before, /cannot be recovered/i);
});

test('init: a short passphrase, or two that differ, is asked for again, and nothing is made before it is right', async () => {
  const dir = join(folder(), 'state');
  const typed = ['short', 'a passphrase, number 1', 'a passphrase, number 2', RULE_PASSPHRASE, RULE_PASSPHRASE, 'short', WALLET_PASSPHRASE, WALLET_PASSPHRASE];
  const right = await run(['init', '--dir', dir], { secret: () => typed.shift()! });
  assert.equal(right.code, 0, right.out);
  assert.equal(typed.length, 0);
  assert.equal(right.out.split('That is too short: a passphrase must be at least 14 characters. Try again.').length - 1, 2);
  assert.equal(right.out.split('The two passphrases are not the same. Type both again.').length - 1, 1);
  assert.doesNotMatch(right.out, /number [12]/);
  openKeystore(readSealed(join(dir, KEYSTORE_FILE)), WALLET_PASSPHRASE);

  // Several that are refused, then Ctrl-C, at the first passphrase and at the second.
  for (const answers of [['short', 'short'], [RULE_PASSPHRASE, RULE_PASSPHRASE, 'short', 'short']]) {
    const left = join(folder(), 'state');
    const stopped = await run(['init', '--dir', left], {
      secret: () => {
        const next = answers.shift();
        if (next === undefined) throw new Interrupted('interrupted');
        return next;
      },
    });
    assert.equal(stopped.code, 1);
    assert.match(stopped.out, /signer: stopped$/);
    assert.ok(!existsSync(left));
  }
});

test('init --import: the wallet key is taken at a prompt, and an existing rule key is pinned through its passphrase', async () => {
  const dir = join(folder(), 'state');
  const walletKey = generatePrivateKey();
  const first = await run(['init', '--dir', dir]);
  assert.equal(first.code, 0, first.out);
  // The wallet is made again, around the rule key that is already there.
  rmSync(join(dir, KEYSTORE_FILE));
  rmSync(join(dir, JOURNAL_FILE));
  const ruleKeyBefore = readFileSync(join(dir, RULE_KEY_FILE), 'utf8');

  const imported = await run(['init', '--dir', dir, '--import'], { secret: (question) => (/wallet key/i.test(question) ? walletKey : typedSecret(question)) });
  assert.equal(imported.code, 0, imported.out);
  assert.ok(imported.out.includes(privateKeyToAccount(walletKey).address));
  assert.ok(!imported.out.toLowerCase().includes(walletKey.slice(2).toLowerCase()), 'the imported key was shown');
  assert.equal(readFileSync(join(dir, RULE_KEY_FILE), 'utf8'), ruleKeyBefore, 'the rule key was rewritten');
  // One prompt for the rule passphrase (the key exists), one for the key, two for the new wallet passphrase.
  assert.equal(imported.asked.length, 4);

  const other = join(folder(), 'state');
  const bad = await run(['init', '--dir', other, '--import'], { secret: (question) => (/wallet key/i.test(question) ? 'my key is 0x1234' : typedSecret(question)) });
  assert.equal(bad.code, 1);
  assert.ok(!bad.out.includes('0x1234'), 'what was typed for the key was shown');
  assert.ok(!existsSync(join(other, KEYSTORE_FILE)));

  // A key given as an argument is refused before anything is asked or made.
  const third = join(folder(), 'state');
  const argued = await run(['init', '--dir', third, '--import', walletKey]);
  assert.equal(argued.code, 2);
  assert.ok(!argued.out.toLowerCase().includes(walletKey.slice(2).toLowerCase()));
  assert.equal(argued.asked.length, 0);
  assert.ok(!existsSync(third));
});

test('start: signs under a rule made with the pinned key, and the count is there after a restart', async () => {
  const dir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  const signed = ruleFrom(dir); // 0.02 in total

  const first = await run(['start', '--dir', dir, '--port', '0'], {
    while: async (url) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal((await ask(url, signed)).status, 200);
      assert.equal((await ask(url, signed, { to: stranger })).status, 403);
    },
  });
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /no signature counted yet|0 signatures/);
  assert.ok(!first.out.includes(WALLET_PASSPHRASE));

  const second = await run(['start', '--dir', dir, '--port', '0'], {
    while: async (url) => {
      assert.equal((await ask(url, signed)).status, 200);
      const third = await ask(url, signed);
      assert.equal(third.status, 403);
      assert.match(third.body.refused ?? '', /exceed the total budget/);
    },
  });
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /1 signature/);
  assert.match(second.out, /pol_main/);
});

test('start: it says what a rule that may pay any seller means here, and each signature under one says so on its line', async () => {
  const dir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  const withList = ruleFrom(dir);
  const open = ruleFrom(dir, { id: 'pol_open', anySeller: true, allowedDestinations: [] });

  const ran = await run(['start', '--dir', dir, '--port', '0'], {
    while: async (url) => {
      // The rule with a list: the stranger is refused. The open rule: the stranger is signed for.
      assert.equal((await ask(url, withList, { to: stranger })).status, 403);
      assert.equal((await ask(url, withList)).status, 200);
      assert.equal((await ask(url, open, { to: stranger })).status, 200);
    },
  });
  assert.equal(ran.code, 0, ran.out);
  // Said at every start, before anything is signed: a rule comes with each request, so the signer cannot know which is in force.
  const [atStart] = ran.out.split('listening');
  assert.match(atStart!, /A rule may say that any seller may be paid\. Under one, this signer signs for any address, a plain transfer included/);
  assert.match(atStart!, /what is left of that rule's total is the limit/);
  // And on the line of the one signature given under the open rule, and of no other.
  const signedLines = ran.out.split('\n').filter((line) => /  signed: /.test(line));
  assert.equal(signedLines.length, 2, ran.out);
  assert.ok(!/any address/.test(signedLines[0]!), signedLines[0]);
  assert.match(signedLines[1]!, new RegExp(`to ${stranger} on base-sepolia under pol_open v1, a rule that pays any address`));
});

test('start: a wrong passphrase starts nothing', async () => {
  const dir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  let served = false;
  const wrong = await run(['start', '--dir', dir, '--port', '0'], { secret: () => 'not the passphrase, at all', while: async () => void (served = true) });
  assert.equal(wrong.code, 1);
  assert.ok(!served, 'the signer listened');
  assert.ok(!wrong.out.includes('not the passphrase, at all'));

  const nothing = await run(['start', '--dir', join(folder(), 'empty'), '--port', '0']);
  assert.equal(nothing.code, 1);
  assert.match(nothing.out, /signer init/);
  assert.equal(nothing.asked.length, 0);
});

test('a swapped public key file has no effect on a running signer, or on the next one', async () => {
  const dir = join(folder(), 'state');
  const project = folder();
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  const publicKeyFile = join(project, 'public-key.pem');
  const attacker = generateKeyPairSync('ed25519');
  const forged = signPolicy(policy({ allowedDestinations: [stranger], maxPerPayment: '1000000', maxTotal: '1000000' }), attacker.privateKey);
  const swap = () => writeFileSync(publicKeyFile, attacker.publicKey.export({ type: 'spki', format: 'pem' }));
  const signed = ruleFrom(dir);

  const attempt = async (url: string) => {
    const refused = await ask(url, forged, { to: stranger });
    assert.equal(refused.status, 403);
    assert.match(refused.body.refused ?? '', /signature is not valid/);
  };

  writeFileSync(publicKeyFile, 'the developer public key would be here');
  const running = await run(['start', '--dir', dir, '--port', '0'], {
    while: async (url) => {
      swap(); // while it runs
      await attempt(url);
      assert.equal((await ask(url, signed)).status, 200);
    },
  });
  assert.equal(running.code, 0, running.out);

  // The file stays swapped, and the signer is started again, from the project folder for good measure.
  const cwd = process.cwd();
  process.chdir(project);
  try {
    const restarted = await run(['start', '--dir', dir, '--port', '0'], {
      env: { POLICY_PUBLIC_KEY_FILE: publicKeyFile },
      while: async (url) => {
        await attempt(url);
        assert.equal((await ask(url, signed)).status, 200);
      },
    });
    assert.equal(restarted.code, 0, restarted.out);
  } finally {
    process.chdir(cwd);
  }
});

test('start: a count that is missing is said, and nothing starts until a person types that it may start from zero', async () => {
  const dir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  const signed = ruleFrom(dir);
  await run(['start', '--dir', dir, '--port', '0'], { while: async (url) => void (await ask(url, signed)) });
  rmSync(join(dir, JOURNAL_FILE));

  let served = false;
  for (const answer of ['', 'y', 'yes', 'START FROM ZERO']) {
    const declined = await run(['start', '--dir', dir, '--port', '0'], { line: () => answer, while: async () => void (served = true) });
    assert.equal(declined.code, 1, answer);
    assert.match(declined.out, /count.*(missing|not there)/i);
    assert.ok(!existsSync(join(dir, JOURNAL_FILE)), 'a new count was made without being asked for');
  }
  assert.ok(!served);

  const accepted = await run(['start', '--dir', dir, '--port', '0'], { line: () => 'start from zero', while: async () => void (served = true) });
  assert.equal(accepted.code, 0, accepted.out);
  assert.ok(served);
  assert.ok(existsSync(join(dir, JOURNAL_FILE)));
});

test('start: a count that was edited, or belongs to another keystore, starts nothing', async () => {
  const dir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  const signed = ruleFrom(dir);
  await run(['start', '--dir', dir, '--port', '0'], { while: async (url) => void (await ask(url, signed)) });

  const journal = join(dir, JOURNAL_FILE);
  const original = readFileSync(journal, 'utf8');
  writeFileSync(journal, original.replace('"value":"10000"', '"value":"1"'));
  let served = false;
  const edited = await run(['start', '--dir', dir, '--port', '0'], { line: () => 'start from zero', while: async () => void (served = true) });
  assert.equal(edited.code, 1);
  assert.match(edited.out, /count/);
  assert.ok(!served);

  const otherDir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', otherDir])).code, 0);
  writeFileSync(journal, readFileSync(join(otherDir, JOURNAL_FILE)));
  const foreign = await run(['start', '--dir', dir, '--port', '0'], { line: () => 'start from zero', while: async () => void (served = true) });
  assert.equal(foreign.code, 1);
  assert.ok(!served);
  writeFileSync(journal, original);
  assert.equal((await run(['start', '--dir', dir, '--port', '0'])).code, 0);
});

test('no terminal means no start: nothing is asked, nothing is made, nothing listens', async () => {
  const dir = join(folder(), 'state');
  const made = await run(['init', '--dir', dir], { terminal: false });
  assert.equal(made.code, 2);
  assert.match(made.out, /terminal/);
  assert.equal(made.asked.length, 0);
  assert.ok(!existsSync(dir));

  assert.equal((await run(['init', '--dir', dir])).code, 0);
  let served = false;
  const started = await run(['start', '--dir', dir, '--port', '0'], { terminal: false, while: async () => void (served = true) });
  assert.equal(started.code, 2);
  assert.match(started.out, /terminal/);
  assert.equal(started.asked.length, 0);
  assert.ok(!served);
});

test('no terminal means no start, as a real process: with its input piped it exits before asking for anything', () => {
  const dir = join(folder(), 'state');
  const env = { ...process.env, ANCHOR_SIGNER_PASSPHRASE: WALLET_PASSPHRASE, PASSPHRASE: WALLET_PASSPHRASE };
  for (const args of [['init', '--dir', dir], ['start', '--dir', dir, '--port', '0'], ['--dir', dir]]) {
    const result = spawnSync(process.execPath, [MAIN, ...args], { input: `${WALLET_PASSPHRASE}\n${WALLET_PASSPHRASE}\n${WALLET_PASSPHRASE}\n${WALLET_PASSPHRASE}\n`, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(result.status, 2, `${args[0]}: ${result.stderr}`);
    assert.match(result.stderr, /terminal/);
    assert.equal(result.stdout, '');
  }
  assert.ok(!existsSync(dir), 'something was made without a terminal');
});

test('a passphrase is taken from the terminal and from nowhere else: no option and no variable supplies one', async () => {
  const dir = join(folder(), 'state');
  for (const option of ['--passphrase', '--passphrase-file', '--password', '--key']) {
    const result = await run(['init', '--dir', dir, option, WALLET_PASSPHRASE]);
    assert.equal(result.code, 2, option);
    assert.ok(!result.out.includes(WALLET_PASSPHRASE), 'the value of a refused option was shown');
  }
  assert.ok(!existsSync(dir));
  const source = ['main.ts', 'commands.ts', 'prompt.ts'].map((name) => readFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), 'utf8')).join(' ');
  assert.ok(!/env\.[A-Z_]*(PASS|SECRET)/i.test(source), 'the signer reads a passphrase from the environment');
});

test('start: refused under a debugger', async () => {
  const dir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  // Each with the option that shuts a debugger out later, so that it is the debugger that is refused and not the want of that option.
  const shut = '--disable-sigusr1';
  for (const typed of [{ execArgv: [shut, '--inspect'] }, { execArgv: ['--inspect-brk=9229', shut] }, { env: { NODE_OPTIONS: '--max-old-space-size=64 --inspect=0' } }, { debugger: true }]) {
    for (const form of [[], ['--lasting']]) {
      const result = await run(['start', '--dir', dir, '--port', '0', ...form], typed);
      assert.equal(result.code, 2);
      assert.match(result.out, /not started under a debugger/);
      assert.equal(result.asked.length, 0);
    }
  }
});

test('start: refused, before anything is asked, when Node was started without the option that shuts a debugger out', async () => {
  const dir = join(folder(), 'state');
  assert.equal((await run(['init', '--dir', dir])).code, 0);
  let served = false;
  for (const execArgv of [[], ['--max-old-space-size=64'], ['--disable-sigusr1', '--no-disable-sigusr1'], ['--disable-sigusr1', '--no_disable_sigusr1']]) {
    for (const form of [[], ['--lasting'], ['--here']]) {
      const result = await run(['start', '--dir', dir, '--port', '0', ...form], { execArgv, while: async () => void (served = true) });
      assert.equal(result.code, 2, `${execArgv.join(' ')} ${form.join(' ')}`);
      assert.match(result.out, /started without --disable-sigusr1, so a debugger could be attached later/);
      assert.match(result.out, /npx @withanchor\/cli signer$/m);
      assert.equal(result.asked.length, 0);
    }
  }
  // Said in NODE_OPTIONS it is not one of this process's own options, and is not taken for one.
  const inVariable = await run(['start', '--dir', dir, '--port', '0'], { execArgv: [], env: { NODE_OPTIONS: '--disable-sigusr1' } });
  assert.equal(inVariable.code, 2);
  assert.ok(!served, 'the signer listened');
  // Making a keystore is not running a signer: "withanchor init" does it in its own process.
  assert.equal((await run(['init', '--dir', join(folder(), 'state')], { execArgv: [] })).code, 0);
});

test('the files live outside the project unless told otherwise', () => {
  assert.equal(stateDir({ LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, 'win32', 'C:\\Users\\dev'), 'C:\\Users\\dev\\AppData\\Local\\Anchor\\signer');
  assert.equal(stateDir({ XDG_STATE_HOME: '/home/dev/.state' }, 'linux', '/home/dev'), '/home/dev/.state/anchor/signer');
  assert.equal(stateDir({}, 'linux', '/home/dev'), '/home/dev/.local/state/anchor/signer');
  assert.equal(stateDir({}, 'darwin', '/Users/dev'), '/Users/dev/.local/state/anchor/signer');
});
