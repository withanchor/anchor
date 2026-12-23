/**
 * The rules of a sales ledger's lines, said once, for the two things that
 * read them: `SaleLedger`, which refuses the first line that breaks one, and
 * `checkSaleLedger`, which reports every one. Not exported from the package.
 *
 * The buyer's ledger and its check say their rules twice, and a test holds
 * them together. Here one book is both, so they cannot drift apart; the
 * same test is kept all the same (saleledger.test.ts).
 *
 * What a line must be, beyond S5's listed moves and S4's sources
 * (`assertSaleTransition`):
 *
 *   the first line of a sale  makes it, as `received` by the proxy, with a
 *                             request whose key gives the sale's id, whose
 *                             key no other sale has (S2), and whose
 *                             receiving address is the ledger's
 *   confirmed                 names its transaction and log, and the amount
 *                             settled, no more than authorised. One
 *                             transaction confirms one sale (S4)
 *   a fact                    leaves the state alone, comes from its source
 *                             and is about a sale in a state it can be about:
 *                             nothing is delivered before a settlement is at
 *                             least claimed (S1), a sale is delivered once and
 *                             sent again only as the same content (S2), and
 *                             no more is refunded than was settled
 *   a refund                  is of money that reached the seller: of a
 *                             confirmed sale, up to what was settled, or of a
 *                             refused or cancelled sale that has a
 *                             late_payment, up to what that paid. The sale
 *                             stays what it was
 */
import type { DeliveryRecord } from './ledger.ts';
import { assertSaleTransition, SALE_TRANSITIONS, saleIdFor, type SaleFactKind, type SaleSource, type SaleState } from './sale.ts';
import type { Sale, SaleEvent, SaleRequest } from './saleledger.ts';

const FACTS: Readonly<Record<SaleFactKind, { source: SaleSource; states: readonly SaleState[]; finalised?: true }>> = {
  seen: { source: 'chain', states: ['claimed', 'unknown', 'confirmed', 'unconfirmed'] },
  delivered: { source: 'proxy', states: ['claimed', 'confirmed'] },
  delivery_failed: { source: 'proxy', states: ['claimed', 'confirmed'] },
  redelivered: { source: 'proxy', states: ['claimed', 'confirmed'] },
  refund_sent: { source: 'proxy', states: ['confirmed', 'refused', 'cancelled'] },
  refunded: { source: 'chain', states: ['confirmed', 'refused', 'cancelled'], finalised: true },
  late_payment: { source: 'chain', states: ['refused', 'cancelled'], finalised: true },
  expired_unused: { source: 'chain', states: ['refused', 'cancelled'], finalised: true },
};

const TX = /^0x[0-9a-fA-F]{64}$/;
const UNITS = /^(0|[1-9][0-9]{0,77})$/;
const POSITIVE = /^[1-9][0-9]{0,77}$/;
const isState = (value: unknown): value is SaleState => typeof value === 'string' && Object.hasOwn(SALE_TRANSITIONS, value);
const isSource = (value: unknown): value is SaleSource => value === 'proxy' || value === 'facilitator' || value === 'chain';
const isFact = (value: unknown): value is SaleFactKind => typeof value === 'string' && Object.hasOwn(FACTS, value);
const whole = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const text = (value: unknown, max = 500) => typeof value === 'string' && value.length > 0 && value.length <= max;

export function isDeliveryRecord(value: unknown): value is DeliveryRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { bytes, sha256, complete } = value as Record<string, unknown>;
  return whole(bytes) && typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) && typeof complete === 'boolean';
}

/** Why a request cannot make a sale, or undefined. */
function whyNotARequest(request: unknown): string | undefined {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) return 'the line that makes a sale carries its request';
  const r = request as Record<string, unknown>;
  if (!text(r.key, 1000)) return 'the request has no key';
  for (const name of ['route', 'fingerprint', 'payer', 'payTo', 'asset', 'facilitator', 'delivery', 'flow'] as const) {
    if (!text(r[name])) return `the request has no ${name}`;
  }
  if (typeof r.authorised !== 'string' || !POSITIVE.test(r.authorised)) return 'the amount authorised is a whole number above zero, in the token\'s smallest unit';
  if (!whole(r.validBefore)) return 'the request\'s validBefore is a whole number of seconds';
  if (r.paymentIdentifier !== undefined && !text(r.paymentIdentifier)) return 'a payment identifier, when there is one, is text';
  return undefined;
}

/**
 * What reached the seller for this sale, and so the most that can be given
 * back. A confirmed sale: what was settled. A refused or cancelled sale that
 * was paid late: what its `late_payment` line says, and the amount authorised
 * when the line says none, since the read that found the payment looked for
 * exactly that transfer. Any other sale: nothing.
 */
