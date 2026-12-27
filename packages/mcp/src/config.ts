/**
 * What the payment server is configured with, read from the environment.
 *
 *   ANCHOR_NETWORK          the network to pay on, by name: `base-sepolia` (the
 *                           default), or one with real funds: `base-mainnet`,
 *                           `arbitrum-one`, `optimism`, `avalanche`, `polygon`,
 *                           `ethereum`. Or `tempo-moderato`, Tempo's test network,
 *                           where sellers are paid over MPP in place of x402.
 *                           Anything else is refused.
 *   ANCHOR_SIGNER_URL       where the separate signer listens (default
 *                           http://127.0.0.1:4025). It is on this machine, at
 *                           that address; anything else is refused.
 *   POLICY_FILE             the signed spending rule
 *   POLICY_PUBLIC_KEY_FILE  the developer's public key, to check the rule with
 *   LEDGER_PATH             the ledger file on a test network (default mcp.ledger.jsonl).
 *                           Not a setting where funds are real: see below.
 *   RPC_URL                 chain RPC (default: the network's public endpoint). It must
 *                           be an endpoint of that network: the chain ID is checked.
 *   RECOVER_EVERY_SECONDS   how often to ask the chain about open payments (default 15)
 *   MAX_CONTENT_BYTES       the largest paid response handed back inline (default 16384).
 *                           A larger one is handed back as a file, with a preview.
 *   MAX_RESPONSE_BYTES      the most of a paid response read and kept at all
 *                           (default 10485760). Reading stops there.
 *   ANCHOR_ALERT_WEBHOOK    optional. A webhook that is sent a message when a
 *                           payment is refused, needs a person, fails or is left
 *                           unknown, and when spending under the rule passes
 *                           50%, 80% and 100% of its total. An https URL. See
 *                           alerts.ts. Its value is never logged: with most
 *                           services the URL is the secret.
 *   ANCHOR_REFILL_BELOW     optional. The amount, in whole tokens (`0.05`), below
 *                           which the wallet needs a refill: `withanchor wallet`
 *                           says so, and one alert is sent when the wallet falls
 *                           below it. Left out, five payments at the most the
 *                           rule allows for one. See low-balance.ts.
 *
 * A second network, for one server that pays on two. Three lines, and two
 * that may be left out. Every line above goes on meaning the first network,
 * and those that name none are for both: the signer, the public key, the
 * webhook, the limits and the times.
 *
 *   ANCHOR_SECOND_NETWORK       its name. One of the two is paid over x402 and
 *                               the other over MPP, in either order, and both
 *                               are test networks: with real funds, one network.
 *   ANCHOR_SECOND_POLICY_FILE   the signed rule for it
 *   ANCHOR_SECOND_LEDGER_PATH   its ledger. The two ledgers belong together from
 *                               then on: see pair.ts
 *   ANCHOR_SECOND_RPC_URL       optional, as RPC_URL
 *   ANCHOR_SECOND_REFILL_BELOW  optional, as ANCHOR_REFILL_BELOW
 *
 * No key is among these, on purpose.
 *
 *   - The WALLET key is held by a separate signer, started by a person in a
 *     terminal of their own (`npm run signer`). The server asks it for each
 *     signature and is given a signature or a refusal, never the key. A
 *     server that finds EVM_PRIVATE_KEY or EVM_PRIVATE_KEY_MAINNET in its
 *     environment does not start, on any network: a key it can read is a key
 *     the agent beside it can read, and no rule binds that key. So the
 *     server is started from an env file of its own, with no key in it, and
 *     not from the one the test scripts use.
 *   - The key that SIGNS rules is sealed, and opened by `policy create` with
 *     a passphrase. The server needs the public key and the signed rule, and
 *     refuses to start if it is told where the signing key is.
 *
 * A network with real funds has files of its own, so that the test
 * network's cannot start it:
 *
 *   - Its ledger is always `<network name>.ledger.jsonl` at the root of this
 *     repository, one file for each such network. LEDGER_PATH is refused
 *     there. The hard caps count those files, and a setting that could name
 *     a new one would start the total again from zero. See ledgers.ts.
 *
 * Every paid response is written, whole, to `.anchor/responses/`: under the
 * folder the server was started in on a test network, and beside the ledgers
 * where funds are real. That folder is not a setting.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MPP_NETWORKS, type MppNetwork } from '@withanchor/mpp';
import { networkNamed, NETWORKS, UnknownNetwork, UntestedNetwork, usableNetwork, type X402Network } from '@withanchor/x402';
import { DEFAULT_SIGNER_URL, signerOrigin } from '@withanchor/signer/client';
import { unitsFromDecimal } from '@withanchor/core';
import { alertWebhookProblem } from './alerts.ts';
import { REFILL_SETTING, SECOND_REFILL_SETTING } from './low-balance.ts';
import { ledgerNameFor, OLD_MAINNET_LEDGER, realFundsLedgers } from './ledgers.ts';
import { sameFile } from './pair.ts';
import { DEFAULT_CEILING_BYTES, DEFAULT_INLINE_BYTES } from './responses.ts';

/** The network paid on when none is named. Never one with real funds: those have to be asked for. */
export const DEFAULT_NETWORK = 'base-sepolia';

