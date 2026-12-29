/**
 * What the MPP adapter is tested against, all in this process: a Tempo
 * chain with a JSON-RPC endpoint in front of it, and a seller that asks for
 * an MPP charge and takes the credential.
 *
 * Faked: the chain and the seller. Nothing here says how Tempo or any real
 * seller behaves. The chain keeps the rules of Tempo's that the adapter's
 * safety rests on, as its specification states them and as one payment on
 * the test network showed them: a transaction is included only between its
 * two times, only once, and only while its deadline is at most 300 seconds
 * ahead.
 *
 * Real: the HTTP exchange, the headers, the transaction's bytes and both
 * signatures' checks.
 */
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodeAbiParameters, keccak256, pad, type Hex } from 'viem';
import { attributionMemo, EXPIRING_NONCE_KEY, mppNetworkNamed, readSignedTransfer, type MppNetwork, type SignedTransfer } from '../src/index.ts';

export const MODERATO: MppNetwork = mppNetworkNamed('tempo-moderato');
export const NETWORK = MODERATO.id;
export const OUSD = MODERATO.token.address;

export const PATIENT = { httpTimeoutMs: 5000 } as const;
export const IMPATIENT = { httpTimeoutMs: 1000 } as const;

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const TRANSFER_WITH_MEMO = keccak256(new TextEncoder().encode('TransferWithMemo(address,address,uint256,bytes32)'));
const topic = (address: string) => pad(address.toLowerCase() as Hex, { size: 32 });
const hex = (value: number | bigint) => `0x${value.toString(16)}`;
/** The root of a block that holds no transaction. */
const EMPTY_ROOT = '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421';

/** One transaction the chain included. */
export interface Included {
  hash: Hex;
  block: number;
  time: number;
  transfer: SignedTransfer;
  /** Who the token's `Transfer` event names as the receiver: the recipient, or a guard that holds the payment. */
  receiver: string;
  feePayer?: string;
  logs: Array<{ address: string; topics: string[]; data: string; logIndex: number }>;
  /** Set by a test: the transaction reverted. */
  reverted?: boolean;
  /** Set by a test: the wallet that sent the transaction, when it is not the one the transfer is from. */
  sentBy?: string;
}

/** The node's refusal of a transaction, in the node's words. */
export class NodeRefused extends Error {}

/**
 * A Tempo chain, as far as one transfer needs one. Two blocks a second, so
 * that blocks share a timestamp as Tempo's do. Time is this object's `now`
 * and moves only when a test moves it. Every block is final at once.
 */
export class FakeTempo {
  chainId = MODERATO.chainId;
  /** Chain time, in seconds. */
  now = Math.floor(Date.now() / 1000);
  readonly genesis = this.now - 5000;
  /** Every transaction included, in order. */
  readonly included: Included[] = [];
  /** What a wallet holds, lower case. A wallet not named holds `balance`. */
  readonly balances = new Map<string, bigint>();
  balance = 10n ** 12n;
  /** The largest span of blocks one log search may cover. */
  maxLogSpan = MODERATO.logRange;
  /** RPC methods that fail while named here. */
  readonly failing = new Set<string>();
  /** Transactions the node says it does not have, though its logs name them. */
  readonly missing = new Set<string>();
  /** What the node says of a transaction's receipt, when a test wants it wrong: `null` for no receipt at all, or a status that is neither of the two. */
  readonly receipts = new Map<string, string | null>();
  /**
   * The ways a node can be wrong about what is on the chain without saying
   * so. Each is set by a test.
   *
   *   silentLogs   every log search is answered with an empty list, as a node
   *                does that is behind the block asked about, or has let go of its logs
   *   wholeBlocksTo  whole blocks above this number are answered as not there (`null`)
   *   hollow       whole blocks come with no transactions, under the root of the ones they had
   *   hashesOnly   whole blocks come with the hashes of their transactions only
   *   millis       block times are given in milliseconds
   *   noBatches    a batch of calls is refused
   */
  silentLogs = false;
  wholeBlocksTo: number | undefined;
  hollow = false;
  hashesOnly = false;
  millis = false;
  noBatches = false;
  /** Whole blocks that fail to be read, by number. */
  readonly unreadableBlocks = new Set<number>();
  /** Blocks that name a parent other than the block before them, by number: a node on another chain. */
  readonly strays = new Set<number>();
  /** Blocks that come, when read whole, with a later time than the one their header alone is given with, by number. */
  readonly lateBlocks = new Set<number>();
  readonly requests: Array<{ method: string; params: unknown[] }> = [];
  /** Sender-signed bytes already included, as the replay set holds them. */
  private readonly seen = new Set<string>();
  private server?: Server;
  url = '';

