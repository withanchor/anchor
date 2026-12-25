/**
 * The verdicts of the live run with kills (live-kills.ts): what the chain
 * shows for each purchase, set against what the two ledgers and the buyer's
 * own hands hold. Nothing here asks a process what it did. The chain's part
 * comes from the token contract's logs, put down to purchases by nonce
 * (live-count.ts); the rest is read from the files the run left.
 *
 * The words:
 *
 *   paid               the chain shows one transfer for the purchase
 *   duplicate          it shows more than one
 *   lost               the chain shows the money moved; the buyer's ledger
 *                      does not say completed
 *   phantom            the buyer's ledger says completed; the chain shows no
 *                      transfer
 *   unresolved         the buyer's ledger did not reach a final state
 *   paid, not delivered
 *                      the chain shows the transfer and the buyer never had
 *                      the content
 *   delivered, not paid
 *                      the buyer has the content and the chain shows no
 *                      transfer
 */

/** What is known of one purchase when the run is over. */
export interface PurchaseFacts {
  /** How many of the purchase's nonces the chain shows used. */
  onChain: number;
  /** The state of each payment the buyer's ledger holds for it, in order. */
  states: string[];
  /** True when a run of the command ended with the content, and it is what the ledger recorded. */
  delivered: boolean;
}

export interface Verdicts {
  purchases: number;
  paid: number;
  notPaid: number;
  duplicates: number;
  lost: number;
  phantom: number;
  unresolved: number;
  delivered: number;
  paidNotDelivered: number;
  deliveredNotPaid: number;
  /** Transfers out of the buyer's wallet during the run that no purchase accounts for. */
  extraTransfers: number;
}

const FINAL = new Set(['completed', 'failed', 'rejected']);

export function verdictsOf(purchases: PurchaseFacts[], extraTransfers: number): Verdicts {
  const verdicts: Verdicts = { purchases: purchases.length, paid: 0, notPaid: 0, duplicates: 0, lost: 0, phantom: 0, unresolved: 0, delivered: 0, paidNotDelivered: 0, deliveredNotPaid: 0, extraTransfers };
  for (const { onChain, states, delivered } of purchases) {
    const completed = states.filter((state) => state === 'completed').length;
    if (onChain >= 1) verdicts.paid += 1;
    else verdicts.notPaid += 1;
    if (onChain > 1) verdicts.duplicates += onChain - 1;
    if (onChain >= 1 && completed === 0) verdicts.lost += 1;
    if (completed > onChain) verdicts.phantom += completed - onChain;
    if (states.some((state) => !FINAL.has(state))) verdicts.unresolved += 1;
    if (delivered) verdicts.delivered += 1;
    if (onChain >= 1 && !delivered) verdicts.paidNotDelivered += 1;
    if (onChain === 0 && delivered) verdicts.deliveredNotPaid += 1;
  }
  return verdicts;
}

/** One line of the seller's sales ledger, as far as the count needs it. */
export interface SaleLine {
  saleId?: string;
  to?: string;
  kind?: string;
  transaction?: string;
  finalised?: boolean;
  /** When the line was written, by the seller's clock. */
  at?: string;
}

export interface SellerCount {
  sales: number;
  /** By the state each sale ended in. */
  byState: Record<string, number>;
  /** Sales the seller's confirmer read at a finalised block. */
  confirmed: number;
  /** Sales with an answer recorded delivered, or sent again. */
  delivered: number;
  redelivered: number;
  /** Sales with an answer delivered or sent again whose transaction the chain's logs do not hold. */
  deliveredNotOnChain: number;
  /** The transactions the seller's ledger names. */
  transactions: string[];
}

