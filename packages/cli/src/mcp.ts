/**
 * `withanchor mcp`: the payment server, for an agent tool to start.
 *
 *   withanchor mcp [--env <settings file> | --profile <name>]
 *   withanchor mcp install <tool> [--env <settings file> | --profile <name>] [--print] [--local] [--file <config file>]
 *
 * `mcp` starts the payment server on standard input and output, with the
 * settings `withanchor init` wrote. They are found as every command finds
 * them (settings.ts): the file named, the profile named, the `.env` of the
 * folder it is started in, then the person's own default profile. It works
 * in the folder the settings file is in, whatever folder the agent tool
 * started it in, so that the ledger and the paid responses land beside the
 * settings and not wherever the tool happens to run. Nothing is written to
 * standard output but the protocol.
 *
 * `mcp install` adds the server to an agent tool's configuration: one entry,
 * named `anchor`, that runs `withanchor mcp --env <the settings file>`, with
 * the whole path of the file it found, so that the server never searches
 * when a tool starts it. `--print` says which file that is and why. The
 * entry holds a command and a path, and no setting: the settings stay in
 * their own file, so no key, passphrase or token can reach the tool's
 * configuration through it. An entry that is already there and differs is
 * replaced only when the person at the terminal says so; `--print` shows
 * the change and makes none.
 *
 * Settings that name a network with real funds are written into a tool's
 * configuration only after a person at the terminal has typed the network's
 * name. With nobody there, nothing is written.
 *
 * Where each tool keeps its configuration, and in what form, is from each
 * tool's own documentation, read on the date in `CONFIG_FORMATS_READ`. These
 * formats change: docs/agents/ says, for each tool, whether a real session
 * has been seen to use the entry.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliVersion } from './version.ts';
import { findSettings, namesRealFunds, SettingsNotFound, SettingsRefused, type FoundSettings } from './settings.ts';
import { personCommandsFor } from './new-rule.ts';
import type { PolicyIo } from './policy.ts';
import type { PersonCommands } from '@withanchor/mcp';

export interface McpIo extends PolicyIo {
  /** The folder the command was run in. */
  cwd: string;
  /** The operating system the paths are for. Default: this one. */
  platform?: string;
  /**
   * Start the payment server with these settings, working in this folder,
   * and resolve when it stops. The real one serves on this process's
   * standard input and output. `commands` is how the commands it tells a
   * person of name these settings.
   */
  serveMcp?: (env: Record<string, string | undefined>, folder: string, commands: PersonCommands) => Promise<number>;
}

/** When the configuration formats below were read from each tool's documentation. */
export const CONFIG_FORMATS_READ = '2026-12-07';

/** The name the server is given in every tool's configuration. */
export const SERVER_NAME = 'anchor';

type Format = 'mcpServers' | 'opencode' | 'codex-toml';

export interface AgentTool {
  /** What is typed after `mcp install`. */
  id: string;
  /** The tool's name, as its makers write it. */
  title: string;
  format: Format;
  /** Fields the tool's documentation asks for besides the command and its arguments. */
  extra?: Record<string, unknown>;
  /** Where the configuration file is. `project` is the folder the command is run in. */
  file: (where: { home: string; project: string; env: Record<string, string | undefined>; path: typeof posix; platform: string }) => string;
  /** Whether the file belongs to the project (`project`) or to the person, for every project (`user`). */
  scope: 'project' | 'user';
}

