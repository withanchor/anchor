/**
 * A world for the seller's MPP tests, all of it in this process: the buyer
 * of mpp-buyer.ts, and a Tempo chain that can be told to misbehave.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readSignedTransfer } from '@withanchor/mpp';
import { keccak256 } from 'viem';
import { RpcRefused, RpcUnreachable, TRANSFER_TOPIC, type BlockTag, type TempoReader, type TempoReceipt } from '../src/tempo-rpc.ts';
import { OUSD, TEMPO } from './mpp-buyer.ts';

export * from './mpp-buyer.ts';

type Hex = `0x${string}`;
const word = (value: bigint) => value.toString(16).padStart(64, '0');

/** What the chain does with the next transaction it is sent. */
export type SendMode =
  /** Taken and put in a block, its transfer made. */
  | 'include'
  /** Taken and put in a block, and its execution fails: a receipt with no transfer. */
  | 'include-failed'
  /** Taken and put in a block, and the transfer goes to another address than the one asked for. */
  | 'include-elsewhere'
  /** Taken into the pool and never put in a block. */
  | 'accept-only'
  /** Refused by the endpoint, with an error. Not taken. */
  | 'reject'
  /** The endpoint cannot be reached. Not taken. */
  | 'unreachable'
  /** Taken and put in a block, and the endpoint's answer is lost. */
  | 'include-then-unreachable'
  /** Taken and put in a block, and the endpoint never answers. */
  | 'include-then-hang'
  /** Taken and put in a block, and the endpoint names another transaction. */
  | 'wrong-hash';

interface Included {
  from: Hex;
  to: Hex;
  value: bigint;
  block: number;
  success: boolean;
  logIndex: number;
  /** The memo of a `transferWithMemo`. */
  memo?: Hex;
}

/** `TransferWithMemo(address indexed from, address indexed to, uint256 amount, bytes32 indexed memo)`, as a TIP-20 token logs it beside `Transfer`. */
export const TRANSFER_WITH_MEMO_TOPIC = '0x57bc7354aa85aed339e000bccffabbc529466af35f0772c8f8ee1145927de7f0';

/**
 * A Tempo chain, in memory. `reader` is what a proxy is given. A read at
 * the finalised block sees a block only once `finalise()` has been called
 * after it. Everything asked of it is counted in `asked`.
 */
export class FakeTempo {
  /** Chain time, in seconds. Default: this machine's clock, plus `ahead`. */
  ahead = 0;
  mode: SendMode = 'include';
  /** Payers whose transfer the endpoint says would fail. */
  readonly poor = new Set<string>();
  /** When set, every read and every send fails as unreachable. */
  down = false;
  /** When set, receipts at the latest block are not shown, as an endpoint that is behind. */
  hideLatest = false;
  /** What `eth_chainId` answers. */
  chainIdAnswer = TEMPO.chainId;
  readonly asked: string[] = [];
  /** Every raw transaction the chain was sent, in order. */
  readonly sent: Hex[] = [];
  /** Run just before a send is answered: a test stops the proxy here. */
  onSend: (() => void | Promise<void>) | undefined;
  /** Run before anything asked is answered, with what was asked (`receipt@latest`, `send`): a test stops the proxy here. */
  onAsk: ((what: string) => void | Promise<void>) | undefined;
  readonly #included = new Map<string, Included>();
  /** What each included transaction's sender signed -> its hash. Tempo takes one signed expiring transaction once, whatever signature it comes under. */
  readonly #signed = new Map<string, string>();
  readonly #pool = new Set<string>();
  #block = 100;
  #finalised = 100;
  #logs = 0;

  time(): number {
    return Math.floor(Date.now() / 1000) + this.ahead;
  }

  /** Every block so far is final. */
  finalise(): void {
    this.#finalised = this.#block;
  }

  /** Put a transaction in a block without the proxy: someone else sent the buyer's transaction. */
  async includeDirectly(raw: Hex): Promise<void> {
    await this.#include(raw, true, false);
  }

  includes(hash: string): boolean {
    return this.#included.has(hash.toLowerCase());
  }

  /** The chain no longer has a transaction it had: the block it was in was replaced before it was final. */
  forget(hash: string): void {
    this.#included.delete(hash.toLowerCase());
    for (const [signed, held] of this.#signed) if (held === hash.toLowerCase()) this.#signed.delete(signed);
  }

  async #include(raw: Hex, success: boolean, elsewhere: boolean): Promise<Hex> {
    const transfer = await readSignedTransfer(TEMPO, raw);
    const hash = transfer.hash.toLowerCase() as Hex;
    const before = this.#signed.get(transfer.signingHash.toLowerCase());
    if (before !== undefined && before !== hash) throw new RpcRefused(-32000, 'this transaction was included already, under another signature');
    this.#signed.set(transfer.signingHash.toLowerCase(), hash);
    if (!this.#included.has(hash)) {
      this.#block += 1;
      this.#included.set(hash, { from: transfer.from, to: elsewhere ? '0x00000000000000000000000000000000000000ee' : transfer.to, value: transfer.value, block: this.#block, success, logIndex: this.#logs, ...(transfer.memo ? { memo: transfer.memo } : {}) });
      this.#logs += 2;
    }
    return hash;
  }

