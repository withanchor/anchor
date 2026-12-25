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
 * That search can find a payment. It cannot show that there is none. The
 * newest block and the logs are separate calls, and behind one address
 * there can be several nodes: one that is behind the payment's block, or
 * that no longer keeps its logs, answers a search with an empty list and no
 * error. So "not there" is said by another read, `searchBlocks`, which asks
 * for every block of the window by its number, whole. A node answers that
 * only for a block it holds, and the block's own header says whether it
 * holds transactions. The blocks must follow one another as one chain, and
 * the transactions in them are compared on the same signed values.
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
/** The transactions root of a block that holds no transaction. */
const NO_TRANSACTIONS = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421';
/** A block time at or above this is not in seconds: the year would be past 5000. */
const NOT_SECONDS = 100_000_000_000n;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x[0-9a-fA-F]{1,64}$/;

/** What a search of a window found, and the chain time it was true at. */
export interface TransferSearch {
  /**
   * The payment's transaction, lower case. Absent, from `findTransfer`: the
   * logs the endpoint gave do not name it, which is not proof. Absent, from
   * `searchBlocks`: no block of the window holds it.
   */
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
   *
   * It is the quick way to find a payment. An answer with no transaction
   * means only that the logs this endpoint gave do not name one.
   */
  findTransfer(token: Hex, sender: Hex, nonce: bigint, validAfter: number, fromTime: number, toTime: number): Promise<TransferSearch>;
  /**
   * The same question, answered from the blocks themselves: every block
   * stamped in the window is read whole and looked through. An answer with
   * no transaction is proof that the window, as far as the chain has come,
   * holds none. Throws unless every one of those blocks was read and they
   * follow one another as one chain. A reader that does not have this
   * never lets a payment be called failed.
   */
  searchBlocks?(token: Hex, sender: Hex, nonce: bigint, validAfter: number, fromTime: number, toTime: number): Promise<TransferSearch>;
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
  searchBlocks(token: Hex, sender: Hex, nonce: bigint, validAfter: number, fromTime: number, toTime: number): Promise<TransferSearch>;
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
  /** How many blocks are asked for in one request when blocks are read whole. Default 50. */
  blockBatch?: number;
  /** The most blocks one window may hold and still be read whole. Default 20,000. A longer one gets no answer. */
  maxWindowBlocks?: number;
  /** Give up on one call after this long. Default 10 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface Block {
  number: bigint;
  time: number;
}

/** A block that was read whole, as it is kept: what links it to its neighbours, and one wallet's transactions that could be a payment. */
interface WholeBlock extends Block {
  hash: string;
  parent: string;
  /** The wallet's transactions that carry the expiring nonce key and a start time. */
  sent: Array<{ hash: string; nonce: bigint; validAfter: bigint }>;
}

/** How many whole blocks are kept, so that a search cut short, or another payment of the same minutes, does not read them again. */
const KEPT_BLOCKS = 16_384;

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
  const blockBatch = options.blockBatch ?? 50;
  if (!Number.isInteger(blockBatch) || blockBatch < 1) throw new Error('blockBatch must be at least 1');
  const maxWindowBlocks = BigInt(options.maxWindowBlocks ?? 20_000);
  let calls = 0;

  const unreadableBy = (method: string) => (how: string) => new ChainUnreadable(`the RPC endpoint for ${network.name} ${how} (${method})`);

  /** One request to the endpoint, and its answer as JSON. Every way it can go wrong is `ChainUnreadable`, with the node's own words left out: they can quote the request. */
  async function post(payload: unknown, method: string): Promise<{ ok: boolean; body: unknown }> {
    const unreadable = unreadableBy(method);
    let response: Response;
    try {
      response = await send(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw unreadable('did not answer');
    }
    try {
      return { ok: response.ok, body: await response.json() };
    } catch {
      throw unreadable(`did not answer with JSON, HTTP ${response.status}`);
    }
  }

  /** The result in one call's answer, or the throw for an answer that has none. */
  function resultOf(ok: boolean, body: unknown, method: string): unknown {
    if (!ok || typeof body !== 'object' || body === null || 'error' in body || !('result' in body)) {
      const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
      throw unreadableBy(method)(`refused the call${typeof code === 'number' ? `, code ${code}` : ''}`);
    }
    return (body as { result: unknown }).result;
  }

  /** One JSON-RPC call. */
  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    const { ok, body } = await post({ jsonrpc: '2.0', id: (calls += 1), method, params }, method);
    return resultOf(ok, body, method);
  }

  // Whether the endpoint takes several calls in one request. Found out on
  // the first try, and remembered: an endpoint that takes one call at a
  // time is asked that way from then on.
  let batches = true;

