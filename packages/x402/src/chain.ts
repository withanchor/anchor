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
}

export function rpcChainReader(rpcUrl: string, options: RpcChainReaderOptions = {}): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const logRange = BigInt(options.logRange ?? 200);
  const timeOf = async (blockNumber: bigint) => Number((await client.getBlock({ blockNumber })).timestamp);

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
    authorizationUsed: (token, authorizer, nonce) =>
      client.readContract({
        address: token,
        abi: EIP3009_ABI,
        functionName: 'authorizationState',
        args: [authorizer, nonce],
      }),
    latestBlockTime: async () => Number((await client.getBlock({ blockTag: 'latest' })).timestamp),
    findAuthorizationUse: async (token, authorizer, nonce, fromTime, toTime) => {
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
