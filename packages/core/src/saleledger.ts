/**
 * The seller's sales ledger (docs/seller.md, section 4).
 *
 * One file per seller and network, `sales.ledger.jsonl`. It is never a
 * buyer's ledger, and neither kind opens the other: the first line binds the
 * file to its kind, its network and its receiving address, once and for
 * ever:
 *
 *   {"seq":1,"at":"…","ledger":{"kind":"sales","network":"eip155:84532","payTo":"0x…"}}
 *
 * The file rules are the buyer's ledger's, from the same code
 * (ledgerfile.ts): one JSON object per line, every append flushed before it
 * returns, an unfinished last line moved aside by the writer, any other bad
 * line refusing the open, one writer by a lock file, and a lock never taken
 * over where funds are real. Nothing is written twice, edited or removed.
 *
 * Every line is judged before it is written, and again when the file is
 * read (salebook.ts): a sale moves only along a listed transition, from the
 * source the design names (S4, S5); one key is one sale (S2); one
 * transaction confirms one sale (S4); nothing is delivered before a
 * settlement is at least claimed (S1).
 *
 * What is never in it: the request body, the answer, the buyer's IP address,
 * any header, any credential. The buyer's wallet address is: it is on the
 * chain already.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { DeliveryRecord, LedgerBinding } from './ledger.ts';
import { AppendFile, moveAside, releaseLock, takeLock, textOf } from './ledgerfile.ts';
import { assertNetwork, LedgerKindMismatch, LedgerNetworkMismatch, type Network } from './network.ts';
import { assertSaleTransition, saleIdFor, type SaleFactKind, type SaleSource, type SaleState } from './sale.ts';
import { SaleBook } from './salebook.ts';

/** What the line that makes a sale records: the first line's fields. Amounts are whole numbers in the token's smallest unit. */
export interface SaleRequest {
  /** The sale's key: for x402, network, token, payer and nonce. The sale's id is derived from it. */
  key: string;
  /** The route it bought, as `METHOD /path` from the configuration. */
  route: string;
  /** The request it paid for: `sha256:` over its method, path, query and body. Never the body itself. */
  fingerprint: string;
  payer: string;
  payTo: string;
  asset: string;
  /** The value in the signed authorisation. */
  authorised: string;
  /** When the authorisation stops being valid, in seconds. */
  validBefore: number;
  facilitator: string;
  delivery: string;
  flow: string;
  /**
   * The SHA-256 of the buyer's payment identifier, when it sent one, as
   * `sha256:` and the hex: never the identifier itself, which is enough to
   * fetch the sale's answer again. The seller's proxy finds the sale of a
   * re-ask by it. The ledger does not enforce one sale for one identifier.
   */
  paymentIdentifier?: string;
}

/** One line about a sale. A line with a `kind` is a fact: its `from` and `to` are both the sale's state. */
export interface SaleEvent {
  seq: number;
  at: string;
  saleId: string;
  from: SaleState | null;
  to: SaleState;
  source: SaleSource;
  kind?: SaleFactKind;
  /** On the line that makes the sale only. */
  request?: SaleRequest;
  transaction?: string;
  /** The index of the `Transfer` log, on a confirmed line. */
  logIndex?: number;
  /** The block read, on a chain line. */
  block?: number;
  /** On a chain line: whether the read was at the finalised block. */
  finalised?: boolean;
  /** On a confirmed line: the value the transfer moved. */
  settled?: string;
  /** On a refund or late payment: how much. */
  amount?: string;
  /** On a delivered or redelivered fact: size, SHA-256, whether it was all of it. */
  delivery?: DeliveryRecord;
  /** On a delivered or redelivered fact: the HTTP status sent. */
  status?: number;
  note?: string;
}

/** The three amounts kept apart, as whole numbers in the token's smallest unit. */
export interface SaleAmounts {
  authorised: string;
  /** Set once the sale is confirmed. */
  settled?: string;
  /** The sum of `refunded` facts. */
  refunded: string;
}

/** A sale as the ledger replays it. */
export interface Sale {
  id: string;
  request: SaleRequest;
  state: SaleState;
  amounts: SaleAmounts;
  /** The transaction the sale is known by: the one claimed, seen, then confirmed. */
  transaction?: string;
  /** Whether the answer was sent. Tracked apart from `state`, which is only about the money. */
  delivered: boolean;
  delivery?: DeliveryRecord;
  /** The facts recorded, in order. */
  facts: SaleFactKind[];
  history: SaleEvent[];
}

type Extra = Partial<Pick<SaleEvent, 'transaction' | 'logIndex' | 'block' | 'finalised' | 'settled' | 'amount' | 'delivery' | 'status' | 'note'>>;

const PAY_TO = /^[\x21-\x7E]{1,100}$/;

