/**
 * What the payment server does, apart from how it is spoken to: quote a URL,
 * pay for one under the developer's signed rule, and keep resolving whatever
 * is still open by asking the chain.
 *
 * It holds the wallet's signer and the signed rule. It holds no key that can
 * write a rule, and nothing here can change the rule it was given.
 */
import { randomUUID, type KeyObject } from 'node:crypto';
import { decimalFromUnits, Engine, unitsFromDecimal, type Ledger, type Payment, type SignedPolicy } from '@withanchor/core';
import { X402Adapter, type ChainReader, type Offer, type TypedDataSigner } from '@withanchor/x402';

export interface PaymentServiceOptions {
  signer: TypedDataSigner;
  chain: ChainReader;
  ledger: Ledger;
  /** The developer's PUBLIC key. */
  developerPublicKey: KeyObject;
  signedPolicy: SignedPolicy;
  /** CAIP-2 network, e.g. `eip155:84532`. */
  network: string;
  /** Token contract on that network. */
  asset: `0x${string}`;
  /** What the rule calls that token, e.g. `USDC`. */
  assetLabel: string;
  /** Decimal places of the token: 6 for USDC. */
  decimals: number;
  fetch?: typeof fetch;
  httpTimeoutMs?: number;
  submitTimeoutMs?: number;
  /** How often to ask the chain about open payments. 0 turns the timer off. Default 15 seconds. */
  recoverEveryMs?: number;
  /** The most of a paid response that is handed back to the caller. Default 16 KiB. */
  maxContentBytes?: number;
  /**
   * What other ledgers hold that counts against the same hard cap total, for
   * a wallet that pays on several networks with real funds. Passed to the
   * engine as it is. See `countedOnOtherNetworks`.
   */
  countedElsewhere?: () => readonly Payment[];
  /**
   * Runs the engine's count-check-and-authorise step while no other server
   * that shares the total runs its own. Passed to the engine as it is. See
   * `sharedTotal`.
   */
  exclusive?: <T>(section: () => T) => T;
  /** Where log lines go. Never the protocol stream, and never a key. */
  log?: (line: string) => void;
}

export type QuoteAnswer =
  | {
      status: 'priced';
      url: string;
      /** The price as people write it, e.g. `0.01`. */
      price: string;
      asset: string;
      /** The same price in the token's smallest unit. */
      amount_units: string;
      pay_to: string;
      network: string;
      token: string;
      x402_version: number;
      payment_identifier: boolean;
    }
  | { status: 'unavailable'; url: string; cause: 'not_payable' | 'unsupported' | 'error'; reason: string; x402_version?: number; offered?: Offer[] };

export interface PayAnswer {
  /** The payment's state in the ledger, or `not_paid` when no payment was even recorded. */
  state: Payment['state'] | 'not_paid';
  /** Why it was refused, declined or left open. Absent when it went through. */
  reason?: string;
  /** What to make of the state, in a sentence. */
  note: string;
  /** The payment's id in the ledger. */
  reference?: string;
  /** The provider's own reference: for x402, the transaction hash once one is known. */
  provider_reference?: string;
  price?: string;
  asset?: string;
  amount_units?: string;
  pay_to?: string;
  /** Whether what was paid for arrived and is in `content`. */
  delivered: boolean;
  content?: string;
  content_truncated?: boolean;
}

interface Delivery {
  text: string;
  truncated: boolean;
}

