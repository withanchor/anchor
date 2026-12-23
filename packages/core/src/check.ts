/**
 * Checking a ledger file without being its writer.
 *
 * `Ledger` refuses to open a file with something wrong in it, and says the
 * first thing it met. That is right for something about to pay. `checkLedger`
 * is for a person, or a script, that wants to know what state a file is in:
 * it reads the whole file, goes on past each problem, and reports all of
 * them, with line numbers.
 *
 * It reads the file and does nothing else. It does not open it for writing,
 * does not bind it to a network, and does not move an unfinished last line
 * aside: that belongs to the ledger's one writer.
 *
 * What it reports:
 *
 *   unreadable-line       a line that is not JSON, or not an event or a
 *                         binding, and is not an unfinished last line
 *   illegal-event         an event the ledger would not have written: a
 *                         transition that is not listed (I1), one out of a
 *                         final state (I2), a second `submitting` (I3), an
 *                         `unknown` resolved without evidence (I5), a second
 *                         payment under a key already used (I6), an event
 *                         that starts from a state the payment is not in, a
 *                         fact that is not a fact, an approval recorded on
 *                         the wrong event or for a second payment, a
 *                         second open attempt at one intent (I7)
 *   unfinished-last-line  bytes after the last line ending: a line whose
 *                         writer died, or has not finished yet
 *   network               the file is bound to two networks, has a binding
 *                         that names none, or does not belong to the network
 *                         it was asked about; or it is a seller's sales
 *                         ledger, which `checkSaleLedger` checks instead
 *   file                  the file is not there or cannot be read
 *
 * and, apart from the findings, which payments need recovery: the ones left
 * in `submitting`, `submitted` or `unknown`. Those are not damage. They are
 * what recovery is for.
 *
 * The rules here are the ledger's own, said a second time, because the
 * ledger stops at the first problem and this must not. A test changes a
 * sound ledger in several hundred ways and holds the two together: whatever
 * `Ledger.read` refuses, this reports.
 *
 * Not checked: sequence numbers, time order, signatures or policies, and
 * whether anything in the file is true of the world. A sound ledger is one
 * its writer could have written, no more.
 */
import { readFileSync } from 'node:fs';
import { bindingsIn } from './ledgerfile.ts';
import { SALE_TERMINAL, type SaleState } from './sale.ts';
import { SaleBook } from './salebook.ts';
import type { SaleEvent } from './saleledger.ts';
import { assertTransition, NEEDS_RECOVERY, TRANSITIONS, type State } from './state.ts';

export type LedgerFindingKind = 'unreadable-line' | 'illegal-event' | 'unfinished-last-line' | 'network' | 'file';

export interface LedgerFinding {
  kind: LedgerFindingKind;
  /** The line of the file, counted from 1. Absent when the finding is about the file as a whole. */
  line?: number;
  /** The payment the line is about, when it names one. */
  paymentId?: string;
  message: string;
}

/** A payment left in a state that recovery must resolve. */
export interface OpenPayment {
  paymentId: string;
  state: State;
  /** The line that put it in that state, and when that line says it was written. */
  line: number;
  at: string;
}

export interface LedgerCheck {
  path: string;
  /** Whole lines that are not blank. An unfinished last line is not one of them. */
  lines: number;
  /** Payments the file creates, sound or not. */
  payments: number;
  /** How many payments are in each state. A payment with a finding has no state to count. */
  states: Partial<Record<State, number>>;
  /** The network the file is bound to, if it has a binding. */
  network?: string;
  /** Everything wrong with the file. Empty for a file its writer could have written. */
  findings: LedgerFinding[];
  /** Payments left in `submitting`, `submitted` or `unknown`, in the order the file creates them. */
  needsRecovery: OpenPayment[];
  /** Lines about a payment that already has a finding. They are counted and not judged. */
  linesNotJudged: number;
}

export interface LedgerCheckOptions {
  /** The id of the network the ledger should belong to. When given, a ledger bound to another, or to none, is a finding. */
  network?: string;
}

/** As much of a payment as the check has to follow. */
interface Followed {
  state: State;
  submissions: number;
  line: number;
  at: string;
  /** Set once a line about this payment was a finding: what state it is in is then not known. */
  lost: boolean;
  /** The intent it is an attempt at, if its request names one. */
  intentId?: string;
  /** What it was to pay, as its request says. */
  amount?: unknown;
  /** Set once a refund was recorded for it: a payment is refunded once. */
  refunded?: true;
}