  get head(): number {
    return (this.now - this.genesis) * 2 + 1;
  }

  timeOf(block: number): number {
    return this.genesis + Math.floor(block / 2);
  }

  count(method: string): number {
    return this.requests.filter((request) => request.method === method).length;
  }

  /** How many blocks were read whole, with their transactions. */
  get wholeBlocksRead(): number {
    return this.requests.filter((request) => request.method === 'eth_getBlockByNumber' && request.params[1] === true).length;
  }

  /** Every knob for a node that is wrong, back to a node that is right. */
  honest(): void {
    this.silentLogs = false;
    this.wholeBlocksTo = undefined;
    this.hollow = false;
    this.hashesOnly = false;
    this.millis = false;
    this.noBatches = false;
    this.unreadableBlocks.clear();
    this.strays.clear();
    this.lateBlocks.clear();
  }

  /** A transaction as the node gives it, by its hash or in its block. */
  private shown(entry: Included): Record<string, unknown> {
    const { transfer } = entry;
    return {
      hash: entry.hash,
      type: '0x76',
      blockNumber: hex(entry.block),
      from: (entry.sentBy ?? transfer.from).toLowerCase(),
      nonceKey: hex(EXPIRING_NONCE_KEY),
      nonce: hex(transfer.nonce),
      validBefore: hex(transfer.validBefore),
      validAfter: transfer.validAfter === undefined ? null : hex(transfer.validAfter),
      feeToken: transfer.feeToken ?? null,
      calls: [{ to: OUSD, value: '0x0', input: '0x' }],
    };
  }

  held(wallet: string): bigint {
    return this.balances.get(wallet.toLowerCase()) ?? this.balance;
  }

  /**
   * Include one buyer-signed transfer, as the chain would once a fee payer
   * had signed it too (`feePayer`), or as it stands when the buyer pays the
   * fee. Throws `NodeRefused` where Tempo would refuse it.
   */
  async include(serialized: Hex, options: { feePayer?: string; heldBy?: string } = {}): Promise<Included> {
    const transfer = await readSignedTransfer(MODERATO, serialized);
    if (transfer.form === 'sponsored' && !options.feePayer) throw new NodeRefused('a transaction with no fee token and no fee payer is not valid');
    if (transfer.validBefore <= this.now) throw new NodeRefused("'valid_before' has passed");
    if (transfer.validBefore - this.now < 3) throw new NodeRefused("'valid_before' is too close to current time");
    if (transfer.validBefore > this.now + 300) throw new NodeRefused("'valid_before' is too far in the future");
    if (transfer.validAfter !== undefined && transfer.validAfter > this.now) throw new NodeRefused("'valid_after' has not been reached");
    const replay = `${transfer.signingHash}:${transfer.from.toLowerCase()}`;
    if (this.seen.has(replay)) throw new NodeRefused('expiring nonce transaction already included');
    const fee = transfer.form === 'self-paid' ? (transfer.gasLimit * transfer.maxFeePerGas) / 10n ** 12n : 0n;
    const from = transfer.from.toLowerCase();
    if (this.held(from) < transfer.value + fee) throw new NodeRefused('insufficient balance');

    this.seen.add(replay);
    const receiver = (options.heldBy ?? transfer.to).toLowerCase();
    this.balances.set(from, this.held(from) - transfer.value - fee);
    this.balances.set(receiver, this.held(receiver) + transfer.value);
    const amount = encodeAbiParameters([{ type: 'uint256' }], [transfer.value]);
    const logs = [{ address: OUSD, topics: [TRANSFER, topic(from), topic(receiver)], data: amount, logIndex: 0 }];
    // A payment a receive policy holds goes to a guard, and the memo event is not emitted.
    if (transfer.memo !== undefined && options.heldBy === undefined) {
      logs.push({ address: OUSD, topics: [TRANSFER_WITH_MEMO, topic(from), topic(receiver), transfer.memo], data: amount, logIndex: 1 });
    }
    if (fee > 0n) {
      logs.push({ address: OUSD, topics: [TRANSFER, topic(from), topic('0xfeec000000000000000000000000000000000000')], data: encodeAbiParameters([{ type: 'uint256' }], [fee]), logIndex: logs.length });
    }
    const included: Included = {
      hash: keccak256(`${serialized}${(options.feePayer ?? '0x').slice(2)}` as Hex),
      block: this.head,
      time: this.now,
      transfer,
      receiver,
      ...(options.feePayer ? { feePayer: options.feePayer.toLowerCase() } : {}),
      logs,
    };
    this.included.push(included);
    return included;
  }