/**
 * Where the ledgers of the networks with real funds are kept, for the code
 * in `moduleDir`. Run from a checkout of this repository (the folder three
 * up holds `packages/mcp/src/config.ts`), the root of the repository, where
 * those ledgers have always been. Installed from npm, the per-user state
 * folder the signer uses too: `%LOCALAPPDATA%\Anchor\funds` on Windows,
 * `$XDG_STATE_HOME/anchor/funds` (default `~/.local/state/anchor/funds`)
 * elsewhere. Never inside `node_modules`, which an install replaces.
 * Neither is a setting of this server.
 */
export function fundsHomeFor(moduleDir: string, env: Readonly<Record<string, string | undefined>> = process.env, platform: string = process.platform, home: string = homedir()): string {
  const root = resolve(moduleDir, '..', '..', '..');
  if (existsSync(join(root, 'packages', 'mcp', 'src', 'config.ts'))) return root;
  if (platform === 'win32') return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Anchor', 'funds');
  return posix.join(env.XDG_STATE_HOME || posix.join(home, '.local', 'state'), 'anchor', 'funds');
}

/** Where the ledgers of the networks with real funds are kept by this copy of the server. See `fundsHomeFor`. */
export const HOME = fundsHomeFor(fileURLToPath(new URL('.', import.meta.url)));

/** Where paid responses are kept, relative to the folder that holds the ledger. */
export const RESPONSES_FOLDER = join('.anchor', 'responses');

/** The variables a wallet key is kept in, for the test scripts and for the wallet script. Neither is a setting of this server. */
const WALLET_VARIABLES = ['EVM_PRIVATE_KEY', 'EVM_PRIVATE_KEY_MAINNET'];

/** A network this server can pay on: one of the x402 list, or one of the MPP list. Two fixed lists, and no name is on both. */
export type ServerNetwork = X402Network | MppNetwork;

/** How sellers are paid on a network. */
export type Protocol = 'x402' | 'mpp';

/**
 * How sellers are paid on a network: over MPP on one of the MPP list, over
 * x402 on any other. It is not a setting: the list a network is on decides,
 * and the network must be the listed object itself, not a copy of one.
 */
export function protocolOf(network: ServerNetwork): Protocol {
  return Object.values(MPP_NETWORKS).some((listed) => listed === network) ? 'mpp' : 'x402';
}