const isState = (value: unknown): value is State => typeof value === 'string' && Object.hasOwn(TRANSITIONS, value);

function isDeliveryRecord(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { bytes, sha256, complete } = value as Record<string, unknown>;
  return Number.isSafeInteger(bytes) && (bytes as number) >= 0 && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) && typeof complete === 'boolean';
}

function isRefundRecord(value: unknown): value is { transaction: string; amount: string; sender: string } {
  if (typeof value !== 'object' || value === null) return false;
  const { transaction, amount, sender } = value as Record<string, unknown>;
  const text = (item: unknown) => typeof item === 'string' && item.length > 0 && item.length <= 200;
  return text(transaction) && text(sender) && typeof amount === 'string' && /^[1-9][0-9]{0,77}$/.test(amount);
}

/** Why a fact is not one the ledger would have written, or undefined if it is. The ledger's `assertFact`, said again. */
function whyNotAFact(payment: Followed | undefined, id: string, event: Record<string, unknown>): string | undefined {
  const kind = String(event.kind);
  if (!payment) return `a ${kind} event for a payment the file has not created`;
  if (event.from !== payment.state || event.to !== payment.state) {
    return `a ${kind} event cannot move payment ${id} (${String(event.from)} -> ${String(event.to)}, state is ${payment.state})`;
  }
  if (event.kind === 'refund') {
    if (event.source !== 'verified') return 'a refund must be verified on the chain; nobody\'s word records one';
    if (event.delivery !== undefined) return 'a delivery record belongs on a delivery event';
    if (!isRefundRecord(event.refund)) return 'a refund record is a transaction, an amount that is a whole number above zero, and a sender';
    if (payment.state !== 'completed') return `it is ${payment.state}, and only a completed payment can have been refunded`;
    if (payment.refunded) return 'it already has a refund on record; a payment is refunded once';
    if (typeof payment.amount !== 'string' || !/^\d+$/.test(payment.amount) || BigInt(event.refund.amount) > BigInt(payment.amount)) {
      return `a refund of ${event.refund.amount} is more than the ${String(payment.amount)} it paid`;
    }
    payment.refunded = true;
    return undefined;
  }
  if (event.refund !== undefined) return 'a refund record belongs on a refund event';
  if (event.kind === 'reference') {
    if (event.source !== 'verified') return 'a reference must be verified by the provider or chain';
    if (typeof event.providerRef !== 'string' || event.providerRef === '') return 'a reference event needs a providerRef';
    if (event.delivery !== undefined) return 'a delivery record belongs on a delivery event';
    return undefined;
  }
  if (event.kind === 'delivery') {
    if (event.source !== 'reported') return 'delivery is reported by the SDK that saw it, not verified by a provider';
    if (event.delivery !== undefined && !isDeliveryRecord(event.delivery)) return 'a delivery record is a whole number of bytes, a sha256 in lower-case hex and whether it was complete';
    return undefined;
  }
  return `unknown event kind ${kind}`;
}

/**
 * Read the ledger at `path` and report what is wrong with it and which of its
 * payments need recovery. Nothing is written, moved or created, and nothing
 * is thrown for what the file holds: a file that is not there is a finding.
 */