function paidIn(sale: Sale): bigint {
  if (sale.state === 'confirmed') return BigInt(sale.amounts.settled ?? '0');
  const late = sale.history.find((event) => event.kind === 'late_payment');
  if (late === undefined) return 0n;
  return BigInt(late.amount !== undefined && POSITIVE.test(late.amount) ? late.amount : sale.amounts.authorised);
}

/** What a sale is, followed line by line. */
export class SaleBook {
  readonly sales = new Map<string, Sale>();
  private readonly keys = new Map<string, string>();
  /** Transaction, in lower case -> the sale it confirmed (S4). */
  private readonly confirmedBy = new Map<string, string>();
  /** The receiving address the ledger belongs to, in lower case, once it is known. */
  payTo?: string;

  sale(id: string): Sale | undefined {
    return this.sales.get(id);
  }

  byKey(key: string): Sale | undefined {
    const id = this.keys.get(key);
    return id === undefined ? undefined : this.sales.get(id);
  }

  /** The sale a transaction confirmed, if any. */
  confirmedWith(transaction: string): string | undefined {
    return this.confirmedBy.get(transaction.toLowerCase());
  }

  /** Why this line is not one the ledger would have written, or undefined if it is. */
  judge(event: Record<string, unknown>): string | undefined {
    const id = event.saleId;
    if (!text(id, 200)) return 'it names no sale';
    const sale = this.sales.get(id as string);
    if (event.transaction !== undefined && (typeof event.transaction !== 'string' || !TX.test(event.transaction))) return 'a transaction is 32 bytes in hex';
    if (event.block !== undefined && !whole(event.block)) return 'a block is a whole number';
    if (event.finalised !== undefined && typeof event.finalised !== 'boolean') return 'finalised is true or false';
    if (!isSource(event.source)) return `${String(event.source)} is not a source: a line is the proxy's, the facilitator's or the chain's`;
    if (event.kind !== undefined) return this.whyNotAFact(sale, event);

    if (!isState(event.to) || (event.from !== null && !isState(event.from))) return `${String(event.from)} -> ${String(event.to)} names a state that does not exist`;
    if (!sale) {
      if (event.from !== null || event.to !== 'received' || event.source !== 'proxy') return 'the first line of a sale must make it, as received by the proxy';
      const why = whyNotARequest(event.request);
      if (why) return why;
      const request = event.request as unknown as SaleRequest;
      if (saleIdFor(request.key) !== id) return 'the sale\'s id is not the one its key gives';
      const holder = this.keys.get(request.key);
      if (holder !== undefined) return `its key already belongs to sale ${holder}: one authorisation is one sale (S2)`;
      if (this.payTo !== undefined && request.payTo.toLowerCase() !== this.payTo) return `it is paid to ${request.payTo.slice(0, 60)}, and this ledger belongs to the receiving address ${this.payTo}`;
      return undefined;
    }
    if (event.from === null) return `made a second time; it is ${sale.state}`;
    if (event.request !== undefined) return 'a request belongs on the line that makes the sale, and on no other';
    if (event.from !== sale.state) return `the line expects ${String(event.from)} but the sale is ${sale.state}`;
    try {
      assertSaleTransition(sale.id, sale.state, event.to, event.source, event.finalised === true);
    } catch (error) {
      return (error instanceof Error ? error.message : String(error)).replace(`sale ${sale.id}: `, '');
    }
    if (event.to === 'confirmed') {
      if (typeof event.transaction !== 'string') return 'a confirmed sale names the transaction that paid it';
      if (!whole(event.logIndex)) return 'a confirmed sale names the log of its transfer';
      if (typeof event.settled !== 'string' || !UNITS.test(event.settled)) return 'a confirmed sale says how much was settled, a whole number in the token\'s smallest unit';
      if (BigInt(event.settled) > BigInt(sale.amounts.authorised)) return `settled ${event.settled} is more than the ${sale.amounts.authorised} authorised`;
      const other = this.confirmedBy.get(event.transaction.toLowerCase());
      if (other !== undefined) return `transaction ${event.transaction} already confirmed another sale, ${other}: one transaction is counted for one sale (S4)`;
    } else if (event.settled !== undefined) {
      return 'only a confirmed sale says how much was settled';
    }
    return undefined;
  }