  /** The same call with each of these parameters, answered in their order. All of them, or a throw. */
  async function rpcEach(method: string, each: unknown[][]): Promise<unknown[]> {
    if (batches && each.length > 1) {
      const { ok, body } = await post(each.map((params, id) => ({ jsonrpc: '2.0', id, method, params })), method);
      if (Array.isArray(body)) {
        const answers = new Map<unknown, unknown>(body.map((one: { id?: unknown } | null) => [one?.id, one]));
        if (!ok || answers.size !== each.length) throw unreadableBy(method)('did not answer every call of a request');
        return each.map((_, id) => resultOf(true, answers.get(id), method));
      }
      // One answer to several calls. Refused outright for now (too many calls, say), or an endpoint that takes no batches?
      if (!ok) resultOf(ok, body, method);
      batches = false;
    }
    const results: unknown[] = [];
    for (let at = 0; at < each.length; at += 8) results.push(...(await Promise.all(each.slice(at, at + 8).map((params) => rpc(method, params)))));
    return results;
  }

  const quantity = (value: unknown, what: string): bigint => {
    if (typeof value !== 'string' || !QUANTITY.test(value)) throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave no ${what}`);
    return BigInt(value);
  };

  /**
   * A block's time, in seconds. Every deadline here is in seconds, so a
   * node that gives milliseconds would make every payment look a thousand
   * times past its deadline. Such a time is not an answer.
   */
  const blockTime = (value: unknown): number => {
    const time = quantity(value, 'block time');
    if (time >= NOT_SECONDS) throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave a block time that is not in seconds`);
    return Number(time);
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
    return { number: quantity(found.number, 'block number'), time: blockTime(found.timestamp) };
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

  /** The window's blocks: its first and its last by number. Undefined: the chain has no block stamped in it yet. */
  async function blocksOf(fromTime: number, toTime: number, head: Block): Promise<{ first: bigint; last: bigint } | undefined> {
    const first = await firstBlockAtOrAfter(fromTime, head);
    if (first === undefined) return undefined;
    // The window's last block: the head, or the block before the first one stamped after the window.
    let last = head.number;
    if (head.time > toTime) {
      const after = await firstBlockAtOrAfter(toTime + 1, head);
      last = (after ?? head.number + 1n) - 1n;
    }
    return last < first ? undefined : { first, last };
  }

  // Blocks read whole, for one wallet. A block that was served does not
  // change, so what was read stays read: a search the caller gave up
  // waiting for is finished by the next one, and payments made in the same
  // minutes share one reading of them.
  const kept = new Map<bigint, WholeBlock>();
  let keptFor = '';

  /** One block as the node gave it, checked, with the wallet's possible payments picked out. Anything short of the whole block is a throw. */
  function wholeBlock(given: unknown, number: bigint, wallet: string): WholeBlock {
    const unreadable = (how: string) => new ChainUnreadable(`the RPC endpoint for ${network.name} ${how}`);
    if (given === null || typeof given !== 'object') throw unreadable('does not have a block below its own newest one');
    const found = given as { number?: unknown; timestamp?: unknown; hash?: unknown; parentHash?: unknown; transactionsRoot?: unknown; transactions?: unknown };
    if (quantity(found.number, 'block number') !== number) throw unreadable('gave another block than the one asked for');
    const { hash, parentHash, transactionsRoot, transactions } = found;
    if (typeof hash !== 'string' || !HASH.test(hash) || typeof parentHash !== 'string' || !HASH.test(parentHash)) throw unreadable('gave a block with no hash');
    if (typeof transactionsRoot !== 'string' || !HASH.test(transactionsRoot) || !Array.isArray(transactions)) throw unreadable('did not give a block whole');
    // The header says whether the block holds transactions at all.
    if ((transactions.length === 0) !== (transactionsRoot.toLowerCase() === NO_TRANSACTIONS)) throw unreadable('gave a block with its transactions left out');
    const sent: WholeBlock['sent'] = [];
    for (const one of transactions as Array<Record<string, unknown> | null>) {
      if (one === null || typeof one !== 'object' || typeof one.from !== 'string' || typeof one.hash !== 'string' || !HASH.test(one.hash)) throw unreadable('did not give a block\'s transactions whole');
      if (one.from.toLowerCase() !== wallet) continue;
      // Another kind of transaction from the same wallet: it has no nonce key or no start time.
      if (one.nonceKey === undefined || one.nonceKey === null || one.validAfter === undefined || one.validAfter === null) continue;
      if (quantity(one.nonceKey, 'nonce key') !== EXPIRING_NONCE_KEY) continue;
      sent.push({ hash: one.hash.toLowerCase(), nonce: quantity(one.nonce, 'nonce'), validAfter: quantity(one.validAfter, 'start time') });
    }
    return { number, time: blockTime(found.timestamp), hash: hash.toLowerCase(), parent: parentHash.toLowerCase(), sent };
  }

