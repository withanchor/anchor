/**
 * Reads the chain facts the x402 adapter needs, over JSON-RPC.
 *
 * Written from the EIP-3009 interface: `authorizationState(address,bytes32)
 * returns (bool)` and the event `AuthorizationUsed(address indexed authorizer,
 * bytes32 indexed nonce)`. It has been run by hand against test USDC on Base
 * Sepolia (see NOTES.md) and has no automated test against a real network.
 *
 * It reads the `latest` block. On a real network a recent block can still be
 * reorganised, so production use should read at a finalised block instead.
 */
import { createPublicClient, http, parseAbiItem } from 'viem';
import type { X402Network } from './networks.ts';
import type { ChainReader } from './x402.ts';

const EIP3009_ABI = [
  {
    type: 'function',
    name: 'authorizationState',
    stateMutability: 'view',
    inputs: [
      { name: 'authorizer', type: 'address' },
      { name: 'nonce', type: 'bytes32' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

const AUTHORIZATION_USED = parseAbiItem('event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)');

export interface RpcChainReaderOptions {
  /**
   * Most blocks one `eth_getLogs` call may span. Public endpoints cap this;
   * the Base Sepolia one allows 200.
   */
  logRange?: number;
  /**
   * The chain the endpoint must be. When given, the reader asks the endpoint
   * for its chain ID before its first read and refuses to read anything from
   * an endpoint that answers for another chain. Without this an endpoint for
   * the wrong network would show every nonce unused, and after the expiry a
   * payment that had settled would be called failed.
   */
  chainId?: number;
  /** A name for that chain, for the error message only. */
  chainName?: string;
}

/** The endpoint is for another chain. The message never names the endpoint: its URL can carry an access key. */
export class WrongChain extends Error {}

/** A reader for one of the listed networks: it checks that the endpoint is that network. */
export function chainReaderFor(network: X402Network, rpcUrl: string = network.rpcUrl, options: Pick<RpcChainReaderOptions, 'logRange'> = {}): ChainReader {
  return rpcChainReader(rpcUrl, { ...options, chainId: network.chainId, chainName: network.name });
}

export function rpcChainReader(rpcUrl: string, options: RpcChainReaderOptions = {}): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const logRange = BigInt(options.logRange ?? 200);
  const timeOf = async (blockNumber: bigint) => Number((await client.getBlock({ blockNumber })).timestamp);

  // Checked before the first read and remembered once it has passed. A
  // refusal is not remembered, so a corrected endpoint is used without a restart.
  let checked: Promise<void> | undefined;
  const rightChain = (): Promise<void> => {
    const expected = options.chainId;
    if (expected === undefined) return Promise.resolve();
    if (!checked) {
      const attempt = client.getChainId().then((actual) => {
        if (actual !== expected) {
          const wanted = options.chainName ? `${options.chainName} is chain ${expected}` : `chain ${expected} was expected`;
          throw new WrongChain(`the RPC endpoint answers for chain ${actual}, but ${wanted}`);
        }
      });
      checked = attempt;
      attempt.catch(() => {
        if (checked === attempt) checked = undefined;
      });
    }
    return checked;
  };

  /** The first block stamped at or after `time`, or undefined if the chain has not reached it. */
  async function firstBlockAtOrAfter(time: number, head: bigint): Promise<bigint | undefined> {
    if ((await timeOf(head)) < time) return undefined;
    // Step back from the head in growing strides until a block before `time`
    // is found, then close in. A recent time costs only a handful of reads.
    let high = head; // always stamped at or after `time`
    let low = head;
    let stride = 256n;
    for (;;) {
      if (high === 0n) return 0n;
      low = high > stride ? high - stride : 0n;
      if ((await timeOf(low)) < time) break;
      high = low;
      stride *= 4n;
    }
    while (high - low > 1n) {
      const middle = (low + high) / 2n;
      if ((await timeOf(middle)) >= time) high = middle;
      else low = middle;
    }
    return high;
  }

  return {
    authorizationUsed: async (token, authorizer, nonce) => {
      await rightChain();
      return client.readContract({
        address: token,
        abi: EIP3009_ABI,
        functionName: 'authorizationState',
        args: [authorizer, nonce],
      });
    },
    latestBlockTime: async () => {
      await rightChain();
      return Number((await client.getBlock({ blockTag: 'latest' })).timestamp);
    },
    findAuthorizationUse: async (token, authorizer, nonce, fromTime, toTime) => {
      await rightChain();
      const head = await client.getBlockNumber();
      const first = await firstBlockAtOrAfter(fromTime, head);
      if (first === undefined) return undefined;
      for (let from = first; from <= head; from += logRange) {
        const to = from + logRange - 1n > head ? head : from + logRange - 1n;
        const logs = await client.getLogs({
          address: token,
          event: AUTHORIZATION_USED,
          args: { authorizer, nonce },
          fromBlock: from,
          toBlock: to,
        });
        if (logs.length > 0) return logs[0].transactionHash;
        if ((await timeOf(to)) > toTime) return undefined; // searched past the end of the range
      }
      return undefined;
    },
  };
}
