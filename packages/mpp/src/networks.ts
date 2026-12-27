/**
 * The networks this adapter pays on. The network is a setting, chosen by
 * name from this list; anything else is refused when the program starts.
 *
 * Every value here was looked up, not remembered:
 *
 *   chain ID, RPC endpoint,       Tempo's documentation, "Connect to Tempo"
 *   explorer                      (tempo.com/docs/get-started/connect-to-tempo)
 *   token contract address        Tempo's documentation, "OUSD and pathUSD"; the
 *                                 same contract was read on the test network
 *   log span                      asked of the public endpoint: 10,000 blocks
 *                                 were answered, 100,000 refused
 *   gas limit and fee ceilings    Tempo's fee specification, and one payment
 *                                 on the test network; see `TempoGas`
 *
 * The token is OUSD, Open USD, and no other token of that name.
 *
 * The network id is this project's own. "tempo:42431" and not
 * "eip155:42431", so that a ledger bound to it can never be taken for one an
 * x402 payment belongs in.
 *
 * The list is frozen. Code that holds a setting cannot change it, and nothing
 * in the environment adds to it.
 */
import type { Network } from '@withanchor/core';

type Hex = `0x${string}`;

/** The token payments are made in on one network. */
export interface TempoToken {
  /** The token contract, in lower case. */
  readonly address: Hex;
  /** What a spending rule calls it. */
  readonly label: string;
  readonly decimals: number;
}

/**
 * The gas values every transaction on a network carries. They are fixed, so
 * that the signer signs nothing it was handed, and so that the most a wallet
 * can be charged for a fee is a number known before anything is signed.
 *
 * A fee is `gas used x price per gas`, in attodollars (10^-18 dollars), and
 * the token has 6 decimals: 10^12 attodollars are one unit of the token.
 * Tempo's base fee moves between 6 x 10^8 and 1.2 x 10^10 per gas.
 */
export interface TempoGas {
  /**
   * The gas limit. A transfer to an address that holds the token used 49,283
   * gas on the test network. Tempo's fee page gives about 300,000 for a
   * recipient that never held it. So 400,000.
   */
  readonly limit: bigint;
  /** The most paid per gas above the base fee. */
  readonly maxPriorityFeePerGas: bigint;
  /**
   * The most paid per gas when the seller pays the fee: Tempo's cap, so the
   * transaction can be included whatever the base fee is. It costs the
   * wallet nothing, and the fee payer is charged the price of the block,
   * not this ceiling.
   */
  readonly maxFeePerGasSponsored: bigint;
  /**
   * The most paid per gas when the wallet pays the fee. Lower than the cap:
   * the whole ceiling is counted against the rule as if it were spent, and
   * at the cap that would be half a cent on every payment. At this value a
   * payment made while the network is busy is not included and fails at its
   * deadline, having moved nothing.
   */
  readonly maxFeePerGasSelfPaid: bigint;
}

export interface MppNetwork extends Network {
  /** What a person writes to choose this network. */
  readonly name: string;
  /** What a ledger is bound to. */
  readonly id: string;
  readonly chainId: number;
  /** True for a network whose money is real. */
  readonly realFunds: boolean;
  readonly token: TempoToken;
  /**
   * The public endpoint Tempo's documentation gives. Rate-limited, and run
   * by somebody else; any other endpoint of the same network can be set in
   * its place.
   */
  readonly rpcUrl: string;
  /** Most blocks one `eth_getLogs` call may span. */
  readonly logRange: number;
  /** Where a person can look a transaction up. */
  readonly explorerUrl: string;
  /** The block the chain is read at when a payment's outcome is decided. */
  readonly readAt: 'latest' | 'finalized';
  /** Whether it may be used, by the evidence. The same three words as the x402 list. */
  readonly support: 'test' | 'proven' | 'untested';
  readonly gas: TempoGas;
}

function frozen(network: MppNetwork): MppNetwork {
  Object.freeze(network.token);
  Object.freeze(network.gas);
  return Object.freeze(network);
}

export const MPP_NETWORKS: Readonly<Record<string, MppNetwork>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, MppNetwork>, {
    'tempo-moderato': frozen({
      name: 'tempo-moderato',
      id: 'tempo:42431',
      chainId: 42431,
      realFunds: false,
      token: { address: '0x20c0000000000000000000006a37da5c996874be', label: 'OUSD', decimals: 6 },
      rpcUrl: 'https://rpc.moderato.tempo.xyz',
      logRange: 1000,
      explorerUrl: 'https://explore.testnet.tempo.xyz',
      // Tempo's public endpoints serve only blocks that are final.
      readAt: 'latest',
      support: 'test',
      gas: { limit: 400_000n, maxPriorityFeePerGas: 1n, maxFeePerGasSponsored: 12_000_000_000n, maxFeePerGasSelfPaid: 1_440_000_000n },
    }),
  }),
);

/** The name or id given is not on the list. The message is safe to print. */
export class UnknownMppNetwork extends Error {}

const printable = (text: unknown) => String(text).replace(/[^\x20-\x7E]/g, '?').slice(0, 60);

/** The setting for a network name, exactly as listed. Throws `UnknownMppNetwork` for anything else. */
export function mppNetworkNamed(name: string): MppNetwork {
  const network = typeof name === 'string' && Object.hasOwn(MPP_NETWORKS, name) ? MPP_NETWORKS[name] : undefined;
  if (!network) throw new UnknownMppNetwork(`unknown network "${printable(name)}". The networks paid on over MPP are: ${Object.keys(MPP_NETWORKS).sort().join(', ')}`);
  return network;
}

/** The setting whose id this is, or undefined if it is not on the list. */
export function mppNetworkWithId(id: string): MppNetwork | undefined {
  return Object.values(MPP_NETWORKS).find((network) => network.id === id);
}

/**
 * The most a wallet can be charged for the fee of one transaction it pays
 * the fee of, in the token's smallest units: the gas limit times the ceiling
 * per gas, rounded up. The fee is charged on the gas used at the price of
 * the block, so what is paid is less.
 */
export function selfPaidFeeCeiling(network: MppNetwork): bigint {
  const attodollars = network.gas.limit * network.gas.maxFeePerGasSelfPaid;
  const perUnit = 10n ** BigInt(18 - network.token.decimals);
  return (attodollars + perUnit - 1n) / perUnit;
}

/**
 * Why nothing is signed or paid on this network, when its money is real, or
 * undefined on a test network. No network with real funds is on the list
 * above. This is what refuses one that comes to be on it, in the adapter and
 * in the signer, whatever a rule or a limit elsewhere says. Paying real funds
 * over MPP is a decision of its own, and is made here and not by adding to
 * the list.
 */
export function realFundsRefusal(network: MppNetwork): string | undefined {
  if (!network.realFunds) return undefined;
  return `${network.name} has real funds, and this version of Anchor pays over MPP on test networks only. Nothing is signed or paid on it`;
}
