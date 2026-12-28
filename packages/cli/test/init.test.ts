/**
 * `withanchor init`: a test wallet, a rule key, settings and ignore lines.
 *
 * The command is run in-process through `runCli`, with the person at the
 * terminal stood in for, and as a real process, where there is no terminal
 * and so no wallet is made. Every passphrase here is made up for the test
 * and opens nothing else. The signer's folder is always a temporary one:
 * nothing here reads or writes the state folder of whoever runs the tests.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { loadConfig } from '@withanchor/mcp';
import { Interrupted, JOURNAL_FILE, KEYSTORE_FILE, openKeystore, openRuleKey, readSealed, RULE_KEY_FILE, stateDir, unseal } from '@withanchor/signer';
import { FAUCET_URL, findSettings, IGNORE_LINES, profileDir, runCli } from '../src/index.ts';
import { signerCommand, signerMainBeside } from '../src/signer-process.ts';

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts');
const RULE_PASSPHRASE = 'made up for the rule key in this test';
const WALLET_PASSPHRASE = 'made up for the wallet in this test';

/** A project folder and, apart from it, a folder that stands for the person's own state folder. */
function place() {
  const project = mkdtempSync(join(tmpdir(), 'init-project-'));
  const own = mkdtempSync(join(tmpdir(), 'init-own-'));
  // Whatever the platform, `stateDir` lands inside `own`.
  const env = { LOCALAPPDATA: own, XDG_STATE_HOME: own };
  return { project, own, env, signer: stateDir(env) };
}

type Place = ReturnType<typeof place>;

/** Run `withanchor <args>` in a place, with a person who types the two passphrases when asked. */
async function run(at: Place, args: string[], person: { terminal?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: person.terminal ?? true,
    secret: async (question) => {
      asked.push(question);
      return /rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE;
    },
    env: at.env,
    cwd: at.project,
    signer: async () => assert.fail('init does not start the signer'),
  });
  return { code, out: out.join('\n'), err: err.join('\n'), all: [...out, ...err].join('\n'), asked };
}

/** Every file under a folder, as `path -> size:mtime:content`, so that any change at all shows. */
function snapshot(...folders: string[]): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.set(path, `${statSync(path).size}:${statSync(path).mtimeMs}:${readFileSync(path).toString('base64')}`);
    }
  };
  for (const folder of folders) walk(folder);
  return files;
}

const filesOf = (...folders: string[]) => [...snapshot(...folders).keys()].sort();

test('in a clean folder it makes the wallet, the rule key, the count, the settings and the ignore lines', async () => {
  const at = place();
  const ran = await run(at, ['init', '--env', '.env']);
  assert.equal(ran.code, 0, ran.all);

  // The signer's three files, outside the project.
  assert.deepEqual(filesOf(at.own), [join(at.signer, RULE_KEY_FILE), join(at.signer, JOURNAL_FILE), join(at.signer, KEYSTORE_FILE)].sort());
  // The project's two.
  assert.deepEqual(filesOf(at.project), [join(at.project, '.env'), join(at.project, '.gitignore')].sort());

  // The wallet opens with the passphrase that was typed, is for a test network, and obeys the rule key made beside it.
  const keystore = openKeystore(readSealed(join(at.signer, KEYSTORE_FILE)), WALLET_PASSPHRASE);
  const ruleKey = openRuleKey(readSealed(join(at.signer, RULE_KEY_FILE)), RULE_PASSPHRASE);
  assert.equal(keystore.realFunds, false);
  assert.deepEqual(
    keystore.pinned.export({ type: 'spki', format: 'der' }),
    createPublicKey(ruleKey).export({ type: 'spki', format: 'der' }),
    'the keystore is pinned to the rule key that was made with it',
  );

  // It says the wallet's address, and where test funds come from.
  assert.match(ran.out, new RegExp(keystore.address));
  assert.ok(ran.out.includes(FAUCET_URL));
  assert.match(ran.out, /Base Sepolia/);
  // Each passphrase was asked for twice, and nothing else was asked.
  assert.equal(ran.asked.length, 4);
});

