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
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { x402ResourceServer } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { paymentMiddleware } from '@x402/express';
import express from 'express';
import { verifyTypedData } from 'viem';
import { AUTHORIZATION_TYPES, type ChainReader } from '../src/index.ts';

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
export const PATIENT = { httpTimeoutMs: 5000 } as const;
export const IMPATIENT = { httpTimeoutMs: 250 } as const;

export type Auth = { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };

/** Stands in for the token contract: one use per nonce, nothing after expiry. */
export class FakeChain implements ChainReader {
  now = Math.floor(Date.now() / 1000);
  readonly used = new Set<string>();
  /** nonce key -> the transaction that used it, and the chain time it landed. */
  readonly settlements = new Map<string, { hash: string; at: number }>();
  transfers = 0;
  logLookups = 0;
  logLookupFails = false;
  private key = (authorizer: string, nonce: string) => `${authorizer.toLowerCase()}:${nonce.toLowerCase()}`;

  execute(auth: Auth): string {
    if (this.used.has(this.key(auth.from, auth.nonce))) throw new Error('authorization is used');
    if (this.now >= Number(auth.validBefore)) throw new Error('authorization is expired');
    this.used.add(this.key(auth.from, auth.nonce));
    this.transfers += 1;
    const hash = `0x${this.transfers.toString(16).padStart(64, 'c')}`;
    this.settlements.set(this.key(auth.from, auth.nonce), { hash, at: this.now });
    return hash;
  }
  async findAuthorizationUse(_token: string, authorizer: string, nonce: string, fromTime: number, toTime: number) {
    this.logLookups += 1;
    if (this.logLookupFails) throw new Error('rpc: eth_getLogs unavailable');
    const found = this.settlements.get(this.key(authorizer, nonce));
    return found && found.at >= fromTime && found.at <= toTime ? (found.hash as `0x${string}`) : undefined;
  }
  async authorizationUsed(_token: string, authorizer: string, nonce: string) {
    return this.used.has(this.key(authorizer, nonce));
  }
  async latestBlockTime() {
    return this.now;
  }
}

export type Mode = 'ok' | 'hang_after_execute' | 'hang_before_execute' | 'pending' | 'refuse' | 'settle_fails';

/** Stands in for x402.org. Checks the signature for real; settles on the fake chain. */
export class FakeFacilitator {
  mode: Mode = 'ok';
  verifyCalls = 0;
  settleCalls = 0;
  lastPayload?: { payload: { signature: string; authorization: Auth } };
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
    const { signature, authorization } = payload.payload;
    const isValid = await verifyTypedData({
      address: authorization.from,
      domain: { name: requirements.extra.name, version: requirements.extra.version, chainId: 84532, verifyingContract: requirements.asset },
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
    const transaction = this.chain.execute(auth);
    if (this.mode === 'hang_after_execute') return new Promise<never>(() => {});
    if (this.mode === 'pending') {
      return { success: false, errorReason: 'settlement_pending', transaction, network: NETWORK, payer: auth.from };
    }
    return { success: true, transaction, network: NETWORK, payer: auth.from };
  }
}

export interface PaidRoute {
  /** For example `/report`. Served for GET. */
  path: string;
  /** As the seller SDK takes it, for example `$0.01`. */
  price: string;
  payTo: string;
  /** What the route answers once paid. */
  body: unknown;
  network?: string;
  /** Protocol extensions the seller declares for this route. */
  extensions?: Record<string, unknown>;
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
    config[`GET ${route.path}`] = {
      accepts: [{ scheme: 'exact', price: route.price, network: route.network ?? NETWORK, payTo: route.payTo }],
      description: 'A paid report',
      ...(route.extensions ? { extensions: route.extensions } : {}),
    };
  }
  app.use(paymentMiddleware(config as any, resourceServer));
  for (const route of routes) app.get(route.path, (_req, res) => res.json(route.body));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The middleware sets itself up on its first request, and on a busy machine
  // that can take longer than the short HTTP timeouts these tests use. Make
  // that first request here, unpaid, so no test spends its timeout on the
  // seller's cold start.
  if (routes[0]) await fetch(origin + routes[0].path).then((response) => response.arrayBuffer());
  return {
    server,
    origin,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
