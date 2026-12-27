/**
 * Anchor for plain code: fetch a URL, and pay for it if it asks to be paid.
 *
 *   const anchor = await openAnchor();
 *   const response = await anchor.fetch('https://example.com/report', { maxAmount: '0.01' });
 *   console.log(await response.text());
 *   await anchor.close();
 *
 * It is the payment server without the protocol. It reads the same settings,
 * loads the same signed rule, keeps the same ledger, pays through the same
 * engine and asks the same separate signer for each signature. It holds no
 * wallet key and no key that signs a rule, and nothing given to `fetch`
 * reaches the rule.
 *
 *   A URL that does not ask for payment   is returned as it came. Nothing is
 *                                         recorded.
 *   A URL that asks for payment           is paid once, if the price is at
 *                                         most `maxAmount` and the rule
 *                                         allows the recipient and the
 *                                         amount. The paid response comes
 *                                         back.
 *   Anything else                         throws `PaymentError`, which says
 *                                         whether money moved.
 *
 * Calls for the same purchase are one purchase: the `intentId` the caller
 * gives, or, without one, the URL, the recipient and the price. A call whose
 * purchase has a payment still open, or (with an `intentId`) one that
 * completed, makes no request and no payment: a completed one hands back what
 * it bought, read from the file it was kept in and checked against the hash
 * the ledger recorded. After a payment that failed, the call is the retry, up
 * to three attempts. An `intentId` belongs to the request it paid for: given
 * with another URL, another method or another body, it throws, unpaid.
 *
 * A URL is fetched with GET, or with POST and a body when the options say
 * so. The body is part of the purchase: the same URL with another body is
 * another purchase. It is sent as given, never logged and never saved; the
 * ledger records its SHA-256. A redirect is not followed for a POST.
 *
 * A paid response that did not arrive is asked for again, free, where the
 * seller keeps paid answers: by itself while this Anchor is open, and at
 * once by a call for the same purchase. A call with no `intentId`, within
 * 24 hours, for a URL whose earlier payment was paid and never delivered,
 * asks for that response first. If it comes, it is returned and nothing is
 * paid: `payment.earlierPayment` is true, and `payment.reference` and
 * `payment.paidAt` are that payment's. It is what the seller kept then, so
 * it may be up to 24 hours old. For a POST the body is not kept, so its
 * response is asked for again only by a call that gives the same body.
 *
 * When `fetch` throws for a payment whose money moved or may have
 * (`PaymentError`, `paid: true`), its response may still come: asked for
 * again, as above, or in `close`. `kept(reference)` hands it over once it
 * is here, and pays nothing.
 *
 * The paid response is written to disk, whole, before it is handed over, in
 * `.anchor/responses/` beside the ledger. What is returned is read from
 * that file: its status is 200 and its content type is the one it was saved
 * as. Other headers of the seller's answer are not kept.
 *
 * Only on a test network. Where funds are real, payments are made by the
 * payment server and by nothing else.
 */
