/**
 * One payment server for two networks: Base over x402 and Tempo over MPP.
 *
 * Each network keeps the payment service it has today, whole: its own
 * ledger, rule, engine and recovery. What is here stands in front of the two
 * and does one thing: it says which of them a purchase belongs to. A ledger
 * keeps a purchase from being paid twice inside itself (I6, I7) and knows
 * nothing of another ledger, so three rules hold the two together.
 *
 *   A  Nothing is paid unless this process is the writer of both ledgers.
 *      `BothLedgers.open` opens both or neither, and `pay` refuses without.
 *      So no other process can add a payment to either while this one pays.
 *   B  Before anything else, both ledgers are read. A purchase that one of
 *      them already holds is that side's, and the other is never asked
 *      (`sideFixedBy`). No balance, price or rule is looked at before it.
 *   C  Two calls for one purchase at the same moment are one: the second
 *      waits for the first one's choice and goes to the same side, where the
 *      engine makes one payment of them (`underWay`).
 *
 * Only a purchase that neither ledger holds is chosen for, once, before
 * anything is recorded, signed or sent (`chooseSide`). After that the call
 * stays where it was sent, whatever comes back: an error or a time limit is
 * that side's to resolve, and a payment that failed is retried on its own
 * side. Nothing here is a failover.
 *
 * Nothing is written about the choice. The payment's own line in its ledger
 * is the record of it.
 *
 * A program that is given one of the two networks only, started on one of
 * these ledgers after this one has stopped, would not look at the other. So
 * opening the two leaves a file beside each that names the other, and no
 * program of this version opens such a ledger alone (pair.ts). What this
 * cannot do: an older version does not look for that file.
 *
 * Test networks only. Where funds are real one network is served, with every
 * guard serve.ts has for it, and none of this runs.
 *
 * Made from the settings by sides.ts, for the payment server (serve-both.ts)
 * and for the `fetch` wrapper.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, type KeyObject } from 'node:crypto';
import { evaluate, intentStatus, Ledger, NEEDS_RECOVERY, unitsFromDecimal, decimalFromUnits, DERIVED_INTENT, verifyPolicy, type Payment, type PaymentRequest, type SignedPolicy } from '@withanchor/core';
import type { MppNetwork, TempoChainReader, TempoSigner } from '@withanchor/mpp';
import { fetchOnNewConnection, type ChainReader, type TypedDataSigner, type X402Network } from '@withanchor/x402';
import { askedNetworks } from './asked-networks.ts';
import { forThePerson, PERSON_COMMANDS, withSettings, type ForPerson } from './needs-person.ts';
import { assertPair, recordPair } from './pair.ts';
import { comparedUrl, otherRequest, requestFor, sameRequest, type AskedRequest, type CallOptions, type RequestKey } from './request.ts';
import { ruleInForce, type RuleInForce } from './rule.ts';
import { intentIdProblem, PaymentService, SUBMIT_TIMEOUT_MS, type PayAnswer, type PaymentServiceOptions, type PayOptions, type QuoteAnswer, type ReadAnswer } from './service.ts';
import type { ToolService } from './standby.ts';

/** The two sides, in the one order used everywhere: Base first. It is the order the ledgers are opened in, and the last word in a choice between equals. */
const SIDES = ['x402', 'mpp'] as const;

// ---- Rule A ----

export interface LedgerFiles {
  x402: { path: string; network: X402Network };
  mpp: { path: string; network: MppNetwork };
}

/**
 * The two ledgers, both held for writing or both only read. There is no
 * third state: `open` closes the first again when the second cannot be had.
 * Both are opened by everyone in the same order, so of two programs that
 * start at one moment, one gets the first ledger and the other neither.
 */
export class BothLedgers {
  readonly x402: { readonly ledger: Ledger; readonly network: X402Network };
  readonly mpp: { readonly ledger: Ledger; readonly network: MppNetwork };
  private writing: boolean;

  private constructor(files: LedgerFiles, mode: 'write' | 'read') {
    for (const side of SIDES) {
      const { name, realFunds } = files[side].network;
      if (realFunds) throw new Error(`${name} is a network with real funds, and two networks are held together on test networks only`);
    }
    const first = new Ledger(files.x402.path, files.x402.network, mode);
    let second: Ledger;
    try {
      second = new Ledger(files.mpp.path, files.mpp.network, mode);
    } catch (error) {
      // Neither is left locked. Nothing waits for a lock, so two servers that meet here both let go.
      first.close();
      throw error;
    }
    this.x402 = { ledger: first, network: files.x402.network };
    this.mpp = { ledger: second, network: files.mpp.network };
    this.writing = mode === 'write';
  }

