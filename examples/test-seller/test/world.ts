/**
 * What the test seller's tests run against, all in this process and all on
 * localhost. It is modelled on the seller's own test world
 * (packages/seller/test), with the same stand-ins:
 *
 *   a facilitator  its HTTP interface (`/supported`, `/verify`, `/settle`)
 *                  over the fake facilitator and the fake chain of
 *                  `@withanchor/x402/testing`
 *   Tempo          a chain in memory, as the proxy reads it and sends to it
 *   two buyers     one signs an EIP-3009 authorisation by hand, one a Tempo
 *                  transaction. Each key is made for the test, held nothing
 *                  and is dropped with it
 *
 * Real: the test seller as `main.ts` runs it, which is `sell start` with
 * the file it wrote, the proxy and the API behind it, the official x402
 * packages inside the proxy, the signatures, HTTP, and both sales ledgers on
 * disk. No network is touched.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { appendPaymentIdentifierToExtensions } from '@x402/extensions/payment-identifier';
import { keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount, sign } from 'viem/accounts';
import { SaleLedger, type Sale } from '@withanchor/core';
import { attributionMemo, mppNetworkNamed, readSignedTransfer, signedTransaction, signingHash, type TempoTransfer } from '@withanchor/mpp';
import { credentialHeader, parseChallenges, TRANSFER_TOPIC, type TempoReader, type TempoReceipt } from '@withanchor/seller';
import { AUTHORIZATION_TYPES, networkNamed } from '@withanchor/x402';
import { FakeChain, FakeFacilitator } from '@withanchor/x402/testing';
import { runTestSeller } from '../seller.ts';

type Hex = `0x${string}`;

export const BASE_SEPOLIA = networkNamed('base-sepolia');
export const MODERATO = mppNetworkNamed('tempo-moderato');

/** Two addresses nobody holds a key for: the keys are dropped as soon as the addresses are read. */
export const PAY_TO = privateKeyToAccount(generatePrivateKey()).address;
export const MPP_PAY_TO = privateKeyToAccount(generatePrivateKey()).address;

/** Wait until `condition` holds, looking every few milliseconds. Throws after `timeoutMs`. */
export async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A facilitator's HTTP interface over the fake facilitator and the fake chain. It counts what it is asked. */
async function startFacilitator() {
  const chain = new FakeChain();
  const facilitator = new FakeFacilitator(chain);
  const asked: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text === '' ? undefined : JSON.parse(text);
    const path = new URL(req.url ?? '/', 'http://facilitator.invalid').pathname;
    asked.push(`${req.method} ${path}`);
    const answer = async (): Promise<unknown> => {
      if (req.method === 'GET' && path === '/supported') return facilitator.getSupported();
      if (req.method === 'POST' && path === '/verify') return facilitator.verify(body.paymentPayload, body.paymentRequirements);
      if (req.method === 'POST' && path === '/settle') return facilitator.settle(body.paymentPayload);
      return undefined;
    };
    const result = await answer();
    res.writeHead(result === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result ?? { errorMessage: 'not found' }));
  });
  // The fake shares the proxy's process: a long idle time keeps a kept-alive connection from closing under the proxy.
  server.keepAliveTimeout = 60_000;
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    chain,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    count: (path: string) => asked.filter((one) => one.endsWith(` ${path}`)).length,
    close: () => closeServer(server),
  };
}

function closeServer(server: Server): void {
  server.closeAllConnections();
  server.close();
}

/**
 * Tempo, in memory: what the proxy is given to read the chain and to send
 * to it. A transaction it is sent is in a block at once, with the transfer
 * its sender signed; a read at the finalised block sees it once `finalise()`
 * has been called.
 */
export class FakeTempo {
  /** Every raw transaction the chain was sent, in order. */
  readonly sent: Hex[] = [];
  readonly #included = new Map<string, { from: Hex; to: Hex; value: bigint; block: number }>();
  #block = 100;
  #finalised = 100;

  finalise(): void {
    this.#finalised = this.#block;
  }

