/**
 * A fake provider with switchable faults, for tests and the demo.
 *
 * It behaves like a well-built provider: submit is idempotent on `reference`
 * and a status query is authoritative. Real providers may be neither. The
 * first job of a real adapter is to find out, and set `capabilities` honestly.
 */
import type { DeliveryRecord, RecoveryContext } from '../ledger.ts';
import type { ProviderAdapter, ProviderCapabilities, QuoteResult, StatusResult, SubmitRequest, SubmitResult } from '../provider.ts';

export type Fault =
  | 'none'
  | 'decline' //                 refuses cleanly, nothing moves
  | 'timeout_after_execute' //   moves the money, then never answers
  | 'timeout_before_execute'; // never receives the request, never answers

export class MockProvider implements ProviderAdapter {
  readonly name = 'mock';
  capabilities: ProviderCapabilities = { idempotentSubmit: true, authoritativeStatus: true };
  fault: Fault = 'none';

  /** reference -> how many times money actually moved. Anything above 1 is a duplicate payment. */
  readonly executions = new Map<string, number>();
  submitCalls = 0;

  private execute(reference: string): string {
    if (!this.executions.has(reference)) this.executions.set(reference, 1);
    // A second submit with the same reference is a no-op (idempotent).
    return `mock_${reference.slice(0, 8)}`;
  }

  async submit(request: SubmitRequest): Promise<SubmitResult> {
    this.submitCalls += 1;
    this.contextsSeen.push(['submit', request.context]);
    switch (this.fault) {
      case 'decline':
        return { outcome: 'declined', reason: 'insufficient test funds' };
      case 'timeout_after_execute':
        this.execute(request.reference);
        return new Promise(() => {}); // never resolves
      case 'timeout_before_execute':
        return new Promise(() => {});
      default: {
        const providerRef = this.execute(request.reference);
        request.markDelivered(this.delivery); // the answer came back, so the goods arrived
        return { outcome: 'completed', providerRef };
      }
    }
  }

  /** Set to have the mock say what arrived: its size, its hash and whether it was all of it. */
  delivery?: DeliveryRecord;

  /** What every resource costs and who is paid. Unset, the mock has no price to give. */
  price?: { amount: string; destination: string };
  quoteCalls = 0;

  async quote(_resource: string): Promise<QuoteResult> {
    this.quoteCalls += 1;
    return this.price ? { status: 'priced', ...this.price } : { status: 'unavailable', reason: 'no price: the mock has none set' };
  }

  /** Set to have the engine store a recovery context with each intent. */
  context?: RecoveryContext;
  /** Every context the engine handed back, in order, tagged by the call it came with. */
  readonly contextsSeen: Array<[call: 'submit' | 'getStatus' | 'findSettlement', context: RecoveryContext | undefined]> = [];

  recoveryContext(): RecoveryContext | undefined {
    return this.context;
  }

  async getStatus(reference: string, _intentAt?: string, context?: RecoveryContext): Promise<StatusResult> {
    this.contextsSeen.push(['getStatus', context]);
    return this.executions.has(reference)
      ? { status: 'completed', providerRef: `mock_${reference.slice(0, 8)}` }
      : { status: 'not_found' };
  }

  /** Set to make the reference lookup fail, as a flaky provider would. */
  settlementLookupFails = false;

  /** What the engine said this provider had reported, each time it asked for a reference. */
  readonly reportedSeen: Array<string | undefined> = [];

  async findSettlement(reference: string, _intentAt?: string, context?: RecoveryContext, reported?: string): Promise<string | undefined> {
    this.contextsSeen.push(['findSettlement', context]);
    this.reportedSeen.push(reported);
    if (this.settlementLookupFails) throw new Error('mock: reference lookup unavailable');
    return this.executions.has(reference) ? `mocktx_${reference.slice(0, 8)}` : undefined;
  }

  duplicatePayments(): number {
    return [...this.executions.values()].filter((count) => count > 1).length;
  }
}