  #reader(): TempoReader {
    const ask = async (what: string, tag?: BlockTag) => {
      const named = tag ? `${what}@${tag}` : what;
      this.asked.push(named);
      await this.onAsk?.(named);
      if (this.down) throw new RpcUnreachable(`${what}: the endpoint could not be reached`);
    };
    return {
      chainId: async () => {
        await ask('chainId');
        return this.chainIdAnswer;
      },
      blockTime: async (tag) => {
        await ask('blockTime', tag);
        return this.time();
      },
      receipt: async (transaction, at): Promise<TempoReceipt | 'no_receipt'> => {
        await ask('receipt', at);
        const found = this.#included.get(transaction.toLowerCase());
        if (!found) return 'no_receipt';
        if (at === 'finalized' && found.block > this.#finalised) return 'no_receipt';
        if (at === 'latest' && this.hideLatest) return 'no_receipt';
        const topic = (address: string) => `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;
        return {
          success: found.success,
          block: found.block,
          // As on the chain: a transfer with a memo logs `Transfer` and then `TransferWithMemo`.
          logs: found.success
            ? [
                { address: OUSD, topics: [TRANSFER_TOPIC, topic(found.from), topic(found.to)], data: `0x${word(found.value)}`, logIndex: found.logIndex },
                ...(found.memo ? [{ address: OUSD, topics: [TRANSFER_WITH_MEMO_TOPIC, topic(found.from), topic(found.to), found.memo], data: `0x${word(found.value)}`, logIndex: found.logIndex + 1 }] : []),
              ]
            : [],
        };
      },
      wouldSucceed: async (from) => {
        await ask('wouldSucceed');
        return !this.poor.has(from.toLowerCase());
      },
      send: async (raw) => {
        await ask('send');
        this.sent.push(raw);
        const hash = keccak256(raw).toLowerCase() as Hex;
        const mode = this.mode;
        if (mode === 'unreachable') throw new RpcUnreachable('eth_sendRawTransaction: the endpoint could not be reached');
        if (mode === 'reject') throw new RpcRefused(-32000, 'the transaction was refused');
        if (this.#included.has(hash) || this.#pool.has(hash)) throw new RpcRefused(-32000, 'already known');
        if (mode === 'accept-only') this.#pool.add(hash);
        else await this.#include(raw, mode !== 'include-failed', mode === 'include-elsewhere');
        await this.onSend?.();
        if (mode === 'include-then-unreachable') throw new RpcUnreachable('eth_sendRawTransaction: no answer in time');
        if (mode === 'include-then-hang') return new Promise<string>(() => {});
        if (mode === 'wrong-hash') return `0x${'ab'.repeat(32)}`;
        return hash;
      },
    };
  }

  readonly reader: TempoReader = this.#reader();

  /** How often the chain was sent a transaction. */
  get sends(): number {
    return this.sent.length;
  }
}

/**
 * The same chain behind a JSON-RPC endpoint, for a client that brings its
 * own reader. `methods` adds or replaces what a method answers.
 */
export async function serveTempo(chain: FakeTempo, methods: Record<string, (params: unknown[]) => unknown | Promise<unknown>> = {}): Promise<{ url: string; server: Server; calls: string[]; close(): Promise<void> }> {
  const calls: string[] = [];
  const hex = (n: number | bigint) => `0x${BigInt(n).toString(16)}`;
  const answer = async (method: string, params: unknown[]): Promise<unknown> => {
    calls.push(method);
    if (methods[method]) return methods[method]!(params);
    switch (method) {
      case 'eth_chainId':
        return hex(await chain.reader.chainId());
      case 'eth_getBlockByNumber':
        return { number: hex(1000), timestamp: hex(await chain.reader.blockTime(params[0] === 'finalized' ? 'finalized' : 'latest')), baseFeePerGas: hex(1_000_000_000) };
      case 'eth_getTransactionReceipt': {
        const hash = params[0] as Hex;
        const found = await chain.reader.receipt(hash, 'latest');
        if (found === 'no_receipt') return null;
        return { transactionHash: hash, blockNumber: hex(found.block), status: found.success ? '0x1' : '0x0', logs: found.logs.map((log) => ({ ...log, logIndex: hex(log.logIndex) })) };
      }
      case 'eth_call': {
        const call = params[0] as { from?: Hex; to: Hex; data: Hex };
        if (call.from && !(await chain.reader.wouldSucceed(call.from, call.to, call.data))) throw new RpcRefused(3, 'execution reverted');
        return `0x${'0'.repeat(63)}1`;
      }
      case 'eth_sendRawTransaction':
        return chain.reader.send(params[0] as Hex);
      default:
        throw new RpcRefused(-32601, `the method ${method} does not exist`);
    }
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      let id: unknown = null;
      try {
        const asked = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        id = asked.id;
        const result = await answer(asked.method, asked.params ?? []);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch (error) {
        if (error instanceof RpcUnreachable) return res.destroy();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: error instanceof RpcRefused ? error.code : -32603, message: (error as Error).message } }));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