  readonly reader: TempoReader = {
    chainId: async () => MODERATO.chainId,
    blockTime: async () => Math.floor(Date.now() / 1000),
    wouldSucceed: async () => true,
    receipt: async (transaction, at): Promise<TempoReceipt | 'no_receipt'> => {
      const found = this.#included.get(transaction.toLowerCase());
      if (!found || (at === 'finalized' && found.block > this.#finalised)) return 'no_receipt';
      const topic = (address: string) => `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;
      return {
        success: true,
        block: found.block,
        logs: [{ address: MODERATO.token.address, topics: [TRANSFER_TOPIC, topic(found.from), topic(found.to)], data: `0x${found.value.toString(16).padStart(64, '0')}`, logIndex: 0 }],
      };
    },
    send: async (raw) => {
      this.sent.push(raw);
      const transfer = await readSignedTransfer(MODERATO, raw);
      const hash = keccak256(raw).toLowerCase();
      if (this.#included.has(hash)) throw new Error('already known');
      this.#block += 1;
      this.#included.set(hash, { from: transfer.from, to: transfer.to, value: transfer.value, block: this.#block });
      return hash;
    },
  };
}

/** What a 402 answer asks for over x402, as the official package writes it. */
export interface Requirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

export interface Offer {
  accepts: Requirements;
  extensions: Record<string, unknown> | undefined;
  resource: { url: string; description: string; mimeType: string };
  /** The MPP challenge beside it: its parameters, and the charge its `request` holds. */
  challenge: Record<string, string>;
  charge: { amount: string; currency: string; recipient: string; methodDetails: { chainId: number; supportedModes: string[] } };
}

/** An unpaid answer, decoded: the x402 terms and the MPP challenge. Throws when it is not a 402 that carries both. */
export function offerIn(response: Response): Offer {
  if (response.status !== 402) throw new Error(`expected 402, got ${response.status}`);
  const required = decodePaymentRequiredHeader(response.headers.get('payment-required')!);
  const challenges = parseChallenges(response.headers.get('www-authenticate') ?? '');
  if (challenges.length !== 1) throw new Error(`expected one Payment challenge, found ${challenges.length}`);
  return {
    accepts: required.accepts[0] as unknown as Requirements,
    extensions: required.extensions as Record<string, unknown> | undefined,
    resource: required.resource as Offer['resource'],
    challenge: challenges[0]!,
    charge: JSON.parse(Buffer.from(challenges[0]!.request!, 'base64url').toString('utf8')),
  };
}

/** A new payment identifier, in the form x402's `payment-identifier` extension asks for. */
export const newIdentifier = () => `ap_${randomBytes(32).toString('hex')}`;

/** A buyer over x402: it signs one EIP-3009 authorisation for what an offer asks. */
export function x402Buyer() {
  const account = privateKeyToAccount(generatePrivateKey());
  return {
    address: account.address.toLowerCase(),
    /** The PAYMENT-SIGNATURE header for an offer, good for 60 seconds, carrying `identifier` when one is given. */
    async pay(offer: Offer, identifier?: string): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const auth = { from: account.address, to: offer.accepts.payTo, value: offer.accepts.amount, validAfter: String(now - 5), validBefore: String(now + 60), nonce: `0x${randomBytes(32).toString('hex')}` };
      const signature = await account.signTypedData({
        domain: { name: String(offer.accepts.extra.name), version: String(offer.accepts.extra.version), chainId: BASE_SEPOLIA.chainId, verifyingContract: offer.accepts.asset as Hex },
        types: AUTHORIZATION_TYPES,
        primaryType: 'TransferWithAuthorization',
        message: { from: account.address, to: auth.to as Hex, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore), nonce: auth.nonce as Hex },
      });
      return encodePaymentSignatureHeader({
        x402Version: 2,
        accepted: offer.accepts,
        payload: { signature, authorization: auth },
        ...(identifier === undefined ? {} : { extensions: appendPaymentIdentifierToExtensions(structuredClone(offer.extensions ?? {}), identifier) }),
      } as never);
    },
    /** The same request again with the identifier and no payment: how a buyer asks for an answer it lost. */
    askAgain(offer: Offer, identifier: string): string {
      return encodePaymentSignatureHeader({ x402Version: 2, resource: offer.resource, accepted: offer.accepts, payload: {}, extensions: appendPaymentIdentifierToExtensions(structuredClone(offer.extensions ?? {}), identifier) } as never);
    },
  };
}

let nonces = 1n;

/** A buyer over MPP: it signs one Tempo transaction for a challenge, and pays its own network fee. */
export function mppBuyer() {
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address.toLowerCase() as Hex;
  return {
    address,
    /** The `Authorization` value that carries the signed transaction. */
    async pay(offer: Offer): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const transfer: TempoTransfer = {
        network: MODERATO,
        form: 'self-paid',
        to: offer.charge.recipient as Hex,
        value: BigInt(offer.charge.amount),
        memo: attributionMemo(offer.challenge.realm!, offer.challenge.id!),
        nonce: nonces++,
        validBefore: now + 60,
        validAfter: now - 600,
      };
      const raw = signedTransaction(transfer, await sign({ hash: signingHash(transfer), privateKey: key, to: 'hex' }));
      return credentialHeader({ challenge: offer.challenge, payload: { type: 'transaction', signature: raw }, source: `did:pkh:eip155:${MODERATO.chainId}:${address}` });
    },
  };
}

/** One request as a front server passes it on: with a host name of its own and the scheme the buyer used. */
export function throughFront(url: string, path: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest(`${url}${path}`, { method: 'GET', headers }, (response) => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers }));
    });
    sent.on('error', reject);
    sent.end();
  });
}

export interface Run {
  /** Where the seller listens. */
  url: string;
  /** The folder the seller keeps its file, its ledgers and its kept answers in. */
  data: string;
  out: string[];
  err: string[];
  facilitator: Awaited<ReturnType<typeof startFacilitator>>;
  tempo: FakeTempo;
  /** The x402 sales and the MPP sales, each read from its own ledger by a reader of its own. */
  sales(): Sale[];
  mppSales(): Sale[];
  /** Stop the seller, as Ctrl-C does, and wait for it to end. Resolves with its exit code. */
  stop(): Promise<number>;
}

const runs: Run[] = [];

/** Stop every seller a test started. */
export async function stopAll(): Promise<void> {
  for (const run of runs.splice(0)) await run.stop();
}

/** A folder of its own for one seller's data, and settings that name it and the two addresses. */
export function settings(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { TEST_SELLER_PAY_TO: PAY_TO, TEST_SELLER_MPP_PAY_TO: MPP_PAY_TO, TEST_SELLER_DATA: mkdtempSync(join(tmpdir(), 'test-seller-')), TEST_SELLER_PORT: '0', ...over };
}

/** Run the test seller to its end with these settings: for a start that is refused. Were it not refused, it would find a chain in memory and a facilitator at an address where nothing listens, never a network. */
export async function refused(env: Record<string, string | undefined>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  let started = false;
  const code = await runTestSeller({
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    reach: { facilitatorUrl: 'http://127.0.0.1:9', chain: new FakeChain(), finalised: new FakeChain(), confirmEveryMs: 50, mpp: { reader: new FakeTempo().reader } },
    // Stopped as soon as it is up, so that a start that should have been refused fails the test and leaves nothing running.
    stopSeller: async () => {
      started = true;
    },
  });
  if (started) throw new Error('the test seller started, and the test needs it refused');
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/**
 * Start the test seller as `main.ts` does, with a facilitator, a chain and
 * Tempo standing in for the real ones, and hand it back once it listens.
 */
export async function start(over: Record<string, string | undefined> = {}, lookup?: (name: string) => Promise<string[]>): Promise<Run> {
  const env = settings(over);
  const facilitator = await startFacilitator();
  const tempo = new FakeTempo();
  const out: string[] = [];
  const err: string[] = [];
  let listening: (seller: { url: string }) => void;
  const started = new Promise<{ url: string }>((resolve) => (listening = resolve));
  let stopNow: () => void;
  const asked = new Promise<void>((resolve) => (stopNow = resolve));
  const ended = runTestSeller({
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    reach: { facilitatorUrl: facilitator.url, chain: facilitator.chain, finalised: facilitator.chain, confirmEveryMs: 50, mpp: { reader: tempo.reader } },
    stopSeller: async (seller) => {
      listening(seller);
      await asked;
    },
    ...(lookup ? { lookup } : {}),
  }).finally(() => facilitator.close());
  const seller = await Promise.race([
    started,
    ended.then((code) => {
      throw new Error(`the test seller ended with code ${code} before it listened: ${err.join(' | ')}`);
    }),
  ]);
  const data = env.TEST_SELLER_DATA!;
  const run: Run = {
    url: seller.url,
    data,
    out,
    err,
    facilitator,
    tempo,
    sales: () => SaleLedger.read(join(data, 'sales.ledger.jsonl'), { network: { id: BASE_SEPOLIA.id, realFunds: false }, payTo: PAY_TO }),
    mppSales: () => SaleLedger.read(join(data, 'sales-tempo-moderato.ledger.jsonl'), { network: { id: MODERATO.id, realFunds: false }, payTo: MPP_PAY_TO }),
    stop: () => {
      stopNow();
      return ended;
    },
  };
  runs.push(run);
  // Priced routes open once the facilitator has answered, and take MPP once Tempo has: the proxy asks both as it starts.
  await until(() => err.some((line) => line.includes('priced routes are open')) && err.some((line) => line.includes('priced routes take MPP payments')));
  return run;
}
