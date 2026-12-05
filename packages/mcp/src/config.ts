/**
 * What the payment server is configured with, read from the environment.
 *
 *   ANCHOR_NETWORK          the network to pay on, by name: `base-sepolia` (the
 *                           default) or `base-mainnet`. Anything else is refused.
 *   EVM_PRIVATE_KEY         the paying wallet's key. A TEST wallet only.
 *   POLICY_FILE             the signed spending rule
 *   POLICY_PUBLIC_KEY_FILE  the developer's public key, to check the rule with
 *   LEDGER_PATH             the ledger file (default mcp.ledger.jsonl)
 *   RPC_URL                 chain RPC (default: the network's public endpoint). It must
 *                           be an endpoint of that network: the chain ID is checked.
 *   RECOVER_EVERY_SECONDS   how often to ask the chain about open payments (default 15)
 *   MAX_CONTENT_BYTES       the most of a paid response handed back (default 16384)
 *
 * The key that SIGNS rules is not among these, on purpose. The server needs
 * the public key and the signed rule, and refuses to start if it is told
 * where the signing key is.
 */
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { networkNamed, UnknownNetwork, type X402Network } from '@withanchor/x402';

/** The network paid on when none is named. Never one with real funds: mainnet has to be asked for. */
export const DEFAULT_NETWORK = 'base-sepolia';

export interface ServerConfig {
  /** The network's setting, from the fixed list. It carries the chain ID and the token. */
  network: X402Network;
  policyFile: string;
  publicKeyFile: string;
  ledgerPath: string;
  rpcUrl: string;
  recoverEveryMs: number;
  maxContentBytes: number;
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

export function loadConfig(env: Env): ServerConfig {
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

  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`${name} is not set`);
    return value;
  };
  return {
    network,
    policyFile: required('POLICY_FILE'),
    publicKeyFile: required('POLICY_PUBLIC_KEY_FILE'),
    ledgerPath: env.LEDGER_PATH || 'mcp.ledger.jsonl',
    rpcUrl: env.RPC_URL || network.rpcUrl,
    recoverEveryMs: wholeNumber(env, 'RECOVER_EVERY_SECONDS', 15, 1, 3600) * 1000,
    maxContentBytes: wholeNumber(env, 'MAX_CONTENT_BYTES', 16 * 1024, 1, 1024 * 1024),
  };
}

/**
 * The paying wallet, from EVM_PRIVATE_KEY. The key is checked by shape only
 * and never echoed. It is kept out of `ServerConfig` so that the
 * configuration can be logged.
 */
export function walletFromEnv(env: Env): PrivateKeyAccount {
  const key = env.EVM_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new ConfigError('EVM_PRIVATE_KEY is not set, or is not a 32-byte hex key. Use a TEST wallet only');
  }
  return privateKeyToAccount(key as `0x${string}`);
}