  private whyNotAFact(sale: Sale | undefined, event: Record<string, unknown>): string | undefined {
    const kind = event.kind;
    if (!isFact(kind)) return `${String(kind)} is not a fact a sale can have`;
    if (!sale) return `a ${kind} fact for a sale the file has not made`;
    if (event.from !== sale.state || event.to !== sale.state) return `a ${kind} fact cannot move a sale (${String(event.from)} -> ${String(event.to)}, it is ${sale.state})`;
    if (event.request !== undefined) return 'a request belongs on the line that makes the sale, and on no other';
    const rule = FACTS[kind];
    if (event.source !== rule.source) return `${kind} is the ${rule.source}'s to say, not the ${String(event.source)}'s`;
    if (rule.source === 'chain' && typeof event.finalised !== 'boolean') return `${kind} says whether it was read at the finalised block`;
    if (rule.finalised && event.finalised !== true) return `${kind} is recorded only from a read at the finalised block`;
    if (!rule.states.includes(sale.state)) {
      if (kind === 'delivered') return `nothing is delivered for a sale that is ${sale.state}: it has not settled (S1)`;
      return `${kind} is not a fact about a sale that is ${sale.state}`;
    }
    if (event.delivery !== undefined && kind !== 'delivered' && kind !== 'redelivered') return 'a delivery record belongs on a delivered or redelivered fact';
    if (event.settled !== undefined) return 'only a confirmed sale says how much was settled';
    switch (kind) {
      case 'seen':
        if (typeof event.transaction !== 'string' || !whole(event.block)) return 'seen names the transaction read and its block';
        return undefined;
      case 'delivered':
      case 'redelivered':
        if (!isDeliveryRecord(event.delivery)) return 'a delivery record is a whole number of bytes, a sha256 in lower-case hex and whether it was complete';
        if (event.status !== undefined && !(whole(event.status) && (event.status as number) >= 100 && (event.status as number) <= 599)) return 'a status is an HTTP status';
        if (kind === 'delivered' && sale.delivered) return 'a sale is delivered once (S2); sending it again is a redelivered fact';
        if (kind === 'redelivered') {
          if (!sale.delivered || sale.delivery === undefined) return 'only a sale that was delivered can be sent again';
          if (sale.delivery.sha256 !== event.delivery.sha256) return 'a sale is sent again only as the same content: its SHA-256 must be the one delivered';
        }
        return undefined;
      case 'refund_sent':
      case 'refunded': {
        const late = sale.state !== 'confirmed';
        if (late && !sale.facts.includes('late_payment')) return `${kind} is not a fact about a sale that is ${sale.state} and has no late_payment: no money reached the seller for it`;
        if (typeof event.transaction !== 'string') return `${kind} names the refund's transaction`;
        if (typeof event.amount !== 'string' || !POSITIVE.test(event.amount)) return `${kind} says how much, a whole number above zero`;
        if (kind === 'refunded' && BigInt(sale.amounts.refunded) + BigInt(event.amount) > paidIn(sale)) {
          return `refunded ${BigInt(sale.amounts.refunded) + BigInt(event.amount)} in all would be more than the ${paidIn(sale)} ${late ? 'paid late' : 'settled'}`;
        }
        return undefined;
      }
      case 'late_payment':
      case 'expired_unused':
        if (sale.facts.includes('late_payment') || sale.facts.includes('expired_unused')) return 'a refused or cancelled sale is closed once';
        if (kind === 'late_payment' && typeof event.transaction !== 'string') return 'late_payment names the transaction that paid';
        return undefined;
      case 'delivery_failed':
        return undefined;
    }
  }

  /** Follow a line that was judged sound. */
  apply(event: SaleEvent): void {
    let sale = this.sales.get(event.saleId);
    if (!sale) {
      const request = event.request!;
      sale = { id: event.saleId, request, state: 'received', amounts: { authorised: request.authorised, refunded: '0' }, delivered: false, facts: [], history: [] };
      this.sales.set(sale.id, sale);
      this.keys.set(request.key, sale.id);
    } else if (event.kind === undefined) {
      sale.state = event.to;
      if (event.to === 'confirmed') {
        sale.amounts.settled = event.settled;
        this.confirmedBy.set(event.transaction!.toLowerCase(), sale.id);
      }
    } else {
      sale.facts.push(event.kind);
      if (event.kind === 'delivered') {
        sale.delivered = true;
        sale.delivery = event.delivery;
      } else if (event.kind === 'refunded') {
        sale.amounts.refunded = String(BigInt(sale.amounts.refunded) + BigInt(event.amount!));
      }
    }
    // The transaction the sale is known by: the one claimed, then seen, then confirmed. A refund's is not it.
    if (event.transaction !== undefined && (event.kind === undefined || event.kind === 'seen')) sale.transaction = event.transaction;
    sale.history.push(event);
  }
}