export function checkLedger(path: string, options: LedgerCheckOptions = {}): LedgerCheck {
  const check: LedgerCheck = { path, lines: 0, payments: 0, states: {}, findings: [], needsRecovery: [], linesNotJudged: 0 };
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    check.findings.push({ kind: 'file', message: code === 'ENOENT' ? `no such file: ${path}` : `${path} could not be read: ${code ?? (error instanceof Error ? error.message : String(error))}` });
    return check;
  }

  // Everything up to the last line ending is whole lines. What follows it is not a line.
  const whole = data.lastIndexOf(0x0a) + 1;
  const lines = data.subarray(0, whole).toString('utf8').split('\n');
  // A seller's sales ledger is not judged by a buyer's rules: it is said what it is, once.
  const sales = bindingsIn(data.toString('utf8')).find((binding) => binding.ledger.kind !== undefined);
  if (sales) {
    check.lines = lines.filter((line) => line.trim()).length;
    check.findings.push({
      kind: 'network',
      line: sales.line,
      message: sales.ledger.kind === 'sales' ? 'this is a seller\'s sales ledger, not a buyer\'s: check it with checkSaleLedger (the ledger check command does so by itself)' : `this file says it is a ledger of another kind (${String(sales.ledger.kind).slice(0, 40)})`,
    });
    return check;
  }
  const payments = new Map<string, Followed>();
  const keys = new Map<string, string>();
  /** Approval id -> the payment it authorised. */
  const approvals = new Map<string, string>();
  /** Intent id -> its one attempt whose outcome is open (I7). */
  const openByIntent = new Map<string, string>();
  let bound: string | undefined;

  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const number = index + 1;
    check.lines += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      check.findings.push({ kind: 'unreadable-line', line: number, message: 'cannot be read as JSON, and it is not a line left unfinished at the end. What it held is not known' });
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      check.findings.push({ kind: 'unreadable-line', line: number, message: 'is JSON and is neither an event nor a binding' });
      continue;
    }
    const event = parsed as Record<string, unknown>;

    if ('ledger' in event) {
      const id = (event.ledger as { network?: unknown } | null)?.network;
      if (typeof id !== 'string' || id.length === 0) {
        check.findings.push({ kind: 'network', line: number, message: 'is a binding that names no network' });
      } else if (bound !== undefined && bound !== id) {
        check.findings.push({ kind: 'network', line: number, message: `the file is bound to two networks, ${bound} and ${id}` });
      } else {
        bound = id;
      }
      continue;
    }

    const id = event.paymentId;
    if (typeof id !== 'string' || id === '') {
      check.findings.push({ kind: 'unreadable-line', line: number, message: 'is JSON and is neither an event nor a binding: it names no payment' });
      continue;
    }
    const payment = payments.get(id);
    if (payment?.lost) {
      check.linesNotJudged += 1;
      continue;
    }
    const illegal = (message: string) => {
      check.findings.push({ kind: 'illegal-event', line: number, paymentId: id, message: `payment ${id}: ${message}` });
      // What state the payment is in is no longer known, so what follows cannot be judged.
      if (payment) payment.lost = true;
    };

    // An approval's id belongs on the event that authorises a payment, and on no other.
    const approvalId = event.approvalId;
    if (approvalId !== undefined && (event.kind !== undefined || event.to !== 'authorized' || typeof approvalId !== 'string' || approvalId === '')) {
      illegal('an approval is recorded with the event that authorises a payment, and with no other');
      continue;
    }
    if (event.kind !== undefined) {
      const why = whyNotAFact(payment, id, event);
      if (why !== undefined) illegal(why);
      continue;
    }
    if (!isState(event.to) || (event.from !== null && !isState(event.from))) {
      illegal(`${String(event.from)} -> ${String(event.to)} names a state that does not exist`);
      continue;
    }
    const at = typeof event.at === 'string' ? event.at : '';
    if (!payment) {
      const key = (event.request as { idempotencyKey?: unknown } | undefined)?.idempotencyKey;
      if (event.from !== null || event.to !== 'created' || typeof key !== 'string') {
        illegal('the first event of a payment must create it');
        // The file has not created this payment, so it is not counted as one.
        continue;
      }
      const holder = keys.get(key);
      if (holder !== undefined) {
        illegal(`idempotency key ${key} already belongs to payment ${holder} (I6)`);
        continue;
      }
      keys.set(key, id);
      const intentId = (event.request as { intentId?: unknown }).intentId;
      payments.set(id, { state: 'created', submissions: 0, line: number, at, lost: false, amount: (event.request as { amount?: unknown }).amount, ...(typeof intentId === 'string' ? { intentId } : {}) });
      continue;
    }
    if (event.from === null) {
      illegal(`created a second time; it is ${payment.state}`);
      continue;
    }
    // Said before the transition is judged: a line that starts from the wrong state usually means one before it is missing.
    if (event.from !== payment.state) {
      illegal(`the event expects ${event.from} but the payment is ${payment.state}`);
      continue;
    }
    try {
      assertTransition(id, payment.state, event.to, event.source === 'verified' ? 'verified' : 'reported');
    } catch (error) {
      illegal((error instanceof Error ? error.message : String(error)).replace(`payment ${id}: `, ''));
      continue;
    }
    if (event.to === 'submitting' && payment.submissions >= 1) {
      illegal('submitted twice (I3)');
      continue;
    }
    if (event.to === 'submitting' && payment.intentId !== undefined) {
      const holder = openByIntent.get(payment.intentId);
      if (holder !== undefined && holder !== id) {
        illegal(`sent while payment ${holder}, for the same intent ${payment.intentId}, is still open (I7)`);
        continue;
      }
    }
    if (typeof approvalId === 'string') {
      const holder = approvals.get(approvalId);
      if (holder !== undefined) {
        illegal(`approval ${approvalId} was already used, by payment ${holder}`);
        continue;
      }
      approvals.set(approvalId, id);
    }
    if (event.to === 'submitting') payment.submissions += 1;
    payment.state = event.to;
    if (payment.intentId !== undefined) {
      if (NEEDS_RECOVERY.has(payment.state)) openByIntent.set(payment.intentId, id);
      else if (openByIntent.get(payment.intentId) === id) openByIntent.delete(payment.intentId);
    }
    payment.line = number;
    payment.at = at;
  }

  if (whole < data.length) {
    const tail = data.subarray(whole);
    let all = false;
    try {
      JSON.parse(tail.toString('utf8'));
      all = true;
    } catch {
      // part of a line
    }
    check.findings.push({
      kind: 'unfinished-last-line',
      line: lines.length,
      message:
        `${tail.length} bytes with no line ending after them: a line its writer did not finish, or has not finished yet. ` +
        (all ? 'All of it is there but the ending. ' : '') +
        'It is not an event. The writer moves it aside when it next opens the ledger',
    });
  }

  check.network = bound;
  if (options.network !== undefined && bound !== options.network) {
    check.findings.push({
      kind: 'network',
      message: bound === undefined ? `the file does not say which network it belongs to; it was checked as the ledger of ${options.network}` : `the file belongs to the network ${bound}, not ${options.network}`,
    });
  }

  check.payments = payments.size;
  for (const [paymentId, payment] of payments) {
    if (payment.lost) continue;
    check.states[payment.state] = (check.states[payment.state] ?? 0) + 1;
    if (NEEDS_RECOVERY.has(payment.state)) check.needsRecovery.push({ paymentId, state: payment.state, line: payment.line, at: payment.at });
  }
  return check;
}

