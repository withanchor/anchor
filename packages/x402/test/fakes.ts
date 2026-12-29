/**
 * Test doubles shared by the offline tests: a fake chain, a fake facilitator
 * and the OFFICIAL seller middleware (@x402/express) on localhost.
 *
 * Real when these are used: the HTTP exchange, the official seller SDK's
 * parsing and header handling, EIP-712 signature verification.
 *
 * Faked: the facilitator and the chain. No network is touched. Nothing here
 * says how x402.org or Base Sepolia actually behave.
 *
 * Other packages import this as `@withanchor/x402/testing`. It needs the
 * repository's dev dependencies and is not part of the adapter.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware } from '@x402/express';
import express, { type Response as SellerResponse } from 'express';
import { toEventSelector, verifyTypedData } from 'viem';
import { AUTHORIZATION_TYPES, type ChainReader, type TransferReceived } from '../src/index.ts';

export const NETWORK = 'eip155:84532';
export const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
/** Base mainnet. Only ever named here so a seller can offer a network the buyer does not use. */
export const OTHER_NETWORK = 'eip155:8453';

/**
 * HTTP timeouts for the adapters these tests build. PATIENT is the default:
 * long enough that a busy machine never turns an ordinary local request into
 * a timeout. IMPATIENT is for the tests in which the seller is made to hang
 * and the timeout is the thing under test; it keeps them quick.
 */
/** A made-up endpoint address with a made-up key in it, for errors that quote one. */
export const FAKE_RPC_URL = 'https://rpc.example/v2/MADE-UP-ACCESS-KEY-0123456789';
export const PATIENT = { httpTimeoutMs: 5000 } as const;
export const IMPATIENT = { httpTimeoutMs: 1000 } as const;

export type Auth = { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };

/** Stands in for the token contract: one use per nonce, nothing after expiry. */
export class FakeChain implements ChainReader {
  now = Math.floor(Date.now() / 1000);
  readonly used = new Set<string>();
  /** nonce key -> the transaction that used it, and the chain time it landed. */
  readonly settlements = new Map<string, { hash: string; at: number }>();
  /** transaction -> the authorisation it executed, as the token contract would log it. */
  readonly executed = new Map<string, Auth>();
  /** How often a receipt was read for a transfer (`transferIn`), and whether that read fails. */
  transferLookups = 0;
  transferLookupFails = false;
  /**
   * transaction -> the transfer it made, as `transferTo` finds it: one made
   * with an authorisation (`execute`) and a plain one (`transfer`) alike.
   * A transfer that names no token is of the fake's one token, whichever is asked for.
   */
  readonly received = new Map<string, { from: string; to: string; value: string; token?: string; at: number; block: number; logIndex: number }>();
  /** Transactions that are mined and not yet final: `transferTo` has no receipt for them. */
  readonly notFinal = new Set<string>();
  /** How often a refund's transfer was looked for (`transferTo`), and whether that read fails. */
  transferToLookups = 0;
  transferToFails = false;
  transfers = 0;
  logLookups = 0;
  logLookupFails = false;
  /** How often one transaction's receipt was read, and whether that read fails. */
  receiptLookups = 0;
  receiptLookupFails = false;
  /** What every wallet holds, in the token's smallest unit. Plenty, unless a test says otherwise. */
  balance = 10n ** 30n;
  balanceReads = 0;
  /** How the balance read goes wrong, when a test wants it to. */
  balanceRead: 'ok' | 'fails' | 'hangs' = 'ok';
  private key = (authorizer: string, nonce: string) => `${authorizer.toLowerCase()}:${nonce.toLowerCase()}`;

  async balanceOf(_token: string, _owner: string): Promise<bigint> {
    this.balanceReads += 1;
    if (this.balanceRead === 'fails') throw new Error('rpc: eth_call unavailable');
    if (this.balanceRead === 'hangs') return new Promise<never>(() => {});
    return this.balance;
  }