import { createHash } from 'node:crypto';
import { openAsBlob, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { intentStatus, Ledger, readPublicKey, readSignedPolicy, unitsFromDecimal, type AskAgain, type Payment } from '@withanchor/core';
import {
  approvalsDir,
  ConfigError,
  callProblem,
  intentIdProblem,
  keptFileFor,
  loadConfig,
  loadRule,
  protocolOf,
  mediaTypeOfKept,
  otherRequest,
  requestFor,
  type CallOptions,
  PaymentService,
  readApprovals,
  RESPONSES_FOLDER,
  RuleInForce,
  openAlone,
  openSides,
  servedOverMpp,
  signerLink,
  tempoSignerLink,
  webhookAlerts,
  type ForPerson,
  type PayAnswer,
  type PersonCommands,
  type ServerConfig,
} from '@withanchor/mcp';
import { tempoChainReaderFor, type MppNetwork, type TempoChainReader } from '@withanchor/mpp';
import { chainReaderFor, fetchOnNewConnection, type ChainReader, type X402Network } from '@withanchor/x402';

export interface AnchorOptions {
  /** The settings: the ones the payment server reads (see its `config.ts`). Default: this process's environment. */
  env?: Record<string, string | undefined>;
  /** How the seller is reached. Default: `fetchOnNewConnection` from `@withanchor/x402`, a new connection for every request. */
  fetch?: typeof fetch;
  /** How the chain is read, for recovery. Default: the network's RPC endpoint. */
  chain?: ChainReader;
  /** The same, when the network is a Tempo one and sellers are paid over MPP. */
  tempoChain?: TempoChainReader;
  /** How the commands a person is told of name these settings. For a program that read them from a file, as `withanchor fetch` does. */
  personCommands?: PersonCommands;
  /** Where log lines go. Default: nowhere. Never a key. */
  log?: (line: string) => void;
  /**
   * Give up on the seller after this long. When it is not given, an unpaid
   * request and reading the price are given 30 seconds, and a paid request is
   * waited for until the authorisation it carries has expired (60 seconds, or
   * less when the seller states less): a seller may settle until then.
   */
  httpTimeoutMs?: number;
  /** Give up waiting for a payment's outcome after this long, and record it as unknown. Default 75 seconds: past the longest a paid request is waited for. */
  submitTimeoutMs?: number;
}

export interface FetchOptions {
  /** The most to pay, in whole tokens, as a decimal string such as `"0.05"`. A string, not a number: an amount never passes through a float. */
  maxAmount: string;
  /**
   * Your name for this purchase: 1 to 100 printable characters, no spaces,
   * no `#`. A call with the same one never pays twice: while its payment
   * is open it throws, saying the outcome is not known yet; once paid it
   * returns what was bought and pays nothing; after a failed payment it is
   * the retry, up to three attempts. One `intentId` is for one request: one
   * URL, one method, one body. Left out, the purchase is named by the
   * request, the recipient and the price: a call while a payment for the
   * same is open pays nothing, and a call after it completed buys it again.
   */
  intentId?: string;
  /** `GET`, the default, or `POST`. */
  method?: 'GET' | 'POST';
  /**
   * The body of a POST: text, sent as UTF-8, or bytes, sent as they are. At
   * most 65,536 bytes. It is part of the purchase, and is not parsed: for a
   * JSON API, give `JSON.stringify(...)`.
   */
  body?: string | Uint8Array;
  /** The body's media type. `application/json` unless given. */
  contentType?: string;
}

/** What was paid for a response. */
export interface PaymentInfo {
  /** The payment's id in the ledger. */
  reference: string;
  state: Payment['state'];
  /** The price as people write it, e.g. `0.01`. */
  price: string;
  asset: string;
  /** The same price in the token's smallest unit. */
  amountUnits: string;
  payTo: string;
  /** The provider's own reference: for x402, the transaction hash once one is known. */
  providerReference?: string;
  /** True when this purchase already had this payment and nothing was paid now. */
  replayed: boolean;
  /**
   * True when this response is the answer to an earlier payment for the same
   * URL, recipient and price, whose answer had not arrived: the seller sent
   * it again, free, and nothing was paid now. It may be up to 24 hours old.
   */
  earlierPayment?: boolean;
  /** When that earlier payment was made. */
  paidAt?: string;
  /** The purchase: the `intentId` given, or the one derived from the URL, the recipient and the price. */
  intentId?: string;
  /** Which attempt at the purchase this payment was, from 1. */
  attempt?: number;
  /** `done` once paid; `check-status` while the chain has not confirmed it yet. Never `safe`: this payment went out. */
  askAgain: AskAgain;
  /** What asking again would do, in plain words. */
  askAgainNote: string;
  /** What only a person can do about this rule before long: it ends within a day. One sentence, and the command a person runs. */
  forPerson?: ForPerson;
  /** Where the whole response is kept. */
  file?: string;
  /** SHA-256 of the response, in hex. */
  sha256?: string;
}

/** A response, with the payment that bought it. `payment` is absent when the URL asked for none. */
export type PaidResponse = Response & { payment?: PaymentInfo };

/**
 * The URL asked for payment and no paid response can be handed over.
 *
 * `paid` says which side of the line this is. False: nothing was paid, and
 * it is safe to ask again. True: the money moved, or may have, and the
 * content is not here; paying again would pay twice. `askAgain` and
 * `askAgainNote` say the same with what asking again would do.
 */
export class PaymentError extends Error {
  readonly state: PayAnswer['state'];
  /** True when money moved or may have moved. */
  readonly paid: boolean;
  readonly reason?: string;
  /** The payment's id in the ledger, when one was recorded. */
  readonly reference?: string;
  /** Where what did arrive is kept, when some of it did. */
  readonly file?: string;
  /**
   * Set when the payment was refused for want of a person's approval and for
   * nothing else: the command a person runs at a terminal to approve this
   * one payment. After it, fetch again, with the same `intentId` or none.
   * For a POST with a body the command ends in `--data-file FILE`: FILE
   * stands for a file that holds exactly the body that was sent, which the
   * person is shown and approves.
   */
  readonly approveWith?: string;
  /**
   * Set when only a person can put this right: one sentence in Anchor's own
   * words, and the command they run at a terminal, when there is one. Show
   * it to them unchanged. It holds nothing the seller wrote.
   */
  readonly forPerson?: ForPerson;
  /** The purchase, when one was named or derived. */
  readonly intentId?: string;
  /** Which attempt at the purchase the payment was, from 1. */
  readonly attempt?: number;
  /** `safe`: no money moved. `check-status`: it may have; do not pay again, ask how it stands. `done`: paid. */
  readonly askAgain: AskAgain;
  /** The same, in plain words. */
  readonly askAgainNote: string;
  constructor(
    message: string,
    about: { state: PayAnswer['state']; paid: boolean; reason?: string; reference?: string; file?: string; approveWith?: string; forPerson?: ForPerson; intentId?: string; attempt?: number; askAgain: AskAgain; askAgainNote: string },
  ) {
    super(message);
    this.name = 'PaymentError';
    this.state = about.state;
    this.paid = about.paid;
    this.reason = about.reason;
    this.reference = about.reference;
    this.file = about.file;
    this.approveWith = about.approveWith;
    this.forPerson = about.forPerson;
    this.intentId = about.intentId;
    this.attempt = about.attempt;
    this.askAgain = about.askAgain;
    this.askAgainNote = about.askAgainNote;
  }
}

export interface Anchor {
  /** Fetch a URL, with GET or as the options say, paying for it under the rule if it asks, at most `maxAmount`. */
  fetch(url: string, options: FetchOptions): Promise<PaidResponse>;
  /** Ask the chain once more about anything still open, then let go of the ledger. */
  close(): Promise<void>;
  /**
   * A payment's state as the ledger has it now, by its reference; undefined
   * for a reference it does not hold. It still answers after `close`, with
   * what that last look at the chain found: a payment the seller reported
   * (`submitted`) is then often `completed`.
   */
  state(reference: string): Payment['state'] | undefined;
  /**
   * What a payment bought, when `fetch` could not hand it over and it is
   * here now: for a payment `fetch` threw about with `paid: true`, whose
   * response the seller has sent again since. It reads the ledger and the
   * file the response is kept in. It asks nobody, pays nothing and signs
   * nothing, so it also answers after `close`, with what that last look
   * found.
   *
   * The response, when the ledger records that the whole of it arrived and
   * the file kept for the payment is the one recorded. `payment.state` says
   * how the payment stands: `completed` once the chain has shown it, and
   * otherwise still open, which the content does not settle. Undefined when
   * the response is not here, and for a payment the chain says never went
   * through.
   */
  kept(reference: string): Promise<PaidResponse | undefined>;
}

/** States in which the money has moved or may have: not to be paid for again. */
const MAY_HAVE_PAID = new Set<PayAnswer['state']>(['authorized', 'submitting', 'unknown', 'submitted', 'completed']);

const OPTIONS = ['maxAmount', 'intentId', 'method', 'body', 'contentType'];

function checked(url: unknown, options: unknown): { url: string; maxAmount: string; intentId?: string; call: CallOptions } {
  if (typeof url !== 'string' || url.length > 2048) throw new TypeError('anchor.fetch: the URL must be a string');
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new TypeError('anchor.fetch: the URL must be an http or https URL');
  if (typeof options !== 'object' || options === null) throw new TypeError('anchor.fetch: give { maxAmount }, the most to pay, as a decimal string such as "0.05"');
  const extra = Object.keys(options).filter((key) => !OPTIONS.includes(key));
  // Headers, or anything else, would be dropped without a word otherwise.
  if (extra.length > 0) throw new TypeError(`anchor.fetch: takes only maxAmount, intentId, method, body and contentType, not ${extra.slice(0, 3).join(', ')}`);
  const { maxAmount, intentId, method, body, contentType } = options as Record<string, unknown>;
  // A number is refused even when it looks harmless: amounts never pass through a float.
  if (typeof maxAmount !== 'string' || maxAmount.length > 60 || !/^\d+(\.\d+)?$/.test(maxAmount)) {
    throw new TypeError('anchor.fetch: maxAmount must be a decimal number written as a string, such as "0.05"');
  }
  const problem = intentId === undefined ? undefined : intentIdProblem(intentId);
  if (problem !== undefined) throw new TypeError(`anchor.fetch: intentId: ${problem}`);
  if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)) throw new TypeError('anchor.fetch: the body is a string or a Uint8Array');
  // A string far over the limit is not encoded just to be counted.
  if (typeof body === 'string' && body.length > 65_536) throw new TypeError('anchor.fetch: a body is at most 65,536 bytes');
  const call = {
    ...(method === undefined ? {} : { method }),
    ...(body === undefined ? {} : { body: typeof body === 'string' ? new TextEncoder().encode(body) : body }),
    ...(contentType === undefined ? {} : { contentType }),
  } as CallOptions;
  const unsendable = callProblem(call);
  if (unsendable !== undefined) throw new TypeError(`anchor.fetch: ${unsendable}`);
  return { url, maxAmount, ...(intentId === undefined ? {} : { intentId: intentId as string }), call };
}