export class SaleLedger {
  readonly path: string;
  readonly network: Network;
  /** The receiving address the file belongs to, as given. */
  readonly payTo: string;
  private readonly book = new SaleBook();
  private readonly file: AppendFile | undefined;
  private seq = 0;
  private bound?: { network: string; payTo: string };
  private lock?: string;

  /**
   * Open the sales ledger at `path` for the given network and receiving
   * address, creating and binding it if need be. Throws, before anything is
   * written: `LedgerKindMismatch` for a buyer's ledger,
   * `LedgerNetworkMismatch` for a file bound to another network or address,
   * `LedgerLocked` if it has another writer, and an error naming the line
   * for any line that cannot be read or that the ledger would not have
   * written.
   */
  constructor(path: string, binding: { network: Network; payTo: string }, mode: 'write' | 'read' = 'write') {
    assertNetwork(binding.network);
    if (typeof binding.payTo !== 'string' || !PAY_TO.test(binding.payTo)) throw new Error('a sales ledger belongs to a receiving address: 1 to 100 printable characters');
    this.path = path;
    this.network = binding.network;
    this.payTo = binding.payTo;
    this.book.payTo = binding.payTo.toLowerCase();
    if (mode === 'read') {
      const text = textOf(path);
      if (text !== undefined) this.replay(text, true);
      this.checkBound();
      this.file = undefined;
      return;
    }
    // Refused for what it is before its lock is touched.
    const before = textOf(path);
    if (before !== undefined) SaleLedger.whatItIs(path, before, binding);
    const lock = takeLock(path, !binding.network.realFunds);
    try {
      this.file = this.open();
    } catch (error) {
      releaseLock(path, lock);
      throw error;
    }
    this.lock = lock;
  }

  /** The sales in the ledger at `path`, for someone who is not its writer. Reads only; a file that is not there holds none. */
  static read(path: string, binding: { network: Network; payTo: string }): Sale[] {
    return new SaleLedger(path, binding, 'read').sales();
  }

