/**
 * Reads the two chain facts the x402 adapter needs, over JSON-RPC.
 *
 * Written from the EIP-3009 interface
 * (`authorizationState(address,bytes32) returns (bool)`). Run once against test
 * USDC on Base Sepolia (2026-12-05, see NOTES.md): both reads worked as coded.
 * It has no automated test against a real network.
 *
 * It reads the `latest` block. On a real network a recent block can still be
 * reorganised, so production use should read at a finalised block instead.
 */
import { createPublicClient, http } from 'viem';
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

export function rpcChainReader(rpcUrl: string): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl) });
  return {
    authorizationUsed: (token, authorizer, nonce) =>
      client.readContract({
        address: token,
        abi: EIP3009_ABI,
        functionName: 'authorizationState',
        args: [authorizer, nonce],
      }),
    latestBlockTime: async () => Number((await client.getBlock({ blockTag: 'latest' })).timestamp),
  };
}