export const AGENT_TOOLS: readonly AgentTool[] = [
  {
    id: 'codex',
    title: 'OpenAI Codex CLI (and the ChatGPT desktop app, which reads the same file)',
    format: 'codex-toml',
    scope: 'user',
    file: ({ home, env, path }) => path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'),
  },
  {
    id: 'claude-code',
    title: 'Claude Code',
    format: 'mcpServers',
    extra: { type: 'stdio' },
    scope: 'project',
    file: ({ project, path }) => path.join(project, '.mcp.json'),
  },
  {
    id: 'claude-desktop',
    title: 'Claude Desktop',
    format: 'mcpServers',
    scope: 'user',
    file: ({ home, env, path, platform }) =>
      platform === 'win32'
        ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
        : platform === 'darwin'
          ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
          : path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
  },
  {
    id: 'cursor',
    title: 'Cursor',
    format: 'mcpServers',
    extra: { type: 'stdio' },
    scope: 'project',
    file: ({ project, path }) => path.join(project, '.cursor', 'mcp.json'),
  },
  {
    id: 'vscode',
    title: 'VS Code with GitHub Copilot agent mode',
    format: 'mcpServers',
    extra: { type: 'stdio', tools: ['*'] },
    scope: 'user',
    file: ({ home, env, path }) => path.join(env.COPILOT_HOME || path.join(home, '.copilot'), 'mcp-config.json'),
  },
  {
    id: 'windsurf',
    title: 'Windsurf',
    format: 'mcpServers',
    scope: 'user',
    file: ({ home, env, path }) =>
      path === win32
        ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'devin', 'mcp_config.json')
        : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'devin', 'mcp_config.json'),
  },
  {
    id: 'cline',
    title: 'Cline (command line)',
    format: 'mcpServers',
    extra: { disabled: false },
    scope: 'user',
    file: ({ home, env, path }) => env.CLINE_MCP_SETTINGS_PATH || path.join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
  },
  {
    id: 'gemini-cli',
    title: 'Gemini CLI',
    format: 'mcpServers',
    scope: 'user',
    file: ({ home, path }) => path.join(home, '.gemini', 'settings.json'),
  },
  {
    id: 'antigravity',
    title: 'Antigravity',
    format: 'mcpServers',
    scope: 'user',
    file: ({ home, path }) => path.join(home, '.gemini', 'config', 'mcp_config.json'),
  },
  {
    id: 'opencode',
    title: 'OpenCode',
    format: 'opencode',
    scope: 'project',
    file: ({ project, path }) => path.join(project, 'opencode.json'),
  },
];

const USAGE = `usage: withanchor mcp [--env <settings file> | --profile <name>]
       withanchor mcp install <tool> [--env <settings file> | --profile <name>] [--print] [--local] [--file <config file>]

  mcp            start the payment server for an agent tool, on standard input and output
  mcp install    add the payment server to an agent tool's configuration

  --env     the settings file the payment server reads, by path. Or --profile <name>: a profile in your own state folder.
            With neither: ./.env if it is the payment server's settings, then your default profile, "test"
  --print   show what would be written, and where, and change nothing
  --local   run this copy of the command, not the published one from npx
  --file    the tool's configuration file, if it is not where the tool keeps it by default

  tools: ${AGENT_TOOLS.map((tool) => tool.id).join(', ')}`;

class Usage extends Error {}
class Stop extends Error {}

