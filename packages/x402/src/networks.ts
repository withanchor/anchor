/**
 * The networks this adapter pays on. The network is a setting, chosen by
 * name from this list; anything else is refused when the program starts.
 *
 * Every value here was looked up, not remembered. Where each came from, and
 * how to check it again by hand, is written down in NOTES.md, under "Step
 * 3.1" for the two Base networks and under "More networks with real funds"
 * for the rest:
 *
 *   chain IDs and RPC endpoints   each network's own documentation
 *   token contract addresses      Circle's documentation, "USDC contract addresses"
 *   token signing domain          read from each token contract (`name()`,
 *   and decimals                  `version()`, `decimals()`), and checked
 *                                 against the contract's own DOMAIN_SEPARATOR()
 *   log span                      asked of each public endpoint
 *
 * The token is USDC as Circle issues it on that network, and no other token
 * of that name. A network is listed only if that contract takes a signed
 * authorisation (EIP-3009), which is how this adapter pays; BNB Smart Chain
 * is not listed because the USDC there does not.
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
  /**
   * A public endpoint, the one the network's own documentation gives where
   * it gives one. Rate-limited, and run by somebody else; any other endpoint
   * of the same network can be set in its place.
   */
  readonly rpcUrl: string;
  /** Most blocks one `eth_getLogs` call may span on that endpoint. Never more than 200. */
  readonly logRange: number;
  /** Where a person can look a transaction up. */
  readonly explorerUrl: string;
  /**
   * The block the chain is read at when a payment's outcome is decided.
   * `finalized` where funds are real: a recent block can still be
   * reorganised, and neither "it settled" nor "it expired unused" may rest
   * on a block that could disappear. It costs time, and how much depends on
   * the network: about a quarter of an hour on Base, Arbitrum, Optimism and
   * Ethereum, a few seconds on Avalanche and Polygon.
   */
  readonly readAt: 'latest' | 'finalized';
  /**
   * Whether it may be used, by the evidence. `test`: no real funds, always
   * usable. `proven`: a real payment through the separate signer is recorded
   * in `docs/evidence/<name>.json`; usable. `untested`: configured, with no
   * such payment recorded; refused unless ALLOW_UNTESTED_NETWORKS=1. A test
   * fails if a network is marked proven without its evidence file.
   */
  readonly support: NetworkSupport;
}

export type NetworkSupport = 'test' | 'proven' | 'untested';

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
      logRange: 200,
      explorerUrl: 'https://sepolia.basescan.org',
      readAt: 'latest',
      support: 'test',
    }),
    'base-mainnet': frozen({
      name: 'base-mainnet',
      id: 'eip155:8453',
      chainId: 8453,
      realFunds: true,
      token: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', label: 'USDC', decimals: 6, eip712Name: 'USD Coin', eip712Version: '2' },
      rpcUrl: 'https://mainnet.base.org',
      logRange: 200,
      explorerUrl: 'https://basescan.org',
      readAt: 'finalized',
      // One payment through the signer on 2026-12-07: docs/evidence/base-mainnet.json.
      support: 'proven',
    }),
    'arbitrum-one': frozen({
      name: 'arbitrum-one',
      id: 'eip155:42161',
      chainId: 42161,
      realFunds: true,
      token: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', label: 'USDC', decimals: 6, eip712Name: 'USD Coin', eip712Version: '2' },
      rpcUrl: 'https://arb1.arbitrum.io/rpc',
      logRange: 200,
      explorerUrl: 'https://arbiscan.io',
      readAt: 'finalized',
      support: 'untested',
    }),
    optimism: frozen({
      name: 'optimism',
      id: 'eip155:10',
      chainId: 10,
      realFunds: true,
      token: { address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', label: 'USDC', decimals: 6, eip712Name: 'USD Coin', eip712Version: '2' },
      rpcUrl: 'https://mainnet.optimism.io',
      logRange: 200,
      explorerUrl: 'https://optimistic.etherscan.io',
      readAt: 'finalized',
      support: 'untested',
    }),
    avalanche: frozen({
      name: 'avalanche',
      id: 'eip155:43114',
      chainId: 43114,
      realFunds: true,
      token: { address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', label: 'USDC', decimals: 6, eip712Name: 'USD Coin', eip712Version: '2' },
      rpcUrl: 'https://api.avax.network/ext/bc/C/rpc',
      // This endpoint refuses a span of more than 100 blocks.
      logRange: 100,
      explorerUrl: 'https://snowtrace.io',
      readAt: 'finalized',
      support: 'untested',
    }),
    polygon: frozen({
      name: 'polygon',
      id: 'eip155:137',
      chainId: 137,
      realFunds: true,
      // Polygon PoS. USDC as Circle issues it there, not the older bridged USDC.e.
      token: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', label: 'USDC', decimals: 6, eip712Name: 'USD Coin', eip712Version: '2' },
      rpcUrl: 'https://polygon.drpc.org',
      // This endpoint refuses a span of more than 100 blocks without a paid plan.
      logRange: 100,
      explorerUrl: 'https://polygonscan.com',
      readAt: 'finalized',
      support: 'untested',
    }),
    ethereum: frozen({
      name: 'ethereum',
      id: 'eip155:1',
      chainId: 1,
      realFunds: true,
      token: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', label: 'USDC', decimals: 6, eip712Name: 'USD Coin', eip712Version: '2' },
      // Ethereum's documentation names no public endpoint of its own. This one
      // is a third party's. Its chain ID is checked like any other's.
      rpcUrl: 'https://ethereum-rpc.publicnode.com',
      logRange: 200,
      explorerUrl: 'https://etherscan.io',
      readAt: 'finalized',
      support: 'untested',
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

/** The setting that lets an untested network be used. Only the value "1" does. */
export const ALLOW_UNTESTED_NETWORKS = 'ALLOW_UNTESTED_NETWORKS';

/** The network is configured but untested, and ALLOW_UNTESTED_NETWORKS=1 was not given. The message is safe to print. */
export class UntestedNetwork extends Error {}

/** Why an untested network is refused, and what would allow it. */
export function untestedRefusal(network: X402Network): string {
  return (
    `${network.name} is configured but untested: no real payment through the separate signer has been recorded on it. ` +
    'Its settings were looked up and checked against the token contract, but a mistake in them (the token, its signing domain, the block reads) ' +
    `would first show up as real money paid. To use it anyway, set ${ALLOW_UNTESTED_NETWORKS}=1 where this process starts`
  );
}

/**
 * The network, if it may be used with these settings. A test network and a
 * proven one always may; an untested one only with ALLOW_UNTESTED_NETWORKS=1.
 * Throws `UntestedNetwork` otherwise.
 */
export function usableNetwork(network: X402Network, env: Readonly<Record<string, string | undefined>>): X402Network {
  if (network.support === 'untested' && env[ALLOW_UNTESTED_NETWORKS] !== '1') throw new UntestedNetwork(untestedRefusal(network));
  return network;
}
