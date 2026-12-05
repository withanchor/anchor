/**
 * A fake provider with switchable faults, for tests and the demo.
 *
 * It behaves like a well-built provider: submit is idempotent on `reference`
 * and a status query is authoritative. Real providers may be neither. The
 * first job of a real adapter is to find out, and set `capabilities` honestly.
 */
import type { ProviderAdapter, ProviderCapabilities, StatusResult, SubmitRequest, SubmitResult } from '../provider.ts';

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
    switch (this.fault) {
      case 'decline':
        return { outcome: 'declined', reason: 'insufficient test funds' };
      case 'timeout_after_execute':
        this.execute(request.reference);
        return new Promise(() => {}); // never resolves
      case 'timeout_before_execute':
        return new Promise(() => {});
      default:
        return { outcome: 'completed', providerRef: this.execute(request.reference) };
    }
  }

  async getStatus(reference: string, _intentAt?: string): Promise<StatusResult> {
    return this.executions.has(reference)
      ? { status: 'completed', providerRef: `mock_${reference.slice(0, 8)}` }
      : { status: 'not_found' };
  }

  /** Set to make the reference lookup fail, as a flaky provider would. */
  settlementLookupFails = false;

  async findSettlement(reference: string, _intentAt?: string): Promise<string | undefined> {
    if (this.settlementLookupFails) throw new Error('mock: reference lookup unavailable');
    return this.executions.has(reference) ? `mocktx_${reference.slice(0, 8)}` : undefined;
  }

  duplicatePayments(): number {
    return [...this.executions.values()].filter((count) => count > 1).length;
  }
}