/** What `fetch` and the rest need of a payment service: the one for one network, or the one for two. */
type Pays = Pick<PaymentService, 'pay' | 'about' | 'needsPerson' | 'askLater' | 'recover' | 'stop'>;

interface Opened {
  service: Pays;
  /** The ledger, or both. */
  ledgers: readonly Ledger[];
  /** After the last look at the chain: let the alerts arrive, the signer go, and close the ledger or both. */
  letGo(): Promise<void>;
}

type Opening = AnchorOptions & { log: (line: string) => void; fetch: typeof fetch; responsesDir: string };

/** For settings that name two networks: both ledgers, or none and this throws. Which wallet pays is decided as in the payment server, by the same code. */
async function openBoth(config: ServerConfig, options: Opening): Promise<Opened> {
  const { log, chain, tempoChain, personCommands, httpTimeoutMs, submitTimeoutMs, responsesDir } = options;
  const closing = new AbortController();
  const both = openSides(config, {
    responsesDir,
    signal: closing.signal,
    log,
    fetch: options.fetch,
    who: ({ name }) => `${name} is paid`,
    onRule: ({ network }, policy) => log(`rule: another rule is in force on ${network.name} from here on: ${policy.id}, version ${policy.version}`),
    ...(chain ? { chain } : {}),
    ...(tempoChain ? { tempoChain } : {}),
    ...(personCommands ? { personCommands } : {}),
    ...(httpTimeoutMs ? { httpTimeoutMs } : {}),
    ...(submitTimeoutMs ? { submitTimeoutMs } : {}),
  });
  // As with one ledger: this does not wait for one, it says who has it.
  if (both.held) throw both.held;
  const { ledgers } = both;
  try {
    const service = both.service(ledgers);
    await service.start();
    return {
      service,
      ledgers: [ledgers.x402.ledger, ledgers.mpp.ledger],
      async letGo() {
        await both.flush();
        closing.abort();
        ledgers.close();
      },
    };
  } catch (error) {
    closing.abort();
    ledgers.close();
    throw error;
  }
}

