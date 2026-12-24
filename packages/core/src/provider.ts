/**
 * The only surface the engine knows about a provider or protocol.
 *
 * x402, a wallet API, a mobile-money ramp: each is one adapter implementing
 * this interface. Nothing protocol-specific may leak into the engine.
 */
import type { DeliveryRecord, PaymentRequest, RecoveryContext } from './ledger.ts';
import type { Network } from './network.ts';

/**
 * How a resource is called: its method, and for a POST the body to send.
 *
 * The engine hands it to the adapter and never writes it. What the ledger
 * holds of a body is its SHA-256 (`PaymentRequest.bodySha256`). An adapter
 * sends `body` byte for byte, and must not log it or keep it.
 */
export interface ResourceCall {
  method: 'GET' | 'POST';
  /** The exact bytes to send. Absent: no body. */
  body?: Uint8Array;
  /** The body's media type, as one header value. Absent when there is no body. */
  contentType?: string;
}

export interface SubmitRequest extends PaymentRequest {
  /**
   * Our payment id, sent to the provider as its idempotency key or unique
   * client reference. Recovery looks the payment up by this value.
   */
  reference: string;
  /**
   * When the engine durably recorded its intent to pay (the ledger's
   * `submitting` event). Adapters that need a timestamp must derive it from
   * this value, never from the clock, so recovery can recompute it.
   */
  intentAt: string;
  /**
   * What `recoveryContext()` returned for this payment, exactly as it was
   * written to the ledger. An adapter must act on these values, not on its
   * current settings, so that recovery sees what submit saw.
   */
  context?: RecoveryContext;
  /**
   * How the resource is called, when it is not a plain GET. Absent: GET with
   * no body, which is all an adapter written before this was ever asked for.
   * An adapter that cannot send what is asked must decline, having sent
   * nothing.
   */
  call?: ResourceCall;
  /**
   * Call this once what was paid for has arrived (for x402: the paid response
   * was received and handled). The engine records it at once, as a reported
   * fact, apart from whether the money moved. An adapter that delivers nothing
   * as part of paying never calls it.
   *
   * An adapter that measured what arrived may pass its size, its hash and
   * whether it was all of it; they are recorded with the fact. The content
   * itself is never passed and never recorded.
   */
  markDelivered: (delivery?: DeliveryRecord) => void;
}

export type SubmitResult =
  | { outcome: 'accepted'; providerRef: string } // acknowledged, final result pending
  | { outcome: 'completed'; providerRef: string } // executed and final
  | { outcome: 'declined'; reason: string }; //      definitely not executed

export type StatusResult =
  | { status: 'pending'; providerRef: string }
  | { status: 'completed'; providerRef: string }
  | { status: 'failed'; reason: string }
  | { status: 'not_found' };

/**
 * What a provider says paying for something would cost, and who would be
 * paid. `priced` carries the amount in the asset's smallest unit and the
 * destination exactly as the provider will ask for them when paid.
 */
export type QuoteResult =
  | { status: 'priced'; amount: string; destination: string }
  | { status: 'unavailable'; reason: string };

export interface ProviderCapabilities {
  /** Sending the same `reference` twice cannot move money twice. */
  idempotentSubmit: boolean;
  /**
   * `not_found` from getStatus proves the provider never received the payment.
   * If false, `not_found` proves nothing and the payment stays `unknown`.
   * MEASURE THIS AGAINST THE REAL PROVIDER. Do not assume it.
   */
  authoritativeStatus: boolean;
}

export interface ProviderAdapter {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  /**
   * Optional. The network this adapter moves money on. An adapter that can
   * reach real funds must state it: the engine then refuses to run unless its
   * ledger is bound to the same network, so a payment can never be recorded
   * in, or budgeted against, another network's ledger.
   */
  readonly network?: Network;
  /**
   * May throw or time out. Any throw means "we do not know what happened":
   * the adapter must return `declined` only when it is certain nothing moved.
   */
  submit(request: SubmitRequest): Promise<SubmitResult>;
  /**
   * Optional. Ask what paying for `resource` would cost, without committing
   * to anything. It must not sign, send a payment or record anything, and it
   * must be safe to call any number of times. The engine calls it before it
   * writes a payment down, so a price that cannot be had costs nothing.
   * An adapter without it cannot be used with `Engine.payUpTo`.
   *
   * `call` is how the resource will be called when it is paid for, given
   * only when that is not a plain GET. The price of a request is asked with
   * that request: an adapter that cannot ask it that way must answer
   * `unavailable`.
   */
  quote?(resource: string, call?: ResourceCall): Promise<QuoteResult>;
  /**
   * Optional. Settings this adapter must see again, unchanged, when it
   * recovers a payment: anything that decides when the payment can no longer
   * execute. Called once per payment, before the intent is recorded. The
   * engine stores the result with the intent and passes it back to `submit`,
   * `getStatus` and `findSettlement`. A payment recorded before an adapter
   * supplied a context comes back with none.
   */
  recoveryContext?(): RecoveryContext | undefined;
  getStatus(reference: string, intentAt: string, context?: RecoveryContext): Promise<StatusResult>;
  /**
   * Optional. Once a payment is known to be completed, look up the provider's
   * own reference for it (for x402: the transaction hash). Read-only: it sends
   * nothing. The answer must come from the provider or chain, not from what
   * the SDK was told earlier, because the engine records it as `verified`.
   * Return undefined when it cannot be found; the payment is complete either way.
   *
   * `reported` is the reference the provider gave when the payment was sent,
   * if it gave one. It is what the SDK was told: a place to look, never an
   * answer. An adapter may use it to find the settlement sooner, and returns
   * it only once the provider or chain has confirmed that it is this
   * payment's. An adapter that ignores it is correct.
   */
  findSettlement?(reference: string, intentAt: string, context?: RecoveryContext, reported?: string): Promise<string | undefined>;
}