  /**
   * Open both for writing. Throws, and leaves neither open, when either
   * cannot be: `LedgerLocked` while another writer holds it, `PairedLedger`
   * when one of them was held together with a third. When it returns, the
   * file that names the other is on disk beside each: nothing can have been
   * paid before that, since nobody has these ledgers until then.
   */
  static open(files: LedgerFiles): BothLedgers {
    const pair = [files.x402, files.mpp] as const;
    // Before anything is opened, so that a refusal makes no file.
    if (!files.x402.network.realFunds && !files.mpp.network.realFunds) assertPair(pair);
    const both = new BothLedgers(files, 'write');
    try {
      recordPair(pair);
    } catch (error) {
      both.close();
      throw error;
    }
    return both;
  }

  /** What both hold now, read and not opened, for a server that is not their writer. Nothing is paid over these. */
  static read(files: LedgerFiles): BothLedgers {
    return new BothLedgers(files, 'read');
  }

  /** Whether this process is the writer of both. */
  get writer(): boolean {
    return this.writing;
  }

  close(): void {
    this.writing = false;
    try {
      this.x402.ledger.close();
    } finally {
      this.mpp.ledger.close();
    }
  }
}

// ---- Rule B ----

/** Whether a payment is one that no caller named: the engine derived its intent, or it is from before there were any. */
const nameless = ({ request }: Payment): boolean => request.intentId === undefined || request.intentId.startsWith(DERIVED_INTENT);

const sentAt = (payment: Payment): number => PaymentService.sentAt(payment) || 0;

/** The side of the latest of these, by when each was sent; of two at the same moment, the later side. */
function sideOfLatest(found: ReadonlyArray<{ side: number; payment: Payment }>): number | undefined {
  let latest: { side: number; payment: Payment } | undefined;
  for (const one of found) if (!latest || sentAt(one.payment) >= sentAt(latest.payment)) latest = one;
  return latest?.side;
}

/**
 * Which side a purchase already belongs to, from what the two ledgers hold,
 * or undefined when it is still to be chosen. `ledgers` in the order of the
 * sides. The first line that fits, over both ledgers:
 *
 *   with an intent id              without one, for the same request
 *   -----------------------------  ------------------------------------------
 *   its payment is open            a payment nobody named is open
 *   it completed                   one completed and its answer is still owed
 *   it is for another request      the last one sent failed
 *   it failed: the later one
 *
 * That side then answers as it does with one network: from its ledger, by
 * asking for the lost answer, by a retry, or with a no. A payment that was
 * refused, or that a process left in `created` or `authorized`, sent nothing
 * (I4) and fixes nothing.
 *
 * `owes` says whether the seller still owes the answer of a payment on that
 * side. Such an answer is handed to a call that names no purchase even when
 * the payment was a named one, as with one network. It only reads.
 */
export function sideFixedBy(ledgers: ReadonlyArray<readonly Payment[]>, ask: { intentId?: string; key: RequestKey }, owes: (side: number, payment: Payment) => boolean = () => false): number | undefined {
  const { intentId, key } = ask;
  const every = ledgers.flatMap((payments, side) => (intentId === undefined ? payments : intentStatus(payments, intentId).payments).map((payment) => ({ side, payment })));
  const isFor = (payment: Payment): boolean => sameRequest(payment, key);
  const isOpen = ({ payment }: { payment: Payment }): boolean => NEEDS_RECOVERY.has(payment.state);
  const inState = (state: Payment['state']) => ({ payment }: { payment: Payment }): boolean => payment.state === state;

  if (intentId !== undefined) {
    return (
      sideOfLatest(every.filter(isOpen)) ??
      sideOfLatest(every.filter(inState('completed'))) ??
      sideOfLatest(every.filter(({ payment }) => otherRequest(payment, key))) ??
      sideOfLatest(every.filter(inState('failed')))
    );
  }
  const same = every.filter(({ payment }) => isFor(payment));
  const mine = same.filter(({ payment }) => nameless(payment));
  const fixed = sideOfLatest(mine.filter(isOpen)) ?? sideOfLatest(same.filter(({ side, payment }) => payment.state === 'completed' && owes(side, payment)));
  if (fixed !== undefined) return fixed;
  // Nothing is open, so what was sent has ended one way or the other. The last of them says whether this is a retry or a new purchase.
  const ended = mine.filter(({ payment }) => payment.state === 'completed' || payment.state === 'failed');
  const last = ended.reduce<(typeof ended)[number] | undefined>((latest, one) => (latest && sentAt(latest.payment) > sentAt(one.payment) ? latest : one), undefined);
  return last?.payment.state === 'failed' ? last.side : undefined;
}

// ---- The choice ----

/** What one side could do about a purchase that neither ledger holds. Amounts in smallest units; both tokens have the same decimals. */
export interface SideOffer {
  price: bigint;
  /** Why the rule refuses it, if it does. */
  refused?: string;
  /** The rule asks for a person's approval, and there is none in hand that fits. */
  needsApproval: boolean;
  /** What the wallet holds, when it could be read. */
  held?: bigint;
}

