/**
 * Where a command finds the payment server's settings.
 *
 * Every command that reads them looks in the same places, in this order,
 * and uses the first that is there:
 *
 *   1. `--env <file>`        the file named.
 *   2. `--profile <name>`    `payments/<name>/settings.env` in the person's
 *                            own state folder. Not together with `--env`.
 *   3. `./.env`              if it is the payment server's settings: it has
 *                            `POLICY_FILE`. A project's own file comes
 *                            before the person's.
 *   4. the default profile   `payments/test/settings.env`.
 *
 * A `./.env` that is not the server's settings is passed over, so a
 * project's own `.env` does not stop the search. A `./.env` that holds a
 * wallet key stops it: the payment server does not start beside one, and no
 * command quietly uses other settings in a folder that has one.
 *
 * A profile is a folder under `payments/` with settings, a rule and a ledger
 * of its own. `test` is the default, and is only ever a test network: its
 * settings are refused if they name a network with real funds. No other
 * profile is used unless it is named on the command line. Nothing else
 * chooses one: no default, no variable in the environment.
 *
 * Nothing here writes, and nothing here reads a value it does not need: the
 * file is parsed for its names and paths, and no key is among them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, posix, resolve, win32 } from 'node:path';
import { parseEnv } from 'node:util';
import { stateDir } from '@withanchor/signer';
import { MPP_NETWORKS, type MppNetwork } from '@withanchor/mpp';
import { networkNamed, type X402Network } from '@withanchor/x402';

/** The profile used when none is named. Only ever a test network. */
export const DEFAULT_PROFILE = 'test';
/** A profile's settings file, in its folder. */
export const PROFILE_SETTINGS = 'settings.env';
/** The folder of profiles, in the person's own state folder beside `signer` and `funds`. */
export const PAYMENTS_FOLDER = 'payments';
/** The folder of the signer for real funds, beside the test wallet's `signer`. `setup --real-funds` makes it. */
export const REAL_SIGNER_FOLDER = 'signer-real-funds';
/** The network the payment server pays on when its settings name none. */
export const NETWORK_WHEN_UNNAMED = 'base-sepolia';

/** Variables that hold a wallet key. A settings file with one is never used. */
const WALLET_KEY_NAMES = ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET'] as const;
/** The settings that are paths. In a profile, one that is not whole is read from the profile's folder. */
const PATH_SETTINGS = ['POLICY_FILE', 'POLICY_PUBLIC_KEY_FILE', 'LEDGER_PATH', 'ANCHOR_SECOND_POLICY_FILE', 'ANCHOR_SECOND_LEDGER_PATH'] as const;

/** No settings are where the command looked. The message says where that was. */
export class SettingsNotFound extends Error {}
/** Settings are there and are not used: a wallet key beside them, a test profile that names real funds, options that contradict. */
export class SettingsRefused extends Error {
  /** True when it is the `.env` of the folder the command was run in that was refused, for the wallet key it holds. */
  readonly walletKeyInProject: boolean;
  constructor(message: string, walletKeyInProject = false) {
    super(message);
    this.walletKeyInProject = walletKeyInProject;
  }
}

export interface SettingsIo {
  /** The folder the command was run in. */
  cwd: string;
  /** Read for where the person's own state folder is, and laid over the file's values. */
  env: Record<string, string | undefined>;
  /** The operating system the paths are for. Default: this one. */
  platform?: string;
}

export interface FoundSettings {
  /** The settings file, as a whole path. */
  path: string;
  /** The folder it is in. The payment server works there. */
  folder: string;
  /** Which of the four places it was found in. */
  by: 'env' | 'profile' | 'project' | 'default';
  /** The profile, when it is one. */
  profile?: string;
  /** Why this file and not another, in a sentence. */
  why: string;
  /** What the file holds. */
  file: Record<string, string>;
  /** The file with the environment laid over it, as `node --env-file` gives them: the environment wins. */
  settings: Record<string, string | undefined>;
}

/** Why a profile name cannot be used, or undefined. Letters, digits and hyphens, so that it is a folder name everywhere and nothing else. */
export function profileProblem(name: string): string | undefined {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/.test(name)) return 'a profile name is 1 to 40 letters, digits and hyphens, and does not start or end with a hyphen';
  return undefined;
}

/** The folder of profiles: `payments`, beside the signer's folder in the person's own state folder. */
export function paymentsDir(env: Record<string, string | undefined>, platform: string = process.platform, home: string = homedir()): string {
  const path = platform === 'win32' ? win32 : posix;
  return path.join(path.dirname(stateDir(env, platform, home)), PAYMENTS_FOLDER);
}

/** A profile's folder. The name is checked by the caller. */
export function profileDir(name: string, env: Record<string, string | undefined>, platform: string = process.platform, home: string = homedir()): string {
  const path = platform === 'win32' ? win32 : posix;
  return path.join(paymentsDir(env, platform, home), name);
}

/**
 * The network the payment server pays on with these settings: the one they
 * name, or the test network when they name none. Undefined for a name that
 * is not on the list: the command that loads the settings says so.
 */
export function networkOf(settings: Record<string, string | undefined>): X402Network | MppNetwork | undefined {
  const named = settings.ANCHOR_NETWORK || NETWORK_WHEN_UNNAMED;
  // One of the two fixed lists: a Tempo network, where sellers are paid over MPP, or a network paid on over x402.
  if (Object.hasOwn(MPP_NETWORKS, named)) return MPP_NETWORKS[named];
  try {
    return networkNamed(named);
  } catch {
    return undefined;
  }
}