test('the settings it writes start a payment server on Base Sepolia, and hold no key', async () => {
  const at = place();
  assert.equal((await run(at, ['init', '--env', '.env'])).code, 0);
  const text = readFileSync(join(at.project, '.env'), 'utf8');
  const settings = parseEnv(text);

  // Read as Node reads an env file, they are settings the payment server accepts.
  const config = loadConfig(settings, at.project);
  assert.equal(config.network.name, 'base-sepolia');
  assert.equal(config.network.realFunds, false);
  // Whole paths, inside the project: an MCP client may start the server in any folder.
  for (const path of [config.policyFile, config.publicKeyFile, config.ledgerPath]) {
    assert.ok(isAbsolute(path), `${path} is a whole path`);
    assert.ok(!relative(at.project, path).startsWith('..'), `${path} is inside the project`);
  }
  assert.equal(config.signerUrl, 'http://127.0.0.1:4025');

  // No key, and no variable a key is kept in.
  assert.deepEqual(Object.keys(settings).sort(), ['ANCHOR_NETWORK', 'ANCHOR_SIGNER_URL', 'LEDGER_PATH', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE']);
  assert.doesNotMatch(text, /^[^#\n]*PRIVATE_KEY/m);
  assert.doesNotMatch(text, /[0-9a-fA-F]{64}/);
});

test('a passphrase refused at init is asked for again, and leaving then is said in init\'s name, on standard error, with nothing made', async () => {
  for (const [typed, said] of [
    [['too short'], /^That is too short: a passphrase must be at least 14 characters\. Try again\.$/m],
    [['one long enough passphrase', 'another long passphrase'], /^The two passphrases are not the same\. Type both again\.$/m],
  ] as const) {
    const at = place();
    const out: string[] = [];
    const err: string[] = [];
    let next = 0;
    const code = await runCli(['init', '--env', '.env'], {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      terminal: true,
      secret: async () => {
        if (next === typed.length) throw new Interrupted('interrupted');
        return typed[next++]!;
      },
      env: at.env,
      cwd: at.project,
      signer: async () => assert.fail('init does not start the signer'),
    });
    assert.notEqual(code, 0);
    assert.match(out.join('\n'), said);
    assert.equal(err.join('\n'), 'init: stopped');
    // The person ran init: nothing it says is in another command's name.
    assert.doesNotMatch([...out, ...err].join('\n'), /^signer:/m);
    assert.deepEqual(snapshot(at.project, at.own), new Map(), 'nothing was made');
  }
});

test('a second run changes nothing', async () => {
  const at = place();
  assert.equal((await run(at, ['init', '--env', '.env'])).code, 0);
  const before = snapshot(at.project, at.own);

  const again = await run(at, ['init', '--env', '.env']);
  assert.equal(again.code, 0, again.all);
  assert.deepEqual(snapshot(at.project, at.own), before);
  // Nothing was made, so nothing was asked.
  assert.deepEqual(again.asked, []);
  assert.match(again.out, /already there, left as it is/);
  assert.match(again.out, /nothing to add/);
  // It still says which wallet to fund: the keystore names its address in the clear.
  const keystore = openKeystore(readSealed(join(at.signer, KEYSTORE_FILE)), WALLET_PASSPHRASE);
  assert.match(again.out, new RegExp(keystore.address));

  // And without a person: with the wallet already made, none is needed.
  const unattended = await run(at, ['init', '--env', '.env'], { terminal: false });
  assert.equal(unattended.code, 0, unattended.all);
  assert.deepEqual(snapshot(at.project, at.own), before);
});

test('nothing it prints is a secret', async () => {
  const at = place();
  const ran = await run(at, ['init', '--env', '.env']);
  assert.equal(ran.code, 0);
  const again = await run(at, ['init', '--env', '.env']);

  // What is inside the two sealed files, in every form it could be printed in.
  const wallet = JSON.parse(unseal(readSealed(join(at.signer, KEYSTORE_FILE)), WALLET_PASSPHRASE).secret.toString('utf8')) as { walletKey: string; journalKey: string };
  const ruleKey = openRuleKey(readSealed(join(at.signer, RULE_KEY_FILE)), RULE_PASSPHRASE);
  const pem = ruleKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const secrets = [
    RULE_PASSPHRASE,
    WALLET_PASSPHRASE,
    wallet.walletKey,
    wallet.walletKey.slice(2),
    wallet.walletKey.slice(2).toUpperCase(),
    wallet.journalKey,
    pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''),
    (ruleKey.export({ format: 'jwk' }) as { d: string }).d,
    ruleKey.export({ type: 'pkcs8', format: 'der' }).toString('hex'),
  ];
  assert.match(wallet.walletKey, /^0x[0-9a-f]{64}$/);
  const printed = [ran.all, again.all, readFileSync(join(at.project, '.env'), 'utf8'), readFileSync(join(at.project, '.gitignore'), 'utf8')].join('\n');
  for (const secret of secrets) assert.ok(!printed.includes(secret), 'a secret was printed or written to a project file');
  assert.doesNotMatch(printed, /PRIVATE KEY/);
});

test('before the first prompt it says what each passphrase protects, that they differ, that they cannot be recovered, and how long', async () => {
  const at = place();
  // One transcript, in the order the person sees it: lines printed and questions asked.
  const seen: string[] = [];
  const code = await runCli(['init', '--env', '.env'], {
    out: (line) => seen.push(line),
    err: (line) => seen.push(line),
    terminal: true,
    secret: async (question) => {
      seen.push(`? ${question}`);
      return /rule/i.test(question) ? RULE_PASSPHRASE : WALLET_PASSPHRASE;
    },
    env: at.env,
    cwd: at.project,
    signer: async () => assert.fail('init does not start the signer'),
  });
  assert.equal(code, 0, seen.join('\n'));
  const first = seen.findIndex((line) => line.startsWith('? '));
  assert.ok(first > 0, 'nothing was said before the first prompt');
  const before = seen.slice(0, first).join('\n');

  assert.match(before, /two (new )?passphrases/i, 'it says two are coming');
  assert.match(before, /wallet passphrase[^\n]*wallet key/i, 'what the wallet passphrase protects');
  assert.match(before, /rule passphrase[^\n]*(rule key|spending rules)/i, 'what the rule passphrase protects');
  assert.match(before, /different/i, 'that they should differ');
  assert.match(before, /cannot be recovered|can recover/i, 'that they cannot be recovered');
  assert.match(before, /at least 14 characters/, 'the minimum length');
  for (const secret of [RULE_PASSPHRASE, WALLET_PASSPHRASE]) assert.ok(!seen.join('\n').includes(secret), 'a passphrase was printed');
});

test('the ignore lines cover every file it makes, even with the signer\'s files kept in the project', async (t) => {
  const git = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (git.status !== 0) return t.skip('git is not installed');

  const at = place();
  // The signer's files are put inside the project, under a name no ignore line names.
  const ran = await run(at, ['init', '--dir', 'keys/held here', '--env', '.env']);
  assert.equal(ran.code, 0, ran.all);
  assert.deepEqual(filesOf(at.own), [], 'nothing went to the state folder');

  // What the payment server and `policy create` leave later, too.
  mkdirSync(join(at.project, '.anchor', 'responses'), { recursive: true });
  for (const later of ['anchor.ledger.jsonl', 'anchor.ledger.jsonl.torn', 'anchor.ledger.jsonl.lock', 'anchor.ledger.jsonl.lock.takeover', 'anchor.ledger.jsonl.pair', 'anchor.ledger.jsonl.pair.tmp', '.anchor/policy.json', '.anchor/public-key.pem', '.anchor/responses/paid.json', '.env.server']) {
    writeFileSync(join(at.project, later), 'x');
  }

  assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: at.project }).status, 0);
  const made = filesOf(at.project)
    .map((path) => relative(at.project, path).split(sep).join('/'))
    .filter((path) => !path.startsWith('.git/'));
  assert.ok(made.includes('keys/held here/wallet.keystore.json') && made.includes('keys/held here/rule-key.sealed.json') && made.includes('keys/held here/signatures.journal.jsonl'));
  for (const path of made) {
    const ignored = spawnSync('git', ['check-ignore', '--quiet', '--', path], { cwd: at.project }).status === 0;
    // `.gitignore` is the one file that is meant to be committed.
    assert.equal(ignored, path !== '.gitignore', `${path} ${path === '.gitignore' ? 'must not be ignored' : 'is not covered by the ignore lines'}`);
  }
  // And git agrees that nothing is left to add but that one file.
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: at.project, encoding: 'utf8' });
  assert.equal(status.stdout.trim(), '?? .gitignore');
});