  private transaction(hash: unknown): Included | undefined {
    if (this.missing.has(String(hash).toLowerCase())) return undefined;
    return this.included.find((entry) => entry.hash === String(hash).toLowerCase());
  }

  private blockOf(tag: unknown): number | undefined {
    if (tag === 'latest' || tag === 'finalized' || tag === 'safe') return this.head;
    const number = Number(BigInt(String(tag)));
    return number <= this.head ? number : undefined;
  }

  private answer(method: string, params: unknown[]): unknown {
    switch (method) {
      case 'eth_chainId':
        return hex(this.chainId);
      case 'eth_blockNumber':
        return hex(this.head);
      case 'eth_getBlockByNumber': {
        const number = this.blockOf(params[0]);
        if (number === undefined) return null;
        const header = {
          number: hex(number),
          timestamp: hex((this.timeOf(number) + (params[1] === true && this.lateBlocks.has(number) ? 86_400 : 0)) * (this.millis ? 1000 : 1)),
          hash: keccak256(hex(number) as Hex),
          parentHash: keccak256(hex(this.strays.has(number) ? number + 7 : Math.max(number - 1, 0)) as Hex),
        };
        if (params[1] !== true) return header;
        // The whole block, with its transactions.
        if (this.unreadableBlocks.has(number)) throw new Error('the node is unwell');
        if (this.wholeBlocksTo !== undefined && number > this.wholeBlocksTo) return null;
        const held = this.included.filter((entry) => entry.block === number);
        const transactionsRoot = held.length === 0 ? EMPTY_ROOT : keccak256(`0x${held.map((entry) => entry.hash.slice(2)).join('')}` as Hex);
        const transactions = this.hollow ? [] : this.hashesOnly ? held.map((entry) => entry.hash) : held.map((entry) => this.shown(entry));
        return { ...header, transactionsRoot, transactions };
      }
      case 'eth_getLogs': {
        const filter = params[0] as { address?: string; topics?: Array<string | null>; fromBlock: string; toBlock: string };
        const from = Number(BigInt(filter.fromBlock));
        const to = Number(BigInt(filter.toBlock));
        if (to - from + 1 > this.maxLogSpan) throw new Error('query exceeds max block range');
        if (to > this.head) throw new Error('block range extends beyond current head block');
        if (this.silentLogs) return [];
        const found: unknown[] = [];
        for (const entry of this.included) {
          if (entry.block < from || entry.block > to) continue;
          for (const log of entry.logs) {
            if (filter.address && filter.address.toLowerCase() !== log.address.toLowerCase()) continue;
            if ((filter.topics ?? []).some((wanted, index) => wanted !== null && wanted.toLowerCase() !== log.topics[index]?.toLowerCase())) continue;
            found.push({ ...log, logIndex: hex(log.logIndex), blockNumber: hex(entry.block), transactionHash: entry.hash, removed: false });
          }
        }
        return found;
      }
      case 'eth_getTransactionByHash': {
        const entry = this.transaction(params[0]);
        return entry ? this.shown(entry) : null;
      }
      case 'eth_getTransactionReceipt': {
        const entry = this.transaction(params[0]);
        if (!entry) return null;
        const said = this.receipts.get(entry.hash);
        if (said === null) return null;
        return {
          transactionHash: entry.hash,
          blockNumber: hex(entry.block),
          status: said ?? (entry.reverted ? '0x0' : '0x1'),
          from: (entry.sentBy ?? entry.transfer.from).toLowerCase(),
          logs: entry.logs.map((log) => ({ ...log, logIndex: hex(log.logIndex), blockNumber: hex(entry.block), transactionHash: entry.hash })),
        };
      }
      case 'eth_call': {
        // balanceOf(address), and nothing else.
        const call = params[0] as { to?: string; data?: string };
        const data = String(call.data ?? '');
        if (!data.startsWith('0x70a08231') || String(call.to).toLowerCase() !== OUSD.toLowerCase()) throw new Error('execution reverted');
        return encodeAbiParameters([{ type: 'uint256' }], [this.held(`0x${data.slice(-40)}`)]);
      }
      default:
        throw new Error(`the method ${method} does not exist`);
    }
  }

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        type Call = { id: number; method: string; params: unknown[] };
        const one = ({ id, method, params }: Call): unknown => {
          this.requests.push({ method, params });
          try {
            if (this.failing.has(method)) throw new Error('the node is unwell');
            return { jsonrpc: '2.0', id, result: this.answer(method, params ?? []) };
          } catch (error) {
            return { jsonrpc: '2.0', id, error: { code: -32000, message: (error as Error).message } };
          }
        };
        const asked = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Call | Call[];
        // Several calls in one request are answered in one, unless this node takes none.
        const body = !Array.isArray(asked) ? one(asked) : this.noBatches ? { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch requests are not supported' } } : asked.map(one);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      });
    });
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