  execute(auth: Auth): string {
    if (this.used.has(this.key(auth.from, auth.nonce))) throw new Error('authorization is used');
    if (this.now >= Number(auth.validBefore)) throw new Error('authorization is expired');
    this.used.add(this.key(auth.from, auth.nonce));
    this.transfers += 1;
    const hash = `0x${this.transfers.toString(16).padStart(64, 'c')}`;
    this.settlements.set(this.key(auth.from, auth.nonce), { hash, at: this.now });
    this.executed.set(hash, { ...auth });
    // As USDC logs it: AuthorizationUsed first, then the Transfer.
    this.received.set(hash, { from: auth.from, to: auth.to, value: auth.value, at: this.now, block: this.transfers, logIndex: 1 });
    return hash;
  }
  /** A plain transfer, as any wallet makes one: no authorisation, one `Transfer` log. Returns the transaction. */
  transfer(moved: { from: string; to: string; value: string; token?: string }): string {
    this.transfers += 1;
    const hash = `0x${this.transfers.toString(16).padStart(64, 'c')}`;
    this.received.set(hash, { ...moved, at: this.now, block: this.transfers, logIndex: 0 });
    return hash;
  }
  /** Whether `transaction` moved exactly `value` of `token` to `to`, and from whom. Final at once, unless the test says it is not yet. */
  async transferTo(token: string, to: string, value: string, transaction: string): Promise<TransferReceived | 'no_receipt' | undefined> {
    this.transferToLookups += 1;
    // As an RPC library fails: its message names the endpoint, whose address can hold an access key.
    if (this.transferToFails) throw Object.assign(new Error(`HTTP request failed.\n\nStatus: 429\nURL: ${FAKE_RPC_URL}\nRequest body: {"method":"eth_getTransactionReceipt"}`), { name: 'HttpRequestError' });
    const hash = transaction.toLowerCase();
    const moved = this.received.get(hash);
    if (!moved || this.notFinal.has(hash)) return 'no_receipt';
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    if ((moved.token !== undefined && !same(moved.token, token)) || !same(moved.to, to) || BigInt(moved.value) !== BigInt(value)) return undefined;
    return { block: moved.block, logIndex: moved.logIndex, from: moved.from.toLowerCase() as `0x${string}`, time: moved.at };
  }
  async findAuthorizationUse(_token: string, authorizer: string, nonce: string, fromTime: number, toTime: number) {
    this.logLookups += 1;
    if (this.logLookupFails) throw new Error('rpc: eth_getLogs unavailable');
    const found = this.settlements.get(this.key(authorizer, nonce));
    return found && found.at >= fromTime && found.at <= toTime ? (found.hash as `0x${string}`) : undefined;
  }
  async authorizationUseIn(_token: string, authorizer: string, nonce: string, transaction: string) {
    this.receiptLookups += 1;
    if (this.receiptLookupFails) throw new Error('rpc: eth_getTransactionReceipt unavailable');
    return this.settlements.get(this.key(authorizer, nonce))?.hash === transaction.toLowerCase();
  }
  /** Whether `transaction` used this authorisation and moved exactly `value` from `from` to `to`. One token only: the fake has one. */
  async transferIn(_token: string, from: string, to: string, value: string, nonce: string, transaction: string) {
    this.transferLookups += 1;
    if (this.transferLookupFails) throw new Error('rpc: eth_getTransactionReceipt unavailable');
    const auth = this.executed.get(transaction.toLowerCase());
    if (!auth) return undefined;
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    if (!same(auth.from, from) || !same(auth.nonce, nonce) || !same(auth.to, to) || BigInt(auth.value) !== BigInt(value)) return undefined;
    // The block the transfer is in, as `transferTo` gives it too: every transfer on this chain has a block of its own, in order.
    return { block: this.received.get(transaction.toLowerCase())?.block ?? 1, logIndex: 1 };
  }
  async authorizationUsed(_token: string, authorizer: string, nonce: string) {
    return this.used.has(this.key(authorizer, nonce));
  }
  async latestBlockTime() {
    return this.now;
  }
}

const AUTHORIZATION_STATE_SELECTOR = '0xe94a0102'; // authorizationState(address,bytes32)
const BALANCE_OF_SELECTOR = '0x70a08231'; // balanceOf(address)
const AUTHORIZATION_USED_TOPIC = toEventSelector('AuthorizationUsed(address,bytes32)');
const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');
const hex = (value: number) => `0x${value.toString(16)}`;

