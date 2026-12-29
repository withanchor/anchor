/**
 * `withanchor init`: what a person needs before their first test-network payment.
 *
 *   a test wallet   made here and sealed under a passphrase, in the signer's
 *                   keystore. It exists in no other form.
 *   a rule key      the key that signs spending rules, sealed under a
 *                   passphrase of its own. Its public half is sealed into
 *                   the keystore: the signer obeys rules signed by it.
 *   settings        an env file for the payment server, for Base Sepolia.
 *                   It holds paths and no key.
 *   ignore lines    in `.gitignore`, for every file above and for the
 *                   ledger, so that none of them is committed.
 *
 * The wallet and the rule key are the signer's, and go where the signer
 * keeps its files: outside the project, unless `--dir` says otherwise.
 *
 * The settings go in a profile in the person's own state folder
 * (settings.ts): `payments/test/settings.env`, or the profile named with
 * `--profile`. The rule, its public key and the ledger are named beside
 * them, by whole paths, so every command and every agent tool finds them
 * from any folder. Nothing is written in the folder the command is run in,
 * except the ignore lines when that folder is a git project.
 *
 * With `--env <file>` the settings go in that file in the project, and the
 * rule and the ledger in the project beside it, exactly as before there
 * were profiles; the ignore lines are written there whether or not it is a
 * git project.
 *
 * Nothing that is already there is replaced. A keystore that exists is left
 * as it is, an env file that exists is left as it is, and `.gitignore` only
 * ever gains lines. A second run therefore changes nothing.
 *
 * Making the wallet takes a person: its passphrase is typed at a terminal,
 * and comes from nowhere else. The command prints the wallet's address and
 * where to get test funds, and never a key or a passphrase.
 *
 * The wallet is for a test network. This command cannot make one for real
 * funds, and the settings it writes name Base Sepolia.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DEFAULT_SIGNER_PORT, JOURNAL_FILE, KEYSTORE_FILE, readSealed, RULE_KEY_FILE, runSigner, SealError, SIGNER_HOST, stateDir } from '@withanchor/signer';
import type { PolicyIo } from './policy.ts';
import { DEFAULT_PROFILE, PROFILE_SETTINGS, profileDir, profileProblem } from './settings.ts';

export interface InitIo extends PolicyIo {
  /** The project folder: where the settings and the ignore lines go. */
  cwd: string;
}

/** The test network the settings are written for. Never one with real funds. */
export const INIT_NETWORK = 'base-sepolia';
/** Where test USDC for that network is handed out. It needs no ETH: the seller's facilitator pays the gas. */
export const FAUCET_URL = 'https://faucet.circle.com';
/** The ledger the settings name, in the project folder. */
export const INIT_LEDGER = 'anchor.ledger.jsonl';

/**
 * The lines `.gitignore` must hold. Between them they match every file this
 * command makes and every file the payment server and the signer make later:
 * the settings, the ledger, the signed rule and the paid responses under
 * `.anchor/`, and the signer's three files if someone keeps them in the
 * project with `--dir`.
 */
export const IGNORE_LINES = [
  '.env',
  '.env.*',
  '!.env.example',
  '*.ledger.jsonl',
  '*.ledger.jsonl.torn',
  '*.ledger.jsonl.lock*',
  '*.ledger.jsonl.pair*',
  '.anchor/',
  '*.keystore.json',
  '*.sealed.json',
  'signatures.journal.jsonl',
  'signatures.journal.jsonl.torn',
] as const;

const IGNORE_HEADER = '# Anchor: settings, ledgers, signed rules, paid responses and sealed keys stay out of the repository.';

const USAGE = `usage:
  init [--dir <signer folder>] [--profile <name> | --env <file>]

Makes a test wallet and a rule key, each sealed under a passphrase you type,
and settings for the payment server on Base Sepolia. Nothing that is already
there is replaced.

The settings go in your own state folder, as the profile "test", where every
command finds them from any folder. In a git project the ignore lines for
Anchor's files are added to .gitignore; nothing else is written there.

--dir       where the signer keeps the wallet and the rule key. Default: your
            own state folder, outside the project.
--profile   make a profile of another name. It is used only when a command
            names it with --profile.
--env       write the settings to this file in the project instead, with the
            rule and the ledger in the project beside it.`;