  /** The refusal for a file that is not this ledger, from its bindings and the look of its lines. Only reads. */
  private static whatItIs(path: string, text: string, binding: { network: Network; payTo: string }): void {
    for (const line of text.split('\n')) {
      if (!line.includes('"ledger"') && !line.includes('"paymentId"')) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // opening says what is wrong with it
      }
      if (typeof parsed !== 'object' || parsed === null) continue;
      if ('paymentId' in parsed && !('saleId' in parsed)) throw new LedgerKindMismatch(SaleLedger.notMine(path));
      const ledger = parsed.ledger as Record<string, unknown> | undefined;
      if (typeof ledger !== 'object' || ledger === null) continue;
      if (ledger.kind !== 'sales') throw new LedgerKindMismatch(SaleLedger.notMine(path));
      SaleLedger.sameBinding(path, ledger, binding.network.id, binding.payTo);
    }
  }

  private static notMine(path: string): string {
    return `ledger ${path} is a buyer's ledger, not a seller's sales ledger: it is never opened as one. Open it with Ledger, and check it with checkLedger`;
  }

  private static sameBinding(path: string, ledger: Record<string, unknown>, network: string, payTo: string): void {
    if (ledger.network !== network) throw new LedgerNetworkMismatch(`sales ledger ${path} belongs to the network ${String(ledger.network)} and cannot be opened on ${network}`);
    if (typeof ledger.payTo !== 'string' || ledger.payTo.toLowerCase() !== payTo.toLowerCase()) {
      throw new LedgerNetworkMismatch(`sales ledger ${path} belongs to the receiving address ${String(ledger.payTo)} and cannot be opened for ${payTo}: a sales ledger belongs to one receiving address for ever`);
    }
  }

  private open(): AppendFile {
    let unfinished: Buffer | undefined;
    let wholeLines = 0;
    if (existsSync(this.path)) {
      const data = readFileSync(this.path);
      wholeLines = data.lastIndexOf(0x0a) + 1;
      if (wholeLines < data.length) unfinished = data.subarray(wholeLines);
      this.replay(data.toString('utf8'), false);
    }
    this.checkBound();
    if (unfinished) moveAside(this.path, wholeLines, unfinished);
    const file = new AppendFile(this.path);
    try {
      if (this.bound === undefined) {
        const binding: LedgerBinding = { seq: this.seq + 1, at: new Date().toISOString(), ledger: { kind: 'sales', network: this.network.id, payTo: this.payTo } };
        file.write(JSON.stringify(binding));
        this.seq = binding.seq;
        this.bound = { network: this.network.id, payTo: this.payTo };
      }
    } catch (error) {
      file.close();
      throw error;
    }
    return file;
  }

  /** A file that holds sales says which network and address they belong to. */
  private checkBound(): void {
    if (this.bound === undefined && this.book.sales.size > 0) {
      throw new LedgerNetworkMismatch(`sales ledger ${this.path} holds sales and does not say which network and receiving address they belong to`);
    }
  }

  /** Rebuild the sales from the file, judging every line. A writer never takes what follows the last line ending for a line; a reader does if all of it is there. */
  private replay(text: string, asReader: boolean): void {
    const lines = text.split('\n');
    const tail = lines.length - 1;
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      if (index === tail && !asReader) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (index === tail) continue; // a line its writer has not finished
        throw new Error(`sales ledger ${this.path}: line ${index + 1} cannot be read, and it is not a line left unfinished at the end. What the file holds is not known`);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`sales ledger ${this.path}: line ${index + 1} is neither a sale's line nor a binding`);
      const event = parsed as Record<string, unknown>;
      if ('ledger' in event) {
        const ledger = event.ledger as Record<string, unknown> | null;
        if (typeof ledger !== 'object' || ledger === null || ledger.kind !== 'sales') throw new LedgerKindMismatch(SaleLedger.notMine(this.path));
        if (typeof ledger.network !== 'string' || ledger.network === '') throw new Error(`sales ledger ${this.path}: line ${index + 1} is a binding that names no network`);
        if (this.bound !== undefined) SaleLedger.sameBinding(this.path, ledger, this.bound.network, this.bound.payTo);
        SaleLedger.sameBinding(this.path, ledger, this.network.id, this.payTo);
        this.bound = { network: ledger.network, payTo: String(ledger.payTo) };
      } else {
        if ('paymentId' in event && !('saleId' in event)) throw new LedgerKindMismatch(SaleLedger.notMine(this.path));
        const why = this.book.judge(event);
        if (why !== undefined) throw new Error(`sales ledger ${this.path}: line ${index + 1}: ${why}`);
        this.book.apply(event as unknown as SaleEvent);
      }
      if (Number.isSafeInteger(event.seq)) this.seq = Math.max(this.seq, event.seq as number);
    }
  }

  /** Judge, write, flush, then follow. Returns only once the line is on disk; a line the ledger would refuse is never written. */
  private append(partial: Omit<SaleEvent, 'seq' | 'at'>): Sale {
    const event: SaleEvent = { seq: this.seq + 1, at: new Date().toISOString(), ...partial };
    const why = this.book.judge(event as unknown as Record<string, unknown>);
    if (why !== undefined) throw new Error(`sales ledger: sale ${event.saleId}: ${why}`);
    if (this.file === undefined) throw new Error(`sales ledger: ${this.path} was opened for reading only`);
    this.file.write(JSON.stringify(event));
    this.book.apply(event);
    this.seq = event.seq;
    return this.book.sale(event.saleId)!;
  }

  /**
   * Make the sale for a payment that passed the proxy's own checks, as
   * `received`. Its id is derived from its key; a key the ledger already
   * holds is refused, whatever became of its sale (S2).
   */
  receive(request: SaleRequest): Sale {
    if (typeof request?.key !== 'string' || request.key === '') throw new Error('sales ledger: a sale needs a key');
    const holder = this.book.byKey(request.key);
    if (holder) throw new Error(`sales ledger: this authorisation already belongs to sale ${holder.id}, which is ${holder.state}: one authorisation is one sale (S2)`);
    return this.append({ saleId: saleIdFor(request.key), from: null, to: 'received', source: 'proxy', request: { ...request } });
  }

  /** Move a sale along a listed transition (S5), from the source the design names for where it goes (S4). */
  move(saleId: string, to: SaleState, source: SaleSource, extra: Extra = {}): Sale {
    const sale = this.book.sale(saleId);
    if (!sale) throw new Error(`sales ledger: no sale ${saleId}`);
    // The listed moves and their sources, refused as InvalidSaleTransition before anything else is judged.
    assertSaleTransition(saleId, sale.state, to, source, extra.finalised === true);
    return this.append({ saleId, from: sale.state, to, source, ...extra });
  }

  /** Record a fact about a sale. It does not move: this works on a final one. Only the size and hash of a delivery are written. */
  record(saleId: string, kind: SaleFactKind, source: SaleSource, extra: Extra = {}): Sale {
    const sale = this.book.sale(saleId);
    if (!sale) throw new Error(`sales ledger: no sale ${saleId}`);
    const { delivery, ...rest } = extra;
    const record = delivery === undefined ? undefined : { bytes: delivery.bytes, sha256: delivery.sha256, complete: delivery.complete };
    return this.append({ saleId, from: sale.state, to: sale.state, source, kind, ...rest, ...(record ? { delivery: record } : {}) });
  }

  sale(saleId: string): Sale | undefined {
    return this.book.sale(saleId);
  }

  byKey(key: string): Sale | undefined {
    return this.book.byKey(key);
  }

  sales(): Sale[] {
    return [...this.book.sales.values()];
  }

  /** Close the file and let go of the lock. A second call does nothing. */
  close(): void {
    if (this.file === undefined || this.lock === undefined) return;
    const lock = this.lock;
    this.lock = undefined;
    try {
      this.file.close();
    } finally {
      releaseLock(this.path, lock);
    }
  }
}