// ---- The seller -------------------------------------------------------------------------

const b64url = (value: string | Uint8Array) => Buffer.from(value).toString('base64url');

/**
 * What the seller does with a credential.
 *
 *   ok                     includes the transfer and answers with the resource and a receipt
 *   hang_after_broadcast   includes the transfer and never answers
 *   hang_before_broadcast  never answers, and includes nothing
 *   drop_after_broadcast   includes the transfer and closes the connection
 *   refuse                 answers 402 with a problem and a new challenge, and includes nothing
 *   unknown_after          includes the transfer and answers 402 `payment-outcome-unknown`, which invites a retry
 *   error_after            includes the transfer and answers 500
 *   no_receipt             includes the transfer and answers 200 with no receipt
 *   lie                    answers 200 with a receipt for a transaction that does not exist
 *   flood                  answers 402 with a problem document that never ends, as fast as it is read
 *   trickle                answers 402 with a problem document that never ends, a few bytes at a time
 *   flood_with_receipt     includes the transfer and answers 500 with a receipt and a body that never ends
 */
export type SellerMode = 'ok' | 'hang_after_broadcast' | 'hang_before_broadcast' | 'drop_after_broadcast' | 'refuse' | 'unknown_after' | 'error_after' | 'no_receipt' | 'lie' | 'flood' | 'trickle' | 'flood_with_receipt';

