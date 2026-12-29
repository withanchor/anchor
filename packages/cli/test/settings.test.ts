/**
 * Where the commands find the payment server's settings: the file named,
 * the profile named, the project's own `.env`, then the default profile.
 *
 * Every folder here is made for the test. The stand-in for the person's own
 * state folder is given through the environment the commands are handed, so
 * nothing reads or writes the real one.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PROFILE, findSettings, paymentsDir, profileDir, profileProblem, runCli, SettingsNotFound, SettingsRefused, type CliIo } from '@withanchor/cli';
import { Ledger } from '@withanchor/core';
import { stateDir } from '@withanchor/signer';
import { networkNamed } from '@withanchor/x402';

const settingsFor = (where: string, more: string[] = []) =>
  ['ANCHOR_NETWORK=base-sepolia', `POLICY_FILE=${where}/policy.json`, `POLICY_PUBLIC_KEY_FILE=${where}/public-key.pem`, `LEDGER_PATH=${where}/anchor.ledger.jsonl`, ...more, ''].join('\n');

function world(options: { terminal?: boolean; answer?: string } = {}) {
  const own = mkdtempSync(join(tmpdir(), 'settings-own-'));
  const home = mkdtempSync(join(tmpdir(), 'settings-home-'));
  const project = mkdtempSync(join(tmpdir(), 'settings-project-'));
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const served: Array<{ env: Record<string, string | undefined>; folder: string }> = [];
  const env: Record<string, string | undefined> = { LOCALAPPDATA: own, XDG_STATE_HOME: own, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming') };
  const io: CliIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: options.terminal ?? false,
    secret: async () => assert.fail('no passphrase is asked for'),
    line: async (question) => {
      asked.push(question);
      return options.answer ?? '';
    },
    env,
    cwd: project,
    signer: async () => assert.fail('the signer is not started'),
    serveMcp: async (given, folder) => {
      served.push({ env: given, folder });
      return 0;
    },
  };
  /** Make a profile's settings file. Returns its path. */
  const profile = (name: string, text?: string) => {
    const dir = profileDir(name, env);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.env');
    writeFileSync(file, text ?? settingsFor(`/profiles/${name}`));
    return file;
  };
  const projectEnv = (text: string, name = '.env') => {
    const file = join(project, name);
    writeFileSync(file, text);
    return file;
  };
  const said = () => [...out, ...err].join('\n');
  return { own, home, project, env, io, out, err, asked, served, profile, projectEnv, said };
}

/** Every file under a folder, as paths from it. */
function filesUnder(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));
}

test('the profiles are kept beside the signer\'s folder, in the person\'s own state folder', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\someone\\AppData\\Local', XDG_STATE_HOME: '/home/someone/.local/state' };
  assert.equal(paymentsDir(env, 'win32'), 'C:\\Users\\someone\\AppData\\Local\\Anchor\\payments');
  assert.equal(paymentsDir(env, 'linux'), '/home/someone/.local/state/anchor/payments');
  assert.equal(profileDir('test', env, 'linux'), '/home/someone/.local/state/anchor/payments/test');
  for (const platform of ['win32', 'linux', 'darwin']) assert.equal(dirname(paymentsDir(env, platform)).replaceAll('\\', '/'), dirname(stateDir(env, platform)).replaceAll('\\', '/'));
  assert.equal(DEFAULT_PROFILE, 'test');
});

test('a profile name is letters, digits and hyphens, and nothing that could name another folder', () => {
  for (const good of ['test', 'agent-2', 'Base', 'a', '7']) assert.equal(profileProblem(good), undefined, good);
  for (const bad of ['', '.', '..', '../test', 'a/b', 'a\\b', 'a b', '-a', 'a-', 'a.b', 'con:', 'x'.repeat(41), 'tést']) assert.ok(profileProblem(bad) !== undefined, JSON.stringify(bad));
});

test('each of the four places is found, in that order', () => {
  const w = world();
  // Nothing anywhere.
  assert.throws(() => findSettings({}, w.io), (error: Error) => {
    assert.ok(error instanceof SettingsNotFound);
    assert.match(error.message, /\.env is not there/);
    assert.match(error.message, /settings\.env is not there either/);
    // The first step is setup, which makes the wallet, the rule and these settings. Not init, which is one of its steps.
    assert.match(error.message, /Run "npx @withanchor\/cli setup" first/);
    assert.doesNotMatch(error.message, /cli init/);
    return true;
  });

  // 4. The default profile.
  const standard = w.profile('test');
  let found = findSettings({}, w.io);
  assert.equal(found.path, standard);
  assert.equal(found.by, 'default');
  assert.equal(found.profile, 'test');
  assert.match(found.why, /default profile/);

  // 3. The project's own file comes before it.
  const project = w.projectEnv(settingsFor('/project'));
  found = findSettings({}, w.io);
  assert.equal(found.path, project);
  assert.equal(found.by, 'project');
  assert.equal(found.profile, undefined);
  assert.equal(found.folder, w.project);

  // 2. A profile that is named comes before both.
  const other = w.profile('other');
  found = findSettings({ profile: 'other' }, w.io);
  assert.equal(found.path, other);
  assert.equal(found.by, 'profile');
  assert.equal(found.profile, 'other');
  assert.equal(findSettings({ profile: 'test' }, w.io).path, standard);

  // 1. A file that is named comes before everything.
  const named = w.projectEnv(settingsFor('/named'), '.env.server');
  found = findSettings({ env: '.env.server' }, w.io);
  assert.equal(found.path, named);
  assert.equal(found.by, 'env');
  assert.equal(found.file.LEDGER_PATH, '/named/anchor.ledger.jsonl');
});