/** `onChain` holds the transactions that moved money for the run's purchases, as the chain's logs give them. */
export function sellerCount(lines: SaleLine[], onChain: Set<string>): SellerCount {
  const sales = new Map<string, { state: string; delivered: boolean; redelivered: boolean; transaction?: string }>();
  for (const line of lines) {
    if (line.saleId === undefined) continue;
    const sale = sales.get(line.saleId) ?? { state: '', delivered: false, redelivered: false };
    if (line.to !== undefined) sale.state = line.to;
    if (line.kind === 'delivered') sale.delivered = true;
    if (line.kind === 'redelivered') sale.redelivered = true;
    if (line.transaction !== undefined) sale.transaction = line.transaction.toLowerCase();
    sales.set(line.saleId, sale);
  }
  const count: SellerCount = { sales: sales.size, byState: {}, confirmed: 0, delivered: 0, redelivered: 0, deliveredNotOnChain: 0, transactions: [] };
  for (const sale of sales.values()) {
    count.byState[sale.state] = (count.byState[sale.state] ?? 0) + 1;
    if (sale.state === 'confirmed') count.confirmed += 1;
    if (sale.delivered) count.delivered += 1;
    if (sale.redelivered) count.redelivered += 1;
    if ((sale.delivered || sale.redelivered) && (sale.transaction === undefined || !onChain.has(sale.transaction))) count.deliveredNotOnChain += 1;
    if (sale.transaction !== undefined) count.transactions.push(sale.transaction);
  }
  return count;
}

/** What one kill of the seller left behind, read from the seller's ledger alone. */
export interface SellerKill {
  /** The purchase the kill was made in. */
  n: number;
  /**
   * Where the purchase's sale stood when the seller died, if no answer had
   * gone out for it: `settling` (the facilitator had been asked, and its
   * answer was not written) or `claimed` (it was, and the seller had not yet
   * seen the transfer for itself). Left out when the kill left nothing open.
   */
  left?: 'settling' | 'claimed';
  /** True when the seller, started again, wrote `seen` for that sale: its own read, made when the buyer asked again. */
  readAgain: boolean;
  /** From the kill to the line that says the kept answer went out. Left out when none did. */
  contentAfterMs?: number;
  /** True when it went out before the confirmer had read the sale at a finalised block. */
  beforeFinalisedRead?: boolean;
}

/**
 * `kills` holds the moment each seller was killed, taken once the process
 * was gone, in order. A sale is put down to the first kill after its first
 * line, so that one an earlier kill left open is not counted again.
 */
export function sellerKills(lines: SaleLine[], kills: Array<{ n: number; at: string }>): SellerKill[] {
  const sales = new Map<string, Array<SaleLine & { ms: number }>>();
  for (const line of lines) {
    if (line.saleId === undefined || line.at === undefined) continue;
    sales.set(line.saleId, [...(sales.get(line.saleId) ?? []), { ...line, ms: Date.parse(line.at) }]);
  }
  const sent = (line: SaleLine) => line.kind === 'delivered' || line.kind === 'redelivered';
  let previous = -Infinity;
  return kills.map(({ n, at }) => {
    const killed = Date.parse(at);
    const after = previous;
    previous = killed;
    const kill: SellerKill = { n, readAgain: false };
    for (const sale of sales.values()) {
      if (sale[0]!.ms <= after || sale[0]!.ms > killed) continue;
      const before = sale.filter((line) => line.ms <= killed);
      const state = before.filter((line) => line.to !== undefined).at(-1)?.to;
      if ((state !== 'settling' && state !== 'claimed') || before.some((line) => line.kind === 'seen' || sent(line))) continue;
      const later = sale.filter((line) => line.ms > killed);
      const content = later.find(sent);
      const finalised = later.find((line) => line.finalised === true);
      kill.left = state;
      kill.readAgain = later.some((line) => line.kind === 'seen');
      if (content) {
        kill.contentAfterMs = content.ms - killed;
        kill.beforeFinalisedRead = finalised === undefined || content.ms < finalised.ms;
      }
    }
    return kill;
  });
}

/** A seeded choice, so that a run's kills can be made again: mulberry32. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Who is killed in each purchase and how long after the payment was on disk: half buyers, half sellers, in a seeded order. */
export function killPlan(count: number, maxDelayMs: number, seed: number): Array<{ victim: 'buyer' | 'seller'; delayMs: number }> {
  const next = seeded(seed);
  const victims: Array<'buyer' | 'seller'> = Array.from({ length: count }, (_, index) => (index % 2 === 0 ? 'buyer' : 'seller'));
  for (let index = victims.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1));
    [victims[index], victims[other]] = [victims[other]!, victims[index]!];
  }
  return victims.map((victim) => ({ victim, delayMs: Math.floor(next() * (maxDelayMs + 1)) }));
}