/** A sale left in a state that is not final. */
export interface OpenSale {
  saleId: string;
  state: SaleState;
  /** The line that put it in that state, and when that line says it was written. */
  line: number;
  at: string;
}

/** What `checkSaleLedger` found: `LedgerCheck`'s report, for a seller's sales ledger. */
export interface SaleLedgerCheck {
  path: string;
  /** Whole lines that are not blank. An unfinished last line is not one of them. */
  lines: number;
  /** Sales the file makes, sound or not. */
  sales: number;
  /** How many sales are in each state. A sale with a finding has no state to count. */
  states: Partial<Record<SaleState, number>>;
  /** The network and the receiving address the file is bound to, if it has a binding. */
  network?: string;
  payTo?: string;
  /** Everything wrong with the file. Empty for a file its writer could have written. */
  findings: LedgerFinding[];
  /**
   * Sales that are not final, in the order the file makes them: `received`
   * and `verified` ones the proxy cancels when it next starts, and
   * `settling`, `claimed` and `unknown` ones only a read of the chain at
   * the finalised block can decide.
   */
  open: OpenSale[];
  /** Lines about a sale that already has a finding. They are counted and not judged. */
  linesNotJudged: number;
}

/**
 * Read the seller's sales ledger at `path` and report what is wrong with it
 * and which of its sales are not final. What `checkLedger` is for a buyer's
 * ledger, with the sales ledger's own rules (the ones `SaleLedger` enforces,
 * from the same code). Nothing is written, moved or created, and nothing is
 * thrown for what the file holds.
 *
 * `network` and `payTo`, when given, are what the file should be bound
 * to; a file bound to another, or to none, is a finding.
 */