export interface ServerConfig {
  /** The network's setting, from one of the two fixed lists. It carries the chain ID and the token. `protocolOf` says how sellers are paid on it. */
  network: ServerNetwork;
  policyFile: string;
  publicKeyFile: string;
  ledgerPath: string;
  /** Where the separate signer is asked: `http://127.0.0.1:<port>`. */
  signerUrl: string;
  rpcUrl: string;
  recoverEveryMs: number;
  /** The largest paid response handed back inline. */
  maxContentBytes: number;
  /** The most of a paid response read and kept. */
  maxResponseBytes: number;
  /** Where paid responses are written. */
  responsesDir: string;
  /** Where alerts are sent, when the developer named a webhook. Never logged or shown whole. */
  alertWebhook?: string;
  /** The level below which the wallet needs a refill, when one was set, in the token's smallest units. Left out, the rule gives it: see `refillLevel`. */
  refillBelow?: string;
  /** What is the second network's own, when the settings name one. Everything else above is for both. */
  second?: SecondNetwork;
}

/** The second network of a server that pays on two. Never one with real funds, and never beside one. */
export interface SecondNetwork {
  network: ServerNetwork;
  policyFile: string;
  ledgerPath: string;
  rpcUrl: string;
  refillBelow?: string;
}

/** The settings of a second network, in the order they are written in. */
export const SECOND_SETTINGS = ['ANCHOR_SECOND_NETWORK', 'ANCHOR_SECOND_POLICY_FILE', 'ANCHOR_SECOND_LEDGER_PATH', 'ANCHOR_SECOND_RPC_URL', SECOND_REFILL_SETTING] as const;

/** The server was configured wrongly. The message is safe to print: it never quotes a value that could be a key. */
export class ConfigError extends Error {}

/**
 * A Tempo network, if this server pays on it. The guards of a network with
 * real funds (the ledger registry, the one total under its lock, the
 * endpoint check at a finalised block) are written for the x402 list. Until
 * they cover the MPP list too, a Tempo network is paid on only where
 * nothing is real, whatever that list comes to hold. Throws `ConfigError`
 * for any other.
 */
export function servedOverMpp(network: MppNetwork): MppNetwork {
  if (network.realFunds || network.support !== 'test') {
    throw new ConfigError(`${network.name} is a network with real funds, and this server does not pay over MPP where funds are real (ANCHOR_NETWORK)`);
  }
  return network;
}

type Env = Record<string, string | undefined>;

function wholeNumber(env: Env, name: string, fallback: number, min: number, max: number): number {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return Number(value);
}

/**
 * A wallet key is in the environment. This server holds none, and does not
 * start beside one: the value is never read, quoted or checked for shape.
 */
function refuseWalletKey(env: Env): void {
  const held = WALLET_VARIABLES.find((name) => env[name]);
  if (!held) return;
  throw new ConfigError(
    `${held} is set. The payment server holds no wallet key: a separate signer does, and the server asks it for each signature (ANCHOR_SIGNER_URL). ` +
      'A key this process can read is a key no rule binds. Start the server from an env file of its own with no wallet key in it, and start the signer yourself with: npx @withanchor/cli signer',
  );
}

/**
 * `home` is where the ledgers of the networks with real funds are kept. It
 * is an argument, not a setting: the entry point passes the root of the
 * repository, and nothing in the environment reaches it.
 */