async function openOne(config: ServerConfig, options: Opening): Promise<Opened> {
  const { network } = config;
  const { token } = network;
  // The network as the list it is on has it: sellers are paid over MPP on a Tempo network, and over x402 on any other.
  const tempo = protocolOf(network) === 'mpp' ? servedOverMpp(network as MppNetwork) : undefined;
  const listed = tempo ? undefined : (network as X402Network);
  if (network.realFunds) {
    throw new ConfigError(`on ${network.name} funds are real, and real funds are paid by the payment server only. This wrapper pays on a test network`);
  }
  const { log, responsesDir } = options;

  // A ledger has one writer. If a payment server or another script has this
  // one open, this throws `LedgerLocked`, which says who has it; nothing is
  // asked of any seller and nothing is paid. One that was held together with
  // another network's ledger is not opened by itself: `PairedLedger`.
  const ledger = openAlone(config.ledgerPath, network);
  const closing = new AbortController();
  // The same alerts the payment server sends, when the settings name a webhook (ANCHOR_ALERT_WEBHOOK).
  const alerts = config.alertWebhook === undefined ? undefined : webhookAlerts({ url: config.alertWebhook, network, log });
  let service: PaymentService;
  try {
    // The rule is read again before each payment, as the payment server does, and by the same code: a program that
    // goes on for long is told of a new rule without being started again. The public key is read once.
    const publicKey = readPublicKey(config.publicKeyFile);
    const load = (on: Ledger) => loadRule({ policyPath: config.policyFile, publicKey, ledger: on, network, who: `${network.name} is paid` });
    const rule = new RuleInForce({
      signedPolicy: load(ledger),
      read: () => readSignedPolicy(config.policyFile),
      load,
      onChange: ({ policy }) => log(`rule: another rule is in force from here on: ${policy.id}, version ${policy.version}`),
    });
    const asked = { url: config.signerUrl, signedPolicy: rule, publicKey, signal: closing.signal };
    const link = listed ? signerLink({ ...asked, network: listed }) : undefined;
    const tempoLink = tempo ? tempoSignerLink({ ...asked, network: tempo }) : undefined;
    service = new PaymentService({
      ...(listed && link ? { signer: link.signer, chain: options.chain ?? chainReaderFor(listed, config.rpcUrl) } : {}),
      ...(tempo && tempoLink ? { mpp: { signer: tempoLink.signer, chain: options.tempoChain ?? tempoChainReaderFor(tempo, config.rpcUrl) } } : {}),
      signerReady: (link ?? tempoLink!).ready,
      ledger,
      developerPublicKey: publicKey,
      signedPolicy: rule,
      network: network.id,
      asset: token.address,
      assetLabel: token.label,
      decimals: token.decimals,
      recoverEveryMs: config.recoverEveryMs,
      maxContentBytes: config.maxContentBytes,
      maxResponseBytes: config.maxResponseBytes,
      responsesDir,
      // What a person approved at a terminal, in the folder beside the rule. Read before each payment.
      approvals: () => readApprovals(approvalsDir(config.policyFile)),
      ...(alerts ? { alerts } : {}),
      ...(config.refillBelow === undefined ? {} : { refillBelow: config.refillBelow }),
      ...(options.personCommands ? { personCommands: options.personCommands } : {}),
      fetch: options.fetch,
      ...(options.httpTimeoutMs ? { httpTimeoutMs: options.httpTimeoutMs } : {}),
      ...(options.submitTimeoutMs ? { submitTimeoutMs: options.submitTimeoutMs } : {}),
      log,
    });
    await service.start();
  } catch (error) {
    closing.abort();
    ledger.close();
    throw error;
  }

  return {
    service,
    ledgers: [ledger],
    async letGo() {
      // An alert on its way is let arrive, or give up, before the process is let go.
      await alerts?.flush();
      closing.abort();
      ledger.close();
    },
  };
}

