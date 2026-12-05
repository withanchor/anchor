/**
 * The only surface the engine knows about a provider or protocol.
 *
 * x402, a wallet API, a mobile-money ramp: each is one adapter implementing
 * this interface. Nothing protocol-specific may leak into the engine.
 */
import type { PaymentRequest } from './ledger.ts';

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
   * May throw or time out. Any throw means "we do not know what happened":
   * the adapter must return `declined` only when it is certain nothing moved.
   */
  submit(request: SubmitRequest): Promise<SubmitResult>;
  getStatus(reference: string, intentAt: string): Promise<StatusResult>;
  /**
   * Optional. Once a payment is known to be completed, look up the provider's
   * own reference for it (for x402: the transaction hash). Read-only: it sends
   * nothing. The answer must come from the provider or chain, not from what
   * the SDK was told earlier, because the engine records it as `verified`.
   * Return undefined when it cannot be found; the payment is complete either way.
   */
  findSettlement?(reference: string, intentAt: string): Promise<string | undefined>;
}