/** Run `mcp ...`. Returns the exit code. */
export async function runMcp(args: string[], io: McpIo): Promise<number> {
  try {
    if (args[0] === 'install') return await install(args.slice(1), io);
    return await start(args, io);
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`mcp: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof Stop) {
      io.err(`mcp: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

function options(args: string[], names: { values: string[]; flags: string[] }): { positional: string[]; values: Map<string, string>; flags: Set<string> } {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals < 0 ? arg : arg.slice(0, equals);
    if (names.flags.includes(name)) {
      if (equals >= 0) throw new Usage(`${name} takes no value`);
      flags.add(name);
      continue;
    }
    if (!names.values.includes(name)) throw new Usage(`unknown option ${name.slice(0, 30)}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
    values.set(name, value);
  }
  return { positional, values, flags };
}

/** The settings, found as every command finds them. Refused if there are none, or if the file holds a wallet key or is not the server's. */
function settingsFile(named: { env?: string; profile?: string }, io: McpIo): FoundSettings {
  let found: FoundSettings;
  try {
    found = findSettings(named, io);
  } catch (error) {
    if (error instanceof SettingsNotFound) throw new Usage(error.message);
    // Two options that contradict are a mistake in the command; the rest is a file that must not be used.
    if (error instanceof SettingsRefused) throw named.env !== undefined && named.profile !== undefined ? new Usage(error.message) : new Stop(error.message);
    throw error;
  }
  const { path, file } = found;
  // The server would refuse to start beside one anyway; an agent tool's configuration must never point at one.
  for (const name of ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET']) {
    if (file[name] !== undefined) throw new Stop(`${path} holds a wallet key (${name}). The payment server does not start beside one: give it a settings file of its own, as "withanchor init --env .env.server" makes`);
  }
  if (file.POLICY_FILE === undefined) throw new Stop(`${path} does not look like the payment server's settings: it has no POLICY_FILE. Name the file "withanchor init" wrote with --env`);
  return found;
}

async function start(args: string[], io: McpIo): Promise<number> {
  const { positional, values } = options(args, { values: ['--env', '--profile'], flags: [] });
  if (positional.length > 0) throw new Usage(`unexpected argument ${positional[0]!.slice(0, 30)}`);
  const found = settingsFile({ env: values.get('--env'), profile: values.get('--profile') }, io);
  if (!io.serveMcp) throw new Stop('the payment server cannot be started from here');
  // As `node --env-file` gives them: the environment wins over the file.
  return io.serveMcp(found.settings, found.folder, commandsFromAnywhere(found));
}

/**
 * The commands an agent passes on are run by a person in a terminal that may
 * be in any folder. So the settings are named by their profile or by their
 * whole path, never by the folder the server happened to start in. Nothing
 * is said of the settings when the environment moved the rule or the
 * network away from what the file says: a terminal does not have that
 * environment, and a command naming the file would be about another rule.
 */
export function commandsFromAnywhere(found: FoundSettings): PersonCommands {
  const moved = ['POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE', 'ANCHOR_NETWORK', 'ANCHOR_SECOND_NETWORK', 'ANCHOR_SECOND_POLICY_FILE'].some((name) => found.settings[name] !== found.file[name]);
  if (moved) return {};
  if (found.profile !== undefined) return personCommandsFor(found, { profile: found.profile });
  return personCommandsFor({ ...found, by: 'env' }, { env: found.path.replaceAll('\\', '/') });
}

/** The command and arguments an agent tool runs to start the server. */
export function serverCommand(envFile: string, local: boolean): { command: string; args: string[] } {
  if (!local) return { command: 'npx', args: ['-y', `@withanchor/cli@${cliVersion()}`, 'mcp', '--env', envFile] };
  // This copy: the runtime that runs it now, and its own entry point beside this file (`main.ts` here, `main.js` once built).
  const main = fileURLToPath(new URL(`./main${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url));
  return { command: process.execPath, args: [main, 'mcp', '--env', envFile] };
}

/** The entry for one tool, as an object, in that tool's own shape. */
export function entryFor(tool: AgentTool, command: { command: string; args: string[] }): Record<string, unknown> {
  if (tool.format === 'opencode') return { type: 'local', command: [command.command, ...command.args], enabled: true };
  const extra = tool.extra ?? {};
  const { type, ...rest } = extra as { type?: string };
  return { ...(type === undefined ? {} : { type }), command: command.command, args: command.args, ...rest };
}

const tomlString = (value: string): string => JSON.stringify(value);

/** The Codex table for the entry. Startup gets a minute: the first `npx` download can take longer than Codex's default. */
export function codexTable(command: { command: string; args: string[] }): string {
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(command.command)}`,
    `args = [${command.args.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 60',
    '',
  ].join('\n');
}

/** The lines of the `anchor` table in a Codex file, with its sub-tables, or undefined. */
function codexTableIn(text: string): { start: number; end: number; body: string } | undefined {
  const lines = text.split('\n');
  // The name as TOML lets it be written: bare, or in either kind of quotes, with space around the dot.
  const name = `(?:${SERVER_NAME}|"${SERVER_NAME}"|'${SERVER_NAME}')`;
  const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${name}\\s*\\]\\s*(#.*)?$`);
  const sub = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${name}\\s*\\.`);
  const start = lines.findIndex((line) => header.test(line.replace(/\r$/, '')));
  // The same server written as a key and not as a table of its own: an inline table, or dotted keys, at the top or under
  // [mcp_servers]. A table added beside one of those names the server twice, and the tool then reads neither.
  const keyed = new RegExp(`^\\s*mcp_servers\\s*\\.\\s*${name}\\s*[.=]`);
  const keyedInTable = new RegExp(`^\\s*${name}\\s*[.=]`);
  let table = '';
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    const opened = /^\s*\[\s*([^\]]*?)\s*\]/.exec(line);
    if (opened) table = opened[1]!.replace(/\s+/g, '');
    else if ((table === '' && keyed.test(line)) || (table === 'mcp_servers' && keyedInTable.test(line))) {
      throw new Stop(`the file names a "${SERVER_NAME}" server as a key (an inline table or dotted keys), which this command does not rewrite, so it is left as it is. Add the entry by hand: run this again with --print to see it`);
    }
  }
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !(/^\s*\[/.test(lines[end]!) && !sub.test(lines[end]!))) end++;
  // Blank lines at the end belong to the gap before the next table, not to this one.
  while (end > start + 1 && lines[end - 1]!.trim() === '') end--;
  return { start, end, body: `${lines.slice(start, end).join('\n').replace(/\r/g, '')}\n` };
}

export interface Change {
  /** The text the file would hold. */
  after: string;
  /** What is there now under the name, if anything, and whether it is the same. */
  existing: 'none' | 'same' | 'different';
  /** The entry alone, to show. */
  shown: string;
}

/** What the file would hold with the entry in it. Refuses a file it cannot read safely. */
export function changeFor(tool: AgentTool, before: string | undefined, command: { command: string; args: string[] }): Change {
  if (tool.format === 'codex-toml') {
    const table = codexTable(command);
    const text = before ?? '';
    const found = codexTableIn(text);
    if (!found) return { after: `${text}${text === '' || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'}${table}`, existing: 'none', shown: table };
    if (found.body === table) return { after: text, existing: 'same', shown: table };
    const lines = text.split('\n');
    const after = [...lines.slice(0, found.start), ...table.replace(/\n$/, '').split('\n'), ...lines.slice(found.end)].join('\n');
    return { after, existing: 'different', shown: table };
  }

  let config: Record<string, unknown> = {};
  // What an editor on Windows leaves, and JSON does not mind: a byte-order mark at the start, and its line ends. Both are kept.
  const mark = before?.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lineEnd = before?.includes('\r\n') ? '\r\n' : '\n';
  if (before !== undefined && before.trim() !== '') {
    try {
      const parsed = JSON.parse(before.slice(mark.length)) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      config = parsed as Record<string, unknown>;
    } catch {
      throw new Stop('the file is not plain JSON (it may hold comments), so it is left as it is. Add the entry by hand: run this again with --print to see it');
    }
  }
  const entry = entryFor(tool, command);
  const holder = tool.format === 'opencode' ? (config.mcp ??= {}) : config;
  if (typeof holder !== 'object' || holder === null || Array.isArray(holder)) throw new Stop('the file has an "mcp" that is not an object, so it is left as it is');
  const key = tool.format === 'opencode' ? 'servers' : 'mcpServers';
  const servers = ((holder as Record<string, unknown>)[key] ??= {}) as Record<string, unknown>;
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) throw new Stop(`the file has a "${key}" that is not an object, so it is left as it is`);
  const was = servers[SERVER_NAME];
  const existing = was === undefined ? 'none' : JSON.stringify(was) === JSON.stringify(entry) ? 'same' : 'different';
  servers[SERVER_NAME] = entry;
  const wrapper = tool.format === 'opencode' ? { mcp: { servers: { [SERVER_NAME]: entry } } } : { mcpServers: { [SERVER_NAME]: entry } };
  return {
    after: existing === 'same' && before !== undefined ? before : `${mark}${JSON.stringify(config, null, 2)}\n`.replaceAll('\n', lineEnd),
    existing,
    shown: `${JSON.stringify(wrapper, null, 2)}\n`,
  };
}

/** What `mcp install` would do for one tool. Only reads. */
export interface PlannedEntry {
  tool: AgentTool;
  settings: FoundSettings;
  /** The network with real funds that the settings name, if they name one. */
  realFunds: string | undefined;
  /** The tool's configuration file. */
  file: string;
  command: { command: string; args: string[] };
  change: Change;
}

/** Work out the entry for a tool, and what is in its file now. Throws, with the reason, where it cannot be added. */
export function planEntry(id: string, named: { env?: string; profile?: string }, io: McpIo, how: { file?: string; local?: boolean } = {}): PlannedEntry {
  const tool = AGENT_TOOLS.find((candidate) => candidate.id === id);
  if (!tool) throw new Usage(`unknown tool ${id.slice(0, 30)}`);

  const settings = settingsFile(named, io);
  // What the tool will start the server with is this file. A terminal's environment is not the tool's, so only the file is read here.
  const realFunds = namesRealFunds(settings.file);
  const platform = io.platform ?? process.platform;
  const path = platform === 'win32' ? win32 : posix;
  // On Windows a tool keeps its files under the user profile. HOME there is a shell's own (Git Bash sets one), and can be another folder.
  const home = (platform === 'win32' ? io.env.USERPROFILE || io.env.HOME : io.env.HOME || io.env.USERPROFILE) || homedir();
  const file = how.file ? (isAbsolute(how.file) ? how.file : resolve(io.cwd, how.file)) : tool.file({ home, project: resolve(io.cwd), env: io.env, path, platform });
  const command = serverCommand(settings.path, how.local === true);
  const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined;

  let change: Change;
  try {
    change = changeFor(tool, before, command);
  } catch (error) {
    if (error instanceof Stop) throw new Stop(`${file}: ${error.message}`);
    throw error;
  }
  return { tool, settings, realFunds, file, command, change };
}

async function install(args: string[], io: McpIo): Promise<number> {
  const { positional, values, flags } = options(args, { values: ['--env', '--profile', '--file'], flags: ['--print', '--local'] });
  if (positional.length === 0) throw new Usage('name the agent tool');
  if (positional.length > 1) throw new Usage(`one tool at a time, got ${positional.length}`);
  const { tool, settings, realFunds, file, command, change } = planEntry(positional[0]!, { env: values.get('--env'), profile: values.get('--profile') }, io, { file: values.get('--file'), local: flags.has('--local') });

  if (flags.has('--print')) {
    io.out(`settings: ${settings.path}`);
    io.out(`  used because ${settings.why}`);
    if (realFunds !== undefined) io.out(`  REAL FUNDS: these settings name ${realFunds}. To write this entry, run this at a terminal without --print and type the network's name when asked`);
    io.out(`${tool.title}: ${tool.scope === 'project' ? 'this project\'s' : 'your'} configuration, ${file}`);
    io.out(change.existing === 'none' ? 'would add:' : change.existing === 'same' ? 'already holds, and would leave as it is:' : `would replace the "${SERVER_NAME}" entry there with:`);
    io.out('');
    io.out(change.shown.replace(/\n$/, ''));
    io.out('');
    io.out('Nothing was written.');
    return 0;
  }

  if (change.existing === 'same') {
    io.out(`${file}`);
    io.out(`  already has this "${SERVER_NAME}" entry, left as it is`);
    return 0;
  }
  // Real funds: an agent tool is handed the way to pay them only by a person, who says which network they mean.
  if (realFunds !== undefined) {
    const about = `${settings.path} names ${realFunds}, where funds are real. With this entry, ${tool.title.split(' (')[0]} can pay real funds under the rule those settings name, whenever a signer for that network is running`;
    if (!io.terminal || !io.line) throw new Stop(`${about}. Nothing was written. Run this at a terminal to be asked, or with --print to see the entry and add it by hand`);
    io.out(`${about}.`);
    const typed = await io.line(`Type the network's name, ${realFunds}, to write the entry: `);
    if (typed !== realFunds) {
      io.out('Nothing was written.');
      return 1;
    }
  }
  if (change.existing === 'different') {
    if (!io.terminal || !io.line) {
      throw new Stop(`${file} already has an entry named "${SERVER_NAME}", and it is not this one. It is left as it is. Run this at a terminal to be asked, or with --print to see the entry and add it by hand`);
    }
    io.out(`${file} already has an entry named "${SERVER_NAME}". It would become:`);
    io.out('');
    io.out(change.shown.replace(/\n$/, ''));
    const answer = await io.line('Type "replace" to replace it: ');
    if (answer.trim() !== 'replace') {
      io.out('Left as it is.');
      return 1;
    }
  }

  mkdirSync(dirname(file), { recursive: true });
  // A file that is a link (a dotfiles folder makes them) is written where it points, so the link stays one. A file that was there keeps who may read it.
  const target = existsSync(file) ? realpathSync(file) : file;
  const mode = existsSync(target) ? statSync(target).mode : undefined;
  // Written whole and then moved into place, so that a tool reading it never sees half a file.
  const temporary = `${target}.anchor-${process.pid}.tmp`;
  try {
    writeFileSync(temporary, change.after, mode === undefined ? {} : { mode });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new Stop(`${file} could not be written (${(error as NodeJS.ErrnoException).code ?? 'error'}). It is as it was`);
  }
  io.out(file);
  io.out(`  settings: ${settings.path}`);
  io.out(`  ${change.existing === 'none' ? 'added' : 'replaced'} the "${SERVER_NAME}" entry: ${[command.command, ...command.args].join(' ')}`);
  io.out(`  Restart ${tool.title.split(' (')[0]} and check that it lists the tools quote, pay and read. docs/agents/${tool.id}.md says how.`);
  return 0;
}

/** What `mcp --help` prints (cli.ts). */
export { USAGE as MCP_USAGE };