export function checkSaleLedger(path: string, options: { network?: string; payTo?: string } = {}): SaleLedgerCheck {
  const check: SaleLedgerCheck = { path, lines: 0, sales: 0, states: {}, findings: [], open: [], linesNotJudged: 0 };
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    check.findings.push({ kind: 'file', message: code === 'ENOENT' ? `no such file: ${path}` : `${path} could not be read: ${code ?? (error instanceof Error ? error.message : String(error))}` });
    return check;
  }
  const whole = data.lastIndexOf(0x0a) + 1;
  const lines = data.subarray(0, whole).toString('utf8').split('\n');
  const book = new SaleBook();
  if (options.payTo !== undefined) book.payTo = options.payTo.toLowerCase();
  /** Sale id -> where it was last moved; and the sales whose state is no longer known. */
  const where = new Map<string, { line: number; at: string }>();
  const lost = new Set<string>();
  let bound: { network: string; payTo: string } | undefined;

  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const number = index + 1;
    check.lines += 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      check.findings.push({ kind: 'unreadable-line', line: number, message: 'cannot be read as JSON, and it is not a line left unfinished at the end. What it held is not known' });
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      check.findings.push({ kind: 'unreadable-line', line: number, message: 'is JSON and is neither a sale\'s line nor a binding' });
      continue;
    }
    const event = parsed as Record<string, unknown>;
    if ('ledger' in event) {
      const ledger = event.ledger as Record<string, unknown> | null;
      if (typeof ledger !== 'object' || ledger === null || ledger.kind !== 'sales') {
        check.findings.push({ kind: 'network', line: number, message: 'this is a buyer\'s ledger, not a seller\'s sales ledger: check it with checkLedger (the ledger check command does so by itself)' });
        return check;
      }
      if (typeof ledger.network !== 'string' || ledger.network === '' || typeof ledger.payTo !== 'string' || ledger.payTo === '') {
        check.findings.push({ kind: 'network', line: number, message: 'is a binding that names no network or no receiving address' });
      } else if (bound !== undefined && (bound.network !== ledger.network || bound.payTo.toLowerCase() !== ledger.payTo.toLowerCase())) {
        check.findings.push({ kind: 'network', line: number, message: `the file is bound twice: to ${bound.network} and ${bound.payTo}, and to ${ledger.network} and ${ledger.payTo}` });
      } else {
        bound = { network: ledger.network, payTo: ledger.payTo };
        book.payTo ??= ledger.payTo.toLowerCase();
      }
      continue;
    }
    if ('paymentId' in event && !('saleId' in event)) {
      check.findings.push({ kind: 'network', line: number, message: 'this is a buyer\'s ledger, not a seller\'s sales ledger: check it with checkLedger (the ledger check command does so by itself)' });
      return check;
    }
    const id = event.saleId;
    if (typeof id !== 'string' || id === '') {
      check.findings.push({ kind: 'unreadable-line', line: number, message: 'is JSON and is neither a sale\'s line nor a binding: it names no sale' });
      continue;
    }
    if (lost.has(id)) {
      check.linesNotJudged += 1;
      continue;
    }
    const why = book.judge(event);
    if (why !== undefined) {
      check.findings.push({ kind: 'illegal-event', line: number, message: `sale ${id}: ${why}` });
      // What state the sale is in is no longer known, so what follows cannot be judged.
      if (book.sale(id)) lost.add(id);
      continue;
    }
    book.apply(event as unknown as SaleEvent);
    if (event.kind === undefined) where.set(id, { line: number, at: typeof event.at === 'string' ? event.at : '' });
  }

  if (whole < data.length) {
    check.findings.push({
      kind: 'unfinished-last-line',
      line: lines.length,
      message: `${data.length - whole} bytes with no line ending after them: a line its writer did not finish, or has not finished yet. It is not a line of the ledger. The writer moves it aside when it next opens the ledger`,
    });
  }
  check.network = bound?.network;
  check.payTo = bound?.payTo;
  if (bound === undefined && book.sales.size > 0) check.findings.push({ kind: 'network', message: 'the file holds sales and does not say which network and receiving address they belong to' });
  if (options.network !== undefined && bound !== undefined && bound.network !== options.network) {
    check.findings.push({ kind: 'network', message: `the file belongs to the network ${bound.network}, not ${options.network}` });
  }
  if (options.payTo !== undefined && bound !== undefined && bound.payTo.toLowerCase() !== options.payTo.toLowerCase()) {
    check.findings.push({ kind: 'network', message: `the file belongs to the receiving address ${bound.payTo}, not ${options.payTo}` });
  }
  if ((options.network !== undefined || options.payTo !== undefined) && bound === undefined && book.sales.size === 0 && check.lines > 0) {
    check.findings.push({ kind: 'network', message: 'the file does not say which network and receiving address it belongs to' });
  }

  check.sales = book.sales.size + [...lost].filter((id) => !book.sale(id)).length;
  for (const sale of book.sales.values()) {
    if (lost.has(sale.id)) continue;
    check.states[sale.state] = (check.states[sale.state] ?? 0) + 1;
    if (!SALE_TERMINAL.has(sale.state)) check.open.push({ saleId: sale.id, state: sale.state, ...(where.get(sale.id) ?? { line: 0, at: '' }) });
  }
  return check;
}
