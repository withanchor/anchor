/**
 * Reads the chain facts the x402 adapter needs, over JSON-RPC.
 *
 * Written from the EIP-3009 interface: `authorizationState(address,bytes32)
 * returns (bool)` and the event `AuthorizationUsed(address indexed authorizer,
 * bytes32 indexed nonce)`. It has been run by hand against test USDC on Base
 * Sepolia and, reading only, against USDC on each listed network with real
 * funds (see NOTES.md). It has no automated test against a real network.
 *
 * The event is read in two ways: by searching logs, and by reading the
 * receipt of one named transaction. The second exists because a public
 * endpoint may refuse every log search while it answers everything else;
 * the Base mainnet one did on 2026-12-06.
 *
 * It also reads a wallet's token balance (`balanceOf(address)`), which is
 * asked before a payment is signed and decides nothing afterwards.
 *
 * And it reads whether one transaction moved an amount to an address, and
 * from whom (`transferTo`): the check of a refund, for the seller that made
 * it and the buyer it was made to. That one is always at the finalised block.
 *
 * Which block it reads is the network's setting. On a test network it is
 * the `latest` block. On a network with real funds it is the `finalized`
 * block and nothing newer: a recent block can still be reorganised, and a
 * payment's outcome must not rest on one. See `readAt` in networks.ts.
 */
import { createPublicClient, encodeEventTopics, http, parseAbiItem, TransactionReceiptNotFoundError } from 'viem';
import type { X402Network } from './networks.ts';
import type { ChainReader, TransferFound, TransferReceived } from './x402.ts';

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

const BALANCE_OF_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

const AUTHORIZATION_USED = parseAbiItem('event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)');
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

export interface RpcChainReaderOptions {
  /**
   * Most blocks one `eth_getLogs` call may span. Public endpoints cap this;
   * the Base Sepolia one allows 200, and some allow 100. Default 200.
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
  /**
   * The block every read is made at. Default `latest`. With `finalized`,
   * nothing newer than the finalised block is read: not the contract's
   * state, not the time, not the logs.
   */
  blockTag?: 'latest' | 'finalized';
}

export interface RpcChainReader extends ChainReader {
  transferIn(token: `0x${string}`, from: `0x${string}`, to: `0x${string}`, value: string, nonce: `0x${string}`, transaction: `0x${string}`): Promise<TransferFound | 'no_receipt' | undefined>;
  transferTo(token: `0x${string}`, to: `0x${string}`, value: string, transaction: `0x${string}`): Promise<TransferReceived | 'no_receipt' | undefined>;
  /**
   * Ask the endpoint the two things every later read depends on: that it is
   * the right chain, and that it can give the block this reader reads at.
   * Throws if either fails. Reads only.
   */
  check(): Promise<void>;
}

/** The endpoint did not give the block asked for. As with WrongChain, the message never names the endpoint. */
export class BlockNotReadable extends Error {}

/** The endpoint is for another chain. The message never names the endpoint: its URL can carry an access key. */
export class WrongChain extends Error {}

/**
 * Why a read of the chain failed, in words that are safe to print, log or
 * send. An error of this package says it itself. Any other is named by its
 * kind and no more: an RPC library's message quotes the endpoint's URL,
 * which can carry an access key.
 */
export function readFailure(error: unknown): string {
  if (error instanceof BlockNotReadable || error instanceof WrongChain) return error.message;
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9]{0,59}$/.test(name) ? name : 'an error';
}

/**
 * A reader for one of the listed networks. It checks that the endpoint is
 * that network, and it reads at the block the network's setting names. The
 * caller chooses neither. Logs are asked for in spans the network's public
 * endpoint allows, unless another span is given for another endpoint.
 */
export function chainReaderFor(network: X402Network, rpcUrl: string = network.rpcUrl, options: Pick<RpcChainReaderOptions, 'logRange'> = {}): RpcChainReader {
  return rpcChainReader(rpcUrl, { logRange: options.logRange ?? network.logRange, chainId: network.chainId, chainName: network.name, blockTag: network.readAt });
}