export interface PaidRoute {
  path: string;
  /** The price, in the token's smallest unit. */
  amount: string;
  recipient: string;
  body: unknown;
  method?: 'GET' | 'POST';
  /** What the challenge's request says of the fee. Default: the seller pays it. */
  feePayer?: boolean;
  /** Any of these replaces what the request would say. */
  chainId?: number;
  currency?: string;
  memo?: string;
  splits?: unknown;
  supportedModes?: string[];
  /** Seconds a challenge stays good for. Default 300. */
  expiresIn?: number;
  /** Leave `expires` out of the challenge. */
  noExpiry?: boolean;
  /** Ask for the credential in `Payment-Authorization`. */
  alternateHeader?: boolean;
  /** A value for the challenge's `header` parameter other than the one the specification allows. */
  headerValue?: string;
  /** Other challenges in the same answer, written before this route's own. */
  before?: string[];
  /** Replaces the whole `WWW-Authenticate` value. */
  rawChallenge?: string;
  /** Replaces the digest a POST's challenge carries. */
  digest?: string;
  /** Anything else to put in the request object. */
  extra?: Record<string, unknown>;
}

export interface MppSeller {
  origin: string;
  realm: string;
  /** The wallet that signs as the fee payer. */
  feePayer: string;
  mode: SellerMode;
  /** Unpaid requests answered with a challenge. */
  challenges: number;
  /** Requests that carried a credential. */
  credentials: number;
  /** Transfers this seller had included. */
  broadcasts: number;
  /** For the answers that never end: the bytes written so far, and whether the buyer has closed the connection. */
  poured: number;
  pourClosed: boolean;
  /** Why the last credential was refused before any broadcast. */
  lastRefusal?: string;
  /** The last credential, decoded. */
  lastCredential?: { challenge: Record<string, string>; payload: { type: string; signature: Hex }; source?: string };
  /** The headers of the last request that carried a credential. */
  lastHeaders?: IncomingMessage['headers'];
  /** The body of the last request that carried a credential. */
  lastBody?: Buffer;
  /** The HTTP server, for a caller that cuts its connections. */
  server: Server;
  /** Asked once a credential has passed every check: a mode for this one credential, or nothing for the seller's own. */
  beforeBroadcast?: () => SellerMode | undefined;
  /** Told once a transfer is on the chain, before anything is answered. `drop` closes every connection in place of an answer. */
  afterBroadcast?: (included: Included) => Promise<'answer' | 'drop'>;
  close(): void;
}

const quote = (value: string) => `"${value.replace(/([\\"])/g, '\\$1')}"`;