/**
 * Stands in for a chain's JSON-RPC endpoint, on localhost, so the real
 * `rpcChainReader` can be tested: which chain it believes it is talking to,
 * and which block it asks about. It answers `eth_chainId`, `eth_blockNumber`,
 * `eth_getBlockByNumber`, `eth_call` for `authorizationState`,
 * `eth_getLogs` for `AuthorizationUsed` and `eth_getTransactionReceipt` for
 * a transaction that used a nonce or made a plain transfer, and remembers
 * every request.
 *
 * Block `n` is stamped `genesis + n` seconds. The chain has a `latest` block
 * and a `finalized` one behind it; a nonce used in a block counts as used
 * only for a question asked at that block or a later one.
 */
export class FakeRpc {
  chainId = 84532;
  genesis = 1_700_000_000;
  latest = 1000;
  finalized = 900;
  /** Set to refuse the `finalized` tag, as an endpoint without it would. */
  noFinalizedTag = false;
  /** Set to refuse every `eth_getLogs`, as the public Base endpoint was seen to. */
  refuseLogs = false;
  /** The contract that logs `AuthorizationUsed` in the receipts this endpoint gives. */
  token: string = USDC;
  /** Transactions that were mined and failed. */
  readonly reverted = new Set<string>();
  /** Transactions whose receipt names a block that is not the chain's block at that height. */
  readonly offChain = new Set<string>();
  readonly requests: Array<{ method: string; params: unknown[] }> = [];
  private readonly uses = new Map<string, { block: number; hash: string; transfer?: { from: string; to: string; value: string; token?: string } }>();
  /** Transactions that made plain transfers and used no authorisation: hash -> its block and its `Transfer` logs, in order. */
  private readonly plain = new Map<string, { block: number; transfers: Array<{ from: string; to: string; value: string; token?: string }> }>();
  /** What a wallet holds, by its address in lower case. A wallet not named holds nothing. */
  readonly balances = new Map<string, bigint>();
  private server?: Server;
  url = '';

  timeOf(block: number): number {
    return this.genesis + block;
  }
  private key = (authorizer: string, nonce: string) => `${authorizer.toLowerCase()}:${nonce.toLowerCase()}`;

  /**
   * Record that `authorizer` used `nonce` in `block`. Returns the transaction
   * hash. With `transfer`, the receipt also holds a `Transfer` log for it,
   * logged by `transfer.token` (this endpoint's token unless another is named),
   * after the `AuthorizationUsed` log, as USDC logs them.
   */
  use(authorizer: string, nonce: string, block: number, transfer?: { from?: string; to: string; value: string; token?: string }): string {
    // The counter is padded with zeros behind the mark, never with the mark itself: d is a hex digit, and
    // padding with it made the 209th hash (d1) the same as the first.
    const hash = `0x${'d'.repeat(8)}${(this.uses.size + 1).toString(16).padStart(56, '0')}`;
    this.uses.set(this.key(authorizer, nonce), { block, hash, ...(transfer ? { transfer: { from: transfer.from ?? authorizer, to: transfer.to, value: transfer.value, ...(transfer.token ? { token: transfer.token } : {}) } } : {}) });
    return hash;
  }

  /**
   * Record a transaction in `block` that made these transfers and used no
   * authorisation, as a wallet sending tokens does. Its receipt holds one
   * `Transfer` log for each, in order, logged by this endpoint's token unless
   * the transfer names another. Returns the transaction hash.
   */
  transfer(block: number, ...transfers: Array<{ from: string; to: string; value: string; token?: string }>): string {
    const hash = `0x${(this.plain.size + 1).toString(16).padStart(64, 'b')}`;
    this.plain.set(hash, { block, transfers });
    return hash;
  }

  /** The block tags asked for, across every request that names a block. */
  tagsAsked(): string[] {
    const tags: string[] = [];
    for (const { method, params } of this.requests) {
      if (method === 'eth_getBlockByNumber') tags.push(String(params[0]));
      if (method === 'eth_call') tags.push(String(params[1]));
    }
    return tags;
  }