/**
 * `side`: that one pays. `refused`: every side is refused by its rule or by
 * the caller's maximum, and this one, the cheaper, records it. `short`: every
 * side that may pay has a wallet that was read and holds too little.
 */
export type Choice = { side: number } | { refused: number } | { short: number[] };

/**
 * Which side pays, of those that could: at least one offer is given. Dropped
 * first is a price above `maxUnits`, one the rule refuses, and a wallet that
 * was read and holds too little. Of the rest: a balance that was read before
 * one that could not be; no approval needed before one that waits for a
 * person; the lower price; the first side.
 */
export function chooseSide(offers: ReadonlyArray<SideOffer | undefined>, maxUnits?: bigint): Choice {
  const all = offers.flatMap((offer, side) => (offer ? [{ side, ...offer }] : []));
  const cheaper = (a: { price: bigint; side: number }, b: { price: bigint; side: number }): number => (a.price === b.price ? a.side - b.side : a.price < b.price ? -1 : 1);
  const allowed = all.filter((offer) => offer.refused === undefined && (maxUnits === undefined || offer.price <= maxUnits));
  if (allowed.length === 0) return { refused: [...all].sort(cheaper)[0]!.side };
  const able = allowed.filter((offer) => offer.held === undefined || offer.held >= offer.price);
  if (able.length === 0) return { short: allowed.map((offer) => offer.side) };
  const [best] = able.sort((a, b) => Number(a.held === undefined) - Number(b.held === undefined) || Number(a.needsApproval) - Number(b.needsApproval) || cheaper(a, b));
  return { side: best!.side };
}

// ---- The seller's first answer ----

/** What a seller answered to one unpaid request, and which request that was. */
export interface SellerAnswer {
  readonly asked: string;
  readonly headers?: Headers;
  /** The answer once more, as an adapter reads one: its status and its headers. An asking that failed fails the same way. */
  again(): Response;
}

/** A request in one line, to compare it by, or undefined for one that is not made the way an adapter makes them. */
function requestLine(input: unknown, init: RequestInit = {}): string | undefined {
  if (typeof input !== 'string') return undefined;
  const { body } = init;
  if (body !== undefined && body !== null && !(body instanceof Uint8Array)) return undefined;
  const headers = [...new Headers(init.headers)].sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([input, init.method ?? 'GET', headers, body ? createHash('sha256').update(body).digest('hex') : null]);
}

/**
 * One look at the seller's price, read by both adapters and then by the one
 * that pays, so that a choice costs the seller no more requests than a
 * payment does today: the price, the adapter's own fresh look, the paid one.
 *
 * Each adapter is given the `fetch` that `through` makes. Within `handing`,
 * the first request that is the same in every part as the one that was
 * answered (the URL as written, the method, every header, the body) gets
 * that answer, once. A request that pays carries a header the first did not,
 * so it is never the same. Everything else goes to the seller, as does
 * everything once the call is over: what a call leaves running, such as a
 * recovery pass, is in the call's context still, and is asking anew.
 */
export class SellerAnswers {
  private readonly now = new AsyncLocalStorage<{ keep?: (answer: SellerAnswer) => void; hand?: SellerAnswer }>();

  through(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
    return async (input, init) => {
      const call = this.now.getStore();
      const asked = call?.keep || call?.hand ? requestLine(input, init) : undefined;
      if (call === undefined || asked === undefined) return fetch(input, init);
      if (call.hand?.asked === asked) {
        const { hand } = call;
        delete call.hand;
        return hand.again();
      }
      const { keep } = call;
      delete call.keep;
      let response: Response;
      try {
        response = await fetch(input, init);
      } catch (error) {
        keep?.({
          asked,
          again: () => {
            throw error;
          },
        });
        throw error;
      }
      // The adapter lets go of the body. Of an answer to an unpaid request, neither reads more than this.
      const { status, headers } = response;
      if (keep) {
        const kept = new Headers(headers);
        keep({ asked, headers: kept, again: () => new Response(null, { status, headers: kept }) });
      }
      return response;
    };
  }

  /** Do this, and keep the answer to the first request it makes. Only for work that pays nothing. */
  async listen<T>(work: () => Promise<T>): Promise<{ result: T; answer?: SellerAnswer }> {
    let answer: SellerAnswer | undefined;
    const call = { keep: (one: SellerAnswer) => void (answer = one) };
    const result = await this.during(call, work);
    return { result, ...(answer ? { answer } : {}) };
  }

  /** Do this with that answer in hand, to be used once. */
  handing<T>(answer: SellerAnswer | undefined, work: () => Promise<T>): Promise<T> {
    return this.during(answer ? { hand: answer } : {}, work);
  }