/** A seller that charges over MPP on the fake chain. It checks a credential as the charge specification tells a server to. */
export async function startMppSeller(chain: FakeTempo, routes: PaidRoute[], realm = 'shop.anchor.test'): Promise<MppSeller> {
  const secret = randomBytes(32);
  const feePayer = `0x${'fe'.repeat(20)}`;
  const hanging = new Set<ServerResponse>();
  const bind = (params: Record<string, string | undefined>) =>
    createHmac('sha256', secret)
      .update([params.realm, params.method, params.intent, params.request, params.expires ?? '', params.digest ?? '', params.opaque ?? '', params.header ?? ''].join('|'))
      .digest('base64url');

  const challengeFor = (route: PaidRoute, body: Buffer): string => {
    if (route.rawChallenge !== undefined) return route.rawChallenge;
    const request = b64url(
      JSON.stringify({
        amount: route.amount,
        currency: route.currency ?? OUSD,
        recipient: route.recipient,
        methodDetails: {
          chainId: route.chainId ?? chain.chainId,
          feePayer: route.feePayer ?? true,
          ...(route.memo === undefined ? {} : { memo: route.memo }),
          ...(route.splits === undefined ? {} : { splits: route.splits }),
          ...(route.supportedModes === undefined ? {} : { supportedModes: route.supportedModes }),
        },
        ...route.extra,
      }),
    );
    const params: Record<string, string | undefined> = {
      realm,
      method: 'tempo',
      intent: 'charge',
      request,
      expires: route.noExpiry ? undefined : new Date((chain.now + (route.expiresIn ?? 300)) * 1000).toISOString(),
      digest: route.method === 'POST' ? (route.digest ?? `sha-256=:${createHash('sha256').update(body).digest('base64')}:`) : undefined,
      header: route.headerValue ?? (route.alternateHeader ? 'Payment-Authorization' : undefined),
    };
    const written = Object.entries({ id: bind(params), ...params })
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `${name}=${quote(value as string)}`)
      .join(', ');
    return [...(route.before ?? []), `Payment ${written}`].join(', ');
  };

  const seller: MppSeller = {
    origin: '',
    realm,
    feePayer,
    mode: 'ok',
    poured: 0,
    pourClosed: false,
    challenges: 0,
    credentials: 0,
    broadcasts: 0,
    server: undefined as unknown as Server,
    close: () => {
      for (const response of hanging) response.destroy();
      server.closeAllConnections();
      server.close();
    },
  };

  /** A body that goes on for as long as the other side reads it. */
  const pour = (response: ServerResponse, status: number, headers: Record<string, string>, slowly: boolean) => {
    seller.poured = 0;
    seller.pourClosed = false;
    response.writeHead(status, headers);
    const chunk = Buffer.alloc(slowly ? 16 : 256 * 1024, 0x20);
    let timer: NodeJS.Timeout | undefined;
    const more = () => {
      while (!seller.pourClosed) {
        seller.poured += chunk.length;
        if (slowly) return void (timer = setTimeout(() => response.write(chunk, more), 50));
        if (!response.write(chunk)) return void response.once('drain', more);
      }
    };
    response.on('close', () => {
      seller.pourClosed = true;
      clearTimeout(timer);
    });
    more();
  };

  const problem = (response: ServerResponse, route: PaidRoute, body: Buffer, status: number, type: string, detail: string) => {
    response.writeHead(status, {
      'content-type': 'application/problem+json',
      'cache-control': 'no-store',
      ...(status === 402 ? { 'www-authenticate': challengeFor(route, body) } : {}),
    });
    response.end(JSON.stringify({ type: `https://paymentauth.org/problems/${type}`, title: type, status, detail }));
  };

  const handle = async (request: IncomingMessage, response: ServerResponse, body: Buffer) => {
    const route = routes.find((candidate) => candidate.path === new URL(request.url ?? '/', 'http://x').pathname);
    if (!route) return void response.writeHead(404).end();
    if ((route.method ?? 'GET') !== request.method) return void response.writeHead(405).end();

    const field = route.alternateHeader ? 'payment-authorization' : 'authorization';
    const sent = request.headers[field];
    if (typeof sent !== 'string' || !/^Payment\s+/i.test(sent)) {
      seller.challenges += 1;
      response.writeHead(402, { 'www-authenticate': challengeFor(route, body), 'cache-control': 'no-store', 'content-type': 'application/json' });
      return void response.end(JSON.stringify({ error: 'payment required' }));
    }

    seller.credentials += 1;
    seller.lastHeaders = request.headers;
    seller.lastBody = body;
    const refuse = (why: string) => {
      seller.lastRefusal = why;
      problem(response, route, body, 402, 'verification-failed', why);
    };
    let credential: NonNullable<MppSeller['lastCredential']>;
    try {
      const text = sent.replace(/^Payment\s+/i, '');
      if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('not base64url without padding');
      credential = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    } catch {
      return refuse('the credential is not base64url JSON');
    }
    seller.lastCredential = credential;
    const echoed = credential.challenge ?? {};
    if (echoed.id !== bind(echoed)) return refuse('the challenge was not issued here, or was changed');
    if (echoed.expires !== undefined && Date.parse(echoed.expires) <= chain.now * 1000) return refuse('the challenge has expired');
    if (echoed.digest !== undefined && echoed.digest !== `sha-256=:${createHash('sha256').update(body).digest('base64')}:`) return refuse('the body is not the one the challenge was for');
    if (credential.payload?.type !== 'transaction') return refuse('only a transaction is taken');
    const asked = JSON.parse(Buffer.from(echoed.request, 'base64url').toString('utf8')) as { amount: string; recipient: string; methodDetails: { feePayer?: boolean; memo?: string } };

    let transfer: SignedTransfer;
    try {
      transfer = await readSignedTransfer(MODERATO, credential.payload.signature);
    } catch (error) {
      return refuse(`not a transfer this seller takes: ${(error as Error).message}`);
    }
    if (transfer.to.toLowerCase() !== asked.recipient.toLowerCase()) return refuse('the transfer is to another recipient');
    if (transfer.value !== BigInt(asked.amount)) return refuse('the transfer is of another amount');
    const memo = asked.methodDetails.memo ?? attributionMemo(realm, echoed.id);
    if (transfer.memo?.toLowerCase() !== memo.toLowerCase()) return refuse('the transfer does not carry the memo');
    if ((asked.methodDetails.feePayer === true) !== (transfer.form === 'sponsored')) return refuse('the transaction is not in the form the challenge asks for');
    if (transfer.validBefore - chain.now < 15) return refuse('the transaction expires too soon');
    if (echoed.expires !== undefined && transfer.validBefore * 1000 > Date.parse(echoed.expires)) return refuse('the transaction outlives the challenge');
    if (credential.source !== undefined && credential.source.toLowerCase() !== `did:pkh:eip155:${chain.chainId}:${transfer.from}`.toLowerCase()) return refuse('the source is not the wallet that signed');

    const mode = seller.beforeBroadcast?.() ?? seller.mode;
    if (mode === 'refuse') return refuse('the seller refuses this payment');
    if (mode === 'hang_before_broadcast') return void hanging.add(response);
    if (mode === 'flood' || mode === 'trickle') return pour(response, 402, { 'content-type': 'application/problem+json' }, mode === 'trickle');
    if (mode === 'lie') {
      const receipt = { method: 'tempo', status: 'success', timestamp: new Date(chain.now * 1000).toISOString(), reference: `0x${'ab'.repeat(32)}` };
      response.writeHead(200, { 'content-type': 'application/json', 'payment-receipt': b64url(JSON.stringify(receipt)) });
      return void response.end(JSON.stringify(route.body));
    }

    let included: Included;
    try {
      included = await chain.include(credential.payload.signature, transfer.form === 'sponsored' ? { feePayer } : {});
    } catch (error) {
      return problem(response, route, body, 500, 'internal-payment-error', (error as Error).message);
    }
    seller.broadcasts += 1;
    if ((await seller.afterBroadcast?.(included)) === 'drop') return void server.closeAllConnections();
    if (mode === 'hang_after_broadcast') return void hanging.add(response);
    if (mode === 'drop_after_broadcast') return void response.destroy();
    if (mode === 'unknown_after') return problem(response, route, body, 402, 'payment-outcome-unknown', 'the outcome is not known; send the same credential again');
    if (mode === 'error_after') return problem(response, route, body, 500, 'internal-payment-error', 'something went wrong');
    if (mode === 'flood_with_receipt') {
      const told = { method: 'tempo', status: 'success', timestamp: new Date(included.time * 1000).toISOString(), reference: included.hash };
      return pour(response, 500, { 'content-type': 'text/plain', 'payment-receipt': b64url(JSON.stringify(told)) }, false);
    }
    // One field the specification does not list, as the reference seller sends one.
    const receipt = { method: 'tempo', status: 'success', timestamp: new Date(included.time * 1000).toISOString(), reference: included.hash, fundingCurrency: OUSD };
    response.writeHead(200, { 'content-type': 'application/json', ...(mode === 'no_receipt' ? {} : { 'payment-receipt': b64url(JSON.stringify(receipt)) }) });
    response.end(JSON.stringify(route.body));
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      handle(request, response, Buffer.concat(chunks)).catch((error) => {
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' });
        response.end(`the fake seller threw: ${(error as Error).message}`);
      });
    });
  });
  seller.server = server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  seller.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return seller;
}
