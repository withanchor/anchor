/**
 * A seller's earnings, from its sales ledger (PLAN-4 task 4.6.4).
 *
 * Only confirmed sales are earnings. A sale is confirmed from a read of the
 * chain at its finalised block that shows its transfer (S4); nothing a
 * facilitator or the proxy says is enough. What a confirmed sale earned is
 * the amount that read found, `settled`, never the amount authorised.
 *
 * Everything else that may matter to the seller is listed apart, never
 * added in:
 *
 *   waiting        settling, claimed or unknown: money may have moved, and
 *                  the chain has not been read at a finalised block yet.
 *                  It may still count
 *   unconfirmed    a facilitator claimed a settlement that a finalised read
 *                  did not find. It never counts
 *   late payment   a refused or cancelled sale whose authorisation was used
 *                  to pay the seller anyway. Nothing was sold: it is owed
 *                  back, and it is not earnings. Once the chain shows it
 *                  was paid back, it is listed as that
 *
 * A refund a person started with `sell refund`, which the chain has not
 * confirmed yet, is listed too: from its refund file, as a claim.
 *
 * And, among the confirmed ones, those that were never delivered: counted,
 * and owed a delivery or a refund.
 *
 * A sale's day is the UTC day it was made, the time of its first line: the
 * proxy writes it as the payment arrives, seconds before the transfer.
 *
 * Pure: it is given the sales and reads nothing itself.
 */
import { decimalFromUnits, type Sale } from '@withanchor/core';

export interface EarningsRow {
  /** The day (`YYYY-MM-DD`, UTC) or the route (`METHOD /path`). */
  key: string;
  sales: number;
  /** What the chain showed was paid, in the token's smallest unit. */
  settled: string;
  /** What was refunded of it, confirmed by the chain. */
  refunded: string;
}

export interface Earnings {
  byDay: EarningsRow[];
  byRoute: EarningsRow[];
  total: { sales: number; settled: string; refunded: string };
  /** Money may have moved; not decided yet. */
  waiting: Sale[];
  /** Claimed by the facilitator and not found on the chain. */
  unconfirmed: Sale[];
  /** Refused or cancelled, and paid anyway. */
  latePayments: Sale[];
  /** Confirmed and never delivered: counted above. */
  undelivered: Sale[];
}

/** A refund a person started with `sell refund` that the ledger does not record yet: what its refund file says. */
export interface StartedRefund {
  amount?: string;
  transaction?: string;
  startedAt?: string;
  /** The file is there and cannot be read. */
  unreadable?: true;
}

/** How a started refund reads in a sentence. `units` writes an amount. */
export function startedRefundText(started: StartedRefund, units: (amount: string) => string): string {
  if (started.unreadable) return 'a refund was started, and its refund file cannot be read';
  const what = `a refund${started.amount ? ` of ${units(started.amount)}` : ''} was started${started.startedAt ? ` on ${plain(started.startedAt, 40)}` : ''}`;
  return started.transaction ? `${what}, sent by ${plain(started.transaction, 80)}, and the chain has not confirmed it yet` : `${what}, and no transfer is named for it yet`;
}

const WAITING = new Set(['settling', 'claimed', 'unknown']);

/** When a sale was made: the time of its first line. */
export const madeAt = (sale: Sale): string => sale.history[0]?.at ?? '';

/** Whether a sale's answer reached the buyer, as far as the ledger knows. */
export const wasDelivered = (sale: Sale): boolean => {
  if (!sale.delivered) return false;
  // What the ledger said last about sending the answer. A sale marked `delivery_failed` whose answer was
  // sent later, when the buyer asked for it again, was delivered: the later line is the one that holds.
  const about = sale.facts.filter((kind) => kind === 'delivered' || kind === 'redelivered' || kind === 'delivery_failed');
  return about.at(-1) !== 'delivery_failed';
};

function add(rows: Map<string, EarningsRow>, key: string, sale: Sale): void {
  const row = rows.get(key) ?? { key, sales: 0, settled: '0', refunded: '0' };
  row.sales += 1;
  row.settled = String(BigInt(row.settled) + BigInt(sale.amounts.settled ?? '0'));
  row.refunded = String(BigInt(row.refunded) + BigInt(sale.amounts.refunded));
  rows.set(key, row);
}