/** Read at most `limit` bytes of a response, and stop the download there. */
async function readLimited(response: Response, limit: number): Promise<Delivery> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '', truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > limit) {
      chunks.push(value.subarray(0, limit - size));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

const NOTES: Record<PayAnswer['state'], string> = {
  not_paid: 'No price could be had, so no payment was made. Nothing was signed.',
  created: 'The payment was recorded and nothing more happened. Nothing was signed.',
  authorized: 'The payment was allowed and has not been sent. Do not pay again for this.',
  rejected: 'Refused before anything was signed. Nothing was paid.',
  failed: 'Not paid. No money moved.',
  submitting: 'The payment is on its way and its outcome is not known yet. Do not pay again for this.',
  unknown:
    'The outcome is not known yet: the money may or may not have moved. Do not pay again for this. The server will ask the chain and record what happened.',
  submitted: 'Paid: the seller reported the transaction. The server confirms it on the chain by itself. Do not pay again for this.',
  completed: 'Paid, and confirmed on the chain.',
};

export class PaymentService {
  private readonly adapter: X402Adapter;
  private readonly engine: Engine;
  private readonly signedPolicy: SignedPolicy;
  private readonly assetLabel: string;
  private readonly decimals: number;
  private readonly recoverEveryMs: number;
  private readonly log: (line: string) => void;
  /** Paid responses, by payment id, between the seller answering and `pay` returning. */
  private readonly deliveries = new Map<string, Delivery>();
  private timer?: NodeJS.Timeout;

  constructor(options: PaymentServiceOptions) {
    const maxContentBytes = options.maxContentBytes ?? 16 * 1024;
    this.signedPolicy = options.signedPolicy;
    this.assetLabel = options.assetLabel;
    this.decimals = options.decimals;
    this.recoverEveryMs = options.recoverEveryMs ?? 15_000;
    this.log = options.log ?? ((line) => console.error(line));
    this.adapter = new X402Adapter({
      signer: options.signer,
      chain: options.chain,
      network: options.network,
      asset: options.asset,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.httpTimeoutMs ? { httpTimeoutMs: options.httpTimeoutMs } : {}),
      onDelivered: async (reference, response) => {
        this.deliveries.set(reference, await readLimited(response, maxContentBytes));
        // A response that arrives after its `pay` call gave up is never collected. Keep only the latest few.
        while (this.deliveries.size > 32) this.deliveries.delete(this.deliveries.keys().next().value!);
      },
    });
    this.engine = new Engine({
      ledger: options.ledger,
      provider: this.adapter,
      developerPublicKey: options.developerPublicKey,
      submitTimeoutMs: options.submitTimeoutMs ?? 60_000,
      ...(options.countedElsewhere ? { countedElsewhere: options.countedElsewhere } : {}),
      ...(options.exclusive ? { exclusive: options.exclusive } : {}),
    });
  }

  /**
   * Resolve what an earlier run left open, then keep doing so on a timer.
   * Call this, and wait for it, before serving anything.
   */
  async start(): Promise<void> {
    await this.recover();
    if (this.recoverEveryMs > 0 && !this.timer) {
      this.timer = setInterval(() => void this.recover(), this.recoverEveryMs);
      this.timer.unref(); // the timer alone does not keep the process alive
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Ask the chain about every open payment. Sends nothing. Never throws. */
  async recover(): Promise<void> {
    try {
      for (const payment of await this.engine.recover()) {
        this.log(`recovery: payment ${payment.id} is ${payment.state}`);
      }
    } catch (error) {
      this.log(`recovery: could not finish this pass: ${(error as Error).message}`);
    }
  }

  private human(units: string): string {
    return decimalFromUnits(units, this.decimals);
  }

  /** What a URL costs. Signs nothing and records nothing. */
  async quote(url: string): Promise<QuoteAnswer> {
    const quote = await this.adapter.quote(url);
    if (quote.status !== 'priced') return quote;
    return {
      status: 'priced',
      url: quote.url,
      price: this.human(quote.amount),
      asset: this.assetLabel,
      amount_units: quote.amount,
      pay_to: quote.destination,
      network: quote.network,
      token: quote.asset,
      x402_version: quote.x402Version,
      payment_identifier: quote.paymentIdentifier,
    };
  }

  /**
   * Pay for a URL, at most `maxAmount` (a decimal string in whole tokens,
   * already validated). Every call is a new payment with its own idempotency
   * key. The rule is the one this server was started with; the caller has no
   * say in it.
   */
  async pay(url: string, maxAmount: string): Promise<PayAnswer> {
    const maxUnits = unitsFromDecimal(maxAmount, this.decimals);
    const result = await this.engine.payUpTo(
      { idempotencyKey: randomUUID(), agentId: this.signedPolicy.policy.agentId, asset: this.assetLabel, resource: url, maxAmount: maxUnits },
      this.signedPolicy,
    );
    // Do not make the caller wait for the chain, and do not leave it to the timer either.
    void this.recover();

    const payment = result.payment;
    if (!payment) return { state: 'not_paid', reason: result.reason, note: NOTES.not_paid, delivered: false };

    const delivery = this.deliveries.get(payment.id);
    this.deliveries.delete(payment.id);
    const delivered = payment.delivered && delivery !== undefined;
    const overMaximum = payment.state === 'rejected' && BigInt(payment.request.amount) > BigInt(maxUnits);
    const reason = overMaximum
      ? `price ${this.human(payment.request.amount)} ${this.assetLabel} is above your maximum of ${this.human(maxUnits)} ${this.assetLabel}`
      : result.reason;
    const paid = payment.state === 'submitted' || payment.state === 'completed';
    return {
      state: payment.state,
      ...(reason ? { reason } : {}),
      note: NOTES[payment.state] + (paid && !delivered ? ' The content did not arrive; paying again would pay twice.' : ''),
      reference: payment.id,
      ...(payment.verifiedRef ?? payment.providerRef ? { provider_reference: payment.verifiedRef ?? payment.providerRef } : {}),
      price: this.human(payment.request.amount),
      asset: this.assetLabel,
      amount_units: payment.request.amount,
      pay_to: payment.request.destination,
      delivered,
      ...(delivered ? { content: delivery.text, content_truncated: delivery.truncated } : {}),
    };
  }

  /** The token's label and decimal places, for whoever describes the tools. */
  get unit(): { label: string; decimals: number } {
    return { label: this.assetLabel, decimals: this.decimals };
  }
}
