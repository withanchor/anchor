/**
 * `withanchor mcp` and `withanchor mcp install <tool>`.
 *
 * Every tool's entry is checked against the shape its documentation gives
 * (see docs/agents/), written into a folder made for the test. Nothing here
 * touches a real agent tool's configuration: the home folder is a made-up
 * one, and project files go in a made-up project.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { test } from 'node:test';
import { AGENT_TOOLS, CLI_USAGE, cliVersion, runCli, type CliIo } from '@withanchor/cli';

const SETTINGS = [
  'ANCHOR_NETWORK=base-sepolia',
  'POLICY_FILE=/somewhere/.anchor/policy.json',
  'POLICY_PUBLIC_KEY_FILE=/somewhere/.anchor/public-key.pem',
  'LEDGER_PATH=/somewhere/anchor.ledger.jsonl',
  // Not a setting the server has, but the sort of value that must never be copied into a tool's configuration.
  'SOMETHING_PRIVATE=do-not-copy-this-value',
  '',
].join('\n');

function world(options: { terminal?: boolean; answer?: string; platform?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mcp-install-home-'));
  const project = mkdtempSync(join(tmpdir(), 'mcp-install-project-'));
  const envFile = join(project, '.env');
  writeFileSync(envFile, SETTINGS);
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const served: Array<{ env: Record<string, string | undefined>; folder: string }> = [];
  const io: CliIo = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    terminal: options.terminal ?? false,
    secret: async () => assert.fail('no passphrase is asked for'),
    line: async (question) => {
      asked.push(question);
      return options.answer ?? '';
    },
    // The person's own state folder is a made-up one too: settings are looked for there when the project has none.
    env: { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_STATE_HOME: join(home, '.local', 'state') },
    cwd: project,
    platform: options.platform ?? process.platform,
    signer: async () => assert.fail('the signer is not started'),
    serveMcp: async (env, folder) => {
      served.push({ env, folder });
      return 0;
    },
  };
  return { home, project, envFile, io, out, err, asked, served };
}

const run = (args: string[], io: CliIo) => runCli(args, io);
const npx = () => ({ command: 'npx', args: ['-y', `@withanchor/cli@${cliVersion()}`, 'mcp', '--env'] });

/** Where each tool keeps its file, under the made-up home or project, on this platform. */
function expectedFile(id: string, w: ReturnType<typeof world>): string {
  const files: Record<string, string> = {
    codex: join(w.home, '.codex', 'config.toml'),
    'claude-code': join(w.project, '.mcp.json'),
    'claude-desktop':
      process.platform === 'win32'
        ? join(w.home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')
        : process.platform === 'darwin'
          ? join(w.home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
          : join(w.home, '.config', 'Claude', 'claude_desktop_config.json'),
    cursor: join(w.project, '.cursor', 'mcp.json'),
    vscode: join(w.home, '.copilot', 'mcp-config.json'),
    windsurf: process.platform === 'win32' ? join(w.home, 'AppData', 'Roaming', 'devin', 'mcp_config.json') : join(w.home, '.config', 'devin', 'mcp_config.json'),
    cline: join(w.home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    'gemini-cli': join(w.home, '.gemini', 'settings.json'),
    antigravity: join(w.home, '.gemini', 'config', 'mcp_config.json'),
    opencode: join(w.project, 'opencode.json'),
  };
  return files[id]!;
}

/** The entry as each tool's documentation shapes it. */
function expectedEntry(id: string, envFile: string): unknown {
  const { command, args } = npx();
  const base = { command, args: [...args, envFile] };
  if (id === 'cursor' || id === 'claude-code') return { type: 'stdio', ...base };
  if (id === 'vscode') return { type: 'stdio', ...base, tools: ['*'] };
  if (id === 'cline') return { ...base, disabled: false };
  if (id === 'opencode') return { type: 'local', command: [command, ...args, envFile], enabled: true };
  return base;
}

test('the usage names the command, and every tool is listed', async () => {
  assert.match(CLI_USAGE, /^  mcp install <tool>/m);
  const w = world();
  assert.equal(await run(['mcp', 'install'], w.io), 2);
  const said = w.err.join('\n');
  assert.match(said, /name the agent tool/);
  for (const tool of AGENT_TOOLS) assert.ok(said.includes(tool.id), tool.id);
  assert.equal(await run(['mcp', 'install', 'not-a-tool'], w.io), 2);
  assert.match(w.err.join('\n'), /unknown tool not-a-tool/);
});

test('--print shows each tool its own entry, where the tool keeps it, and writes nothing', async () => {
  for (const tool of AGENT_TOOLS) {
    const w = world();
    assert.equal(await run(['mcp', 'install', tool.id, '--print'], w.io), 0, w.err.join('\n'));
    const said = w.out.join('\n');
    const file = expectedFile(tool.id, w);
    assert.ok(said.includes(file), `${tool.id}: ${said}`);
    assert.match(said, /Nothing was written\.$/);
    assert.equal(existsSync(file), false, `${tool.id} wrote ${file}`);

    const shown = said.slice(said.indexOf('\n\n') + 2, said.lastIndexOf('\n\n'));
    if (tool.id === 'codex') {
      assert.equal(
        shown,
        [
          '[mcp_servers.anchor]',
          `command = "npx"`,
          `args = [${[...npx().args, w.envFile].map((arg) => JSON.stringify(arg)).join(', ')}]`,
          'startup_timeout_sec = 60',
        ].join('\n'),
      );
    } else if (tool.id === 'opencode') {
      assert.deepEqual(JSON.parse(shown), { mcp: { servers: { anchor: expectedEntry(tool.id, w.envFile) } } });
    } else {
      assert.deepEqual(JSON.parse(shown), { mcpServers: { anchor: expectedEntry(tool.id, w.envFile) } });
    }
    // A command and a path: no setting, so no key, passphrase or token, can be in it.
    assert.doesNotMatch(shown, /do-not-copy-this-value|SOMETHING_PRIVATE|POLICY_FILE|"env"|environment/);
  }
});

test('the paths follow the operating system named, and the tools\' own settings for where they keep files', async () => {
  const w = world({ platform: 'linux' });
  w.io.env = { HOME: '/home/someone', XDG_CONFIG_HOME: '/home/someone/.cfg', CODEX_HOME: '/opt/codex' };
  assert.equal(await run(['mcp', 'install', 'windsurf', '--print'], w.io), 0, w.err.join('\n'));
  assert.match(w.out.join('\n'), /\/home\/someone\/\.cfg\/devin\/mcp_config\.json/);
  assert.equal(await run(['mcp', 'install', 'codex', '--print'], w.io), 0);
  assert.match(w.out.join('\n'), /\/opt\/codex\/config\.toml/);

  const windows = world({ platform: 'win32' });
  windows.io.env = { USERPROFILE: 'C:\\Users\\someone', APPDATA: 'C:\\Users\\someone\\AppData\\Roaming' };
  assert.equal(await run(['mcp', 'install', 'windsurf', '--print'], windows.io), 0, windows.err.join('\n'));
  assert.ok(windows.out.join('\n').includes('C:\\Users\\someone\\AppData\\Roaming\\devin\\mcp_config.json'));
  assert.equal(await run(['mcp', 'install', 'vscode', '--print'], windows.io), 0);
  assert.ok(windows.out.join('\n').includes('C:\\Users\\someone\\.copilot\\mcp-config.json'));

  // Claude Desktop keeps its file in a different place on each system.
  assert.equal(await run(['mcp', 'install', 'claude-desktop', '--print'], windows.io), 0, windows.err.join('\n'));
  assert.ok(windows.out.join('\n').includes('C:\\Users\\someone\\AppData\\Roaming\\Claude\\claude_desktop_config.json'));
  const mac = world({ platform: 'darwin' });
  mac.io.env = { HOME: '/Users/someone' };
  assert.equal(await run(['mcp', 'install', 'claude-desktop', '--print'], mac.io), 0, mac.err.join('\n'));
  assert.ok(mac.out.join('\n').includes('/Users/someone/Library/Application Support/Claude/claude_desktop_config.json'));
  w.out.length = 0;
  assert.equal(await run(['mcp', 'install', 'claude-desktop', '--print'], w.io), 0, w.err.join('\n'));
  assert.ok(w.out.join('\n').includes('/home/someone/.config/Claude/claude_desktop_config.json'));
});

test('install writes the entry beside what is there, and a second run changes nothing', async () => {
  const w = world();
  const file = expectedFile('cursor', w);
  mkdirSync(join(w.project, '.cursor'), { recursive: true });
  writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'other-server' } }, somethingElse: true }, null, 2));
  assert.equal(await run(['mcp', 'install', 'cursor'], w.io), 0, w.err.join('\n'));
  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(written, { mcpServers: { other: { command: 'other-server' }, anchor: expectedEntry('cursor', w.envFile) }, somethingElse: true });
  assert.match(w.out.join('\n'), /added the "anchor" entry/);

  const before = readFileSync(file, 'utf8');
  assert.equal(await run(['mcp', 'install', 'cursor'], w.io), 0);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.match(w.out.join('\n'), /already has this "anchor" entry, left as it is/);

  // A file and its folders that are not there yet are made.
  for (const id of ['codex', 'opencode', 'antigravity']) {
    assert.equal(await run(['mcp', 'install', id], w.io), 0, w.err.join('\n'));
    assert.ok(existsSync(expectedFile(id, w)), id);
  }
  assert.deepEqual(JSON.parse(readFileSync(expectedFile('opencode', w), 'utf8')), { mcp: { servers: { anchor: expectedEntry('opencode', w.envFile) } } });
});

