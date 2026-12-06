/**
 * What the payment server is configured with, read from the environment.
 *
 *   ANCHOR_NETWORK          the network to pay on, by name: `base-sepolia` (the
 *                           default), or one with real funds: `base-mainnet`,
 *                           `arbitrum-one`, `optimism`, `avalanche`, `polygon`,
 *                           `ethereum`. Anything else is refused.
 *   EVM_PRIVATE_KEY         the paying wallet's key on a test network. A TEST wallet only.
 *   EVM_PRIVATE_KEY_MAINNET the paying wallet's key on a network with real funds, and only there.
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
 *
 * The key that SIGNS rules is not among these, on purpose. The server needs
 * the public key and the signed rule, and refuses to start if it is told
 * where the signing key is.
 *
 * A network with real funds has files of its own, so that the test
 * network's cannot start it:
 *
 *   - Its wallet is read from EVM_PRIVATE_KEY_MAINNET, which belongs in an
 *     env file of its own (`.env.mainnet`). With EVM_PRIVATE_KEY set, which
 *     is what the test env file sets, a server on such a network does not
 *     start. With EVM_PRIVATE_KEY_MAINNET set, a test-network server does
 *     not start. The one variable serves every network with real funds: an
 *     address is the same on all of them.
 *   - Its ledger is always `<network name>.ledger.jsonl` at the root of this
 *     repository, one file for each such network. LEDGER_PATH is refused
 *     there. The hard caps count those files, and a setting that could name
 *     a new one would start the total again from zero. See ledgers.ts.
 *
 * Every paid response is written, whole, to `.anchor/responses/`: under the
 * folder the server was started in on a test network, and beside the ledgers
 * where funds are real. That folder is not a setting.
 */
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { networkNamed, UnknownNetwork, type X402Network } from '@withanchor/x402';
import { ledgerNameFor, OLD_MAINNET_LEDGER, realFundsLedgers } from './ledgers.ts';
import { DEFAULT_CEILING_BYTES, DEFAULT_INLINE_BYTES } from './responses.ts';

/** The network paid on when none is named. Never one with real funds: those have to be asked for. */
export const DEFAULT_NETWORK = 'base-sepolia';

/** Where the ledgers of the networks with real funds are kept: the root of this repository, wherever the server is started from. */
export const HOME = fileURLToPath(new URL('../../../', import.meta.url));

/** Where paid responses are kept, relative to the folder that holds the ledger. */
export const RESPONSES_FOLDER = join('.anchor', 'responses');

const TEST_WALLET = 'EVM_PRIVATE_KEY';
const MAINNET_WALLET = 'EVM_PRIVATE_KEY_MAINNET';

export interface ServerConfig {
  /** The network's setting, from the fixed list. It carries the chain ID and the token. */
  network: X402Network;
  policyFile: string;
  publicKeyFile: string;
  ledgerPath: string;
  rpcUrl: string;
  recoverEveryMs: number;
  /** The largest paid response handed back inline. */
  maxContentBytes: number;
  /** The most of a paid response read and kept. */
  maxResponseBytes: number;
  /** Where paid responses are written. */
  responsesDir: string;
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

/** The wallet variable of the other kind of network is set: this is the wrong env file, or two at once. */
function refuseOtherWallet(env: Env, network: X402Network): void {
  if (network.realFunds && env[TEST_WALLET]) {
    throw new ConfigError(
      `${TEST_WALLET} is set. That is the test wallet's variable, so this is the test network's env file. On ${network.name}, where funds are real, ` +
        `the wallet is read from ${MAINNET_WALLET}, kept in an env file of its own (.env.mainnet), and the server does not start with the test one loaded`,
    );
  }
  if (!network.realFunds && env[MAINNET_WALLET]) {
    throw new ConfigError(
      `${MAINNET_WALLET} is set. That is the variable of the wallet that holds real funds, and ${network.name} is a test network. ` +
        `The server does not start with the mainnet env file loaded; a test network takes its wallet from ${TEST_WALLET}`,
    );
  }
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

  let network: X402Network;
  try {
    network = networkNamed(env.ANCHOR_NETWORK || DEFAULT_NETWORK);
  } catch (error) {
    if (error instanceof UnknownNetwork) throw new ConfigError(`${error.message} (ANCHOR_NETWORK)`);
    throw error;
  }

  refuseOtherWallet(env, network);

  let ledgerPath: string;
  if (network.realFunds) {
    if (env.LEDGER_PATH) {
      throw new ConfigError(
        `LEDGER_PATH is set. On ${network.name} the ledger is not a setting: it is always ${ledgerNameFor(network)} at the root of the repository, ` +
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
    rpcUrl: env.RPC_URL || network.rpcUrl,
    recoverEveryMs: wholeNumber(env, 'RECOVER_EVERY_SECONDS', 15, 1, 3600) * 1000,
    maxContentBytes: wholeNumber(env, 'MAX_CONTENT_BYTES', DEFAULT_INLINE_BYTES, 1, 1024 * 1024),
    maxResponseBytes: wholeNumber(env, 'MAX_RESPONSE_BYTES', DEFAULT_CEILING_BYTES, 1, 1024 * 1024 * 1024),
    responsesDir: network.realFunds ? join(home, RESPONSES_FOLDER) : RESPONSES_FOLDER,
  };
}

/**
 * The paying wallet for a network: from EVM_PRIVATE_KEY on a test network,
 * from EVM_PRIVATE_KEY_MAINNET on one with real funds, and never from the
 * other's. The key is checked by shape only and never echoed. It is kept out
 * of `ServerConfig` so that the configuration can be logged.
 */
export function walletFromEnv(env: Env, network: X402Network): PrivateKeyAccount {
  refuseOtherWallet(env, network);
  const name = network.realFunds ? MAINNET_WALLET : TEST_WALLET;
  const key = env[name];
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new ConfigError(`${name} is not set, or is not a 32-byte hex key.${network.realFunds ? '' : ' Use a TEST wallet only'}`);
  }
  return privateKeyToAccount(key as `0x${string}`);
}

/** Take the wallet keys out of an environment once the signer holds the one it needs. */
export function forgetWalletKeys(env: Env): void {
  delete env[TEST_WALLET];
  delete env[MAINNET_WALLET];
}
