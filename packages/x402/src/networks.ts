/**
 * The networks this adapter pays on. The network is a setting, chosen by
 * name from this list; anything else is refused when the program starts.
 *
 * Every value here was looked up, not remembered. Where each came from, and
 * how to check it again by hand, is written down in NOTES.md under "Step 3.1":
 *
 *   chain IDs and RPC endpoints   Base's documentation, "Connect to Base"
 *   token contract addresses      Circle's documentation, "USDC contract addresses"
 *   token signing domain          read from each token contract (`name()`,
 *   and decimals                  `version()`, `decimals()`), and checked
 *                                 against the contract's own DOMAIN_SEPARATOR()
 *
 * The list is frozen. Code that holds a setting cannot change it, and nothing
 * in the environment adds to it.
 */
import type { Network } from '@withanchor/core';
import { quoted } from './text.ts';

type Hex = `0x${string}`;

/** The token payments are made in on one network. */
export interface Token {
  /** The token contract. */
  readonly address: Hex;
  /** What a spending rule calls it. */
  readonly label: string;
  readonly decimals: number;
  /**
   * The name and version in the token's EIP-712 domain. An authorisation is
   * signed over them, so they must be the contract's own, exactly. They differ
   * between networks for the same token.
   */
  readonly eip712Name: string;
  readonly eip712Version: string;
}

export interface X402Network extends Network {
  /** What a person writes to choose this network. */
  readonly name: string;
  /** CAIP-2 identifier, as x402 sellers write it. Also what a ledger is bound to. */
  readonly id: string;
  readonly chainId: number;
  /** True for a network whose money is real. */
  readonly realFunds: boolean;
  readonly token: Token;
  /** The public endpoint the network's own documentation gives. Rate-limited; any other can be set in its place. */
  readonly rpcUrl: string;
  /** Where a person can look a transaction up. */
  readonly explorerUrl: string;
  /**
   * The block the chain is read at when a payment's outcome is decided.
   * `finalized` where funds are real: a recent block can still be
   * reorganised, and neither "it settled" nor "it expired unused" may rest
   * on a block that could disappear. It costs time: on Base the finalised
   * block trails the head by about a quarter of an hour.
   */
  readonly readAt: 'latest' | 'finalized';
}

function frozen(network: X402Network): X402Network {
  Object.freeze(network.token);
  return Object.freeze(network);
}

export const NETWORKS: Readonly<Record<string, X402Network>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, X402Network>, {
    'base-sepolia': frozen({
      name: 'base-sepolia',
      id: 'eip155:84532',
      chainId: 84532,
      realFunds: false,
      token: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', label: 'USDC', decimals: 6, eip712Name: 'USDC', eip712Version: '2' },
      rpcUrl: 'https://sepolia.base.org',
      explorerUrl: 'https://sepolia.basescan.org',
      readAt: 'latest',
    }),
    'base-mainnet': frozen({
      name: 'base-mainnet',
      id: 'eip155:8453',
      chainId: 8453,
      realFunds: true,
      token: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', label: 'USDC', decimals: 6, eip712Name: 'USD Coin', eip712Version: '2' },
      rpcUrl: 'https://mainnet.base.org',
      explorerUrl: 'https://basescan.org',
      readAt: 'finalized',
    }),
  }),
);

/** The name or id given is not on the list. The message is safe to print. */
export class UnknownNetwork extends Error {}

const known = () => Object.keys(NETWORKS).sort().join(', ');

/** The setting for a network name, exactly as listed. Throws `UnknownNetwork` for anything else. */
export function networkNamed(name: string): X402Network {
  const network = typeof name === 'string' && Object.hasOwn(NETWORKS, name) ? NETWORKS[name] : undefined;
  if (!network) throw new UnknownNetwork(`unknown network "${quoted(name).slice(0, 60)}". The networks are: ${known()}`);
  return network;
}

/** The setting whose CAIP-2 id this is, or undefined if it is not on the list. */
export function networkWithId(id: string): X402Network | undefined {
  return Object.values(NETWORKS).find((network) => network.id === id);
}
