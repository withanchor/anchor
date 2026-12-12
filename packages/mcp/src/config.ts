/**
 * What the payment server is configured with, read from the environment.
 *
 *   ANCHOR_NETWORK          the network to pay on, by name: `base-sepolia` (the
 *                           default), or one with real funds: `base-mainnet`,
 *                           `arbitrum-one`, `optimism`, `avalanche`, `polygon`,
 *                           `ethereum`. Anything else is refused.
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
import { networkNamed, UnknownNetwork, UntestedNetwork, usableNetwork, type X402Network } from '@withanchor/x402';
import { DEFAULT_SIGNER_URL, signerOrigin } from '@withanchor/signer/client';
import { alertWebhookProblem } from './alerts.ts';
import { ledgerNameFor, OLD_MAINNET_LEDGER, realFundsLedgers } from './ledgers.ts';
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

export interface ServerConfig {
  /** The network's setting, from the fixed list. It carries the chain ID and the token. */
  network: X402Network;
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
}

/** The server was configured wrongly. The message is safe to print: it never quotes a value that could be a key. */
export class ConfigError extends Error {}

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

  let network: X402Network;
  try {
    // A network with real funds is used only once a real payment through the
    // signer is on record for it, or when the person says so.
    network = usableNetwork(networkNamed(env.ANCHOR_NETWORK || DEFAULT_NETWORK), env);
  } catch (error) {
    if (error instanceof UnknownNetwork) throw new ConfigError(`${error.message} (ANCHOR_NETWORK)`);
    if (error instanceof UntestedNetwork) throw new ConfigError(error.message);
    throw error;
  }


  let signerUrl: string;
  try {
    signerUrl = signerOrigin(env.ANCHOR_SIGNER_URL || DEFAULT_SIGNER_URL);
  } catch (error) {
    // The message is the client's own and quotes nothing it was given.
    throw new ConfigError(`ANCHOR_SIGNER_URL: ${(error as Error).message}`);
  }

  let ledgerPath: string;
  if (network.realFunds) {
    if (env.LEDGER_PATH) {
      throw new ConfigError(
        `LEDGER_PATH is set. On ${network.name} the ledger is not a setting: it is always ${ledgerNameFor(network)} in ${home}, ` +
          'so that the total the hard caps count cannot start again in a new file',
      );
    }
    ledgerPath = join(home, ledgerNameFor(network));
  } else {
    ledgerPath = env.LEDGER_PATH || 'mcp.ledger.jsonl';
    const name = basename(ledgerPath).toLowerCase();
    const taken = [OLD_MAINNET_LEDGER, ...realFundsLedgers(home).map((entry) => basename(entry.path))];
    if (taken.includes(name)) {
      throw new ConfigError(`LEDGER_PATH names ${name}, which is the ledger of a network with real funds. A server on ${network.name} keeps its payments in another file`);
    }
  }

  // The value is never quoted: it may hold a token.
  const alertWebhook = env.ANCHOR_ALERT_WEBHOOK || undefined;
  const unusable = alertWebhook === undefined ? undefined : alertWebhookProblem(alertWebhook);
  if (unusable !== undefined) throw new ConfigError(`ANCHOR_ALERT_WEBHOOK cannot be used: ${unusable}`);

  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`${name} is not set`);
    return value;
  };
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
    responsesDir: network.realFunds ? join(home, RESPONSES_FOLDER) : RESPONSES_FOLDER,
    ...(alertWebhook === undefined ? {} : { alertWebhook }),
  };
}