/** A failed read as it leaves a reader: the same kind of error, saying what failed and not where. */
function safeFailure(error: unknown): unknown {
  if (error instanceof WrongChain || error instanceof BlockNotReadable) return error;
  if (!(error instanceof Error)) return new Error('the chain could not be read');
  // An RPC library's message goes on, after its first line, to quote the URL and the request.
  const short = (error as { shortMessage?: unknown }).shortMessage;
  const first = (typeof short === 'string' && short.length > 0 ? short : error.message).split('\n')[0] ?? '';
  const safe = new Error(first.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '(the endpoint)').slice(0, 200) || 'the chain could not be read');
  safe.name = error.name;
  return safe;
}

/** The reader, with every read's failure passed through `safeFailure`: an endpoint's URL can carry an access key. */
function withoutEndpoint(reader: RpcChainReader): RpcChainReader {
  const guarded = reader as unknown as Record<string, unknown>;
  for (const [name, read] of Object.entries(guarded)) {
    if (typeof read !== 'function') continue;
    guarded[name] = async (...args: unknown[]) => {
      try {
        return await (read as (...given: unknown[]) => unknown)(...args);
      } catch (error) {
        throw safeFailure(error);
      }
    };
  }
  return reader;
}

export function rpcChainReader(rpcUrl: string, options: RpcChainReaderOptions = {}): RpcChainReader {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const logRange = BigInt(options.logRange ?? 200);
  const finalised = options.blockTag === 'finalized';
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

  // Reading at the finalised block. The block is fetched by its tag and then
  // everything is read at that block's number, so the state and the time
  // always belong to one block. The highest block seen is kept and never
  // gone back from: an endpoint that spreads requests over several nodes can
  // answer one from a node that has seen a block finalised and the next from
  // a node that has not. Reading the time from the newer block and the nonce
  // from the older one could miss a transfer between the two and call a
  // settled payment failed. Asked for a block it does not have yet, the node
  // behind fails the read, and a failed read decides nothing.
  let seen: { number: bigint; time: number } | undefined;
  const finalisedBlock = async (): Promise<{ number: bigint; time: number }> => {
    const block = await client.getBlock({ blockTag: 'finalized' });
    if (!seen || block.number > seen.number) seen = { number: block.number, time: Number(block.timestamp) };
    return seen;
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

  return withoutEndpoint({
    check: async () => {
      try {
        await rightChain();
        if (finalised) await finalisedBlock();
        else await client.getBlock({ blockTag: 'latest' });
      } catch (error) {
        if (error instanceof WrongChain) throw error;
        // The underlying error is dropped on purpose: it quotes the endpoint's URL.
        const name = options.chainName ? ` for ${options.chainName}` : '';
        throw new BlockNotReadable(`the RPC endpoint${name} could not be read at the ${finalised ? 'finalized' : 'latest'} block`);
      }
    },
    authorizationUsed: async (token, authorizer, nonce) => {
      await rightChain();
      return client.readContract({
        address: token,
        abi: EIP3009_ABI,
        functionName: 'authorizationState',
        args: [authorizer, nonce],
        ...(finalised ? { blockNumber: (await finalisedBlock()).number } : {}),
      });
    },
    latestBlockTime: async () => {
      await rightChain();
      if (finalised) return (await finalisedBlock()).time;
      return Number((await client.getBlock({ blockTag: 'latest' })).timestamp);
    },
    findAuthorizationUse: async (token, authorizer, nonce, fromTime, toTime) => {
      await rightChain();
      const head = finalised ? (await finalisedBlock()).number : await client.getBlockNumber();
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
    // Always at the latest block, whatever this reader reads outcomes at. The
    // question is "what can this wallet pay with now", asked before anything
    // is signed, and it decides no outcome: at a finalised block a wallet
    // funded a minute ago would still look empty for a quarter of an hour.
    balanceOf: async (token, owner) => {
      await rightChain();
      return client.readContract({ address: token, abi: BALANCE_OF_ABI, functionName: 'balanceOf', args: [owner], blockTag: 'latest' });
    },
    transferIn: async (token, from, to, value, nonce, transaction) => {
      await rightChain();
      const head = finalised ? (await finalisedBlock()).number : undefined;
      let receipt;
      try {
        receipt = await client.getTransactionReceipt({ hash: transaction });
      } catch (error) {
        // Not mined yet, as far as this endpoint knows: it may be in a moment.
        if (error instanceof TransactionReceiptNotFoundError) return 'no_receipt';
        throw error;
      }
      // Mined, and newer than the block this reader reads at: not yet there for it.
      if (head !== undefined && receipt.blockNumber > head) return 'no_receipt';
      if (receipt.status !== 'success') return undefined;
      const block = await client.getBlock({ blockNumber: receipt.blockNumber });
      if (block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) return undefined;
      const fromToken = receipt.logs.filter((log) => log.address.toLowerCase() === token.toLowerCase());
      const topicsAre = (topics: readonly string[], wanted: readonly string[]) => topics.length === wanted.length && topics.every((topic, i) => topic.toLowerCase() === wanted[i]);
      const used = encodeEventTopics({ abi: [AUTHORIZATION_USED], args: { authorizer: from, nonce } }).map((topic) => String(topic).toLowerCase());
      if (!fromToken.some((log) => topicsAre(log.topics, used))) return undefined;
      const moved = encodeEventTopics({ abi: [TRANSFER], args: { from, to } }).map((topic) => String(topic).toLowerCase());
      const wanted = BigInt(value);
      const transfer = fromToken.find((log) => topicsAre(log.topics, moved) && log.data !== '0x' && BigInt(log.data) === wanted);
      if (!transfer) return undefined;
      return { block: Number(receipt.blockNumber), logIndex: Number(transfer.logIndex) };
    },
    transferTo: async (token, to, value, transaction) => {
      if (typeof value !== 'string' || !/^[1-9][0-9]{0,77}$/.test(value)) throw new Error('transferTo: the amount is a whole number above zero, in the token\'s smallest unit');
      // Compared as written, in any case: an address out of a ledger is not always in its checksum form.
      if (!/^0x[0-9a-fA-F]{40}$/.test(token) || !/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error('transferTo: the token and the receiver are addresses, 20 bytes in hex');
      await rightChain();
      // The finalised block, whatever this reader reads the rest at, and fixed before the receipt is fetched.
      const head = (await finalisedBlock()).number;
      let receipt;
      try {
        receipt = await client.getTransactionReceipt({ hash: transaction });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return 'no_receipt';
        throw error;
      }
      // Mined, and not yet final: it can still be undone, so it is not there yet.
      if (receipt.blockNumber > head) return 'no_receipt';
      if (receipt.status !== 'success') return undefined;
      const block = await client.getBlock({ blockNumber: receipt.blockNumber });
      if (block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) return undefined;
      // Transfer(from, to, value): any sender, this receiver, and all of the amount in one log.
      const event = String(encodeEventTopics({ abi: [TRANSFER] })[0]).toLowerCase();
      const receiver = `0x${to.slice(2).toLowerCase().padStart(64, '0')}`;
      const wanted = BigInt(value);
      const transfer = receipt.logs.find(
        (log) =>
          log.address.toLowerCase() === token.toLowerCase() &&
          log.topics.length === 3 &&
          log.topics[0].toLowerCase() === event &&
          log.topics[2].toLowerCase() === receiver &&
          /^0x[0-9a-fA-F]+$/.test(log.data) &&
          BigInt(log.data) === wanted,
      );
      if (!transfer) return undefined;
      const from = `0x${transfer.topics[1]!.slice(-40).toLowerCase()}` as `0x${string}`;
      return { block: Number(receipt.blockNumber), logIndex: Number(transfer.logIndex), from, time: Number(block.timestamp) };
    },
    authorizationUseIn: async (token, authorizer, nonce, transaction) => {
      await rightChain();
      // Read first, so the receipt is judged against a block fixed before it was fetched.
      const head = finalised ? (await finalisedBlock()).number : undefined;
      let receipt;
      try {
        receipt = await client.getTransactionReceipt({ hash: transaction });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return false; // the chain does not have it
        throw error; // not read: that is not an answer
      }
      if (receipt.status !== 'success') return false;
      // Nothing newer than the block this reader reads at counts, as for every other read.
      if (head !== undefined && receipt.blockNumber > head) return false;
      // The receipt names its block. It must be the chain's block at that height.
      const block = await client.getBlock({ blockNumber: receipt.blockNumber });
      if (block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) return false;
      const wanted = encodeEventTopics({ abi: [AUTHORIZATION_USED], args: { authorizer, nonce } }).map((topic) => String(topic).toLowerCase());
      return receipt.logs.some(
        (log) =>
          log.address.toLowerCase() === token.toLowerCase() &&
          log.topics.length === wanted.length &&
          log.topics.every((topic, i) => topic.toLowerCase() === wanted[i]),
      );
    },
  });
}
