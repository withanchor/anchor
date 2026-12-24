/**
 * What the seller asks of a Tempo RPC endpoint for an MPP sale
 * (docs/seller.md section 11), and nothing more:
 *
 *   chainId       once, at start: an endpoint for another chain is never used
 *   receipt       a transaction's receipt, by its hash, at the latest block
 *                 or at the finalised one
 *   blockTime     the time of the latest or the finalised block
 *   wouldSucceed  whether one call from the payer would succeed now. A
 *                 claim: it delivers nothing. Only a revert means "no";
 *                 any other error from the endpoint is no answer
 *   send          `eth_sendRawTransaction` of the bytes the buyer signed,
 *                 exactly as they came. The proxy builds no transaction and
 *                 signs nothing
 *
 * Plain JSON-RPC over `fetch`, each call under its own time limit. An
 * endpoint's words are never shown to a buyer: an error keeps its code and
 * a short, cleaned piece of its message for the seller's own log.
 *
 * "At the finalised block" is read as the x402 reader reads it: the receipt
 * counts only when its block is no later than the block the endpoint calls
 * `finalized`. Tempo's public endpoints serve only final blocks, so the two
 * are the same there; an endpoint of the seller's own may be ahead.
 */

type Hex = `0x${string}`;

/** `Transfer(address indexed from, address indexed to, uint256 amount)`: emitted by a TIP-20 token for every movement. */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface TempoLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: number;
}

export interface TempoReceipt {
  /** Whether the transaction's execution succeeded. */
  success: boolean;
  block: number;
  logs: TempoLog[];
}

/** The endpoint answered with a JSON-RPC error. Its code, and its message cut and cleaned. */
export class RpcRefused extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message.replace(/[^\x20-\x7e]/g, '?').slice(0, 120));
    this.name = 'RpcRefused';
    this.code = code;
  }
}

/** The endpoint did not answer, or answered something that is not JSON-RPC. */
export class RpcUnreachable extends Error {
  constructor(why: string) {
    super(why);
    this.name = 'RpcUnreachable';
  }
}

export type BlockTag = 'latest' | 'finalized';