test('a file and a profile cannot both be named, and what is named must be there', () => {
  const w = world();
  w.profile('test');
  w.projectEnv(settingsFor('/project'));
  assert.throws(() => findSettings({ env: '.env', profile: 'test' }, w.io), (error: Error) => error instanceof SettingsRefused && /not both/.test(error.message));
  // Nothing else is used in place of what was named and is not there.
  assert.throws(() => findSettings({ env: 'missing.env' }, w.io), (error: Error) => error instanceof SettingsNotFound && /missing\.env is not there/.test(error.message));
  assert.throws(() => findSettings({ profile: 'nobody' }, w.io), (error: Error) => error instanceof SettingsNotFound && /no profile "nobody"/.test(error.message));
  for (const name of ['../test', 'a/b', '..', '']) {
    assert.throws(() => findSettings({ profile: name }, w.io), (error: Error) => error instanceof SettingsRefused && /--profile/.test(error.message), JSON.stringify(name));
  }
});

test('a project .env that is not the server\'s settings is passed over; one with a wallet key stops the search', () => {
  const w = world();
  const standard = w.profile('test');
  w.projectEnv('DATABASE_URL=postgres://localhost/app\nPORT=3000\n');
  const found = findSettings({}, w.io);
  assert.equal(found.path, standard);
  assert.match(found.why, /no POLICY_FILE/);
  assert.match(found.why, /passed over/);
  assert.equal(found.settings.DATABASE_URL, undefined, 'a file that was passed over gives nothing');

  // A wallet key, with or without the server's settings beside it.
  const key = `0x${'ab'.repeat(32)}`;
  for (const text of [`EVM_PRIVATE_KEY=${key}\n`, `${settingsFor('/project')}EVM_PRIVATE_KEY_MAINNET=${key}\n`]) {
    w.projectEnv(text);
    assert.throws(() => findSettings({}, w.io), (error: Error) => {
      assert.ok(error instanceof SettingsRefused, String(error));
      assert.match(error.message, /holds a wallet key \(EVM_PRIVATE_KEY/);
      assert.match(error.message, /--profile test/);
      assert.ok(!error.message.includes(key), 'the key is in the message');
      return true;
    });
    // Naming the settings is the way past it. The file with the key gives nothing.
    const namedProfile = findSettings({ profile: 'test' }, w.io);
    assert.equal(namedProfile.path, standard);
    assert.ok(!JSON.stringify(namedProfile).includes(key));
  }
});

test('the environment wins over the file, and a path in a profile that is not whole is read from the profile\'s folder', () => {
  const w = world();
  const standard = w.profile('test', 'POLICY_FILE=policy.json\nPOLICY_PUBLIC_KEY_FILE=public-key.pem\nLEDGER_PATH=anchor.ledger.jsonl\nRPC_URL=https://from.the.file\n');
  w.env.RPC_URL = 'https://from.the.environment';
  const found = findSettings({}, w.io);
  assert.equal(found.settings.RPC_URL, 'https://from.the.environment');
  assert.equal(found.file.RPC_URL, 'https://from.the.file');
  assert.equal(found.settings.POLICY_FILE, join(dirname(standard), 'policy.json'));
  assert.equal(found.settings.LEDGER_PATH, join(dirname(standard), 'anchor.ledger.jsonl'));

  // A project file is left exactly as it is written, as it always was.
  w.projectEnv('POLICY_FILE=.anchor/policy.json\nPOLICY_PUBLIC_KEY_FILE=.anchor/public-key.pem\nLEDGER_PATH=anchor.ledger.jsonl\n');
  assert.equal(findSettings({}, w.io).settings.POLICY_FILE, '.anchor/policy.json');
});

test('the profile "test" is refused when it names a network with real funds, from the file or from the environment', () => {
  const w = world();
  w.profile('test', settingsFor('/profiles/test').replace('base-sepolia', 'base-mainnet'));
  for (const named of [{}, { profile: 'test' }]) {
    assert.throws(() => findSettings(named, w.io), (error: Error) => {
      assert.ok(error instanceof SettingsRefused, String(error));
      assert.match(error.message, /test networks only/);
      assert.match(error.message, /base-mainnet/);
      assert.match(error.message, /--profile/);
      return true;
    });
  }
  w.profile('test');
  assert.equal(findSettings({}, w.io).by, 'default');
  w.env.ANCHOR_NETWORK = 'base-mainnet';
  assert.throws(() => findSettings({}, w.io), (error: Error) => error instanceof SettingsRefused && /from the environment/.test(error.message));
  delete w.env.ANCHOR_NETWORK;

  // Another profile may name one. It is used only when it is named.
  const real = w.profile('base', 'ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=/profiles/base/policy.json\nPOLICY_PUBLIC_KEY_FILE=/profiles/base/public-key.pem\n');
  assert.equal(findSettings({ profile: 'base' }, w.io).path, real);
});

test('no profile but "test" is ever chosen without being named: not by being the only one, and not by the environment', () => {
  const w = world();
  w.profile('base', 'ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=/profiles/base/policy.json\nPOLICY_PUBLIC_KEY_FILE=/profiles/base/public-key.pem\n');
  w.profile('other');
  for (const name of ['ANCHOR_PROFILE', 'WITHANCHOR_PROFILE', 'PROFILE', 'ANCHOR_ENV', 'ANCHOR_SETTINGS']) w.env[name] = 'base';
  assert.throws(() => findSettings({}, w.io), SettingsNotFound);
  const standard = w.profile('test');
  assert.equal(findSettings({}, w.io).path, standard);
});

test('for a command that only asks where the signer listens, a .env that names it is enough, and no settings is not an error', () => {
  const w = world();
  assert.equal(findSettings({}, w.io, { lenient: true }), undefined);
  const key = `0x${'cd'.repeat(32)}`;
  const project = w.projectEnv(`ANCHOR_SIGNER_URL=http://127.0.0.1:4999\nEVM_PRIVATE_KEY=${key}\n`);
  assert.equal(findSettings({}, w.io, { lenient: true })!.path, project);
  w.projectEnv('PORT=3000\n');
  assert.equal(findSettings({}, w.io, { lenient: true }), undefined);
  const standard = w.profile('test');
  assert.equal(findSettings({}, w.io, { lenient: true })!.path, standard);
  // What is named and is not there is still said.
  assert.throws(() => findSettings({ env: 'missing.env' }, w.io, { lenient: true }), SettingsNotFound);
});

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

test('mcp, started in an empty folder, finds the person\'s own settings and works in their folder', async () => {
  const w = world();
  const standard = w.profile('test');
  assert.equal(await runCli(['mcp'], w.io), 0, w.err.join('\n'));
  assert.equal(w.served.length, 1);
  assert.equal(w.served[0]!.folder, dirname(standard));
  assert.equal(w.served[0]!.env.LEDGER_PATH, '/profiles/test/anchor.ledger.jsonl');
  assert.deepEqual(w.out, [], 'standard output carries the protocol and nothing else');
  assert.deepEqual(filesUnder(w.project), [], 'nothing was written in the folder it was started in');
  assert.deepEqual(filesUnder(w.own).map((name) => name.replaceAll('\\', '/')).filter((name) => !name.endsWith('payments/test/settings.env')), [], 'nothing was written under the state folder');
});

test('mcp: a project file overrides the person\'s own, a named profile overrides the project, and --env overrides both', async () => {
  const w = world();
  w.profile('test');
  const other = w.profile('other');
  w.projectEnv(settingsFor('/project'));
  w.projectEnv(settingsFor('/named'), 'server.env');

  assert.equal(await runCli(['mcp'], w.io), 0, w.err.join('\n'));
  assert.equal(w.served.at(-1)!.folder, w.project);
  assert.equal(w.served.at(-1)!.env.LEDGER_PATH, '/project/anchor.ledger.jsonl');

  assert.equal(await runCli(['mcp', '--profile', 'other'], w.io), 0, w.err.join('\n'));
  assert.equal(w.served.at(-1)!.folder, dirname(other));
  assert.equal(w.served.at(-1)!.env.LEDGER_PATH, '/profiles/other/anchor.ledger.jsonl');

  assert.equal(await runCli(['mcp', '--env', 'server.env'], w.io), 0, w.err.join('\n'));
  assert.equal(w.served.at(-1)!.env.LEDGER_PATH, '/named/anchor.ledger.jsonl');

  const before = w.served.length;
  assert.equal(await runCli(['mcp', '--env', 'server.env', '--profile', 'other'], w.io), 2);
  assert.match(w.err.join('\n'), /not both/);
  assert.equal(w.served.length, before);
});

test('mcp does not start on the profile "test" when it names real funds, and never picks a real-funds profile by itself', async () => {
  const w = world();
  w.profile('base', 'ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=/profiles/base/policy.json\nPOLICY_PUBLIC_KEY_FILE=/profiles/base/public-key.pem\n');
  assert.notEqual(await runCli(['mcp'], w.io), 0);
  assert.match(w.err.join('\n'), /no settings were found/);
  assert.equal(w.served.length, 0);

  w.profile('test', settingsFor('/profiles/test').replace('base-sepolia', 'base-mainnet'));
  assert.notEqual(await runCli(['mcp'], w.io), 0);
  assert.match(w.err.join('\n'), /test networks only/);
  assert.equal(w.served.length, 0);

  // Named, it is handed to the server, which has its own checks for real funds.
  assert.equal(await runCli(['mcp', '--profile', 'base'], w.io), 0, w.err.join('\n'));
  assert.equal(w.served.length, 1);
  assert.equal(w.served[0]!.env.ANCHOR_NETWORK, 'base-mainnet');
});

test('mcp install --print names the settings file it found and why, and writes nothing', async () => {
  const w = world();
  const standard = w.profile('test');
  assert.equal(await runCli(['mcp', 'install', 'cursor', '--print'], w.io), 0, w.err.join('\n'));
  let said = w.out.join('\n');
  assert.ok(said.includes(`settings: ${standard}`), said);
  assert.match(said, /default profile, "test"/);
  assert.ok(said.includes(JSON.stringify(standard)), 'the entry holds the whole path of the file found');
  assert.match(said, /Nothing was written\.$/);
  assert.deepEqual(filesUnder(w.project), []);

  w.out.length = 0;
  const project = w.projectEnv(settingsFor('/project'));
  assert.equal(await runCli(['mcp', 'install', 'cursor', '--print'], w.io), 0, w.err.join('\n'));
  said = w.out.join('\n');
  assert.ok(said.includes(`settings: ${project}`), said);
  assert.match(said, /the \.env of the folder the command was run in/);

  w.out.length = 0;
  const other = w.profile('other');
  assert.equal(await runCli(['mcp', 'install', 'cursor', '--print', '--profile', 'other'], w.io), 0, w.err.join('\n'));
  said = w.out.join('\n');
  assert.ok(said.includes(`settings: ${other}`), said);
  assert.match(said, /named with --profile/);
  assert.deepEqual(filesUnder(w.project), ['.env']);
});

test('mcp install writes the whole path of the settings it found, so the server never searches when a tool starts it', async () => {
  const w = world();
  const standard = w.profile('test');
  assert.equal(await runCli(['mcp', 'install', 'cursor'], w.io), 0, w.err.join('\n'));
  const written = JSON.parse(readFileSync(join(w.project, '.cursor', 'mcp.json'), 'utf8')) as { mcpServers: { anchor: { args: string[] } } };
  assert.deepEqual(written.mcpServers.anchor.args.slice(-3), ['mcp', '--env', standard]);
  assert.ok(!written.mcpServers.anchor.args.includes('--profile'));
});

test('mcp install for a network with real funds writes nothing until a person types the network\'s name', async () => {
  const real = 'ANCHOR_NETWORK=base-mainnet\nPOLICY_FILE=/profiles/base/policy.json\nPOLICY_PUBLIC_KEY_FILE=/profiles/base/public-key.pem\n';
  const target = (w: ReturnType<typeof world>) => join(w.project, '.cursor', 'mcp.json');

  // Nobody at a terminal: nothing is written, whether it is a profile or a file that names real funds.
  for (const how of [['--profile', 'base'], ['--env', 'mainnet.env']]) {
    const w = world();
    w.profile('base', real);
    w.projectEnv(real, 'mainnet.env');
    assert.equal(await runCli(['mcp', 'install', 'cursor', ...how], w.io), 1, w.said());
    assert.match(w.err.join('\n'), /funds are real/);
    assert.match(w.err.join('\n'), /at a terminal/);
    assert.equal(existsSync(target(w)), false);
    assert.deepEqual(w.asked, []);
    // --print still shows what it would write, and says what stands in the way.
    assert.equal(await runCli(['mcp', 'install', 'cursor', '--print', ...how], w.io), 0, w.said());
    assert.match(w.out.join('\n'), /REAL FUNDS/);
    assert.equal(existsSync(target(w)), false);
  }

  // A person who types something else, or nothing.
  for (const answer of ['', 'yes', 'base', 'BASE-MAINNET ', 'base-sepolia', 'replace']) {
    const w = world({ terminal: true, answer });
    w.profile('base', real);
    assert.equal(await runCli(['mcp', 'install', 'cursor', '--profile', 'base'], w.io), 1, w.said());
    assert.equal(w.asked.length, 1);
    assert.match(w.asked[0]!, /base-mainnet/);
    assert.equal(existsSync(target(w)), false, JSON.stringify(answer));
  }

  // The network's name, exactly.
  const w = world({ terminal: true, answer: 'base-mainnet' });
  const file = w.profile('base', real);
  assert.equal(await runCli(['mcp', 'install', 'cursor', '--profile', 'base'], w.io), 0, w.said());
  const written = JSON.parse(readFileSync(target(w), 'utf8')) as { mcpServers: { anchor: { args: string[] } } };
  assert.deepEqual(written.mcpServers.anchor.args.slice(-2), ['--env', file]);

  // A test network asks nothing.
  const t = world({ terminal: true });
  t.profile('test');
  assert.equal(await runCli(['mcp', 'install', 'cursor'], t.io), 0, t.said());
  assert.deepEqual(t.asked, []);
});

test('status, alerts, fetch and approve find the same settings the server does, and say which', async () => {
  const w = world({ terminal: true });
  for (const command of [['status'], ['alerts'], ['fetch', 'http://127.0.0.1:1/x', '--max', '0.01'], ['approve', 'some-payment']]) {
    w.err.length = 0;
    assert.equal(await runCli(command, w.io), 2, `${command[0]}: ${w.said()}`);
    assert.match(w.err.join('\n'), /no settings were found/, command[0]);
    w.err.length = 0;
    assert.equal(await runCli([...command, '--profile', 'nobody'], w.io), 2, command[0]);
    assert.match(w.err.join('\n'), /no profile "nobody"/, command[0]);
    w.err.length = 0;
    assert.equal(await runCli([...command, '--profile', 'x', '--env', 'y'], w.io), 2, command[0]);
    assert.match(w.err.join('\n'), /not both/, command[0]);
  }

  // The default profile is found from this empty folder: each command gets as far as the rule file it names.
  // The folder its paths name is there, and holds no rule.
  mkdirSync(join(w.own, 'nowhere'));
  const standard = w.profile('test', settingsFor(join(w.own, 'nowhere').replaceAll('\\', '/')));
  for (const command of [['status'], ['fetch', 'http://127.0.0.1:1/x', '--max', '0.01'], ['approve', 'some-payment']]) {
    w.err.length = 0;
    w.out.length = 0;
    await runCli(command, w.io);
    assert.doesNotMatch(w.said(), /no settings were found/, command[0]);
    assert.match(w.said(), /nowhere/, `${command[0]} read the default profile: ${w.said()}`);
  }
  w.out.length = 0;
  assert.equal(await runCli(['alerts'], w.io), 0, w.said());
  assert.ok(w.out.join('\n').includes(standard), 'alerts names the file to add the webhook to');
  assert.deepEqual(filesUnder(w.project), []);
});

test('pause and resume ask the signer the settings name, found the same way, and still work with no settings at all', async () => {
  const w = world({ terminal: true });
  // No settings anywhere: the default address, as before. It is asked; nobody answers on the port named here.
  w.env.ANCHOR_SIGNER_URL = 'http://127.0.0.1:9';
  assert.equal(await runCli(['pause'], w.io), 1, w.said());
  assert.match(w.err.join('\n'), /127\.0\.0\.1:9\b/);
  delete w.env.ANCHOR_SIGNER_URL;

  w.profile('test', `${settingsFor('/profiles/test')}ANCHOR_SIGNER_URL=http://127.0.0.1:7\n`);
  w.profile('other', `${settingsFor('/profiles/other')}ANCHOR_SIGNER_URL=http://127.0.0.1:13\n`);
  w.err.length = 0;
  assert.equal(await runCli(['pause'], w.io), 1, w.said());
  assert.match(w.err.join('\n'), /127\.0\.0\.1:7\b/, 'the default profile says where the signer is');
  w.err.length = 0;
  assert.equal(await runCli(['pause', '--profile', 'other'], w.io), 1, w.said());
  assert.match(w.err.join('\n'), /127\.0\.0\.1:13\b/);
  w.err.length = 0;
  assert.equal(await runCli(['pause', '--profile', 'nobody'], w.io), 2, w.said());
  assert.match(w.err.join('\n'), /no profile "nobody"/);
});

// ---------------------------------------------------------------------------
// policy create: the rule goes where the settings say
// ---------------------------------------------------------------------------

const CREATE = ['policy', 'create', '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '50000', '--destination', '0x000000000000000000000000000000000000dEaD', '--expires-in', '1h'];

/** A world with a person who types a made-up rule passphrase, and the process in the project folder, as at a command line. */
async function signing<T>(work: (w: ReturnType<typeof world>) => Promise<T>): Promise<T> {
  const w = world({ terminal: true });
  w.io.secret = async () => 'made up for the rule key in this test';
  const was = process.cwd();
  process.chdir(w.project);
  try {
    return await work(w);
  } finally {
    process.chdir(was);
  }
}

/** The settings `init` writes for a profile: whole paths in the profile's own folder. */
const profileSettings = (w: ReturnType<typeof world>, name: string) => {
  const dir = profileDir(name, w.env).replaceAll('\\', '/');
  return w.profile(name, `ANCHOR_NETWORK=base-sepolia\nPOLICY_FILE=${dir}/policy.json\nPOLICY_PUBLIC_KEY_FILE=${dir}/public-key.pem\nLEDGER_PATH=${dir}/anchor.ledger.jsonl\n`);
};
const ruleIn = (dir: string) => existsSync(join(dir, 'policy.json')) && existsSync(join(dir, 'public-key.pem'));

test('policy create writes the rule where the default profile says, from an empty folder', async () => {
  await signing(async (w) => {
    const file = profileSettings(w, 'test');
    assert.equal(await runCli(CREATE, w.io), 0, w.said());
    assert.ok(ruleIn(profileDir('test', w.env)), w.said());
    assert.deepEqual(filesUnder(w.project), [], 'nothing was written in the folder it was run in');
    assert.ok(w.out.join('\n').includes(file), 'it says which settings named the place');
  });
});

test('policy create: a project .env comes before the profile, a named profile or file before both, and --out before everything', async () => {
  await signing(async (w) => {
    profileSettings(w, 'test');
    profileSettings(w, 'other');
    const here = w.project.replaceAll('\\', '/');
    w.projectEnv(`POLICY_FILE=${here}/.anchor/policy.json\nPOLICY_PUBLIC_KEY_FILE=${here}/.anchor/public-key.pem\nLEDGER_PATH=${here}/anchor.ledger.jsonl\n`);
    w.projectEnv(`POLICY_FILE=${here}/served/policy.json\nPOLICY_PUBLIC_KEY_FILE=${here}/served/public-key.pem\n`, 'server.env');

    assert.equal(await runCli(CREATE, w.io), 0, w.said());
    assert.ok(ruleIn(join(w.project, '.anchor')));
    assert.equal(ruleIn(profileDir('test', w.env)), false);

    assert.equal(await runCli([...CREATE, '--profile', 'other'], w.io), 0, w.said());
    assert.ok(ruleIn(profileDir('other', w.env)));

    assert.equal(await runCli([...CREATE, '--env', 'server.env'], w.io), 0, w.said());
    assert.ok(ruleIn(join(w.project, 'served')));

    assert.equal(await runCli([...CREATE, '--out', 'mine/policy.json', '--public-key', 'mine/public-key.pem'], w.io), 0, w.said());
    assert.ok(ruleIn(join(w.project, 'mine')));
    assert.equal(ruleIn(profileDir('test', w.env)), false, 'the default profile was never written to');

    assert.equal(await runCli([...CREATE, '--profile', 'other', '--env', 'server.env'], w.io), 2);
    assert.equal(await runCli([...CREATE, '--profile', 'nobody'], w.io), 2);
    assert.match(w.err.join('\n'), /no profile "nobody"/);
  });
});

test('policy create in an old project keeps the rule in .anchor/, as it always did', async () => {
  // A project whose settings are in a file of another name, and no settings anywhere: .anchor/policy.json, as before.
  await signing(async (w) => {
    assert.equal(await runCli(CREATE, w.io), 0, w.said());
    assert.ok(ruleIn(join(w.project, '.anchor')));
    assert.match(w.out.join('\n'), /^signed rule {4}\.anchor\/policy\.json /m);
    assert.match(w.out.join('\n'), /^ {2}POLICY_FILE=\.anchor\/policy\.json$/m);
  });
  // The same project once the person also has a default profile: the folder already has .anchor/, and keeps its rule there.
  await signing(async (w) => {
    mkdirSync(join(w.project, '.anchor'));
    profileSettings(w, 'test');
    assert.equal(await runCli(CREATE, w.io), 0, w.said());
    assert.ok(ruleIn(join(w.project, '.anchor')));
    assert.equal(ruleIn(profileDir('test', w.env)), false);
  });
  // A project .env written by init --env .env: the same files, and the same words about them.
  await signing(async (w) => {
    const here = w.project.replaceAll('\\', '/');
    w.projectEnv(`POLICY_FILE=${here}/.anchor/policy.json\nPOLICY_PUBLIC_KEY_FILE=${here}/.anchor/public-key.pem\nLEDGER_PATH=${here}/anchor.ledger.jsonl\n`);
    assert.equal(await runCli(CREATE, w.io), 0, w.said());
    assert.match(w.out.join('\n'), /^signed rule {4}\.anchor\/policy\.json /m);
  });
});

test('policy create beside a wallet key writes nothing until it is told where the rule goes', async () => {
  await signing(async (w) => {
    const key = `0x${'ef'.repeat(32)}`;
    w.projectEnv(`EVM_PRIVATE_KEY=${key}\n`);
    profileSettings(w, 'test');
    assert.equal(await runCli(CREATE, w.io), 1, w.said());
    assert.match(w.err.join('\n'), /holds a wallet key/);
    assert.match(w.err.join('\n'), /--profile test/);
    assert.ok(!w.said().includes(key));
    assert.deepEqual(filesUnder(w.project), ['.env']);
    assert.equal(ruleIn(profileDir('test', w.env)), false);
    // Told where, it writes there.
    assert.equal(await runCli([...CREATE, '--profile', 'test'], w.io), 0, w.said());
    assert.ok(ruleIn(profileDir('test', w.env)));
  });
});

// ---------------------------------------------------------------------------
// policy create: who the rule may pay is checked against the network the settings name
// ---------------------------------------------------------------------------

const ADDRESS = '0x5085249D9cf732f9B54cCd7991A5799Ef86F509e';
/** `policy create` for these destinations, each given with `--destination`. */
const createFor = (destinations: string[], ...more: string[]) => [
  'policy', 'create', '--asset', 'USDC', '--max-per-payment', '10000', '--max-total', '50000',
  ...destinations.flatMap((destination) => ['--destination', destination]), '--expires-in', '1h', ...more,
];
/** A profile whose settings name this network, or none, with whole paths in its own folder. */
const profileOn = (w: ReturnType<typeof world>, name: string, network: string | undefined) => {
  const dir = profileDir(name, w.env).replaceAll('\\', '/');
  return w.profile(name, `${network === undefined ? '' : `ANCHOR_NETWORK=${network}\n`}POLICY_FILE=${dir}/policy.json\nPOLICY_PUBLIC_KEY_FILE=${dir}/public-key.pem\nLEDGER_PATH=${dir}/anchor.ledger.jsonl\n`);
};
/** The person is there, and is never asked: a passphrase asked for fails the test. */
const neverAsked = (w: ReturnType<typeof world>): CliIo => ({ ...w.io, secret: () => assert.fail('a passphrase was asked for by a command that could not be used') });

test('policy create: a destination that is not an address on the network the settings name is refused before anything is asked or signed', async () => {
  await signing(async (w) => {
    // The rule that was signed on 2026-12-12: settings for a network with real funds, and a placeholder for who may be paid.
    profileOn(w, 'real', 'base-mainnet');
    const dir = profileDir('real', w.env);

    const bad: Array<[destinations: string[], named: string]> = [
      [['0xRECIPIENT'], '0xRECIPIENT'],
      [[ADDRESS.slice(0, -1)], ADDRESS.slice(0, -1)], // a digit short
      [[`${ADDRESS}0`], `${ADDRESS}0`], // a digit long
      [[`${ADDRESS.slice(0, -1)}g`], `${ADDRESS.slice(0, -1)}g`], // not a hexadecimal digit
      [[ADDRESS.slice(2)], ADDRESS.slice(2)], // no 0x
      [[` ${ADDRESS}`], ` ${ADDRESS}`], // a rule is matched letter for letter, and a space is one
      [['merchant-1'], 'merchant-1'],
      [['<address>'], '<address>'],
      // One bad value among good ones refuses the whole rule, and it is the bad one that is named.
      [[ADDRESS, '0xRECIPIENT', '0x000000000000000000000000000000000000dEaD'], '0xRECIPIENT'],
    ];
    for (const [destinations, named] of bad) {
      w.err.length = 0;
      assert.equal(await runCli(createFor(destinations, '--profile', 'real'), neverAsked(w)), 2, `${destinations.join(' ')}\n${w.said()}`);
      const refusal = w.err[0]!;
      assert.ok(refusal.includes(JSON.stringify(named)), `the bad value is not named: ${refusal}`);
      assert.match(refusal, /--destination/);
      assert.match(refusal, /base-mainnet/);
      assert.match(refusal, /0x and 40 hexadecimal digits/);
      assert.match(refusal, /Nothing was signed/);
    }
    assert.deepEqual(filesUnder(dir), ['settings.env'], 'a rule, a public key or a signing key was written');
    assert.deepEqual(filesUnder(w.project), []);
    assert.ok(!existsSync(stateDir(w.env)), 'a signing key was made');

    // The same for a settings file named with --env, for a test network, and for settings that name no network:
    // the payment server pays on base-sepolia then.
    const here = w.project.replaceAll('\\', '/');
    w.projectEnv(`ANCHOR_NETWORK=base-sepolia\nPOLICY_FILE=${here}/served/policy.json\nPOLICY_PUBLIC_KEY_FILE=${here}/served/public-key.pem\n`, 'server.env');
    w.err.length = 0;
    assert.equal(await runCli(createFor(['0xRECIPIENT'], '--env', 'server.env'), neverAsked(w)), 2, w.said());
    assert.match(w.err[0]!, /"0xRECIPIENT".*base-sepolia.*Nothing was signed/);
    profileOn(w, 'unnamed', undefined);
    w.err.length = 0;
    assert.equal(await runCli(createFor(['merchant-1'], '--profile', 'unnamed'), neverAsked(w)), 2, w.said());
    assert.match(w.err[0]!, /"merchant-1".*base-sepolia.*Nothing was signed/);
    assert.ok(!existsSync(join(w.project, 'served')) && !ruleIn(profileDir('unnamed', w.env)));

    // An address is still signed for, in either case of its letters, and the rule holds it as it was given.
    for (const [address, id] of [[ADDRESS, 'pol_mixed'], [ADDRESS.toLowerCase(), 'pol_lower']] as const) {
      assert.equal(await runCli(createFor([address, '0x000000000000000000000000000000000000dEaD'], '--profile', 'real', '--id', id, '--replace'), { ...w.io, line: async () => '0.05' }), 0, w.said());
      const written = JSON.parse(readFileSync(join(dir, 'policy.json'), 'utf8')) as { policy: { allowedDestinations: string[] } };
      assert.deepEqual(written.policy.allowedDestinations, [address, '0x000000000000000000000000000000000000dEaD']);
    }
  });
});

test('policy create with no network known: a plain placeholder is still refused, and any other text is left as it is', async () => {
  // No settings anywhere, so nothing says what an address looks like: the engine's destinations are plain text.
  await signing(async (w) => {
    for (const placeholder of ['0xRECIPIENT', '0x', '0x...', '0xYOUR_ADDRESS_HERE', '<address>', '<0x5085249D9cf732f9B54cCd7991A5799Ef86F509e>', '   ']) {
      w.err.length = 0;
      assert.equal(await runCli(createFor([ADDRESS, placeholder]), neverAsked(w)), 2, `${JSON.stringify(placeholder)}\n${w.said()}`);
      assert.ok(w.err[0]!.includes(JSON.stringify(placeholder)), `the bad value is not named: ${w.err[0]}`);
      assert.match(w.err[0]!, /--destination/);
      assert.match(w.err[0]!, /Nothing was signed/);
    }
    assert.deepEqual(filesUnder(w.project), [], 'something was written');
    assert.ok(!existsSync(stateDir(w.env)), 'a signing key was made');

    // Text that is not an address here, and hexadecimal of another length, may be how another protocol names who is paid.
    const others = ['merchant-1', `0x${'ab'.repeat(32)}`];
    assert.equal(await runCli(createFor(others), w.io), 0, w.said());
    const written = JSON.parse(readFileSync(join(w.project, '.anchor', 'policy.json'), 'utf8')) as { policy: { allowedDestinations: string[] } };
    assert.deepEqual(written.policy.allowedDestinations, others);
  });
  // Settings that name a network this version does not list say nothing of its addresses either.
  await signing(async (w) => {
    profileOn(w, 'elsewhere', 'not-a-listed-network');
    assert.equal(await runCli(createFor(['0xRECIPIENT'], '--profile', 'elsewhere'), neverAsked(w)), 2, w.said());
    assert.match(w.err[0]!, /"0xRECIPIENT".*Nothing was signed/);
    assert.equal(await runCli(createFor(['merchant-1'], '--profile', 'elsewhere'), w.io), 0, w.said());
    assert.ok(ruleIn(profileDir('elsewhere', w.env)));
  });
});

// ---------------------------------------------------------------------------
// ledger check: with no file named, the ledger the settings name
// ---------------------------------------------------------------------------

test('ledger check with no file checks the ledger the settings name, found as every command finds them', async () => {
  const w = world();
  // No settings: there is no ledger to name.
  assert.equal(await runCli(['ledger', 'check'], w.io), 2);
  assert.match(w.err.join('\n'), /no settings were found/);

  const dir = profileDir('test', w.env);
  w.profile('test', 'POLICY_FILE=policy.json\nPOLICY_PUBLIC_KEY_FILE=public-key.pem\nLEDGER_PATH=anchor.ledger.jsonl\n');
  const ledgerPath = join(dir, 'anchor.ledger.jsonl');
  // A ledger that is not there yet is said to be not there, by its whole path.
  w.err.length = 0;
  assert.notEqual(await runCli(['ledger', 'check'], w.io), 0);
  assert.ok(w.said().includes(ledgerPath), w.said());

  new Ledger(ledgerPath, networkNamed('base-sepolia')).close();
  w.out.length = 0;
  assert.equal(await runCli(['ledger', 'check'], w.io), 0, w.said());
  assert.ok(w.out.join('\n').includes(`ledger ${ledgerPath}`), w.out.join('\n'));
  assert.match(w.out.join('\n'), /eip155:84532/);
  assert.match(w.out.join('\n'), /clean$/);

  // Another profile, named. And a file named outright is checked as it always was, with no settings read.
  const other = profileDir('other', w.env);
  w.profile('other', 'POLICY_FILE=policy.json\nPOLICY_PUBLIC_KEY_FILE=public-key.pem\nLEDGER_PATH=mine.ledger.jsonl\n');
  new Ledger(join(other, 'mine.ledger.jsonl'), networkNamed('base-sepolia')).close();
  w.out.length = 0;
  assert.equal(await runCli(['ledger', 'check', '--profile', 'other'], w.io), 0, w.said());
  assert.ok(w.out.join('\n').includes(join(other, 'mine.ledger.jsonl')));
  w.out.length = 0;
  assert.equal(await runCli(['ledger', 'check', ledgerPath], w.io), 0, w.said());
  assert.ok(w.out.join('\n').includes(`ledger ${ledgerPath}`));

  // A file and settings together say two things.
  assert.equal(await runCli(['ledger', 'check', ledgerPath, '--profile', 'other'], w.io), 2);
  assert.deepEqual(filesUnder(w.project), []);
});

test('policy show with no file shows the rule the settings name, and checks its signature', async () => {
  await signing(async (w) => {
    // No settings and no file: there is no rule to name.
    assert.equal(await runCli(['policy', 'show'], w.io), 2);
    assert.match(w.err.join('\n'), /missing --policy/);
    assert.match(w.err.join('\n'), /no settings were found/);

    profileSettings(w, 'test');
    profileSettings(w, 'other');
    assert.equal(await runCli(CREATE, w.io), 0, w.said());
    assert.equal(await runCli([...CREATE.map((arg) => (arg === '50000' ? '70000' : arg)), '--profile', 'other'], w.io), 0, w.said());

    w.out.length = 0;
    assert.equal(await runCli(['policy', 'show', '--decimals', '6'], w.io), 0, w.said());
    assert.ok(w.out.join('\n').includes(join(profileDir('test', w.env), 'policy.json').replaceAll('\\', '/')), w.out.join('\n'));
    assert.match(w.out.join('\n'), /0\.05/);
    assert.match(w.out.join('\n'), /signature {8}valid for this public key/);

    w.out.length = 0;
    assert.equal(await runCli(['policy', 'show', '--profile', 'other', '--decimals', '6'], w.io), 0, w.said());
    assert.match(w.out.join('\n'), /0\.07/);

    // A file named outright is shown as it always was, and a file and settings together say two things.
    w.out.length = 0;
    assert.equal(await runCli(['policy', 'show', '--policy', join(profileDir('other', w.env), 'policy.json')], w.io), 0, w.said());
    assert.match(w.out.join('\n'), /signature {8}not checked/);
    assert.equal(await runCli(['policy', 'show', '--policy', join(profileDir('other', w.env), 'policy.json'), '--profile', 'test'], w.io), 2);
  });
});
