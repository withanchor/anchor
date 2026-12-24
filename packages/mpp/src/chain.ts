/**
 * What recovery asks the chain: is this payment's transaction on it?
 *
 * Tempo has no contract to ask "was this nonce used", as an EIP-3009 token
 * has. So the answer is found the way the proposal for this adapter sets
 * out, and one payment on the test network showed: every movement of the
 * token out of a wallet emits a `Transfer` event with that wallet as the
 * sender, so the wallet's transfers in the payment's window are listed, and
 * the payment is the one whose transaction carries the nonce and the start
 * time derived from the payment's reference. Those are values the wallet
 * signed, which a fee payer cannot change.
 *
 * Reads only. Nothing here sends anything.
 */
import { pad, type Hex } from 'viem';
import type { MppNetwork } from './networks.ts';
import { EXPIRING_NONCE_KEY } from './transaction.ts';

/** `Transfer(address indexed from, address indexed to, uint256 value)`. */
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/** `balanceOf(address)`. */
const BALANCE_OF = '0x70a08231';
const HASH = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;

/** What a search of a window found, and the chain time it was true at. */
export interface TransferSearch {
  /** The payment's transaction, lower case. Absent: no block searched holds it. */
  transaction?: Hex;
  /**
   * The time of the newest block the search knew of, in seconds. Every
   * block stamped from the window's start to its end, or to this time if
   * that is sooner, was searched.
   */
  chainTime: number;
}

/** The facts recovery needs from a Tempo chain. See `tempoChainReaderFor` for the real one. */
export interface TempoChainReader {
  /**
   * Search the blocks stamped between `fromTime` and `toTime` (chain time,
   * seconds, inclusive) for the transaction sent by `sender` with the
   * expiring nonce key, this `nonce` and this `validAfter`, among those in
   * which `token` logged a `Transfer` from `sender`. Only one that
   * succeeded is the transfer: a wallet that pays its own fee shows a
   * `Transfer`, the fee, for a transaction whose call reverted. Throws when
   * the chain could not be read: that is not an answer.
   */
  findTransfer(token: Hex, sender: Hex, nonce: bigint, validAfter: number, fromTime: number, toTime: number): Promise<TransferSearch>;
  /**
   * Whether `transaction` is that transaction: it succeeded, its receipt
   * holds a `Transfer` from `sender` logged by `token`, and it carries the
   * nonce key, the nonce and the start time. False for any other and for
   * one the chain does not have. It reads one transaction and its receipt
   * and searches no logs.
   */
  transferIn(token: Hex, sender: Hex, nonce: bigint, validAfter: number, transaction: Hex): Promise<boolean>;
  /**
   * Optional. How much of `token` the wallet holds now. Asked before a
   * payment is signed. It decides no payment's outcome.
   */
  balanceOf?(token: Hex, owner: Hex): Promise<bigint>;
}

export interface RpcTempoChainReader extends TempoChainReader {
  balanceOf(token: Hex, owner: Hex): Promise<bigint>;
  /** Ask the endpoint the two things every later read depends on: that it is the right chain, and that it gives its newest block. Throws if either fails. */
  check(): Promise<void>;
}

/** The endpoint could not be read. The message never names the endpoint: its URL can carry an access key. */
export class ChainUnreadable extends Error {}

/** The endpoint is for another chain. The message never names the endpoint either. */
export class WrongChain extends Error {}