export function loadConfig(env: Env, home: string = HOME): ServerConfig {
  // Being handed the signing key is a mistake worth stopping for: a server
  // that holds it can write its own rules.
  const told = Object.keys(env).find((name) => /^((POLICY|ANCHOR|DEVELOPER)_)?SIGNING_KEY(_FILE|_PATH)?$/i.test(name) && env[name]);
  if (told) throw new ConfigError(`${told} is set. The payment server must not be told where the signing key is; it needs POLICY_FILE and POLICY_PUBLIC_KEY_FILE only`);

  // Before anything else: a key here is the mistake to report, whatever else is wrong.
  refuseWalletKey(env);

  const named = env.ANCHOR_NETWORK || DEFAULT_NETWORK;
  let network: ServerNetwork;
  // The network, when its funds are real. Only one of the x402 list can be.
  let withRealFunds: X402Network | undefined;
  const tempo = Object.hasOwn(MPP_NETWORKS, named) ? MPP_NETWORKS[named] : undefined;
  if (tempo) {
    network = servedOverMpp(tempo);
  } else {
    try {
      // A network with real funds is used only once a real payment through the
      // signer is on record for it, or when the person says so.
      const listed = usableNetwork(networkNamed(named), env);
      network = listed;
      if (listed.realFunds) withRealFunds = listed;
    } catch (error) {
      // The list in the message is the x402 one. The Tempo networks are named after it.
      if (error instanceof UnknownNetwork) throw new ConfigError(`${error.message}, ${Object.keys(MPP_NETWORKS).sort().join(', ')} (ANCHOR_NETWORK)`);
      if (error instanceof UntestedNetwork) throw new ConfigError(error.message);
      throw error;
    }
  }


  let signerUrl: string;
  try {
    signerUrl = signerOrigin(env.ANCHOR_SIGNER_URL || DEFAULT_SIGNER_URL);
  } catch (error) {
    // The message is the client's own and quotes nothing it was given.
    throw new ConfigError(`ANCHOR_SIGNER_URL: ${(error as Error).message}`);
  }

  let ledgerPath: string;
  if (withRealFunds) {
    if (env.LEDGER_PATH) {
      throw new ConfigError(
        `LEDGER_PATH is set. On ${network.name} the ledger is not a setting: it is always ${ledgerNameFor(withRealFunds)} in ${home}, ` +
          'so that the total the hard caps count cannot start again in a new file',
      );
    }
    ledgerPath = join(home, ledgerNameFor(withRealFunds));
  } else {
    ledgerPath = env.LEDGER_PATH || 'mcp.ledger.jsonl';
    refuseRealLedger('LEDGER_PATH', ledgerPath, network, home);
  }

  // The value is never quoted: it may hold a token.
  const alertWebhook = env.ANCHOR_ALERT_WEBHOOK || undefined;
  const unusable = alertWebhook === undefined ? undefined : alertWebhookProblem(alertWebhook);
  if (unusable !== undefined) throw new ConfigError(`ANCHOR_ALERT_WEBHOOK cannot be used: ${unusable}`);

  // The level a wallet is refilled at, as a person writes an amount. Kept in the token's smallest units.
  const refillBelow = refillLevelIn(env, REFILL_SETTING, network);

  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`${name} is not set`);
    return value;
  };
  const second = secondNetwork(env, network, ledgerPath, home);
  return {
    network,
    policyFile: required('POLICY_FILE'),
    publicKeyFile: required('POLICY_PUBLIC_KEY_FILE'),
    ledgerPath,
    signerUrl,
    rpcUrl: env.RPC_URL || network.rpcUrl,
    recoverEveryMs: wholeNumber(env, 'RECOVER_EVERY_SECONDS', 15, 1, 3600) * 1000,
    maxContentBytes: wholeNumber(env, 'MAX_CONTENT_BYTES', DEFAULT_INLINE_BYTES, 1, 1024 * 1024),
    maxResponseBytes: wholeNumber(env, 'MAX_RESPONSE_BYTES', DEFAULT_CEILING_BYTES, 1, 1024 * 1024 * 1024),
    responsesDir: withRealFunds ? join(home, RESPONSES_FOLDER) : RESPONSES_FOLDER,
    ...(alertWebhook === undefined ? {} : { alertWebhook }),
    ...(refillBelow === undefined ? {} : { refillBelow }),
    ...(second === undefined ? {} : { second }),
  };
}

/** The ledger of a network with real funds is never named for one that has none. */
function refuseRealLedger(setting: string, ledgerPath: string, network: ServerNetwork, home: string): void {
  const name = basename(ledgerPath).toLowerCase();
  const taken = [OLD_MAINNET_LEDGER, ...realFundsLedgers(home).map((entry) => basename(entry.path))];
  if (taken.includes(name)) {
    throw new ConfigError(`${setting} names ${name}, which is the ledger of a network with real funds. A server on ${network.name} keeps its payments in another file`);
  }
}