  private async during<T>(call: { keep?: (answer: SellerAnswer) => void; hand?: SellerAnswer }, work: () => Promise<T>): Promise<T> {
    try {
      return await this.now.run(call, work);
    } finally {
      delete call.keep;
      delete call.hand;
    }
  }
}

// ---- The service ----

/** What each side has of its own. What it is made of is as in `PaymentServiceOptions`. */
type OfOneSide = Pick<PaymentServiceOptions, 'signerReady' | 'signedPolicy' | 'approvals' | 'alerts' | 'refillBelow' | 'personCommands'>;

export interface BothOptions extends Pick<PaymentServiceOptions, 'developerPublicKey' | 'fetch' | 'httpTimeoutMs' | 'submitTimeoutMs' | 'recoverEveryMs' | 'maxContentBytes' | 'maxResponseBytes' | 'responsesDir' | 'log' | 'redeliverAfterMs' | 'now'> {
  ledgers: BothLedgers;
  x402: OfOneSide & { signer: TypedDataSigner; chain: ChainReader };
  mpp: OfOneSide & { signer: TempoSigner; chain: TempoChainReader };
}

interface Side {
  readonly service: PaymentService;
  readonly ledger: Ledger;
  readonly network: X402Network | MppNetwork;
  readonly rule: RuleInForce;
  readonly options: OfOneSide;
  /** What the wallet holds there. Throws, or never answers, when that cannot be had. */
  readonly holds: () => Promise<bigint>;
}

/** A purchase under way: the side it went to, once that is known, and how many calls are using this. */
interface UnderWay {
  /** Resolves to the side; to undefined when the choice came to none. Never rejects. */
  readonly side: Promise<number | undefined>;
  users: number;
}

type Priced = Extract<QuoteAnswer, { status: 'priced' }>;
interface Prices {
  quotes: QuoteAnswer[];
  /** The one answer both were read from. */
  answer?: SellerAnswer;
}

/** Where a call goes, and what is said beside that side's answer; or an answer, when it goes nowhere. */
type Way = { side: number; answer?: SellerAnswer; beside?: string } | { instead: PayAnswer };

/**
 * Two payment services behind the one `pay`, `quote` and `read` the tools
 * use.
 *
 * The two `PaymentService` objects are made in here and never leave: they
 * are in `#` fields, which nothing outside this class can read, not even
 * code that looks at the object at run time, and no method returns one. That
 * is part of what keeps a purchase from being paid twice. Rules B and C hold
 * only for calls that come through `pay` here. Whoever held one of the
 * services could pay a purchase on it that the other ledger has open, or one
 * that is being chosen for at that moment, and nothing would notice.
 */
export class BothService implements ToolService {
  readonly #sides: readonly [Side, Side];
  readonly #ledgers: BothLedgers;
  readonly #publicKey: KeyObject;
  readonly #decimals: number;
  readonly #balanceMs: number;
  readonly #log: (line: string) => void;
  readonly #answers = new SellerAnswers();
  /** Rule C: the purchases that a call is choosing for or paying at this moment. */
  readonly #underWay = new Map<string, UnderWay>();
  /** The sentences for a person of the answers given here: an answer is another object than the one its side made. */
  readonly #forPerson = new WeakMap<PayAnswer, ForPerson>();
  /** Whether a person was told that both wallets are too short, and has not filled one since. */
  #toldShort = false;