export interface TempoChainReaderOptions {
  /** Most blocks one `eth_getLogs` call may span. Default: what the network's public endpoint allows. */
  logRange?: number;
  /** Give up on one call after this long. Default 10 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface Block {
  number: bigint;
  time: number;
}

/**
 * A reader for one of the listed networks, over JSON-RPC. It checks that
 * the endpoint is that network before its first read, and reads at the
 * block the network's setting names. The caller chooses neither.
 */
export function tempoChainReaderFor(network: MppNetwork, rpcUrl: string = network.rpcUrl, options: TempoChainReaderOptions = {}): RpcTempoChainReader {
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const logRange = BigInt(options.logRange ?? network.logRange);
  if (logRange < 1n) throw new Error('logRange must be at least 1');
  let calls = 0;

  /** One JSON-RPC call. Every way it can go wrong is `ChainUnreadable`, with the node's own words left out: they can quote the request. */
  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    const unreadable = (how: string) => new ChainUnreadable(`the RPC endpoint for ${network.name} ${how} (${method})`);
    let response: Response;
    try {
      response = await send(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: (calls += 1), method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw unreadable('did not answer');
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw unreadable(`did not answer with JSON, HTTP ${response.status}`);
    }
    if (!response.ok || typeof body !== 'object' || body === null || 'error' in body || !('result' in body)) {
      const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
      throw unreadable(`refused the call${typeof code === 'number' ? `, code ${code}` : ''}`);
    }
    return (body as { result: unknown }).result;
  }

  const quantity = (value: unknown, what: string): bigint => {
    if (typeof value !== 'string' || !QUANTITY.test(value)) throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave no ${what}`);
    return BigInt(value);
  };

  // Checked before the first read and remembered once it has passed. A
  // refusal is not remembered, so a corrected endpoint is used without a restart.
  let checked: Promise<void> | undefined;
  const rightChain = (): Promise<void> => {
    if (!checked) {
      const attempt = rpc('eth_chainId', []).then((answer) => {
        const actual = quantity(answer, 'chain ID');
        if (actual !== BigInt(network.chainId)) throw new WrongChain(`the RPC endpoint answers for chain ${actual}, but ${network.name} is chain ${network.chainId}`);
      });
      checked = attempt;
      attempt.catch(() => {
        if (checked === attempt) checked = undefined;
      });
    }
    return checked;
  };

  async function block(tag: string): Promise<Block> {
    const found = (await rpc('eth_getBlockByNumber', [tag, false])) as { number?: unknown; timestamp?: unknown } | null;
    if (found === null || typeof found !== 'object') throw new ChainUnreadable(`the RPC endpoint for ${network.name} does not have the block asked for`);
    return { number: quantity(found.number, 'block number'), time: Number(quantity(found.timestamp, 'block time')) };
  }
  const timeOf = async (number: bigint) => (await block(`0x${number.toString(16)}`)).time;

  /** The first block stamped at or after `time`, or undefined if the chain has not reached it. */
  async function firstBlockAtOrAfter(time: number, head: Block): Promise<bigint | undefined> {
    if (head.time < time) return undefined;
    // Step back from the head in growing strides until a block before `time`
    // is found, then close in. A recent time costs only a handful of reads.
    let high = head.number; // always stamped at or after `time`
    let low = head.number;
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

  /**
   * Whether the transaction with this hash is the payment's. `listed` says
   * the chain's own logs named the hash, so a node that then does not have
   * it is contradicting itself, and that is not an answer.
   */
  async function isPayment(hash: string, sender: Hex, nonce: bigint, validAfter: number, listed: boolean): Promise<boolean> {
    const found = (await rpc('eth_getTransactionByHash', [hash])) as Record<string, unknown> | null;
    if (found === null || typeof found !== 'object') {
      if (listed) throw new ChainUnreadable(`the RPC endpoint for ${network.name} listed a transaction it does not have`);
      return false;
    }
    if (typeof found.from !== 'string' || found.from.toLowerCase() !== sender.toLowerCase()) return false;
    // Another kind of transaction from the same wallet: it has no nonce key and no start time.
    if (found.nonceKey === undefined || found.nonceKey === null) return false;
    if (quantity(found.nonceKey, 'nonce key') !== EXPIRING_NONCE_KEY) return false;
    if (quantity(found.nonce, 'nonce') !== nonce) return false;
    if (found.validAfter === undefined || found.validAfter === null) return false;
    return quantity(found.validAfter, 'start time') === BigInt(validAfter);
  }

  /**
   * Whether a transaction the chain's own logs named went through. A fee
   * the wallet pays is taken, and logged as a transfer from the wallet,
   * even when the call reverted and nobody was paid.
   */
  async function succeeded(hash: string): Promise<boolean> {
    const receipt = (await rpc('eth_getTransactionReceipt', [hash])) as { status?: unknown } | null;
    if (receipt === null || typeof receipt !== 'object') throw new ChainUnreadable(`the RPC endpoint for ${network.name} listed a transaction it has no receipt for`);
    if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave a receipt that does not say whether the transaction went through`);
    return receipt.status === '0x1';
  }

