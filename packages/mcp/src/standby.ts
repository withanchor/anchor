/**
 * A payment server whose ledger another writer holds.
 *
 * A ledger has one writer (see `Ledger` in `@withanchor/core`). Agent tools
 * start a payment server for each session, so two sessions on one settings
 * file meet at the ledger, and the second finds it locked. It does not fail
 * to start: a session with no tools at all gives nobody a reason. It serves
 * what needs no writer and refuses the one thing that does.
 *
 *   quote   as ever. A price is asked of the seller, and nothing is written.
 *   read    from what the ledger and the kept responses hold now, read and
 *           not opened: what the other server was paid for can be read here.
 *   pay     tries to open the ledger for writing. While the other writer
 *           holds it, nothing is paid, signed or recorded, and the answer
 *           says so. Once it is free, this server becomes the writer: it
 *           reads the whole ledger, so it knows every purchase the other
 *           one made, asks the chain about anything left open, and pays.
 *           From then on it is an ordinary payment server.
 *
 * It never removes a lock. A lock left behind by a writer that is gone is
 * taken over by the ledger itself where that is allowed (no real funds, and
 * certainly gone); where it is not, a person looks, and `pay` says that and
 * does not say how the file is removed: an agent reads these answers.
 */
import { LedgerLocked, LOCK_SUFFIX } from '@withanchor/core';
import { PairedLedger } from './pair.ts';
import type { CallOptions } from './request.ts';
import type { PayAnswer, PayOptions, PaymentService, QuoteAnswer, ReadAnswer } from './service.ts';

/** What the tools need of a payment server: the full one, this one, or one that pays on two networks and so over `both`. */
export type ToolService = Pick<PaymentService, 'start' | 'stop' | 'readResponse' | 'quote' | 'pay'> & { readonly unit: { label: string; decimals: number; protocol: 'x402' | 'mpp' | 'both' } };

export interface StandbyOptions {
  /** Why the ledger could not be opened for writing when the server started. */
  held: LedgerLocked;
  /** A service over what the ledger holds now, read and not opened. Asked for afresh at each call. Never used to pay. */
  view: () => ToolService;
  /** Open the ledger for writing and hand back the service that pays, started. Throws `LedgerLocked` while it is held. */
  open: () => Promise<ToolService>;
  /** Where the settings name two networks, whose ledger a path is, so that an answer says which of the two is held. */
  networkOf?: (ledgerPath: string) => string | undefined;
  log?: (line: string) => void;
}

export class StandbyService implements ToolService {
  private held: LedgerLocked;
  private readonly view: () => ToolService;
  private readonly open: () => Promise<ToolService>;
  private readonly networkOf: (ledgerPath: string) => string | undefined;
  private readonly log: (line: string) => void;
  /** The service that pays, once this server is the ledger's writer. */
  private live?: ToolService;
  /** The one try at becoming the writer that is under way, shared by every call that arrives meanwhile. */
  private opening?: Promise<ToolService | undefined>;
  /** What stopped the last try at becoming the writer, when it was not the lock. */
  private problem?: string;
  private stopped = false;

  constructor(options: StandbyOptions) {
    this.held = options.held;
    this.view = options.view;
    this.open = options.open;
    this.networkOf = options.networkOf ?? (() => undefined);
    this.log = options.log ?? ((line) => console.error(line));
  }

  get unit(): ToolService['unit'] {
    return (this.live ?? this.view()).unit;
  }

  /** Nothing to resolve: the ledger's writer asks the chain about what is open, and this is not it. */
  async start(): Promise<void> {}

  stop(): void {
    this.stopped = true;
    this.live?.stop();
  }

  quote(url: string, call?: CallOptions): Promise<QuoteAnswer> {
    return (this.live ?? this.view()).quote(url, call);
  }

  readResponse(reference: string, offset: number, length?: number): ReadAnswer | { refused: string } {
    return (this.live ?? this.view()).readResponse(reference, offset, length);
  }

  async pay(url: string, maxAmount: string, options: PayOptions = {}): Promise<PayAnswer> {
    const live = this.live ?? (await this.becomeWriter());
    if (live) return live.pay(url, maxAmount, options);
    return this.refusal(options);
  }

  /** Try to open the ledger for writing. One try at a time; undefined while it cannot be had. */
  private becomeWriter(): Promise<ToolService | undefined> {
    if (this.stopped) return Promise.resolve(undefined);
    this.opening ??= (async () => {
      try {
        const live = await this.open();
        this.live = live;
        if (this.stopped) live.stop();
        this.log('ledger: the other payment server has stopped. This one is now its writer, and pays');
        return live;
      } catch (error) {
        if (error instanceof LedgerLocked) this.held = error;
        else if (error instanceof PairedLedger) {
          // How a person puts it right is for the person's log, and not for the agent that reads the answer.
          this.log(`ledger: ${error.message}`);
          this.problem = error.forAgent;
        } else this.problem = (error as Error).message;
        return undefined;
      } finally {
        this.opening = undefined;
      }
    })();
    return this.opening;
  }

  private refusal(options: PayOptions): PayAnswer {
    const intent = options.intentId === undefined ? {} : { intent_id: options.intentId };
    const nothing = { state: 'not_paid' as const, delivered: false, ask_again: 'safe' as const, ...intent };
    if (this.problem !== undefined) {
      const reason = `this payment server could not take over the ledger: ${this.problem}`;
      this.problem = undefined;
      return { ...nothing, reason, note: 'Nothing was paid, signed or recorded. Tell the person who runs the payment server what this says.', ask_again_note: 'Asking again is safe: nothing was sent. It will not pay until the problem above is dealt with.' };
    }
    const { holder, running, path } = this.held;
    const network = this.networkOf(path);
    const who = holder.pid === undefined ? '' : ` (process ${holder.pid}${holder.started ? `, started at ${holder.started}` : ''})`;
    if (running === true) {
      return {
        ...nothing,
        reason: `another payment server${who} has ${network === undefined ? 'this ledger' : `the ledger for ${network}`} open, and a ledger has one writer at a time. ${network === undefined ? '' : 'Nothing is paid on either network without both ledgers. '}This one can quote and read, and cannot pay until that one stops`,
        note:
          'Nothing was paid, signed or recorded. This usually means another session of an agent tool is running with the same Anchor settings. ' +
          'Pay from that session, or ask the person to close it and then call pay again here: this server takes over the ledger as soon as it is free. ' +
          "If the person finds no other session running, the payment server's own log says what they should check.",
        ask_again_note: 'Asking again is safe: nothing was sent. It pays once the other payment server has stopped.',
      };
    }
    return {
      ...nothing,
      reason:
        `${network === undefined ? "the ledger's lock file" : `the lock file of the ledger for ${network}`} was left behind by a payment server that stopped without closing the ledger${who}, or this server cannot tell whether that one is still running. ` +
        'A ledger has one writer at a time, so nothing is paid while the lock is there',
      note:
        `Nothing was paid, signed or recorded. This needs a person: tell them that the lock file ${path + LOCK_SUFFIX} is there and that the payment server's own log says what to check. ` +
        'Do not touch the file: only a person can tell whether another payment server is still writing the ledger.',
      ask_again_note: 'Asking again is safe: nothing was sent. It will not pay until a person has dealt with the lock.',
    };
  }
}