  /** Read whole the blocks of `numbers` that are not kept yet, and keep them. */
  async function readWhole(numbers: bigint[], wallet: string): Promise<void> {
    const missing = numbers.filter((number) => !kept.has(number));
    if (missing.length === 0) return;
    const given = await rpcEach('eth_getBlockByNumber', missing.map((number) => [`0x${number.toString(16)}`, true]));
    // In order, so that what came before a block that cannot be read is kept.
    missing.forEach((number, at) => {
      kept.set(number, wholeBlock(given[at], number, wallet));
      if (kept.size > KEPT_BLOCKS) kept.delete(kept.keys().next().value!);
    });
  }

  // One search of the blocks at a time, so that an endpoint is not asked
  // for the same blocks twice at once, and not for more than one request at once.
  let line: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = line.then(work, work);
    line = mine.catch(() => {});
    return mine;
  };

  /** Whether `log` is `token` saying it moved something out of `from`, a 32-byte topic. */
  const movedFrom = (log: { address?: unknown; topics?: unknown } | null, token: Hex, from: string) =>
    typeof log?.address === 'string' && log.address.toLowerCase() === token.toLowerCase() && Array.isArray(log.topics) && String(log.topics[0]).toLowerCase() === TRANSFER && String(log.topics[1]).toLowerCase() === from;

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
      const window = await blocksOf(fromTime, toTime, head);
      if (window === undefined) return { chainTime: head.time };
      const { first, last } = window;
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

    searchBlocks: (token, sender, nonce, validAfter, fromTime, toTime) =>
      inTurn(async () => {
        await rightChain();
        const head = await block(network.readAt);
        const window = await blocksOf(fromTime, toTime, head);
        if (window === undefined) return { chainTime: head.time };
        const { first, last } = window;
        if (last - first + 1n > maxWindowBlocks) throw new ChainUnreadable(`the window holds more blocks than are read whole on ${network.name}`);
        const wallet = sender.toLowerCase();
        if (keptFor !== wallet) {
          kept.clear();
          keptFor = wallet;
        }
        const from = pad(wallet as Hex, { size: 32 });
        let before: WholeBlock | undefined;
        for (let start = first; start <= last; start += BigInt(blockBatch)) {
          const numbers: bigint[] = [];
          for (let number = start; number <= last && numbers.length < blockBatch; number += 1n) numbers.push(number);
          await readWhole(numbers, wallet);
          for (const number of numbers) {
            const one = kept.get(number)!;
            // The blocks read are the window's, and one chain: each names the one before it, and none is stamped outside the window.
            if (one.time < fromTime || one.time > toTime || (before !== undefined && (one.parent !== before.hash || one.time < before.time))) {
              kept.delete(number);
              if (before !== undefined) kept.delete(before.number);
              throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave blocks that are not one chain`);
            }
            before = one;
            for (const sent of one.sent) {
              if (sent.nonce !== nonce || sent.validAfter !== BigInt(validAfter)) continue;
              // The payment's own transaction, in a block. Only its receipt says whether it paid.
              const receipt = (await rpc('eth_getTransactionReceipt', [sent.hash])) as { status?: unknown; logs?: unknown } | null;
              if (receipt === null || typeof receipt !== 'object') throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave a block with a transaction it has no receipt for`);
              if (receipt.status !== '0x1' && receipt.status !== '0x0') throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave a receipt that does not say whether the transaction went through`);
              if (receipt.status === '0x1' && !Array.isArray(receipt.logs)) throw new ChainUnreadable(`the RPC endpoint for ${network.name} gave a receipt with no list of logs`);
              if (receipt.status === '0x1' && (receipt.logs as Array<{ address?: unknown; topics?: unknown } | null>).some((log) => movedFrom(log, token, from))) {
                return { transaction: sent.hash as Hex, chainTime: head.time };
              }
            }
          }
        }
        return { chainTime: head.time };
      }),

    transferIn: async (token, sender, nonce, validAfter, transaction) => {
      await rightChain();
      if (typeof transaction !== 'string' || !HASH.test(transaction)) return false;
      const receipt = (await rpc('eth_getTransactionReceipt', [transaction.toLowerCase()])) as { status?: unknown; logs?: unknown } | null;
      if (receipt === null || typeof receipt !== 'object') return false;
      if (receipt.status !== '0x1' || !Array.isArray(receipt.logs)) return false;
      const from = pad(sender.toLowerCase() as Hex, { size: 32 });
      if (!(receipt.logs as Array<{ address?: unknown; topics?: unknown } | null>).some((log) => movedFrom(log, token, from))) return false;
      return isPayment(transaction.toLowerCase(), sender, nonce, validAfter, false);
    },

    balanceOf: async (token, owner) => {
      await rightChain();
      const held = await rpc('eth_call', [{ to: token, data: `${BALANCE_OF}${pad(owner.toLowerCase() as Hex, { size: 32 }).slice(2)}` }, network.readAt]);
      return quantity(held, 'balance');
    },
  };
}