/** What the proxy and its confirmer need from Tempo. A test gives its own. */
export interface TempoReader {
  chainId(): Promise<number>;
  /** The receipt of `transaction` as the block at `tag` has it, or `no_receipt`. */
  receipt(transaction: Hex, tag: BlockTag): Promise<TempoReceipt | 'no_receipt'>;
  /** The time of the block at `tag`, in seconds. */
  blockTime(tag: BlockTag): Promise<number>;
  /**
   * Whether `data` sent to `to` by `from` would succeed at the latest
   * block. False only when the endpoint ran the call and it reverted. It
   * throws when the endpoint gave no answer, and an error that is not a
   * revert is no answer.
   */
  wouldSucceed(from: Hex, to: Hex, data: Hex): Promise<boolean>;
  /** Send signed bytes once. Returns the hash the endpoint names. Throws `RpcRefused` or `RpcUnreachable`. */
  send(raw: Hex): Promise<string>;
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
/** The JSON-RPC error code an Ethereum endpoint gives a call that reverted. */
const REVERTED = 3;
const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;

/** A reader over one JSON-RPC endpoint. `timeoutMs` bounds each call. */
export function tempoRpcReader(url: string, options: { timeoutMs?: number; fetch?: typeof fetch } = {}): TempoReader {
  const ask = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  let next = 1;
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    let response: Response;
    let body: unknown;
    try {
      response = await ask(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: next++, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await response.json();
    } catch (error) {
      throw new RpcUnreachable(`${method}: ${(error as Error)?.name === 'TimeoutError' ? 'no answer in time' : 'the endpoint could not be reached or did not answer JSON'}`);
    }
    if (typeof body !== 'object' || body === null) throw new RpcUnreachable(`${method}: the answer is not JSON-RPC`);
    const { error, result } = body as { error?: { code?: unknown; message?: unknown }; result?: unknown };
    if (error !== undefined && error !== null) throw new RpcRefused(typeof error.code === 'number' ? error.code : 0, typeof error.message === 'string' ? error.message : 'the endpoint answered an error');
    if (!response.ok) throw new RpcUnreachable(`${method}: the endpoint answered ${response.status}`);
    return result;
  };
  const quantity = (value: unknown, what: string): number => {
    if (typeof value !== 'string' || !QUANTITY.test(value)) throw new RpcUnreachable(`${what} is not a number`);
    const n = Number(BigInt(value));
    if (!Number.isSafeInteger(n)) throw new RpcUnreachable(`${what} is out of range`);
    return n;
  };
  const block = async (tag: BlockTag): Promise<{ number: number; time: number }> => {
    const found = (await call('eth_getBlockByNumber', [tag, false])) as { number?: unknown; timestamp?: unknown } | null;
    if (typeof found !== 'object' || found === null) throw new RpcUnreachable(`the endpoint has no ${tag} block`);
    return { number: quantity(found.number, 'the block number'), time: quantity(found.timestamp, 'the block time') };
  };
  return {
    chainId: async () => quantity(await call('eth_chainId', []), 'the chain id'),
    blockTime: async (tag) => (await block(tag)).time,
    receipt: async (transaction, tag) => {
      if (!HASH.test(transaction)) throw new Error('a transaction hash is 32 bytes in hex');
      const found = (await call('eth_getTransactionReceipt', [transaction])) as Record<string, unknown> | null;
      if (found === null || found === undefined) return 'no_receipt';
      if (typeof found !== 'object') throw new RpcUnreachable('the receipt is not an object');
      // A receipt for another transaction is no receipt for this one.
      if (typeof found.transactionHash !== 'string' || found.transactionHash.toLowerCase() !== transaction.toLowerCase()) throw new RpcUnreachable('the receipt is for another transaction');
      const number = quantity(found.blockNumber, 'the receipt\'s block');
      if (tag === 'finalized' && number > (await block('finalized')).number) return 'no_receipt';
      if (found.status !== '0x1' && found.status !== '0x0') throw new RpcUnreachable('the receipt does not say whether the transaction succeeded');
      if (!Array.isArray(found.logs)) throw new RpcUnreachable('the receipt has no logs');
      const logs: TempoLog[] = found.logs.map((log: any) => {
        if (typeof log !== 'object' || log === null || typeof log.address !== 'string' || !Array.isArray(log.topics) || typeof log.data !== 'string') throw new RpcUnreachable('a log in the receipt cannot be read');
        return { address: log.address, topics: log.topics.map(String), data: log.data, logIndex: quantity(log.logIndex, 'a log\'s index') };
      });
      return { success: found.status === '0x1', block: number, logs };
    },
    wouldSucceed: async (from, to, data) => {
      try {
        await call('eth_call', [{ from, to, data }, 'latest']);
        return true;
      } catch (error) {
        // The endpoint ran it and it reverted: that is the answer. Any other error it sends (a rate limit, a
        // fault of its own, a block it does not have) says nothing of the transfer, and is no answer.
        if (error instanceof RpcRefused) {
          if (error.code === REVERTED || /revert/i.test(error.message)) return false;
          throw new RpcUnreachable(`eth_call: the endpoint answered an error that is not a revert (code ${error.code})`);
        }
        throw error;
      }
    },
    send: async (raw) => {
      const named = await call('eth_sendRawTransaction', [raw]);
      if (typeof named !== 'string' || !HASH.test(named)) throw new RpcUnreachable('the endpoint named no transaction');
      return named;
    },
  };
}

const ADDRESS_TOPIC = (address: string) => `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;

/**
 * The log in a receipt that is a transfer of exactly `amount` of `token`
 * from `from` to `to`, or undefined. A failed transaction has no such log.
 * The amount is compared as a number, never as text.
 */
export function transferInReceipt(receipt: TempoReceipt, token: string, from: string, to: string, amount: string): TempoLog | undefined {
  if (!receipt.success) return undefined;
  return receipt.logs.find((log) => {
    if (log.address.toLowerCase() !== token.toLowerCase()) return false;
    if (log.topics.length !== 3 || log.topics[0]!.toLowerCase() !== TRANSFER_TOPIC) return false;
    if (log.topics[1]!.toLowerCase() !== ADDRESS_TOPIC(from) || log.topics[2]!.toLowerCase() !== ADDRESS_TOPIC(to)) return false;
    if (!/^0x[0-9a-fA-F]{64}$/.test(log.data)) return false;
    return BigInt(log.data) === BigInt(amount);
  });
}