const sorted = (rows: Map<string, EarningsRow>) => [...rows.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

export function earningsOf(sales: readonly Sale[]): Earnings {
  const days = new Map<string, EarningsRow>();
  const routes = new Map<string, EarningsRow>();
  const earnings: Earnings = { byDay: [], byRoute: [], total: { sales: 0, settled: '0', refunded: '0' }, waiting: [], unconfirmed: [], latePayments: [], undelivered: [] };
  for (const sale of sales) {
    if (sale.state === 'confirmed') {
      add(days, madeAt(sale).slice(0, 10) || 'unknown day', sale);
      add(routes, sale.request.route, sale);
      earnings.total.sales += 1;
      earnings.total.settled = String(BigInt(earnings.total.settled) + BigInt(sale.amounts.settled ?? '0'));
      earnings.total.refunded = String(BigInt(earnings.total.refunded) + BigInt(sale.amounts.refunded));
      if (!wasDelivered(sale)) earnings.undelivered.push(sale);
    } else if (WAITING.has(sale.state)) {
      earnings.waiting.push(sale);
    } else if (sale.state === 'unconfirmed') {
      earnings.unconfirmed.push(sale);
    } else if (sale.facts.includes('late_payment')) {
      earnings.latePayments.push(sale);
    }
  }
  earnings.byDay = sorted(days);
  earnings.byRoute = sorted(routes);
  return earnings;
}

/** What the report needs to know about the seller, from its configuration. */
export interface EarningsFacts {
  payTo: string;
  network: { name: string; id: string; realFunds: boolean };
  token: { label: string; decimals: number };
}

/** Text from a ledger or a configuration, as it may be shown at a terminal: no control characters, and none that reorder what follows. */
export const plain = (text: string, longest = 200): string => text.slice(0, longest).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?') + (text.length > longest ? '...' : '');

/** The report `sell earnings` prints. */
export function earningsReport(sales: readonly Sale[], facts: EarningsFacts, ledgerPath: string, started: ReadonlyMap<string, StartedRefund> = new Map()): string[] {
  const units = (amount: string) => `${decimalFromUnits(amount, facts.token.decimals)} ${facts.token.label}`;
  const count = (n: number) => `${n} ${n === 1 ? 'sale' : 'sales'}`;
  const lines = [
    `sales ledger  ${ledgerPath}`,
    `paid to       ${facts.payTo} on ${facts.network.name} (${facts.network.id}), ${facts.network.realFunds ? 'where FUNDS ARE REAL' : 'a test network'}`,
  ];
  if (sales.length === 0) {
    lines.push('no sales yet');
    return lines;
  }
  const earnings = earningsOf(sales);
  lines.push('Earnings are the sales the chain confirmed at its finalised block, at the amount it showed. Days are UTC, by when each sale was made.');
  const table = (title: string, rows: EarningsRow[]) => {
    lines.push(title);
    if (rows.length === 0) lines.push('  none confirmed yet');
    const key = Math.max(...rows.map((row) => plain(row.key).length));
    const n = Math.max(...rows.map((row) => count(row.sales).length));
    for (const row of rows) lines.push(`  ${plain(row.key).padEnd(key)}  ${count(row.sales).padEnd(n)}  ${units(row.settled)}`);
  };
  table('by day', earnings.byDay);
  table('by route', earnings.byRoute);
  const { total } = earnings;
  lines.push(`total         ${count(total.sales)}  ${units(total.settled)}`);
  if (total.refunded !== '0') {
    lines.push(`refunded      ${units(total.refunded)}, confirmed by the chain`);
    lines.push(`net           ${units(String(BigInt(total.settled) - BigInt(total.refunded)))}`);
  }
  // Refunds a person started that the ledger does not record yet. A claim, from the refund files: nothing is taken off for them.
  const pending = sales.filter((s) => started.has(s.id) && !s.facts.includes('refunded'));
  if (pending.length > 0) {
    lines.push('refunds started and not confirmed by the chain yet; nothing is taken off for them until it does:');
    for (const s of pending) lines.push(`    ${s.id}  ${startedRefundText(started.get(s.id)!, units)}`);
  }

  const sale = (s: Sale, rest: string) => `    ${s.id}  ${rest}`;
  if (earnings.undelivered.length > 0) {
    lines.push('counted above, and nothing was delivered: owed a delivery or a refund under your terms');
    for (const s of earnings.undelivered) lines.push(sale(s, `${units(s.amounts.settled ?? s.amounts.authorised)}  ${plain(s.request.route)}  ${madeAt(s)}: nothing was delivered`));
  }

  lines.push('not counted');
  if (earnings.waiting.length + earnings.unconfirmed.length + earnings.latePayments.length === 0) lines.push('  none');
  if (earnings.waiting.length > 0) {
    lines.push('  waiting for the chain at its finalised block; money may have moved, and these may still count:');
    for (const s of earnings.waiting) lines.push(sale(s, `${s.state}  ${units(s.amounts.authorised)}  ${plain(s.request.route)}  since ${s.history.at(-1)?.at ?? ''}${s.transaction ? `  transaction ${s.transaction}` : ''}`));
  }
  if (earnings.unconfirmed.length > 0) {
    lines.push('  claimed by the facilitator and not found on the chain; never counted:');
    for (const s of earnings.unconfirmed) lines.push(sale(s, `${units(s.amounts.authorised)}  ${plain(s.request.route)}  ${plain(s.request.facilitator, 60)} named ${s.transaction ?? 'no transaction'}`));
  }
  const late = (s: Sale) => {
    const event = s.history.find((each) => each.kind === 'late_payment');
    return `${units(event?.amount ?? s.amounts.authorised)}  ${plain(s.request.route)}  from ${plain(s.request.payer, 60)}  transaction ${event?.transaction ?? 'not named'}`;
  };
  const owed = earnings.latePayments.filter((s) => s.amounts.refunded === '0');
  const paidBack = earnings.latePayments.filter((s) => s.amounts.refunded !== '0');
  if (owed.length > 0) {
    lines.push('  paid after the sale was refused or cancelled; nothing was sold, and it is owed back to the buyer:');
    for (const s of owed) lines.push(sale(s, late(s)));
  }
  if (paidBack.length > 0) {
    lines.push('  paid after the sale was refused or cancelled, and paid back to the buyer, confirmed by the chain:');
    for (const s of paidBack) {
      const refund = s.history.find((event) => event.kind === 'refunded');
      lines.push(sale(s, `${late(s)}  paid back ${units(s.amounts.refunded)} by ${refund?.transaction ?? 'a transaction not named'}`));
    }
  }
  return lines;
}