  constructor(options: BothOptions) {
    const { ledgers, x402, mpp, fetch, ...shared } = options;
    const [base, tempo] = [ledgers.x402.network, ledgers.mpp.network];
    if (base.token.decimals !== tempo.token.decimals) {
      throw new Error(`${base.token.label} has ${base.token.decimals} decimal places and ${tempo.token.label} ${tempo.token.decimals}: one maximum could not mean the same in both`);
    }
    this.#ledgers = ledgers;
    this.#publicKey = options.developerPublicKey;
    this.#decimals = base.token.decimals;
    // As each service bounds its own look at the balance.
    this.#balanceMs = Math.max(1, Math.min(3000, Math.floor((options.submitTimeoutMs ?? SUBMIT_TIMEOUT_MS) / 4)));
    this.#log = options.log ?? ((line) => console.error(line));
    // Both packages reach a seller in the same way by themselves, so one of them serves for both.
    const reaching = this.#answers.through(fetch ?? fetchOnNewConnection);
    const about = (network: X402Network | MppNetwork) => ({ network: network.id, asset: network.token.address, assetLabel: network.token.label, decimals: network.token.decimals });
    const make = (given: OfOneSide, ledger: Ledger, network: X402Network | MppNetwork, pays: Pick<PaymentServiceOptions, 'signer' | 'chain' | 'mpp'>, holds: () => Promise<bigint>): Side => {
      // One object for the choice and for the payment: a rule that is changed is changed for both.
      const rule = ruleInForce(given.signedPolicy);
      const { signerReady, approvals, alerts, refillBelow, personCommands } = given;
      const service = new PaymentService({
        ...shared,
        ...about(network),
        ...pays,
        heldNetworks: [base, tempo],
        fetch: reaching,
        ledger,
        signedPolicy: rule,
        ...(signerReady ? { signerReady } : {}),
        ...(approvals ? { approvals } : {}),
        ...(alerts ? { alerts } : {}),
        ...(refillBelow === undefined ? {} : { refillBelow }),
        ...(personCommands ? { personCommands } : {}),
      });
      return { service, ledger, network, rule, options: given, holds };
    };
    const cannotSay = (): never => {
      throw new Error('this chain reader does not read balances');
    };
    this.#sides = [
      make(x402, ledgers.x402.ledger, base, { signer: x402.signer, chain: x402.chain }, async () => x402.chain.balanceOf?.(base.token.address, x402.signer.address) ?? cannotSay()),
      make(mpp, ledgers.mpp.ledger, tempo, { mpp: { signer: mpp.signer, chain: mpp.chain } }, async () => mpp.chain.balanceOf?.(tempo.token.address, mpp.signer.address) ?? cannotSay()),
    ];
  }

  get unit(): ToolService['unit'] {
    return { label: this.#sides.map(({ network }) => network.token.label).join(' or '), decimals: this.#decimals, protocol: 'both' };
  }

  /** Each side asks its own chain about what an earlier run left open. Wait for it before serving anything. */
  async start(): Promise<void> {
    await Promise.all(this.#sides.map(({ service }) => service.start()));
  }

  stop(): void {
    for (const { service } of this.#sides) service.stop();
  }

  /** One recovery pass on each side. Pays nothing and signs nothing. */
  async recover(): Promise<void> {
    await Promise.all(this.#sides.map(({ service }) => service.recover()));
  }

  #sideOf(reference: string): Side | undefined {
    return this.#sides.find(({ ledger }) => ledger.get(reference) !== undefined);
  }

  readResponse(reference: string, offset: number, length?: number): ReadAnswer | { refused: string } {
    return (this.#sideOf(reference) ?? this.#sides[0]).service.readResponse(reference, offset, length);
  }

  /** As `PaymentService.about`: what the ledger that has it holds for one payment. */
  about(reference: string): PayAnswer | undefined {
    const side = this.#sideOf(reference);
    const answer = side?.service.about(reference);
    return side && answer && this.#told(side, answer);
  }

  /** As `PaymentService.askLater`. */
  askLater(reference: string): string | undefined {
    return this.#sideOf(reference)?.service.askLater(reference);
  }

  /** As `PaymentService.needsPerson`, for an answer given here. */
  needsPerson(answer: PayAnswer): ForPerson | undefined {
    return this.#forPerson.get(answer);
  }

  /**
   * What a URL costs, on the network that would be paid on now, and beside it
   * the price on the other one when the seller takes either. One request to
   * the seller. Asks no signer: until one has been asked for a payment, the
   * wallet's address is not known and no balance is counted in.
   */
  async quote(url: string, call: CallOptions = {}): Promise<QuoteAnswer> {
    const asked = requestFor(url, call);
    const { quotes, answer } = await this.#prices(url, call);
    const priced = quotes.map((quote) => (quote.status === 'priced' ? quote : undefined));
    if (!priced[0] || !priced[1]) return priced[0] ?? priced[1] ?? quotes[this.#namedIn(answer) ?? 0]!;
    const choice = chooseSide(await this.#offers(url, asked, [priced[0], priced[1]]));
    const cheaper = BigInt(priced[1].amount_units) < BigInt(priced[0].amount_units) ? 1 : 0;
    const main = 'side' in choice ? choice.side : 'refused' in choice ? choice.refused : cheaper;
    const { price, asset, amount_units, pay_to, network } = priced[1 - main]!;
    return { ...priced[main]!, other: { price, asset, amount_units, pay_to, network } };
  }

  /**
   * Pay for a URL, from the wallet the purchase belongs to or, when it
   * belongs to neither yet, from the one that `chooseSide` picks. Otherwise
   * as `PaymentService.pay`.
   */
  async pay(url: string, maxAmount: string, options: PayOptions = {}): Promise<PayAnswer> {
    // What cannot be asked for is refused before anything is done, in the words one service uses.
    const problem = options.intentId === undefined ? undefined : intentIdProblem(options.intentId);
    if (problem !== undefined) throw new TypeError(`pay: ${problem}`);
    const maxUnits = BigInt(unitsFromDecimal(maxAmount, this.#decimals));
    let asked: AskedRequest;
    try {
      asked = requestFor(url, options);
    } catch (error) {
      throw new TypeError(`pay: ${(error as Error).message}`);
    }
    // Rule A. Not a refusal to answer with: whoever holds a reader has a standby in front of it that answers.
    if (!this.#ledgers.writer) throw new Error('pay: this process is not the writer of both ledgers, so it pays nothing');

    // Rule C. A call that names its purchase and a call for the same request that names none are two
    // purchases, today, on one network: the engine keeps them apart by the intent id, and a caller that
    // gives a name says by it which purchase it means. Kept so here, on purpose: they have two keys.
    const { method, bodySha256 } = asked.key;
    const key = options.intentId === undefined ? `request ${method} ${bodySha256} ${comparedUrl(url)}` : `intent ${options.intentId}`;
    for (;;) {
      const under = this.#underWay.get(key);
      if (!under) break;
      // Counted before anything is waited for, so the entry stays while this call needs it.
      under.users += 1;
      try {
        const side = await under.side;
        if (side !== undefined) return await this.#at(side, () => this.#sides[side]!.service.pay(url, maxAmount, options));
      } finally {
        this.#leave(key, under);
      }
      // That choice threw, or came to no side. Its entry is gone, so this call makes its own choice, or joins whoever was quicker.
    }

    // Nothing has been waited for since the map was looked at: no other call for this purchase is between that and this.
    let settle!: (side: number | undefined) => void;
    const mine: UnderWay = { side: new Promise((resolve) => (settle = resolve)), users: 1 };
    this.#underWay.set(key, mine);
    try {
      let way: Way;
      try {
        way = await this.#choose(url, maxUnits, options, asked);
      } catch (error) {
        this.#forget(key, mine);
        throw error;
      }
      if ('instead' in way) {
        this.#forget(key, mine);
        return way.instead;
      }
      const { side, answer, beside } = way;
      settle(side);
      return await this.#at(side, () => this.#answers.handing(answer, () => this.#sides[side]!.service.pay(url, maxAmount, options)), beside);
    } finally {
      // For the calls that wait on a choice that came to nothing. After a side was given it does nothing.
      settle(undefined);
      // Also when the side threw. An entry that another call still uses stays: that call is at this side and may
      // have written nothing yet, so a new one that chose for itself could choose the other. Without one it is gone,
      // and the next call reads the ledgers and chooses afresh.
      this.#leave(key, mine);
    }
  }

  /** Give up an entry before its time: no call is at a side through it, and none will be. */
  #forget(key: string, entry: UnderWay): void {
    if (this.#underWay.get(key) === entry) this.#underWay.delete(key);
  }

  /** One call fewer uses this entry. The last one takes it away in the same step, so that no call can come between the two. */
  #leave(key: string, entry: UnderWay): void {
    entry.users -= 1;
    if (entry.users === 0) this.#forget(key, entry);
  }

  /** Which side the ledgers say this purchase is at, as they are now. Reads memory and waits for nothing. */
  #fixed(asked: AskedRequest, intentId: string | undefined): number | undefined {
    return sideFixedBy(
      this.#sides.map(({ ledger }) => ledger.all()),
      { key: asked.key, ...(intentId === undefined ? {} : { intentId }) },
      (side, payment) => this.#sides[side]!.service.owesAnswer(payment, asked),
    );
  }

  /** Where a purchase goes. The one place that decides it, for one call at a time (rule C). Records nothing, signs nothing. */
  async #choose(url: string, maxUnits: bigint, options: PayOptions, asked: AskedRequest): Promise<Way> {
    const { intentId } = options;
    // Rule B, before a rule, a signer, a seller or a balance is asked for anything.
    const fixed = this.#fixed(asked, intentId);
    if (fixed !== undefined) return { side: fixed };

    const way = await this.#chooseFreely(url, maxUnits, options, asked);
    if ('instead' in way) return way;
    // The ledgers once more, after the last wait and with none between here and the side's own `pay`. Nothing for
    // this purchase can have been written since the first look: no other process can write (rule A), the services
    // are reached through this object only, and every other call for this purchase is waiting for this choice (rule
    // C). It is read all the same, so that this is what the choice rests on, and not that argument. What can have
    // changed is another purchase: one a caller named, for this request, whose seller now owes its answer.
    const since = this.#fixed(asked, intentId);
    return since === undefined ? way : { side: since };
  }

  async #chooseFreely(url: string, maxUnits: bigint, options: PayOptions, asked: AskedRequest): Promise<Way> {
    const { intentId } = options;
    const stops = await Promise.all(this.#sides.map(({ service }) => service.notReady()));
    const not = (side: number): Way => ({ instead: this.#told(this.#sides[side]!, this.#sides[side]!.service.notReadyAnswer(stops[side]!.why, asked, intentId)) });
    if (stops[0] && stops[1]) {
      // One signer serves both, so this is mostly the same reason twice. A payment that is still open is the better answer, whoever has it.
      const answers = [not(0), not(1)] as Array<{ instead: PayAnswer }>;
      return answers.find(({ instead }) => instead.replayed) ?? answers[0]!;
    }

    const { quotes, answer } = await this.#prices(url, options);
    const priced = quotes.map((quote) => (quote.status === 'priced' ? quote : undefined));
    // Paid on one network only, or on neither: nothing to choose. That side says what it says today, of its own rule and wallet.
    if (!priced[0] || !priced[1]) return { side: priced[0] ? 0 : priced[1] ? 1 : (this.#namedIn(answer) ?? (stops[0] ? 1 : 0)), ...(answer ? { answer } : {}) };

    const stopped = stops[0] ? 0 : stops[1] ? 1 : undefined;
    if (stopped !== undefined) {
      const other = 1 - stopped;
      if (stops[stopped]!.of === 'signer') return { side: other, ...(answer ? { answer } : {}) };
      // A rule that was changed and cannot be used may be one that was being narrowed. The seller is not paid from
      // the other wallet in the meantime: that would go round what the person may be forbidding.
      const { instead } = not(stopped) as { instead: PayAnswer };
      return { instead: this.#withBeside(instead, ` This is about the rule for ${this.#sides[stopped]!.network.name}. The seller is paid on ${this.#sides[other]!.network.name} too, and is not paid from that wallet either until the rule is right.`) };
    }

    const both: readonly [Priced, Priced] = [priced[0], priced[1]];
    const offers = await this.#offers(url, asked, both, maxUnits);
    const choice = chooseSide(offers, maxUnits);
    if ('short' in choice) return { instead: this.#short(both, offers, intentId) };
    this.#toldShort = false;
    if ('side' in choice) return { side: choice.side, ...(answer ? { answer } : {}) };
    // Refused everywhere: this side records it and gives its own reason. The other one's is said beside it.
    const other = 1 - choice.refused;
    const why = offers[other]!.refused ?? `its price there, ${both[other]!.price} ${both[other]!.asset}, is above your maximum of ${decimalFromUnits(maxUnits.toString(), this.#decimals)}`;
    return { side: choice.refused, ...(answer ? { answer } : {}), beside: ` It is not paid from your wallet on ${this.#sides[other]!.network.name} either: ${why}.` };
  }

  /** Both prices from one look at the seller: the first side's own quote asks, and the second reads the same answer. */
  async #prices(url: string, call: CallOptions): Promise<Prices> {
    const [first, second] = this.#sides;
    const { method, body, contentType } = call;
    const how: CallOptions = { ...(method ? { method } : {}), ...(body ? { body } : {}), ...(contentType === undefined ? {} : { contentType }) };
    const { result, answer } = await this.#answers.listen(() => first.service.quote(url, how));
    return { quotes: [result, await this.#answers.handing(answer, () => second.service.quote(url, how))], ...(answer ? { answer } : {}) };
  }

  /** The side whose network the seller's answer names, for a seller that neither side could read a price from. */
  #namedIn(answer: SellerAnswer | undefined): number | undefined {
    if (!answer?.headers) return undefined;
    const { ids } = askedNetworks(answer.headers);
    const side = this.#sides.findIndex(({ network }) => ids.includes(network.id));
    return side < 0 ? undefined : side;
  }

  /** What each side could do about this price: what its rule says, over its own ledger, and what its wallet holds. */
  async #offers(url: string, asked: AskedRequest, priced: readonly [Priced, Priced], maxUnits?: bigint): Promise<[SideOffer, SideOffer]> {
    const offers = priced.map((quote, side) => this.#ruled(this.#sides[side]!, url, asked, quote));
    // A balance decides something only while both are possible. One that cannot be read in time is not known, which is not empty.
    if (offers.every((offer) => offer.refused === undefined && (maxUnits === undefined || offer.price <= maxUnits))) {
      const held = await Promise.all(this.#sides.map(({ holds }) => within(holds, this.#balanceMs)));
      held.forEach((units, side) => {
        if (units !== undefined) offers[side]!.held = units;
      });
    }
    return offers as [SideOffer, SideOffer];
  }

  /** What a side's rule says of a price, by the checks the engine makes. The engine and the signer make them again for the payment. */
  #ruled(side: Side, url: string, asked: AskedRequest, quote: Priced): SideOffer {
    const price = BigInt(quote.amount_units);
    const signed: SignedPolicy = side.rule.signed;
    const { policy } = signed;
    const now = new Date();
    const payments = side.ledger.all();
    const usable = verifyPolicy(signed, this.#publicKey, now, side.ledger.highestPolicyVersion(policy.id));
    if (!usable.allowed) return { price, needsApproval: false, refused: usable.reason };
    const { method } = asked.key;
    const request: PaymentRequest = {
      idempotencyKey: 'asked',
      agentId: policy.agentId,
      destination: quote.pay_to,
      amount: quote.amount_units,
      asset: quote.asset,
      resource: url,
      ...(method === 'POST' ? { method, bodySha256: asked.key.bodySha256 } : {}),
    };
    const decision = evaluate(policy, request, payments);
    if (decision.allowed) return { price, needsApproval: false };
    if (!decision.approvalNeeded) return { price, needsApproval: false, refused: decision.reason };
    let approvals: ReturnType<NonNullable<OfOneSide['approvals']>> = [];
    try {
      approvals = side.options.approvals?.() ?? [];
    } catch {
      // The side says so in its log when it reads them for the payment. Here there are none.
    }
    const check = { developerPublicKey: this.#publicKey, now, network: side.network.id };
    return { price, needsApproval: !approvals.some((approval) => evaluate(policy, { ...request, approval }, payments, check).allowed) };
  }

  /**
   * Both wallets hold too little. Said, and not recorded: one network
   * records it as a failed payment, and here that would tie the purchase to
   * an empty wallet after the person has filled the other.
   */
  #short(priced: readonly [Priced, Priced], offers: readonly SideOffer[], intentId: string | undefined): PayAnswer {
    const lines = this.#sides.map(({ network }, side) => {
      const { price, asset, fee_ceiling } = priced[side]!;
      const fee = fee_ceiling === undefined ? '' : `, of which up to ${fee_ceiling} is the network fee`;
      return `${decimalFromUnits(offers[side]!.held!.toString(), this.#decimals)} ${asset} on ${network.name}, where the price is ${price} ${asset}${fee}`;
    });
    const holds = `${lines[0]}; and ${lines[1]}`;
    this.#log(`pay: not paid, both wallets hold too little: ${holds}`);
    const options = this.#sides.map((side) => side.options);
    if (!this.#toldShort) {
      this.#toldShort = true;
      const alerts = options.find((one) => one.alerts)?.alerts;
      alerts?.send({ event: 'payment.failed', text: `a payment was not made, no money moved: both wallets hold too little. ${holds}. Where to send more: ${PERSON_COMMANDS.wallet}` });
    }
    const person = withSettings({ sentence: `Your wallets hold ${holds}; so a person has to top one of them up; where to send the money is shown by`, command: PERSON_COMMANDS.wallet }, options[0]!.personCommands?.settings);
    const answer: PayAnswer = {
      state: 'not_paid',
      reason: `both wallets hold too little: ${holds}`,
      note: `Not paid. Nothing was signed, sent or recorded.${forThePerson(person)}`,
      ...(intentId === undefined ? {} : { intent_id: intentId }),
      delivered: false,
      ask_again: 'safe',
      ask_again_note: 'Safe to ask again: nothing was paid. It is paid once either wallet holds enough.',
    };
    this.#forPerson.set(answer, person);
    return answer;
  }

  /** What a side answered to a payment, as it is said when there are two. */
  async #at(at: number, paying: () => Promise<PayAnswer>, beside?: string): Promise<PayAnswer> {
    const side = this.#sides[at]!;
    const answer = await paying();
    return this.#told(side, answer, answer.state === 'rejected' ? beside : undefined);
  }

  /** An answer of one side's, with the network it is about, and what having two wallets adds to it. */
  #told(side: Side, answer: PayAnswer, beside = ''): PayAnswer {
    const { name, id } = side.network;
    const person = side.service.needsPerson(answer);
    const paidNow = (answer.state === 'submitted' || answer.state === 'completed') && answer.replayed !== true;
    // Only after `failed`, where it is certain that no money moved. Never while a payment is open: a new name would then be a second purchase.
    const stays = ` This purchase stays on ${name}: what failed on one network is not tried on the other. To pay from your other wallet, ask with a new intent id.`;
    const more = beside + (paidNow ? ` Paid from your wallet on ${name}.` : '') + (answer.state === 'failed' ? stays : '');
    const told: PayAnswer = { ...answer, ...(answer.reference === undefined ? {} : { network: id }) };
    if (person) this.#forPerson.set(told, person);
    return more === '' ? told : this.#withBeside(told, more);
  }

  /** The same answer with this said too, before the sentence for a person, which stays the end of the note. */
  #withBeside(answer: PayAnswer, more: string): PayAnswer {
    const person = this.#forPerson.get(answer);
    const end = person === undefined ? '' : forThePerson(person);
    const cut = end !== '' && answer.note.endsWith(end) ? answer.note.length - end.length : answer.note.length;
    const told = { ...answer, note: answer.note.slice(0, cut) + more + answer.note.slice(cut) };
    if (person) this.#forPerson.set(told, person);
    return told;
  }
}

/** What this comes to, or undefined when it fails or takes longer than `ms`. */
async function within<T>(work: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work(), new Promise<undefined>((resolve) => (timer = setTimeout(resolve, ms, undefined)))]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