function refillLevelIn(env: Env, setting: string, network: ServerNetwork): string | undefined {
  const value = env[setting];
  if (!value) return undefined;
  try {
    return unitsFromDecimal(value, network.token.decimals);
  } catch (error) {
    // The parser's own words, which quote nothing they were given.
    throw new ConfigError(`${setting} must be an amount in whole ${network.token.label}, such as 0.05: ${(error as Error).message}`);
  }
}

/** The second network the settings name, or undefined when no line speaks of one. Whatever cannot be held beside the first is refused, by the line that says it. */
function secondNetwork(env: Env, first: ServerNetwork, firstLedger: string, home: string): SecondNetwork | undefined {
  const named = env.ANCHOR_SECOND_NETWORK;
  if (!named) {
    const stray = Object.keys(env).find((name) => /^ANCHOR_SECOND_/i.test(name) && env[name]);
    if (stray !== undefined) throw new ConfigError(`${stray} is set and ANCHOR_SECOND_NETWORK is not, so nothing says which network it is for. Name the second network, or take the line out`);
    return undefined;
  }
  const tests = [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)].filter((network) => !network.realFunds).map((network) => network.name);
  const network: ServerNetwork | undefined = Object.hasOwn(MPP_NETWORKS, named) ? MPP_NETWORKS[named] : Object.hasOwn(NETWORKS, named) ? NETWORKS[named] : undefined;
  // The value is not quoted, as with any setting that is not one of the names expected.
  if (network === undefined) throw new ConfigError(`ANCHOR_SECOND_NETWORK names no network that this server knows. A second network is one of ${tests.sort().join(', ')}`);
  const real = [first, network].find((one) => one.realFunds);
  if (real !== undefined) {
    throw new ConfigError(`ANCHOR_SECOND_NETWORK is set, and on ${real.name} funds are real. Two networks are held together on test networks only: where funds are real, give each network settings of its own`);
  }
  if (protocolOf(network) === protocolOf(first)) {
    const over = protocolOf(first) === 'mpp' ? 'MPP' : 'x402';
    throw new ConfigError(
      network === first
        ? `ANCHOR_SECOND_NETWORK names ${network.name}, which is the first network (ANCHOR_NETWORK) already`
        : `ANCHOR_SECOND_NETWORK names ${network.name}, which is paid on over ${over}, as ${first.name} is (ANCHOR_NETWORK). One of the two is paid on over x402 and the other over MPP`,
    );
  }
  if (protocolOf(network) === 'mpp') servedOverMpp(network as MppNetwork);

  const needed = (name: string, what: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`${name} is not set. ANCHOR_SECOND_NETWORK names ${network.name}, which needs ${what} of its own`);
    return value;
  };
  const policyFile = needed('ANCHOR_SECOND_POLICY_FILE', 'a signed rule');
  const ledgerPath = needed('ANCHOR_SECOND_LEDGER_PATH', 'a ledger');
  refuseRealLedger('ANCHOR_SECOND_LEDGER_PATH', ledgerPath, network, home);
  if (env.POLICY_FILE && sameFile(env.POLICY_FILE, policyFile)) throw new ConfigError(`ANCHOR_SECOND_POLICY_FILE names the file that POLICY_FILE names. Each network has a rule of its own, for its own token`);
  if (sameFile(firstLedger, ledgerPath)) throw new ConfigError(`ANCHOR_SECOND_LEDGER_PATH names the file that ${env.LEDGER_PATH ? 'LEDGER_PATH names' : 'is the first network\'s ledger when LEDGER_PATH is not set'}. Each network has a ledger of its own`);
  const refillBelow = refillLevelIn(env, SECOND_REFILL_SETTING, network);
  return { network, policyFile, ledgerPath, rpcUrl: env.ANCHOR_SECOND_RPC_URL || network.rpcUrl, ...(refillBelow === undefined ? {} : { refillBelow }) };
}