/** Bad input from whoever ran the command. Exit code 2. */
class Usage extends Error {}
/** The command cannot go on. Exit code 1. */
class Stop extends Error {}

interface Options {
  dir: string;
  /** The project file to write the settings to. Without it they go in a profile. */
  env?: string;
  /** The profile to make, when no file is named. */
  profile?: string;
}

function parse(args: string[], io: InitIo): Options {
  const options: Options = { dir: stateDir(io.env) };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg !== '--dir' && arg !== '--env' && arg !== '--profile') throw new Usage(arg.startsWith('--') ? `unknown option ${arg.split('=')[0]!.slice(0, 30)}` : 'unexpected argument');
    const value = args[++i];
    if (value === undefined || value === '') throw new Usage(`${arg} needs a value`);
    if (arg === '--dir') options.dir = value;
    else if (arg === '--env') options.env = value;
    else options.profile = value;
  }
  if (options.env !== undefined && options.profile !== undefined) throw new Usage('--env writes the settings to a file in the project and --profile to a profile: give one of them, not both');
  if (options.profile !== undefined) {
    const problem = profileProblem(options.profile);
    if (problem !== undefined) throw new Usage(`--profile: ${problem}`);
  }
  return options;
}

/** A path as an env file can hold it and as every system reads it. */
function settingPath(path: string, inProject: boolean): string {
  const plain = path.replaceAll('\\', '/');
  // An env file has no way to write these inside a value that every reader agrees on.
  if (/[#'"`\r\n]/.test(plain) || plain !== plain.trim()) {
    throw new Stop(
      `the folder ${path} has a character in its name that an env file cannot hold (a quote, a # or a line break). ` +
        (inProject ? 'Run this in a folder without one' : 'Keep the settings in a folder without one: run this in that folder with --env .env'),
    );
  }
  return plain;
}

/**
 * The settings, for the files named. In a project the rule and its key are
 * under `.anchor/` and the ledger beside the settings; in a profile all
 * three are in the profile's folder. The project's text is what it always
 * was, to the byte.
 */
function settingsText(folder: string, profile?: string, network: string = INIT_NETWORK, port: number = DEFAULT_SIGNER_PORT, real?: { signerDir: string }): string {
  const inProject = profile === undefined;
  const at = (...parts: string[]) => settingPath(join(folder, ...parts), inProject);
  const rule = inProject ? ['.anchor', 'policy.json'] : ['policy.json'];
  const key = inProject ? ['.anchor', 'public-key.pem'] : ['public-key.pem'];
  return [
    `# Settings for the Anchor payment server${inProject ? '' : `, profile "${profile}"`}. Made by \`withanchor ${real === undefined ? 'init' : 'setup --real-funds'}\`.`,
    '#',
    '# NO KEY BELONGS IN THIS FILE. The wallet key is sealed in the signer\'s keystore, and the',
    '# payment server does not start if it finds one here (EVM_PRIVATE_KEY, EVM_PRIVATE_KEY_MAINNET).',
    '',
    real === undefined ? '# A test network. Its funds are not real.' : '# REAL FUNDS. What is paid with these settings is real money.',
    `ANCHOR_NETWORK=${network}`,
    '',
    '# The signed spending rule and the public key it is checked with. Both are made by',
    '# `withanchor policy create`, at a terminal. The paths are whole, so that the server finds',
    '# them whatever folder an MCP client starts it in.',
    `POLICY_FILE=${at(...rule)}`,
    `POLICY_PUBLIC_KEY_FILE=${at(...key)}`,
    '',
    ...(real === undefined
      ? ['# Every payment is written here before it is sent.', `LEDGER_PATH=${at(INIT_LEDGER)}`]
      : [
          '# The ledger is not a setting where funds are real, and a LEDGER_PATH here is refused. It is',
          `# always ${network}.ledger.jsonl, in the folder that Anchor keeps for the ledgers of real funds.`,
        ]),
    '',
    '# Where the signer listens once you start it with `withanchor signer`. Only this machine is accepted.',
    ...(real === undefined ? [] : [`# This one is started with: npx @withanchor/cli signer --dir "${real.signerDir.replace(/[\r\n]/g, '?')}" --port ${port}`]),
    `ANCHOR_SIGNER_URL=http://${SIGNER_HOST}:${port}`,
    '',
  ].join('\n');
}

/** The settings of a profile for real funds, for `setup --real-funds`. They name no ledger. Throws as `profileSettings` does. */
export const realFundsSettings = (folder: string, profile: string, network: string, port: number, signerDir: string): string => settingsText(folder, profile, network, port, { signerDir });

/** The settings of a profile, as `init` writes them. For `setup`, which names the test network and the port. Throws where the folder's name cannot stand in an env file. */
export const profileSettings = (folder: string, profile: string, network: string, port: number): string => settingsText(folder, profile, network, port);

/**
 * The lines for a second test network, below settings that name a first one.
 * For `setup`, which adds them to its own settings or to those it wrote
 * earlier. The two files are named by whole paths. Throws where a path cannot
 * stand in an env file.
 */
export const secondSettings = (network: string, rulePath: string, ledgerPath: string): string =>
  [
    '',
    '# A second test network. Its rule and its ledger are its own; the signer, the public key and all',
    '# else above are for both. The payment server pays on whichever of the two a seller takes. It holds',
    '# both ledgers, and neither is to be used without the other from then on.',
    `ANCHOR_SECOND_NETWORK=${network}`,
    `ANCHOR_SECOND_POLICY_FILE=${settingPath(rulePath, false)}`,
    `ANCHOR_SECOND_LEDGER_PATH=${settingPath(ledgerPath, false)}`,
    '',
  ].join('\n');

/** What an env file that is already there is, as far as its variable names say. Never a value. */
function describeEnv(path: string): 'settings' | 'holds a wallet key' | 'something else' {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return 'something else';
  }
  const names = new Set([...text.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*\S/gm)].map((match) => match[1]!));
  if (names.has('EVM_PRIVATE_KEY') || names.has('EVM_PRIVATE_KEY_MAINNET')) return 'holds a wallet key';
  return names.has('POLICY_FILE') && names.has('POLICY_PUBLIC_KEY_FILE') ? 'settings' : 'something else';
}