  private blockOf(tag: unknown): number {
    if (tag === 'latest' || tag === undefined) return this.latest;
    if (tag === 'finalized') {
      if (this.noFinalizedTag) throw new Error('the method does not support the finalized block tag');
      return this.finalized;
    }
    if (typeof tag === 'string' && /^0x[0-9a-f]+$/i.test(tag)) return Number(BigInt(tag));
    throw new Error(`fake rpc: unknown block tag ${String(tag)}`);
  }

  private answer(method: string, params: unknown[]): unknown {
    switch (method) {
      case 'eth_chainId':
        return hex(this.chainId);
      case 'eth_blockNumber':
        return hex(this.latest);
      case 'eth_getBlockByNumber': {
        const number = this.blockOf(params[0]);
        if (number > this.latest) return null;
        return { number: hex(number), timestamp: hex(this.timeOf(number)), hash: `0x${number.toString(16).padStart(64, '0')}`, transactions: [] };
      }
      case 'eth_call': {
        const { data } = params[0] as { data: string };
        if (data.startsWith(BALANCE_OF_SELECTOR)) {
          const owner = `0x${data.slice(10 + 24, 10 + 64)}`.toLowerCase();
          return `0x${(this.balances.get(owner) ?? 0n).toString(16).padStart(64, '0')}`;
        }
        if (!data.startsWith(AUTHORIZATION_STATE_SELECTOR)) throw new Error('fake rpc: only authorizationState and balanceOf are implemented');
        const authorizer = `0x${data.slice(10 + 24, 10 + 64)}`;
        const nonce = `0x${data.slice(10 + 64, 10 + 128)}`;
        const used = this.uses.get(this.key(authorizer, nonce));
        const yes = used !== undefined && used.block <= this.blockOf(params[1]);
        return `0x${(yes ? 1 : 0).toString(16).padStart(64, '0')}`;
      }
      case 'eth_getTransactionReceipt': {
        const hash = String(params[0]).toLowerCase();
        const word = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
        const sent = this.plain.get(hash);
        if (sent) {
          if (sent.block > this.latest) return null;
          const blockHash = this.offChain.has(hash) ? `0x${'f'.repeat(64)}` : `0x${sent.block.toString(16).padStart(64, '0')}`;
          const place = { blockNumber: hex(sent.block), blockHash, transactionHash: hash, transactionIndex: '0x0' };
          return {
            ...place,
            from: `0x${'0'.repeat(39)}1`,
            to: this.token,
            contractAddress: null,
            cumulativeGasUsed: '0x0',
            gasUsed: '0x0',
            effectiveGasPrice: '0x0',
            logsBloom: `0x${'0'.repeat(512)}`,
            status: this.reverted.has(hash) ? '0x0' : '0x1',
            type: '0x2',
            logs: this.reverted.has(hash)
              ? []
              : sent.transfers.map((moved, index) => ({ ...place, address: moved.token ?? this.token, topics: [TRANSFER_TOPIC, word(moved.from), word(moved.to)], data: `0x${BigInt(moved.value).toString(16).padStart(64, '0')}`, logIndex: hex(index), removed: false })),
          };
        }
        const found = [...this.uses].find(([, used]) => used.hash === hash);
        if (!found || found[1].block > this.latest) return null;
        const [authorizer, nonce] = found[0].split(':');
        const block = found[1].block;
        const transfer = found[1].transfer;
        const blockHash = this.offChain.has(hash) ? `0x${'f'.repeat(64)}` : `0x${block.toString(16).padStart(64, '0')}`;
        const place = { blockNumber: hex(block), blockHash, transactionHash: hash, transactionIndex: '0x0' };
        return {
          ...place,
          from: `0x${'0'.repeat(39)}1`,
          to: this.token,
          contractAddress: null,
          cumulativeGasUsed: '0x0',
          gasUsed: '0x0',
          effectiveGasPrice: '0x0',
          logsBloom: `0x${'0'.repeat(512)}`,
          status: this.reverted.has(hash) ? '0x0' : '0x1',
          type: '0x2',
          logs: this.reverted.has(hash)
            ? []
            : [
                { ...place, address: this.token, topics: [AUTHORIZATION_USED_TOPIC, `0x${authorizer.slice(2).padStart(64, '0')}`, nonce], data: '0x', logIndex: '0x0', removed: false },
                ...(transfer
                  ? [{ ...place, address: transfer.token ?? this.token, topics: [TRANSFER_TOPIC, word(transfer.from), word(transfer.to)], data: `0x${BigInt(transfer.value).toString(16).padStart(64, '0')}`, logIndex: '0x1', removed: false }]
                  : []),
              ],
        };
      }
      case 'eth_getLogs': {
        if (this.refuseLogs) throw new Error('request limit reached');
        const filter = params[0] as { address: string; topics: string[]; fromBlock: string; toBlock: string };
        const [from, to] = [this.blockOf(filter.fromBlock), this.blockOf(filter.toBlock)];
        const logs = [];
        for (const [key, used] of this.uses) {
          const [authorizer, nonce] = key.split(':');
          const matches = filter.topics[1]?.toLowerCase().endsWith(authorizer.slice(2)) && filter.topics[2]?.toLowerCase() === nonce;
          if (!matches || used.block < from || used.block > to) continue;
          logs.push({
            address: filter.address,
            topics: filter.topics,
            data: '0x',
            blockNumber: hex(used.block),
            blockHash: `0x${used.block.toString(16).padStart(64, '0')}`,
            transactionHash: used.hash,
            transactionIndex: '0x0',
            logIndex: '0x0',
            removed: false,
          });
        }
        return logs;
      }
      default:
        throw new Error(`fake rpc: ${method} is not implemented`);
    }
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const { id, method, params = [] } = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
        this.requests.push({ method, params });
        res.writeHead(200, { 'content-type': 'application/json' });
        try {
          res.end(JSON.stringify({ jsonrpc: '2.0', id, result: this.answer(method, params) }));
        } catch (error) {
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: (error as Error).message } }));
        }
      });
    }).listen(0);
    await new Promise((resolve) => this.server!.once('listening', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

export type Mode = 'ok' | 'hang_after_execute' | 'hang_before_execute' | 'pending' | 'refuse' | 'settle_fails';

/** Stands in for x402.org. Checks the signature for real; settles on the fake chain. */
export class FakeFacilitator {
  mode: Mode = 'ok';
  verifyCalls = 0;
  settleCalls = 0;
  lastPayload?: { payload: { signature: string; authorization: Auth } };
  /** Set to have the seller report this as the transaction, whatever the chain did. */
  reportTransaction?: string;
  private readonly chain: FakeChain;
  constructor(chain: FakeChain) {
    this.chain = chain;
  }

  async getSupported() {
    return {
      kinds: [
        { x402Version: 2, scheme: 'exact', network: NETWORK },
        { x402Version: 2, scheme: 'exact', network: OTHER_NETWORK },
      ],
      extensions: [],
      signers: {},
    };
  }
  /** What `refuse` mode tells the seller. The real facilitator refused an empty wallet at this step. */
  refuseReason = 'insufficient_funds';

  async verify(payload: any, requirements: any) {
    this.verifyCalls += 1;
    this.lastPayload = payload;
    if (this.mode === 'refuse') return { isValid: false, invalidReason: this.refuseReason, payer: payload.payload.authorization.from };
    // PayAI refuses a payment that carries an extension without its `info` object, as x402 version 2
    // shapes extensions; it did so on Base Sepolia on 14 December 2026, in these words.
    for (const [key, extension] of Object.entries((payload?.extensions ?? {}) as Record<string, unknown>)) {
      const info = (extension as { info?: unknown } | null)?.info;
      if (typeof info !== 'object' || info === null) return { isValid: false, invalidReason: `Extension validation failed: Extension '${key}' missing required 'info' property`, payer: payload.payload.authorization.from };
    }
    return this.check(payload, requirements);
  }
  /** Whether the signature is the payer's own, over this token's domain, for this recipient and amount. Counts nothing. */
  async check(payload: any, requirements: any) {
    const { signature, authorization } = payload.payload;
    const isValid = await verifyTypedData({
      address: authorization.from,
      // The chain the requirements name, as a real facilitator reads it. Base Sepolia when they name none that can be read.
      domain: { name: requirements.extra.name, version: requirements.extra.version, chainId: Number(/^eip155:(\d+)$/.exec(String(requirements.network))?.[1] ?? 84532), verifyingContract: requirements.asset },
      types: AUTHORIZATION_TYPES,
      primaryType: 'TransferWithAuthorization',
      message: {
        from: authorization.from,
        to: authorization.to,
        value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter),
        validBefore: BigInt(authorization.validBefore),
        nonce: authorization.nonce,
      },
      signature,
    });
    const matches = authorization.to.toLowerCase() === requirements.payTo.toLowerCase() && authorization.value === requirements.amount;
    return isValid && matches ? { isValid: true, payer: authorization.from } : { isValid: false, invalidReason: 'invalid_signature' };
  }
  async settle(payload: any) {
    this.settleCalls += 1;
    this.lastPayload = payload;
    const auth: Auth = payload.payload.authorization;
    if (this.mode === 'hang_before_execute') return new Promise<never>(() => {});
    if (this.mode === 'settle_fails') {
      return { success: false, errorReason: 'insufficient_funds', errorMessage: 'transfer amount exceeds balance', transaction: '', network: NETWORK, payer: auth.from };
    }
    const onChain = this.chain.execute(auth);
    const transaction = this.reportTransaction ?? onChain;
    if (this.mode === 'hang_after_execute') return new Promise<never>(() => {});
    if (this.mode === 'pending') {
      return { success: false, errorReason: 'settlement_pending', transaction, network: NETWORK, payer: auth.from };
    }
    return { success: true, transaction, network: NETWORK, payer: auth.from };
  }
}

export interface PaidRoute {
  /** For example `/report`. */
  path: string;
  /** The method the route is priced and served for. Default GET. */
  method?: 'GET' | 'POST';
  /** As the seller SDK takes it, for example `$0.01`. */
  price: string;
  payTo: string;
  /** What the route answers once paid. */
  body: unknown;
  /**
   * Set to answer the paid request by hand instead: headers and body as this
   * seller chooses. For a POST route it is also handed the request body as it
   * arrived, and its content type.
   */
  respond?: (res: SellerResponse, received?: { body: Buffer; contentType?: string }) => void;
  network?: string;
  /** Protocol extensions the seller declares for this route. */
  extensions?: Record<string, unknown>;
  /** The longest validity the seller states for a payment, in seconds. Default: the seller SDK's own. */
  maxTimeoutSeconds?: number;
}

export interface Seller {
  server: Server;
  /** `http://127.0.0.1:<port>`, with no trailing slash. */
  origin: string;
  close(): void;
}

/** The official seller middleware on a free local port, settling through the fake facilitator. */
export async function startSeller(facilitator: FakeFacilitator, routes: PaidRoute[]): Promise<Seller> {
  const resourceServer = new x402ResourceServer(facilitator as any)
    .register(NETWORK, new ExactEvmScheme())
    .register(OTHER_NETWORK, new ExactEvmScheme());
  const app = express();
  const config: Record<string, unknown> = {};
  for (const route of routes) {
    config[`${route.method ?? 'GET'} ${route.path}`] = {
      accepts: [
        {
          scheme: 'exact',
          price: route.price,
          network: route.network ?? NETWORK,
          payTo: route.payTo,
          ...(route.maxTimeoutSeconds === undefined ? {} : { maxTimeoutSeconds: route.maxTimeoutSeconds }),
        },
      ],
      description: 'A paid report',
      ...(route.extensions ? { extensions: route.extensions } : {}),
    };
  }
  app.use(paymentMiddleware(config as any, resourceServer));
  for (const route of routes) {
    if (route.method === 'POST') {
      // The body as it arrived, whatever it says it is: these tests compare bytes.
      app.post(route.path, express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        return route.respond ? route.respond(res, { body, contentType: req.headers['content-type'] }) : res.json(route.body);
      });
    } else {
      app.get(route.path, (_req, res) => (route.respond ? route.respond(res) : res.json(route.body)));
    }
  }
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The middleware sets itself up on its first request, and on a busy machine
  // that can take longer than the short HTTP timeouts these tests use. Make
  // that first request here, unpaid, so no test spends its timeout on the
  // seller's cold start.
  if (routes[0]) await fetch(origin + routes[0].path, { method: routes[0].method ?? 'GET' }).then((response) => response.arrayBuffer());
  return {
    server,
    origin,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export interface FacilitatorServer {
  server: Server;
  /** `http://127.0.0.1:<port>`, with no trailing slash: what a transfer adapter is given as its facilitator. */
  url: string;
  /** Every request that reached it, in order, with its body as it was parsed. */
  requests: Array<{ method: string; path: string; body: any }>;
  /** Set to answer every `/settle` with this, whatever was asked, and to settle nothing. */
  answer?: { status: number; body: string; headers?: Record<string, string> };
  /**
   * Called as a `/settle` request passes each point: `received`, once it has
   * been read and checked and before anything is settled; `executed`, once
   * the facilitator has done whatever its mode does and before it answers.
   * A test uses it to kill the payer at exactly that point.
   */
  at?: (point: 'received' | 'executed') => void | Promise<void>;
  close(): void;
}

/**
 * A facilitator's own HTTP interface on a free local port, for a payer that
 * talks to a facilitator itself: `POST /settle` with the body the official
 * client sends (`x402Version`, `paymentPayload`, `paymentRequirements`).
 * It checks what the reference facilitator checks before it settles: the
 * scheme, the network, the token's signing domain, the signature, the
 * recipient and the amount. What it then does is the fake facilitator's
 * `mode`. No other path is served: a request to one is answered 404 and
 * remembered. It settles on one network, Base Sepolia unless another is
 * named, and refuses a request for any other.
 */
export async function startFacilitator(facilitator: FakeFacilitator, network: string = NETWORK): Promise<FacilitatorServer> {
  const requests: FacilitatorServer['requests'] = [];
  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', () => {
      void (async () => {
        let body: any;
        try {
          body = text === '' ? undefined : JSON.parse(text);
        } catch {
          body = text;
        }
        requests.push({ method: req.method ?? '', path: req.url ?? '', body });
        if (req.method !== 'POST' || req.url !== '/settle') return json(res, 404, { title: 'Not Found', status: 404 });
        if (handle.answer) {
          res.writeHead(handle.answer.status, { 'content-type': 'application/json', ...handle.answer.headers });
          return res.end(handle.answer.body);
        }
        const payload = body?.paymentPayload;
        const requirements = body?.paymentRequirements;
        const refused = (errorReason: string, status = 400) =>
          json(res, status, { success: false, errorReason, transaction: '', network: requirements?.network ?? NETWORK, payer: payload?.payload?.authorization?.from });
        if (body?.x402Version !== 2 || payload?.x402Version !== 2 || !payload?.payload?.authorization || !requirements) return refused('invalid_payload');
        if (payload.accepted?.scheme !== 'exact' || requirements.scheme !== 'exact') return refused('unsupported_scheme');
        if (payload.accepted?.network !== requirements.network || requirements.network !== network) return refused('invalid_network');
        if (!requirements.extra?.name || !requirements.extra?.version) return refused('missing_eip712_domain');
        if (!(await facilitator.check(payload, requirements)).isValid) return refused('invalid_exact_evm_payload_signature');
        await handle.at?.('received');
        if (facilitator.mode === 'refuse') {
          // As PayAI answered on 2026-12-12: HTTP 200, no success, no transaction, and its own reason.
          facilitator.settleCalls += 1;
          facilitator.lastPayload = payload;
          await handle.at?.('executed');
          return refused(facilitator.refuseReason, 200);
        }
        const answer = await facilitator.settle(payload);
        await handle.at?.('executed');
        json(res, 200, answer);
      })().catch(() => res.destroy());
    });
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const handle: FacilitatorServer = {
    server,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
  return handle;
}