/**
 * Open Anchor with the payment server's settings. Checks the rule, opens the
 * ledger, and asks the chain about every payment an earlier run left open
 * before it returns.
 *
 * Throws `ConfigError` for settings that cannot be used, `PolicyNotUsable`
 * for a rule that is expired, edited or signed by another key, `LedgerLocked`
 * for a ledger that another program holds, and `PairedLedger` for one that
 * was held together with another network's when the settings name one
 * network. Settings that name two networks (`ANCHOR_SECOND_NETWORK`) pay on
 * both, each purchase on one of them.
 */
export async function openAnchor(options: AnchorOptions = {}): Promise<Anchor> {
  const config = loadConfig(options.env ?? process.env);
  const { token } = config.network;
  // For this wrapper's own unpaid request. The paid one is the payment service's, which has its own wait unless one was given here.
  const httpTimeoutMs = options.httpTimeoutMs ?? 30_000;
  const doFetch = options.fetch ?? fetchOnNewConnection;
  // Beside the ledger, the first one where there are two, wherever this process was started.
  const responsesDir = join(dirname(resolve(config.ledgerPath)), RESPONSES_FOLDER);
  const { service, ledgers, letGo } = await (config.second ? openBoth : openOne)(config, { ...options, log: options.log ?? (() => {}), fetch: doFetch, responsesDir });
  /** The ledger's own record of a payment, whichever ledger has it. */
  const recorded = (reference: string) => ledgers.map((ledger) => ledger.get(reference)).find((payment) => payment !== undefined);

  /** What only a person can put right, as the payment service says it. */
  const forPerson = (answer: PayAnswer): { forPerson?: ForPerson } => {
    const one = service.needsPerson(answer);
    return one === undefined ? {} : { forPerson: one };
  };

  const info = (answer: PayAnswer, file?: string): PaymentInfo => ({
    reference: answer.reference!,
    state: answer.state as Payment['state'],
    price: answer.price!,
    asset: answer.asset!,
    amountUnits: answer.amount_units!,
    payTo: answer.pay_to!,
    ...(answer.provider_reference ? { providerReference: answer.provider_reference } : {}),
    replayed: answer.replayed === true,
    ...(answer.earlier_payment ? { earlierPayment: true, ...(answer.paid_at ? { paidAt: answer.paid_at } : {}) } : {}),
    ...(answer.intent_id ? { intentId: answer.intent_id } : {}),
    ...(answer.attempt !== undefined ? { attempt: answer.attempt } : {}),
    askAgain: answer.ask_again,
    askAgainNote: answer.ask_again_note,
    ...forPerson(answer),
    ...(file ? { file } : {}),
    ...(answer.sha256 ? { sha256: answer.sha256 } : {}),
  });

  const refuse = (answer: PayAnswer, message: string, file?: string): PaymentError =>
    new PaymentError(message, {
      state: answer.state,
      paid: MAY_HAVE_PAID.has(answer.state),
      ...(answer.reason ? { reason: answer.reason } : {}),
      ...(answer.reference ? { reference: answer.reference } : {}),
      ...(file ? { file } : {}),
      ...(answer.approve_with ? { approveWith: answer.approve_with } : {}),
      ...forPerson(answer),
      ...(answer.intent_id ? { intentId: answer.intent_id } : {}),
      ...(answer.attempt !== undefined ? { attempt: answer.attempt } : {}),
      // Content that did not arrive for a payment that went through: asking again pays nothing more, but it cannot bring the content either.
      askAgain: answer.ask_again,
      askAgainNote: answer.ask_again_note,
    });

  /** Turn what `pay` said into the response, or into the error that says why there is none. */
  async function respond(answer: PayAnswer): Promise<PaidResponse> {
    const paid = answer.state === 'submitted' || answer.state === 'completed';
    if (!paid) {
      const why = answer.reason ? `: ${answer.reason}` : '';
      const open = answer.replayed && MAY_HAVE_PAID.has(answer.state) ? 'a payment for this is still in progress, and ' : '';
      throw refuse(answer, MAY_HAVE_PAID.has(answer.state) ? `${open}the payment's outcome is not known yet (${answer.state})${why}. Do not pay again for this` : `not paid (${answer.state})${why}`);
    }
    if (!answer.delivered) {
      // A seller that was asked for it again and said to ask later: said in the service's sentence, with none of the seller's words.
      const later = answer.reference === undefined ? undefined : service.askLater(answer.reference);
      throw refuse(answer, later === undefined ? 'paid, and the content did not arrive. Paying again would pay twice' : `paid, and the content is not here yet. ${later} Paying again would pay twice`);
    }
    if (answer.incomplete) throw refuse(answer, `paid, and the content is incomplete: ${answer.bytes_received} bytes arrived. Paying again would pay twice`, answer.file);

    let body: Blob | string;
    let file = answer.file;
    let contentType = answer.content_type;
    if (answer.replayed) {
      // Nothing was fetched now. What the payment bought is on disk under its reference, or it is nowhere.
      file = keptFileFor(responsesDir, answer.reference!);
      if (!file) throw refuse(answer, 'this purchase has already been paid, and what it bought is not on disk any more. Paying again would pay twice');
      if (!answer.sha256 || createHash('sha256').update(readFileSync(file)).digest('hex') !== answer.sha256) {
        throw refuse(answer, 'this purchase has already been paid, and the file kept for it is not what the ledger recorded. Paying again would pay twice', file);
      }
      contentType = mediaTypeOfKept(file);
      body = await openAsBlob(file);
    } else if (file) {
      body = await openAsBlob(file);
    } else if (answer.content !== undefined) {
      // It could not be written to disk, and it is small enough to have been kept in hand.
      body = answer.content;
    } else {
      throw refuse(answer, `paid, and the content could not be kept (${answer.save_error ?? 'not saved'}). Paying again would pay twice`);
    }
    const response: PaidResponse = new Response(body, { status: 200, headers: { 'content-type': contentType ?? 'application/octet-stream' } });
    Object.defineProperty(response, 'payment', { value: info(answer, file), enumerable: true });
    return response;
  }

  let closed = false;

  return {
    async fetch(url, fetchOptions) {
      const given = checked(url, fetchOptions);
      if (closed) throw new Error('anchor.fetch: this Anchor has been closed');
      // The amount must be one the token can express, before anything is asked of anyone.
      if ((given.maxAmount.split('.')[1] ?? '').length > token.decimals) throw new TypeError(`anchor.fetch: maxAmount has more than ${token.decimals} decimal places`);
      if (BigInt(unitsFromDecimal(given.maxAmount, token.decimals)) <= 0n) throw new TypeError('anchor.fetch: maxAmount must be above zero');
      // The request, with the body copied: what is compared, asked and paid for is one and the same.
      const asked = requestFor(given.url, given.call);
      const intent = { ...asked.fields, ...(given.intentId === undefined ? {} : { intentId: given.intentId }) };

      // A purchase that has payments is answered from them, or refused for another request. The seller is not asked anything first.
      const { intentId } = given;
      const known = intentId === undefined ? [] : ledgers.map((ledger) => intentStatus(ledger.all(), intentId)).filter(({ payments }) => payments.length > 0);
      if (known.some(({ next, payments }) => (next !== 'pay' && next !== 'retry') || payments.some((payment) => otherRequest(payment, asked.key)))) {
        return respond(await service.pay(given.url, given.maxAmount, intent));
      }

      // Ask, unpaid. Whatever is not a request for payment is the answer.
      const first = await doFetch(given.url, {
        // A POST is sent as it will be paid for, and no redirect is followed for it: that would send the body somewhere else, or drop it.
        ...(asked.call === undefined
          ? {}
          : { method: 'POST', redirect: 'manual' as const, ...(asked.call.body === undefined ? {} : { body: asked.call.body as BodyInit, headers: { 'content-type': asked.call.contentType! } }) }),
        signal: AbortSignal.timeout(httpTimeoutMs),
      });
      if (first.status !== 402) return first;
      void first.body?.cancel().catch(() => {});

      return respond(await service.pay(given.url, given.maxAmount, intent));
    },

    async close() {
      if (closed) return;
      closed = true;
      service.stop();
      // One more look at the chain for whatever is still open, and for the pass a payment started.
      await service.recover();
      await letGo();
    },

    state(reference) {
      // The ledger keeps what it read and wrote in hand after its file is closed.
      return recorded(reference)?.state;
    },

    async kept(reference) {
      const answer = typeof reference === 'string' ? service.about(reference) : undefined;
      // Only a payment whose money moved or may have, and only the whole of what it bought.
      if (!answer || !MAY_HAVE_PAID.has(answer.state) || !answer.delivered || answer.incomplete || !answer.sha256) return undefined;
      const file = keptFileFor(responsesDir, answer.reference!);
      if (!file) return undefined;
      try {
        // The file is what the ledger recorded, or it is not handed over as the purchase.
        if (createHash('sha256').update(readFileSync(file)).digest('hex') !== answer.sha256) return undefined;
        const response: PaidResponse = new Response(await openAsBlob(file), { status: 200, headers: { 'content-type': mediaTypeOfKept(file) } });
        Object.defineProperty(response, 'payment', { value: info(answer, file), enumerable: true });
        return response;
      } catch {
        return undefined;
      }
    },
  };
}

export { ConfigError, PairedLedger, type ForPerson, type PersonCommands } from '@withanchor/mcp';
export { LedgerLocked, PolicyNotUsable } from '@withanchor/core';