/** Add the ignore lines that are missing. Returns how many were added, and whether the file was made. */
export function ignore(path: string): { added: number; made: boolean } {
  const made = !existsSync(path);
  const before = made ? '' : readFileSync(path, 'utf8');
  const have = new Set(before.split(/\r?\n/).map((line) => line.trim()));
  const missing = IGNORE_LINES.filter((line) => !have.has(line));
  if (missing.length === 0) return { added: 0, made: false };
  const gap = before === '' || before.endsWith('\n') ? '' : '\n';
  const lead = before === '' ? '' : '\n';
  writeFileSync(path, `${before}${gap}${lead}${IGNORE_HEADER}\n${missing.join('\n')}\n`);
  return { added: missing.length, made };
}

/**
 * Run `init ...`. Returns the exit code: 0 done, 1 could not go on, 2 bad
 * input or nobody at a terminal to make the wallet with.
 */
export async function runInit(args: string[], io: InitIo): Promise<number> {
  try {
    const options = parse(args, io);
    const project = resolve(io.cwd);
    const dir = isAbsolute(options.dir) ? options.dir : resolve(project, options.dir);
    // Where the settings go: the file named, in the project, or a profile in the person's own state folder.
    const profile = options.env === undefined ? (options.profile ?? DEFAULT_PROFILE) : undefined;
    const profileFolder = profile === undefined ? undefined : profileDir(profile, io.env);
    const envPath = profileFolder !== undefined ? join(profileFolder, PROFILE_SETTINGS) : isAbsolute(options.env!) ? options.env! : resolve(project, options.env!);
    const keystorePath = join(dir, KEYSTORE_FILE);
    const ignorePath = join(project, '.gitignore');
    // A profile's files are outside every project. Only a git project has anything to be kept out of.
    const ignoring = profile === undefined || existsSync(join(project, '.git'));

    // ---- Everything is checked before anything is written.
    const settings = profileFolder !== undefined ? settingsText(profileFolder, profile) : settingsText(project);
    const haveKeystore = existsSync(keystorePath);
    if (!haveKeystore && !io.terminal) {
      io.err('init: this needs a person at a terminal. The wallet is sealed under a passphrase that is typed there, and is taken from nowhere else');
      return 2;
    }

    // ---- The wallet and the rule key: the signer's own command makes them, or they are there already.
    if (haveKeystore) {
      io.out(`keystore   ${keystorePath}`);
      io.out('           already there, left as it is');
    } else {
      const code = await runSigner(['init', '--dir', dir], {
        // The person ran init: the signer's refusals are said in init's name, on standard error like init's own.
        out: (line) => (line.startsWith('signer: ') ? io.err(`init: ${line.slice('signer: '.length)}`) : io.out(line)),
        secret: io.secret,
        line: async () => '',
        terminal: true,
        execArgv: [],
        env: io.env,
        serving: async () => {},
      });
      // The signer has said why, and has made nothing.
      if (code !== 0) return code;
    }
    // What the keystore says of itself in the clear. It is sealed with the rest, so it is what was put there.
    const address = String(readSealed(keystorePath).about.address ?? '');

    // ---- The settings. Never over a file that is there.
    io.out('');
    if (existsSync(envPath)) {
      const found = describeEnv(envPath);
      io.out(`settings   ${envPath}`);
      if (found === 'settings') io.out('           already there, left as it is');
      else if (found === 'holds a wallet key') {
        io.out('           already there, left as it is. IT HOLDS A WALLET KEY, and the payment server does not start beside one.');
        io.out('           Give the server a file of its own: run this again with --env .env.server');
      } else {
        io.out('           already there, left as it is. It does not look like the payment server\'s settings (no POLICY_FILE).');
        io.out('           For a file of the server\'s own, run this again with --env .env.server');
      }
    } else {
      // A profile's folder is the person's own: on systems that have the notion, nobody else reads it.
      mkdirSync(dirname(envPath), { recursive: true, ...(profile === undefined ? {} : { mode: 0o700 }) });
      writeFileSync(envPath, settings, { flag: 'wx' });
      io.out(`settings   ${envPath}`);
      io.out(`           made now, for ${INIT_NETWORK}. It holds paths and no key`);
    }
    if (profile !== undefined) {
      io.out(
        profile === DEFAULT_PROFILE
          ? `           This is the profile "${profile}", in your own state folder: every command finds it from any folder`
          : `           This is the profile "${profile}", in your own state folder: a command uses it from any folder when it is given --profile ${profile}`,
      );
      io.out('           The rule and the ledger are kept beside it. A .env with POLICY_FILE in a project folder comes before a profile there');
    }

    // ---- The ignore lines.
    if (ignoring) {
      const ignored = ignore(ignorePath);
      io.out(`ignored    ${ignorePath}`);
      io.out(`           ${ignored.made ? 'made now' : ignored.added > 0 ? `${ignored.added} line${ignored.added === 1 ? '' : 's'} added` : 'nothing to add'}`);
    }
    // Said to the commands that follow, when the settings are not where they look by themselves.
    const naming = profile !== undefined && profile !== DEFAULT_PROFILE ? ` --profile ${profile}` : '';

    io.out('');
    io.out('Next:');
    io.out(`  1. Put test USDC on Base Sepolia in the wallet${address ? ` ${address}` : ''}`);
    io.out(`       ${FAUCET_URL}   (choose Base Sepolia. No ETH is needed)`);
    io.out('  2. Sign a rule: what may be paid, to whom, and until when');
    io.out(`       npx @withanchor/cli policy create${naming} --asset USDC --max-per-payment 10000 --max-total 50000 --destination <address> --expires-in 1d`);
    io.out('  3. Start the signer. It goes on when its terminal is closed');
    io.out('       npx @withanchor/cli signer');
    io.out('  4. Pay for a URL');
    io.out(`       npx @withanchor/cli fetch${naming} <url> --max 0.01`);
    return 0;
  } catch (error) {
    if (error instanceof Usage) {
      io.err(`init: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof Stop || error instanceof SealError) {
      io.err(`init: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** What `init --help` prints (cli.ts). */
export { USAGE as INIT_USAGE };