  return {
    check: async () => {
      await rightChain();
      await block(network.readAt);
    },

    findTransfer: async (token, sender, nonce, validAfter, fromTime, toTime) => {
      await rightChain();
      const head = await block(network.readAt);
      const first = await firstBlockAtOrAfter(fromTime, head);
      if (first === undefined) return { chainTime: head.time };
      // The window's last block: the head, or the block before the first one stamped after the window.
      let last = head.number;
      if (head.time > toTime) {
        const after = await firstBlockAtOrAfter(toTime + 1, head);
        last = (after ?? head.number + 1n) - 1n;
      }
      const looked = new Set<string>();
      for (let from = first; from <= last; from += logRange) {
        const to = from + logRange - 1n > last ? last : from + logRange - 1n;
        const logs = await rpc('eth_getLogs', [{ address: token, topics: [TRANSFER, pad(sender.toLowerCase() as Hex, { size: 32 })], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }]);
        if (!Array.isArray(logs)) throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave no list of logs`);
        for (const log of logs as Array<{ transactionHash?: unknown; removed?: unknown }>) {
          const hash = log?.transactionHash;
          if (typeof hash !== 'string' || !HASH.test(hash)) throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave a log with no transaction`);
          if (log.removed === true || looked.has(hash.toLowerCase())) continue;
          looked.add(hash.toLowerCase());
          if (!(await isPayment(hash, sender, nonce, validAfter, true))) continue;
          // The payment's own transaction. If it reverted, it paid nobody, and
          // the chain will not take it a second time: there is nothing more to find.
          if (await succeeded(hash)) return { transaction: hash.toLowerCase() as Hex, chainTime: head.time };
          return { chainTime: head.time };
        }
      }
      return { chainTime: head.time };
    },

    transferIn: async (token, sender, nonce, validAfter, transaction) => {
      await rightChain();
      if (typeof transaction !== 'string' || !HASH.test(transaction)) return false;
      const receipt = (await rpc('eth_getTransactionReceipt', [transaction.toLowerCase()])) as { status?: unknown; logs?: unknown } | null;
      if (receipt === null || typeof receipt !== 'object') return false;
      if (receipt.status !== '0x1' || !Array.isArray(receipt.logs)) return false;
      const from = pad(sender.toLowerCase() as Hex, { size: 32 });
      const moved = (receipt.logs as Array<{ address?: unknown; topics?: unknown }>).some(
        (log) =>
          typeof log?.address === 'string' &&
          log.address.toLowerCase() === token.toLowerCase() &&
          Array.isArray(log.topics) &&
          String(log.topics[0]).toLowerCase() === TRANSFER &&
          String(log.topics[1]).toLowerCase() === from,
      );
      if (!moved) return false;
      return isPayment(transaction.toLowerCase(), sender, nonce, validAfter, false);
    },

    balanceOf: async (token, owner) => {
      await rightChain();
      const held = await rpc('eth_call', [{ to: token, data: `${BALANCE_OF}${pad(owner.toLowerCase() as Hex, { size: 32 }).slice(2)}` }, network.readAt]);
      return quantity(held, 'balance');
    },
  };
}