/** Whether these settings name a network with real funds. A name that is no network is not one: the command that loads the settings says so. */
export function namesRealFunds(settings: Record<string, string | undefined>): string | undefined {
  const network = networkOf(settings);
  return network?.realFunds ? network.name : undefined;
}

const walletKeyIn = (values: Record<string, string>) => WALLET_KEY_NAMES.find((name) => values[name] !== undefined);

function read(path: string): Record<string, string> {
  return parseEnv(readFileSync(path, 'utf8')) as Record<string, string>;
}

function found(path: string, by: FoundSettings['by'], why: string, io: SettingsIo, profile?: string): FoundSettings {
  const file = read(path);
  const folder = dirname(path);
  if (profile !== undefined) {
    // A profile is found from any folder, so a path in it that is not whole is read from the profile's own folder.
    for (const name of PATH_SETTINGS) {
      const value = file[name];
      if (value !== undefined && value !== '' && !isAbsolute(value)) file[name] = resolve(folder, value);
    }
  }
  const settings: Record<string, string | undefined> = { ...file };
  for (const [name, value] of Object.entries(io.env)) if (value !== undefined) settings[name] = value;
  if (profile === DEFAULT_PROFILE) {
    const real = namesRealFunds(settings);
    if (real !== undefined) {
      throw new SettingsRefused(
        `the profile "${DEFAULT_PROFILE}" is for test networks only, and its settings (${path}${file.ANCHOR_NETWORK === real ? '' : ', with ANCHOR_NETWORK from the environment'}) name ${real}, where funds are real. ` +
          `Real funds take a profile of their own, named each time: copy the settings to a folder beside this one and use --profile <its name>, or name a file with --env. docs/mainnet.md says what such a file holds`,
      );
    }
  }
  return { path, folder, by, why, file, settings, ...(profile === undefined ? {} : { profile }) };
}

/**
 * Find the settings, in the order at the top of this file. Throws
 * `SettingsNotFound` when there are none where it looked, and
 * `SettingsRefused` when what it found must not be used.
 *
 * `lenient` is for a command that only needs to know where the signer
 * listens (`pause`, `resume`): it takes a `./.env` that names the signer
 * even if it is not the server's settings, never refuses one for a wallet
 * key it does not load, and returns undefined when there are no settings.
 */
export function findSettings(named: { env?: string; profile?: string }, io: SettingsIo): FoundSettings;
export function findSettings(named: { env?: string; profile?: string }, io: SettingsIo, how: { lenient: true }): FoundSettings | undefined;
export function findSettings(named: { env?: string; profile?: string }, io: SettingsIo, how: { lenient?: boolean } = {}): FoundSettings | undefined {
  if (named.env !== undefined && named.profile !== undefined) throw new SettingsRefused('--env names a settings file and --profile names a profile: give one of them, not both');

  if (named.env !== undefined) {
    const path = resolve(io.cwd, named.env);
    if (!existsSync(path)) throw new SettingsNotFound(`${path} is not there. "npx @withanchor/cli init --env ${named.env}" writes settings there, or name another settings file with --env`);
    return found(path, 'env', 'it was named with --env', io);
  }

  const platform = io.platform ?? process.platform;
  if (named.profile !== undefined) {
    const problem = profileProblem(named.profile);
    if (problem !== undefined) throw new SettingsRefused(`--profile: ${problem}`);
    const path = resolve(profileDir(named.profile, io.env, platform), PROFILE_SETTINGS);
    if (!existsSync(path)) {
      throw new SettingsNotFound(`there is no profile "${named.profile}": ${path} is not there. "npx @withanchor/cli init --profile ${named.profile}" makes one for a test network`);
    }
    return found(path, 'profile', `the profile "${named.profile}" was named with --profile`, io, named.profile);
  }

  const project = resolve(io.cwd, '.env');
  let passedOver = `${project} is not there`;
  if (existsSync(project)) {
    const values = read(project);
    const key = walletKeyIn(values);
    if (how.lenient) {
      if (values.POLICY_FILE !== undefined || values.ANCHOR_SIGNER_URL !== undefined) return found(project, 'project', 'it is the .env of the folder the command was run in', io);
    } else {
      // The server would refuse to start beside one anyway, and an agent tool's configuration must never point at one.
      if (key !== undefined) {
        throw new SettingsRefused(
          `${project} holds a wallet key (${key}). The payment server does not start beside one, and no other settings are looked for in a folder that has one. ` +
            `Name the settings to use: --profile ${DEFAULT_PROFILE} for your own, or --env <file> for a file of the server's own, as "withanchor init --env .env.server" makes`,
          true,
        );
      }
      if (values.POLICY_FILE !== undefined) return found(project, 'project', 'it is the .env of the folder the command was run in, and it is the payment server\'s settings (it has POLICY_FILE)', io);
    }
    passedOver = `${project} is not the payment server's settings (it has no POLICY_FILE), so it was passed over`;
  }

  const standard = resolve(profileDir(DEFAULT_PROFILE, io.env, platform), PROFILE_SETTINGS);
  if (existsSync(standard)) return found(standard, 'default', `${passedOver}, and this is the default profile, "${DEFAULT_PROFILE}"`, io, DEFAULT_PROFILE);
  if (how.lenient) return undefined;
  throw new SettingsNotFound(
    `no settings were found: ${passedOver}, and ${standard} is not there either. Run "npx @withanchor/cli setup" first: it makes a test wallet, a rule and these settings. Or name a settings file with --env or a profile with --profile`,
  );
}