test('this repository\'s own .gitignore already holds every one of those lines', () => {
  const own = readFileSync(join(import.meta.dirname, '..', '..', '..', '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  for (const line of IGNORE_LINES) assert.ok(own.includes(line), `.gitignore lacks ${line}`);
});

test('an env file that is already there is never replaced, and a .gitignore only gains lines', async () => {
  // ---- One that holds a wallet key, as the test scripts' env file does.
  const withKey = place();
  const scripts = 'EVM_PRIVATE_KEY=0xnot-a-real-key\nPAY_TO=0x000000000000000000000000000000000000dEaD\n';
  writeFileSync(join(withKey.project, '.env'), scripts);
  writeFileSync(join(withKey.project, '.gitignore'), 'node_modules\n.env\n*.log');
  const first = await run(withKey, ['init', '--env', '.env']);
  assert.equal(first.code, 0, first.all);
  assert.equal(readFileSync(join(withKey.project, '.env'), 'utf8'), scripts);
  assert.match(first.out, /HOLDS A WALLET KEY/);
  assert.match(first.out, /--env \.env\.server/);
  // Its value is never repeated.
  assert.ok(!first.all.includes('not-a-real-key'));

  // The lines that were there are still there, in order, and only the missing ones were added.
  const ignore = readFileSync(join(withKey.project, '.gitignore'), 'utf8').split('\n');
  assert.deepEqual(ignore.slice(0, 3), ['node_modules', '.env', '*.log']);
  assert.equal(ignore.filter((line) => line === '.env').length, 1);
  for (const line of IGNORE_LINES) assert.ok(ignore.includes(line));

  // ---- The file it was told to write instead.
  const second = await run(withKey, ['init', '--env', '.env.server']);
  assert.equal(second.code, 0, second.all);
  assert.equal(readFileSync(join(withKey.project, '.env'), 'utf8'), scripts);
  assert.equal(loadConfig(parseEnv(readFileSync(join(withKey.project, '.env.server'), 'utf8')), withKey.project).network.name, 'base-sepolia');

  // ---- One that is something else altogether.
  const other = place();
  writeFileSync(join(other.project, '.env'), 'DATABASE_URL=postgres://localhost/app\n');
  const ran = await run(other, ['init', '--env', '.env']);
  assert.equal(ran.code, 0, ran.all);
  assert.equal(readFileSync(join(other.project, '.env'), 'utf8'), 'DATABASE_URL=postgres://localhost/app\n');
  assert.match(ran.out, /does not look like the payment server's settings/);
});

test('a keystore that is already there is kept, with its wallet', async () => {
  const at = place();
  assert.equal((await run(at, ['init', '--env', '.env'])).code, 0);
  const sealed = readFileSync(join(at.signer, KEYSTORE_FILE), 'utf8');

  // A new project, the same person: the wallet is theirs already.
  const next = { ...at, project: mkdtempSync(join(tmpdir(), 'init-project-')) };
  const ran = await run(next, ['init', '--env', '.env']);
  assert.equal(ran.code, 0, ran.all);
  assert.deepEqual(ran.asked, []);
  assert.equal(readFileSync(join(at.signer, KEYSTORE_FILE), 'utf8'), sealed);
  assert.ok(existsSync(join(next.project, '.env')) && existsSync(join(next.project, '.gitignore')));
});

test('without a person at a terminal no wallet is made and nothing is written', async () => {
  const at = place();
  const ran = await run(at, ['init', '--env', '.env'], { terminal: false });
  assert.equal(ran.code, 2);
  assert.match(ran.err, /needs a person at a terminal/);
  assert.deepEqual(ran.asked, []);
  assert.deepEqual(filesOf(at.project, at.own), []);

  // As a real process, with a passphrase piped in where a terminal would be.
  const piped = spawnSync(process.execPath, [MAIN, 'init', '--env', '.env'], {
    cwd: at.project,
    env: { ...process.env, ...at.env },
    input: `${RULE_PASSPHRASE}\n${RULE_PASSPHRASE}\n${WALLET_PASSPHRASE}\n${WALLET_PASSPHRASE}\n`,
    encoding: 'utf8',
  });
  assert.equal(piped.status, 2, piped.stderr);
  assert.match(piped.stderr, /needs a person at a terminal/);
  assert.deepEqual(filesOf(at.project, at.own), []);
});

test('a passphrase that is too short, or typed two ways, makes nothing', async () => {
  for (const typed of [['made up', 'made up'], [RULE_PASSPHRASE, `${RULE_PASSPHRASE}.`]]) {
    const at = place();
    const answers = [...typed];
    const err: string[] = [];
    const out: string[] = [];
    const code = await runCli(['init', '--env', '.env'], {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      terminal: true,
      secret: async () => {
        const next = answers.shift();
        if (next === undefined) throw new Interrupted('interrupted');
        return next;
      },
      env: at.env,
      cwd: at.project,
      signer: async () => 0,
    });
    assert.equal(code, 1, [...out, ...err].join('\n'));
    assert.deepEqual(filesOf(at.project, at.own), []);
    for (const secret of typed) assert.ok(![...out, ...err].join('\n').includes(secret), 'what was typed is not repeated');
  }
});

test('bad input is refused with the usage, and a folder an env file cannot name is refused before anything is made', async () => {
  const at = place();
  for (const args of [['init', '--nope'], ['init', 'extra'], ['init', '--dir'], ['init', '--env', '']]) {
    const ran = await run(at, args);
    assert.equal(ran.code, 2, args.join(' '));
    assert.match(ran.err, /usage:/);
  }
  assert.deepEqual(filesOf(at.project, at.own), []);

  const awkward = { ...at, project: join(at.project, 'it\'s #1') };
  mkdirSync(awkward.project);
  const ran = await run(awkward, ['init', '--env', '.env']);
  assert.equal(ran.code, 1, ran.all);
  assert.match(ran.err, /an env file cannot hold/);
  assert.deepEqual(filesOf(at.project, at.own), []);
});

test('withanchor signer runs the signer as a process of its own, which still needs a person', () => {
  const at = place();
  // What is run: the signer's own entry point, with the option that keeps a debugger from being switched on from outside.
  const { command, args } = signerCommand(['start', '--port', '4999']);
  assert.equal(command, process.execPath);
  assert.equal(args[0], '--disable-sigusr1');
  assert.equal(args[1], join(import.meta.dirname, '..', '..', 'signer', 'src', 'main.ts'));
  assert.deepEqual(args.slice(2), ['start', '--port', '4999']);
  // Installed from npm the signer is JavaScript, and its entry point is beside its index with the same ending.
  assert.equal(signerMainBeside(join('lib', 'node_modules', '@withanchor', 'signer', 'dist', 'src', 'index.js')), join('lib', 'node_modules', '@withanchor', 'signer', 'dist', 'src', 'main.js'));
  assert.equal(signerMainBeside(join('packages', 'signer', 'src', 'index.ts')), join('packages', 'signer', 'src', 'main.ts'));

  // Through the command, with a passphrase piped in where a terminal would be: the signer says no, and makes nothing.
  for (const sub of [['signer', 'init', '--dir', join(at.own, 'held')], ['signer', '--dir', join(at.own, 'held')]]) {
    const ran = spawnSync(process.execPath, [MAIN, ...sub], { cwd: at.project, env: { ...process.env, ...at.env }, input: `${WALLET_PASSPHRASE}\n${WALLET_PASSPHRASE}\n`, encoding: 'utf8' });
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /signer: this needs a person at a terminal/);
  }
  // Its own refusals come through with its own exit code.
  const bad = spawnSync(process.execPath, [MAIN, 'signer', '--no-such-option'], { cwd: at.project, env: { ...process.env, ...at.env }, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /signer: unknown option --no-such-option/);
  assert.deepEqual(filesOf(at.project, at.own), []);
});

test('anchor with no command, or one it does not have, says what it has', async () => {
  const at = place();
  for (const args of [[], ['pay-everyone']]) {
    const ran = await run(at, args);
    assert.equal(ran.code, 2);
    assert.match(ran.err, /usage: withanchor <command>/);
    assert.match(ran.err, /init/);
  }
});

// ---------------------------------------------------------------------------
// With no file named: the person's own state folder, found from any folder
// ---------------------------------------------------------------------------

/** What `init --env .env` wrote for a project before profiles, to the byte. */
const projectSettings = (project: string) => {
  const at = (...parts: string[]) => join(project, ...parts).replaceAll('\\', '/');
  return [
    '# Settings for the Anchor payment server. Made by `withanchor init`.',
    '#',
    '# NO KEY BELONGS IN THIS FILE. The wallet key is sealed in the signer\'s keystore, and the',
    '# payment server does not start if it finds one here (EVM_PRIVATE_KEY, EVM_PRIVATE_KEY_MAINNET).',
    '',
    '# A test network. Its funds are not real.',
    'ANCHOR_NETWORK=base-sepolia',
    '',
    '# The signed spending rule and the public key it is checked with. Both are made by',
    '# `withanchor policy create`, at a terminal. The paths are whole, so that the server finds',
    '# them whatever folder an MCP client starts it in.',
    `POLICY_FILE=${at('.anchor', 'policy.json')}`,
    `POLICY_PUBLIC_KEY_FILE=${at('.anchor', 'public-key.pem')}`,
    '',
    '# Every payment is written here before it is sent.',
    `LEDGER_PATH=${at('anchor.ledger.jsonl')}`,
    '',
    '# Where the signer listens once you start it with `withanchor signer`. Only this machine is accepted.',
    'ANCHOR_SIGNER_URL=http://127.0.0.1:4025',
    '',
  ].join('\n');
};

test('init --env writes the project file it always wrote, byte for byte', async () => {
  for (const name of ['.env', '.env.server']) {
    const at = place();
    assert.equal((await run(at, ['init', '--env', name])).code, 0);
    assert.equal(readFileSync(join(at.project, name), 'utf8'), projectSettings(at.project));
    assert.deepEqual(filesOf(at.project), [join(at.project, '.gitignore'), join(at.project, name)].sort());
    // Nothing of a profile was made.
    assert.equal(existsSync(profileDir('test', at.env)), false);
  }
});

test('init in an empty folder writes only under the person\'s own state folder', async () => {
  const at = place();
  const ran = await run(at, ['init']);
  assert.equal(ran.code, 0, ran.all);
  const profile = profileDir('test', at.env);
  const settingsFile = join(profile, 'settings.env');

  // Nothing in the folder it was run in: it is not a git project, so there is nothing to keep out of one.
  assert.deepEqual(filesOf(at.project), []);
  assert.deepEqual(filesOf(at.own), [join(at.signer, RULE_KEY_FILE), join(at.signer, JOURNAL_FILE), join(at.signer, KEYSTORE_FILE), settingsFile].sort());
  assert.ok(ran.out.includes(settingsFile), ran.out);
  assert.match(ran.out, /profile "test"/);
  assert.match(ran.out, /from any folder/);

  // Settings the payment server accepts, for a test network, with whole paths beside the settings file, and no key.
  const text = readFileSync(settingsFile, 'utf8');
  const settings = parseEnv(text);
  const config = loadConfig(settings, at.project);
  assert.equal(config.network.name, 'base-sepolia');
  assert.equal(config.network.realFunds, false);
  assert.equal(resolve(config.policyFile), join(profile, 'policy.json'));
  assert.equal(resolve(config.publicKeyFile), join(profile, 'public-key.pem'));
  assert.equal(resolve(config.ledgerPath), join(profile, 'anchor.ledger.jsonl'));
  assert.deepEqual(Object.keys(settings).sort(), ['ANCHOR_NETWORK', 'ANCHOR_SIGNER_URL', 'LEDGER_PATH', 'POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE']);
  assert.doesNotMatch(text, /^[^#\n]*PRIVATE_KEY/m);
  assert.doesNotMatch(text, /[0-9a-fA-F]{64}/);

  // Every command finds it from this folder, and from any other.
  for (const cwd of [at.project, mkdtempSync(join(tmpdir(), 'init-elsewhere-'))]) {
    const found = findSettings({}, { cwd, env: at.env });
    assert.equal(found.path, settingsFile);
    assert.equal(found.by, 'default');
  }

  // A second run changes nothing, and asks nothing.
  const before = snapshot(at.project, at.own);
  const again = await run(at, ['init']);
  assert.equal(again.code, 0, again.all);
  assert.deepEqual(again.asked, []);
  assert.deepEqual(snapshot(at.project, at.own), before);
  assert.match(again.out, /already there, left as it is/);
});

test('in a git project, init adds the ignore lines and writes nothing else there', async (t) => {
  if (spawnSync('git', ['--version'], { encoding: 'utf8' }).status !== 0) return t.skip('git is not installed');
  const at = place();
  assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: at.project }).status, 0);
  const ran = await run(at, ['init']);
  assert.equal(ran.code, 0, ran.all);
  const made = filesOf(at.project).filter((path) => !relative(at.project, path).startsWith('.git' + sep));
  assert.deepEqual(made, [join(at.project, '.gitignore')]);
  const ignore = readFileSync(join(at.project, '.gitignore'), 'utf8').split('\n');
  for (const line of IGNORE_LINES) assert.ok(ignore.includes(line), line);
  assert.equal(existsSync(join(profileDir('test', at.env), 'settings.env')), true);
});

test('a project .env is neither read nor touched when no file is named', async () => {
  const at = place();
  const scripts = 'EVM_PRIVATE_KEY=0xnot-a-real-key\nPAY_TO=0x000000000000000000000000000000000000dEaD\n';
  writeFileSync(join(at.project, '.env'), scripts);
  const ran = await run(at, ['init']);
  assert.equal(ran.code, 0, ran.all);
  assert.equal(readFileSync(join(at.project, '.env'), 'utf8'), scripts);
  assert.deepEqual(filesOf(at.project), [join(at.project, '.env')]);
  assert.ok(!ran.all.includes('not-a-real-key'));
  assert.equal(existsSync(join(profileDir('test', at.env), 'settings.env')), true);
});

test('init --profile makes that profile, for a test network, and no other', async () => {
  const at = place();
  const ran = await run(at, ['init', '--profile', 'agent-2']);
  assert.equal(ran.code, 0, ran.all);
  const profile = profileDir('agent-2', at.env);
  const settings = parseEnv(readFileSync(join(profile, 'settings.env'), 'utf8'));
  assert.equal(settings.ANCHOR_NETWORK, 'base-sepolia');
  assert.equal(resolve(settings.LEDGER_PATH!), join(profile, 'anchor.ledger.jsonl'));
  assert.equal(existsSync(profileDir('test', at.env)), false, 'the default profile was made too');
  assert.deepEqual(filesOf(at.project), []);
  // It is used only when it is named, and the next steps say how.
  assert.throws(() => findSettings({}, { cwd: at.project, env: at.env }), /no settings were found/);
  assert.equal(findSettings({ profile: 'agent-2' }, { cwd: at.project, env: at.env }).folder, profile);
  assert.match(ran.out, /policy create --profile agent-2 /);
  assert.match(ran.out, /fetch --profile agent-2 /);

  // A name that is not one, or a profile and a file together, and nothing is made.
  const clean = place();
  for (const args of [['init', '--profile', '../elsewhere'], ['init', '--profile', 'a b'], ['init', '--profile', 'x', '--env', '.env'], ['init', '--profile']]) {
    const bad = await run(clean, args);
    assert.equal(bad.code, 2, args.join(' '));
    assert.match(bad.err, /usage:/);
  }
  assert.deepEqual(filesOf(clean.project, clean.own), []);
});