test('an entry of the same name that differs is never replaced without a person saying so', async () => {
  const mine = { command: 'my-own-anchor', args: ['--whatever'] };
  const setUp = (w: ReturnType<typeof world>) => {
    const file = expectedFile('gemini-cli', w);
    mkdirSync(join(w.home, '.gemini'), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ mcpServers: { anchor: mine } }, null, 2)}\n`);
    return file;
  };

  // Nobody at a terminal: refused, and the file is as it was.
  const alone = world();
  const file = setUp(alone);
  const before = readFileSync(file, 'utf8');
  assert.equal(await run(['mcp', 'install', 'gemini-cli'], alone.io), 1);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.match(alone.err.join('\n'), /already has an entry named "anchor", and it is not this one\. It is left as it is/);
  assert.deepEqual(alone.asked, []);

  // A person who does not type "replace": left as it is.
  const unsure = world({ terminal: true, answer: 'yes' });
  const theirs = setUp(unsure);
  assert.equal(await run(['mcp', 'install', 'gemini-cli'], unsure.io), 1);
  assert.equal(readFileSync(theirs, 'utf8'), before);
  assert.equal(unsure.asked.length, 1);

  // A person who does.
  const sure = world({ terminal: true, answer: 'replace' });
  const replaced = setUp(sure);
  assert.equal(await run(['mcp', 'install', 'gemini-cli'], sure.io), 0, sure.err.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(replaced, 'utf8')), { mcpServers: { anchor: expectedEntry('gemini-cli', sure.envFile) } });

  // --print says it would replace, and does not.
  const shown = world();
  const printed = setUp(shown);
  assert.equal(await run(['mcp', 'install', 'gemini-cli', '--print'], shown.io), 0);
  assert.match(shown.out.join('\n'), /would replace the "anchor" entry/);
  assert.equal(readFileSync(printed, 'utf8'), before);
});

test('a Codex file keeps its other tables, and its own anchor table is replaced whole, sub-tables included', async () => {
  const w = world({ terminal: true, answer: 'replace' });
  const file = expectedFile('codex', w);
  mkdirSync(join(w.home, '.codex'), { recursive: true });
  const others = 'model = "some-model"\n\n[mcp_servers.other]\ncommand = "other"\n';
  writeFileSync(file, `${others}\n[mcp_servers.anchor]\ncommand = "old"\n\n[mcp_servers.anchor.env]\nOLD = "1"\n\n[profiles.fast]\nx = 1\n`);
  assert.equal(await run(['mcp', 'install', 'codex'], w.io), 0, w.err.join('\n'));
  const text = readFileSync(file, 'utf8');
  assert.ok(text.startsWith(others), text);
  assert.doesNotMatch(text, /command = "old"|OLD = "1"|mcp_servers\.anchor\.env/);
  assert.match(text, /\[mcp_servers\.anchor\]\ncommand = "npx"\nargs = \[.*\]\nstartup_timeout_sec = 60\n\n\[profiles\.fast\]\nx = 1\n$/);

  // Run again: the same, so nothing is asked and nothing changes.
  const asked = w.asked.length;
  assert.equal(await run(['mcp', 'install', 'codex'], w.io), 0);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal(w.asked.length, asked);
});

test('a Codex file that names the anchor server in another way is never given a second one', async () => {
  // Each of these is the same table to Codex. A second [mcp_servers.anchor] beside it is a file Codex cannot read.
  const forms = [
    "[mcp_servers.'anchor']\ncommand = \"old\"\n",
    '[ mcp_servers . anchor ]\ncommand = "old"\n',
    'mcp_servers.anchor = { command = "old" }\n',
    'mcp_servers.anchor.command = "old"\n',
    '[mcp_servers]\nanchor = { command = "old" }\n',
    '[mcp_servers]\nother = { command = "x" }\n"anchor".command = "old"\n',
  ];
  for (const form of forms) {
    const w = world({ terminal: true, answer: 'replace' });
    const file = expectedFile('codex', w);
    mkdirSync(join(w.home, '.codex'), { recursive: true });
    writeFileSync(file, `model = "some-model"\n\n${form}`);
    const code = await run(['mcp', 'install', 'codex'], w.io);
    const text = readFileSync(file, 'utf8');
    const named = text.split('\n').filter((line) => /anchor/.test(line) && /mcp_servers|^\s*["']?anchor/.test(line)).length;
    assert.ok(named === 1, `the server is named ${named} times after:\n${form}\n---\n${text}`);
    if (code !== 0) {
      assert.equal(text, `model = "some-model"\n\n${form}`, 'a file it refused was changed');
      assert.match(w.err.join('\n'), /left as it is\. Add the entry by hand: run this again with --print/);
    } else {
      assert.match(text, /command = "npx"/);
      assert.doesNotMatch(text, /command = "old"/);
    }
  }
  // A name that only looks like it is another server, and is left alone.
  const w = world();
  const file = expectedFile('codex', w);
  mkdirSync(join(w.home, '.codex'), { recursive: true });
  writeFileSync(file, '[mcp_servers.anchor-old]\ncommand = "old"\n\n[other]\nanchor = 1\n');
  assert.equal(await run(['mcp', 'install', 'codex'], w.io), 0, w.err.join('\n'));
  assert.match(readFileSync(file, 'utf8'), /\[mcp_servers\.anchor-old\]\ncommand = "old"\n\n\[other\]\nanchor = 1\n\n\[mcp_servers\.anchor\]\ncommand = "npx"/);
});

test('a configuration file keeps what it is: a link stays a link, and the mode, the line ends and a byte-order mark stay', async (t) => {
  // A link, as a dotfiles folder makes one: the file it points at is written, and the link is still a link.
  const w = world();
  const file = expectedFile('claude-code', w);
  const real = join(mkdtempSync(join(tmpdir(), 'mcp-install-dotfiles-')), 'claude.json');
  writeFileSync(real, '{\n  "theirs": true\n}\n');
  let linked = true;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    symlinkSync(real, file);
  } catch {
    linked = false; // links need a right this account does not have, on Windows
    t.diagnostic('no link could be made here: that part is not checked');
  }
  if (linked) {
    assert.equal(await run(['mcp', 'install', 'claude-code'], w.io), 0, w.err.join('\n'));
    assert.ok(lstatSync(file).isSymbolicLink(), 'the link was replaced by a file');
    const written = JSON.parse(readFileSync(real, 'utf8')) as { theirs: boolean; mcpServers: Record<string, unknown> };
    assert.equal(written.theirs, true);
    assert.ok(written.mcpServers.anchor);
    assert.deepEqual(readdirSync(join(real, '..')), ['claude.json'], 'something was left beside the file');
  }

  // The mode: a file only its owner can read stays one.
  if (process.platform !== 'win32') {
    const p = world();
    const own = expectedFile('claude-code', p);
    mkdirSync(join(own, '..'), { recursive: true });
    writeFileSync(own, '{}\n');
    chmodSync(own, 0o600);
    assert.equal(await run(['mcp', 'install', 'claude-code'], p.io), 0, p.err.join('\n'));
    assert.equal(statSync(own).mode & 0o777, 0o600);
  }

  // A byte-order mark and Windows line ends, as an editor on Windows leaves them: the file is still JSON, and keeps both.
  const b = world();
  const marked = expectedFile('cursor', b);
  mkdirSync(join(marked, '..'), { recursive: true });
  writeFileSync(marked, '\uFEFF{\r\n  "mcpServers": {\r\n    "other": { "command": "x" }\r\n  }\r\n}\r\n');
  assert.equal(await run(['mcp', 'install', 'cursor'], b.io), 0, b.err.join('\n'));
  const after = readFileSync(marked, 'utf8');
  assert.ok(after.startsWith('\uFEFF{\r\n'), 'the byte-order mark is gone');
  assert.doesNotMatch(after, /[^\r]\n/, 'a line ends without its carriage return');
  const parsed = JSON.parse(after.slice(1)) as { mcpServers: Record<string, unknown> };
  assert.deepEqual(Object.keys(parsed.mcpServers), ['other', 'anchor']);
});

test('on Windows the tools\' files are under the user profile, whatever HOME a shell has set', async () => {
  const w = world({ platform: 'win32' });
  w.io.env = { ...w.io.env, HOME: '/c/Users/someone-else' };
  assert.equal(await run(['mcp', 'install', 'codex', '--print'], w.io), 0, w.err.join('\n'));
  // The path is written the way Windows writes one, whatever system this test runs on.
  assert.ok(w.out.join('\n').includes(win32.join(w.home, '.codex', 'config.toml')), w.out.join('\n'));
  assert.doesNotMatch(w.out.join('\n'), /someone-else/);
});

test('a file that is not plain JSON is left as it is, and the entry is shown to add by hand', async () => {
  const w = world();
  const file = expectedFile('vscode', w);
  mkdirSync(join(w.home, '.copilot'), { recursive: true });
  const commented = '{\n  // mine\n  "mcpServers": {}\n}\n';
  writeFileSync(file, commented);
  assert.equal(await run(['mcp', 'install', 'vscode'], w.io), 1);
  assert.equal(readFileSync(file, 'utf8'), commented);
  assert.match(w.err.join('\n'), /not plain JSON .* left as it is\. Add the entry by hand: run this again with --print/);
});

test('no entry is written for settings that hold a wallet key, or for a file that is not the settings', async () => {
  const w = world();
  writeFileSync(w.envFile, `${SETTINGS}EVM_PRIVATE_KEY=0x${'ab'.repeat(32)}\n`);
  assert.equal(await run(['mcp', 'install', 'cursor'], w.io), 1);
  assert.equal(existsSync(expectedFile('cursor', w)), false);
  const said = w.err.join('\n');
  assert.match(said, /holds a wallet key \(EVM_PRIVATE_KEY\)/);
  assert.doesNotMatch(said, /abab/);

  const other = world();
  // A project's own .env is passed over, and with no settings anywhere else there are none.
  writeFileSync(other.envFile, 'SOMETHING=else\n');
  assert.equal(await run(['mcp', 'install', 'cursor'], other.io), 2);
  assert.match(other.err.join('\n'), /no settings were found/);
  assert.match(other.err.join('\n'), /no POLICY_FILE/);
  assert.equal(existsSync(expectedFile('cursor', other)), false);
  // Named outright, a file that is not the settings is refused as it always was.
  assert.equal(await run(['mcp', 'install', 'cursor', '--env', '.env'], other.io), 1);
  assert.match(other.err.join('\n'), /does not look like the payment server's settings/);
  assert.equal(existsSync(expectedFile('cursor', other)), false);

  const none = world();
  assert.equal(await run(['mcp', 'install', 'cursor', '--env', 'missing.env'], none.io), 2);
  assert.match(none.err.join('\n'), /missing\.env is not there/);
});

test('--local runs this copy of the command, by whole paths', async () => {
  const w = world();
  assert.equal(await run(['mcp', 'install', 'cline', '--print', '--local'], w.io), 0, w.err.join('\n'));
  const said = w.out.join('\n');
  const entry = JSON.parse(said.slice(said.indexOf('\n\n') + 2, said.lastIndexOf('\n\n'))).mcpServers.anchor;
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.args[0], join(import.meta.dirname, '..', 'src', 'main.ts'));
  assert.deepEqual(entry.args.slice(1), ['mcp', '--env', w.envFile]);
});

test('--file names the configuration file, wherever it is', async () => {
  const w = world();
  const file = join(w.project, 'somewhere', 'my-mcp.json');
  assert.equal(await run(['mcp', 'install', 'cursor', '--file', 'somewhere/my-mcp.json'], w.io), 0, w.err.join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mcpServers: { anchor: expectedEntry('cursor', w.envFile) } });
});

test('mcp starts the server with the settings, the environment winning, in the folder of the settings file', async () => {
  const w = world();
  w.io.env = { ...w.io.env, LEDGER_PATH: '/from/the/environment.ledger.jsonl' };
  w.io.cwd = tmpdir();
  assert.equal(await run(['mcp', '--env', w.envFile], w.io), 0, w.err.join('\n'));
  assert.equal(w.served.length, 1);
  assert.equal(w.served[0]!.folder, w.project);
  assert.equal(w.served[0]!.env.POLICY_FILE, '/somewhere/.anchor/policy.json');
  assert.equal(w.served[0]!.env.LEDGER_PATH, '/from/the/environment.ledger.jsonl');
  // Standard output is the protocol's: nothing else is written there.
  assert.deepEqual(w.out, []);

  // Without settings it says so on standard error, and starts nothing.
  const none = world();
  assert.equal(await run(['mcp', '--env', 'missing.env'], none.io), 2);
  assert.equal(none.served.length, 0);
  assert.deepEqual(none.out, []);
  assert.equal(await run(['mcp', 'stray'], none.io), 2);
  assert.match(none.err.join('\n'), /unexpected argument stray/);
});
