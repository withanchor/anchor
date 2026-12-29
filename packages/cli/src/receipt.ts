/**
 * Receipts (PLAN-4 task 4.6.4), for both sides of a payment, from each
 * side's own ledger:
 *
 *   withanchor sell receipt <payment>   the seller's, from its sales ledger
 *   withanchor receipt <payment>        the buyer's, from its own ledger
 *
 * A receipt says who was paid, who paid, what was bought, how much, when,
 * by which transaction, and whether it was delivered; the seller's also
 * says whether it was refunded, and the seller's refund terms. The buyer's
 * says so when its ledger records a refund, with who sent it.
 *
 * The buyer finds out about a refund in two ways here (docs/refunds.md
 * section 6):
 *
 *   withanchor receipt <payment> --ask-seller            asks an Anchor seller
 *   withanchor receipt <payment> --refund <transaction>  checks one a person names
 *
 * Either way the chain is read, at its finalised block: exactly what was
 * paid, to the address that paid, after the payment, in a transaction not
 * recorded as another payment's refund. Only then is the refund recorded,
 * as a fact beside the payment that moves nothing and gives nothing back
 * to the rule's budget. What a seller says is a pointer and no more.
 *
 * A receipt is made only from a sale or a payment the ledger holds, and
 * only once the chain has confirmed its money moved: a seller's sale that
 * is `confirmed` (read at the finalised block, S4), a buyer's payment that
 * is `completed`. For anything else the command says why there is none,
 * on standard error, and prints nothing that could pass for a receipt.
 *
 *   exit 0   the receipt
 *   exit 1   no receipt: the ledger holds no such payment, or holds one that
 *            was never paid
 *   exit 2   the command or the settings could not be used
 *   exit 3   no receipt yet: money may have moved, and the chain has not
 *            confirmed it
 *
 * Without --ask-seller or --refund it only reads. The ledger is not opened
 * for writing and takes no lock, so it is safe beside a running proxy or
 * payment server. With one of them, the ledger is opened for writing only
 * once the chain has shown a refund, for the one line that records it. A
 * ledger has one writer: while a payment server holds it, the receipt shows
 * the refund and says it was not recorded.
 *
 * With settings for two networks the payment is found in the ledger that
 * holds it. To record a refund both ledgers are held, as by a server that
 * pays on both, and the one line goes to the ledger that has the payment.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { decimalFromUnits, Ledger, LedgerLocked, NEEDS_RECOVERY, type Payment, type RefundRecord, type Sale } from '@withanchor/core';
import { assertLedgersAsRecorded, ConfigError, HOME, LedgerNotAsRecorded, loadConfig, openFirstLedger, PairedLedger, protocolOf, registerAtStart } from '@withanchor/mcp';
import { askSaleStatus, chainReaderFor, checkRefund, fetchOnNewConnection, isTransferResource, type ChainReader, type SaleStatus, type X402Network } from '@withanchor/x402';
import { madeAt, plain, startedRefundText, wasDelivered, type StartedRefund } from './earnings.ts';
import { networkHolding, networksMeant, WhichNetwork } from './networks.ts';
import type { Io } from './policy.ts';
import { findSettings, SettingsNotFound, SettingsRefused } from './settings.ts';

/** What a receipt needs to know about the seller, from its configuration. */
export interface SellerFacts {
  payTo: string;
  network: { name: string; id: string };
  token: { label: string; decimals: number };
  refunds: { terms: string; contact: string; windowDays: number };
  listing?: { name?: string; domain?: string };
}

/** A receipt's lines, or why there is none and the exit code that says so. */
export type ReceiptResult = { lines: string[] } | { refused: string; code: 1 | 3 };

const row = (label: string, value: string) => `${label.padEnd(12)}${value}`;
const sameTx = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();
const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;

/** The sale asked for: by its id, or by a transaction the ledger names for it. A confirmed sale is preferred when a transaction names more than one. */
export function findSale(sales: readonly Sale[], asked: string): Sale | undefined {
  const byId = sales.find((sale) => sale.id === asked);
  if (byId) return byId;
  const named = sales.filter((sale) => sameTx(sale.transaction, asked) || sale.history.some((event) => event.kind === 'late_payment' && sameTx(event.transaction, asked)));
  return named.find((sale) => sale.state === 'confirmed') ?? named[0];
}

/**
 * The seller's receipt for the sale `asked` names, or why there is none.
 * `started`: the refunds a person started that the ledger does not record
 * yet, by sale, as their refund files say.
 */
export function saleReceipt(sales: readonly Sale[], asked: string, seller: SellerFacts, ledgerPath: string, started: ReadonlyMap<string, StartedRefund> = new Map()): ReceiptResult {
  const sale = findSale(sales, asked);
  if (!sale) return { refused: `no receipt: the sales ledger ${ledgerPath} holds no sale ${plain(asked, 80)}. A receipt is made only from a sale the ledger holds`, code: 1 };
  const units = (amount: string) => `${decimalFromUnits(amount, seller.token.decimals)} ${seller.token.label}`;

  if (sale.state !== 'confirmed') {
    const late = sale.history.find((event) => event.kind === 'late_payment');
    if (late) {
      const back = sale.history.find((event) => event.kind === 'refunded');
      const begun = started.get(sale.id);
      const now = back
        ? `That money was paid back to the buyer, ${sale.request.payer}: ${units(sale.amounts.refunded)} by ${back.transaction ?? 'a transaction not named'}, confirmed by the chain`
        : `That money is owed back to the buyer, ${sale.request.payer}${begun ? `; ${startedRefundText(begun, units)}` : ''}`;
      return {
        refused: `no receipt: sale ${sale.id} was ${sale.state}, so nothing was sold, and its authorisation was used to pay you anyway (${units(late.amount ?? sale.amounts.authorised)}, transaction ${late.transaction ?? 'not named'}). ${now}`,
        code: 1,
      };
    }
    if (sale.state === 'unconfirmed') {
      return { refused: `no receipt: the facilitator said sale ${sale.id} was settled${sale.transaction ? ` by ${sale.transaction}` : ''}, and the chain at its finalised block shows no such transfer. No money was received for it`, code: 1 };
    }
    if (sale.state === 'refused' || sale.state === 'cancelled' || sale.state === 'failed') {
      return { refused: `no receipt: sale ${sale.id} is ${sale.state}. No money was received for it`, code: 1 };
    }
    return {
      refused: `no receipt yet: sale ${sale.id} is ${sale.state}, not confirmed yet. Money may have moved; a sale is confirmed once the chain shows its transfer at the finalised block, which the proxy reads while it runs. Ask again later`,
      code: 3,
    };
  }

  const confirmed = sale.history.find((event) => event.kind === undefined && event.to === 'confirmed');
  const settled = sale.amounts.settled ?? sale.amounts.authorised;
  const lines: string[] = [];
  const refunded = BigInt(sale.amounts.refunded);
  const refunds = sale.history.filter((event) => event.kind === 'refunded');
  const sent = sale.history.filter((event) => event.kind === 'refund_sent' && !refunds.some((done) => sameTx(done.transaction, event.transaction ?? '')));
  if (refunded > 0n) lines.push(`REFUNDED: ${units(sale.amounts.refunded)} of ${units(settled)} was paid back to the buyer${refunded === BigInt(settled) ? ', in full' : ''}.`);

  const name = seller.listing?.name ? `${plain(seller.listing.name, 100)}${seller.listing.domain ? ` (${plain(seller.listing.domain, 100)})` : ''}, ` : '';
  lines.push(row('seller', `${name}paid at ${plain(sale.request.payTo, 100)}`));
  lines.push(row('buyer', plain(sale.request.payer, 100)));
  lines.push(row('bought', plain(sale.request.route, 200)));
  lines.push(row('amount', `${units(settled)} on ${seller.network.name} (${seller.network.id})`));
  lines.push(row('time', `${madeAt(sale)}${confirmed ? `; confirmed ${confirmed.at}` : ''}`));
  lines.push(row('transaction', `${confirmed?.transaction ?? sale.transaction ?? 'not named'}${confirmed?.block !== undefined ? `, block ${confirmed.block}` : ''}, at the finalised block`));

  const delivered = sale.history.find((event) => event.kind === 'delivered');
  const again = sale.facts.filter((kind) => kind === 'redelivered').length;
  if (wasDelivered(sale)) {
    const what = sale.delivery ? `, ${sale.delivery.bytes} bytes${delivered?.status !== undefined ? `, HTTP ${delivered.status}` : ''}, sha256 ${sale.delivery.sha256}${sale.delivery.complete ? '' : ' (not all of it)'}` : '';
    lines.push(row('delivered', `yes${what}${again > 0 ? `, and sent again ${again === 1 ? 'once' : `${again} times`}` : ''}`));
  } else {
    lines.push(row('delivered', `no: ${sale.facts.includes('delivery_failed') ? 'the answer could not be sent' : 'nothing was delivered'}. Owed a delivery or a refund under the terms below`));
  }

  const pending = sent.map((event) => `a refund of ${units(event.amount ?? '0')} sent by ${event.transaction ?? 'a transaction not named'} is not confirmed by the chain yet`);
  // A refund a person started, of which the ledger has no line yet: from its refund file, and said as a claim.
  const begun = started.get(sale.id);
  if (begun && refunded === 0n && pending.length === 0) pending.push(startedRefundText(begun, units));
  if (refunded > 0n) {
    lines.push(row('refunded', `${units(sale.amounts.refunded)}${refunded === BigInt(settled) ? ', in full' : ` of ${units(settled)}`}, by ${refunds.map((event) => event.transaction).join(', ')}${pending.length ? `; ${pending.join('; ')}` : ''}`));
  } else {
    lines.push(row('refunded', pending.length ? `not yet: ${pending.join('; ')}` : 'no'));
  }
  const { terms, contact, windowDays } = seller.refunds;
  lines.push(row('refunds', `${plain(terms, 500)} Ask within ${days(windowDays)}: ${plain(contact, 200)}`));
  lines.push(row('sale', sale.id));
  return { lines };
}

/** The payment asked for: by its id, or by the transaction that settled it. */
export function findPayment(payments: readonly Payment[], asked: string): Payment | undefined {
  return payments.find((payment) => payment.id === asked) ?? payments.find((payment) => sameTx(payment.verifiedRef, asked)) ?? payments.find((payment) => sameTx(payment.providerRef, asked));
}

/**
 * A refund the chain showed for a payment and the ledger does not record:
 * the receipt shows it, and says why it is not recorded.
 */
export interface ShownRefund {
  refund: RefundRecord;
  notRecorded: string;
}

/**
 * The buyer's receipt for the payment `asked` names, or why there is none.
 * A refund is on it when the ledger records one, or when `shown` is one
 * the chain showed that could not be recorded.
 */
export function paymentReceipt(
  payments: readonly Payment[],
  asked: string,
  network: { name: string; id: string; token: { label: string; decimals: number } },
  ledgerPath: string,
  shown?: ShownRefund,
): ReceiptResult {
  const payment = findPayment(payments, asked);
  if (!payment) return { refused: `no receipt: the ledger ${ledgerPath} holds no payment ${plain(asked, 80)}. A receipt is made only from a payment the ledger holds`, code: 1 };
  if (payment.state !== 'completed') {
    if (NEEDS_RECOVERY.has(payment.state)) {
      return { refused: `no receipt yet: payment ${payment.id} is ${payment.state}, not confirmed yet. Its money may have moved: do not pay for it again. The payment server asks the chain and records what happened`, code: 3 };
    }
    return { refused: `no receipt: payment ${payment.id} is ${payment.state}. No money was paid for it`, code: 1 };
  }

  const { request } = payment;
  const units = (amount: string) => `${decimalFromUnits(amount, network.token.decimals)} ${network.token.label}`;
  const transfer = isTransferResource(request.resource);
  let host: string | undefined;
  try {
    const url = request.resource === undefined || transfer ? undefined : new URL(request.resource);
    if (url && (url.protocol === 'https:' || url.protocol === 'http:')) host = url.host;
  } catch {
    host = undefined;
  }
  const payer = payment.history.map((event) => event.providerContext?.payer).find((value): value is string => typeof value === 'string');
  const done = payment.history.find((event) => event.kind === undefined && event.to === 'completed');
  // The transaction the provider or the chain confirmed: a reference recorded as a fact, or the one on a line it wrote. Never one only reported.
  const confirmedRef = payment.verifiedRef ?? [...payment.history].reverse().find((event) => event.source === 'verified' && event.providerRef !== undefined)?.providerRef;
  const label = transfer && request.resource !== undefined && request.resource.includes(':') ? request.resource.slice(request.resource.indexOf(':') + 1) : undefined;

  const lines = [
    row('seller', `${host ? `${plain(host, 100)}, ` : ''}paid at ${plain(request.destination, 100)}`),
    row('buyer', payer === undefined ? 'not recorded: the ledger has no payer for this payment' : plain(payer, 100)),
    row('bought', transfer ? `nothing: a transfer${label ? ` (${plain(label, 100)})` : ''}` : request.resource === undefined ? 'not recorded' : plain(request.resource, 300)),
    row('amount', `${units(request.amount)} on ${network.name} (${network.id})`),
    row('time', `${payment.history[0]?.at ?? ''}${done ? `; confirmed ${done.at}` : ''}`),
    row('transaction', confirmedRef ?? (payment.providerRef === undefined ? 'not recorded' : `${plain(String(payment.providerRef), 80)} (reported, not confirmed)`)),
    row('delivered', transfer ? 'nothing to deliver: a transfer' : payment.delivered ? `yes${payment.delivery ? `, ${payment.delivery.bytes} bytes, sha256 ${payment.delivery.sha256}${payment.delivery.complete ? '' : ' (not all of it)'}` : ''}` : 'no: nothing was recorded as delivered'),
  ];
  // A refund: the one the ledger records, or one the chain showed just now that could not be recorded.
  const refund = payment.refund ?? shown?.refund;
  if (refund !== undefined) {
    const unrecorded = payment.refund === undefined ? shown?.notRecorded : undefined;
    // The chain proves the transfer, not what it was meant for. So the receipt says who sent it.
    const sender = `from ${plain(refund.sender, 100)}, ${sameTx(refund.sender, request.destination) ? 'the address that was paid' : 'which is not the address that was paid'}`;
    lines.unshift(`REFUNDED: ${units(refund.amount)} came back to the address that paid.${unrecorded === undefined ? '' : ' NOT RECORDED in the ledger.'}`);
    lines.push(
      row(
        'refunded',
        `${units(refund.amount)}, by ${plain(refund.transaction, 100)}, ${sender}. The chain shows that transfer; it cannot show that it was meant as this refund${unrecorded === undefined ? '' : `. NOT RECORDED in the ledger: ${unrecorded}`}`,
      ),
    );
  }
  lines.push(row('payment', payment.id));
  return { lines };
}

export interface ReceiptIo extends Io {
  cwd: string;
  env: Record<string, string | undefined>;
  /** For tests: how the seller and the chain are reached. Left out, the network. */
  reach?: { fetch?: typeof fetch; chain?: ChainReader; httpTimeoutMs?: number };
  /** For tests: the folder of the ledgers with real funds. Left out, the one beside the installed package. */
  fundsHome?: string;
}

const USAGE = `usage: withanchor receipt <payment> [--env <settings file> | --profile <name>] [--network <name>]
       withanchor receipt <payment> --ask-seller
       withanchor receipt <payment> --refund <transaction>

A receipt for one payment from your ledger, named by its id or by its
transaction: who was paid, from which address, what was bought, how much,
when, the transaction, whether it was delivered, and a refund when the
ledger records one. Only for a payment the chain confirmed. By itself it
reads only: nothing is paid, signed or changed.

A refund is recorded in two ways. Neither pays or signs anything.

  --ask-seller   asks the seller whether it refunded this payment, and for
                 nothing else: it sends no content. Only a seller that says
                 it is an Anchor seller is asked, and only for a payment
                 that carried an identifier.
  --refund <transaction>
                 checks a transaction you name: the only way for any other
                 payment.

What a seller says is only a pointer. Either way the chain is read at its
finalised block, and a refund is recorded only when it shows exactly what
was paid coming back to the address that paid, after the payment, in a
transaction not recorded as another payment's refund. That proves the
transfer, not what it was meant for, so the receipt says who sent it: the
address that was paid, or another. A refund gives nothing back to the rule's
budget. While a payment server holds the ledger, the receipt shows the
refund and says it was not recorded: run this again when the server is
stopped.

The ledger is the one the payment server's settings name, found as every
command finds them: --env, --profile, ./.env if it is the server's settings,
then your default profile, "test". Where they name two networks, both ledgers
are looked in, or the one of the network named with --network.

Exit code: 0 the receipt; 1 no such payment, or one that was not paid, or
           the chain does not show the refund, or the seller could not be
           asked; 2 bad input; 3 not confirmed yet, or the chain cannot
           show the refund yet: ask again later. A seller's receipt is
           "withanchor sell receipt <payment>".`;

const TRANSACTION = /^0x[0-9a-fA-F]{64}$/;

class Usage extends Error {}

/** Show a receipt, or say why there is none. Returns the exit code. */
export function printReceipt(result: ReceiptResult, io: Io, command: string): number {
  if ('refused' in result) {
    io.err(`${command}: ${result.refused}`);
    return result.code;
  }
  for (const line of result.lines) io.out(line);
  return 0;
}

/** Run `withanchor receipt ...`, the buyer's. Returns the exit code. */
export async function runReceipt(args: string[], io: ReceiptIo): Promise<number> {
  let asked: string | undefined;
  let ledgerPath: string;
  let folder: string;
  let network;
  let config;
  // The settings whole: what writes to a ledger that is one of two holds both.
  let settings;
  let namedRefund: string | undefined;
  let askSeller = false;
  const home = io.fundsHome ?? HOME;
  try {
    const named: { env?: string; profile?: string } = {};
    let namedNetwork: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === '--help') {
        io.out(USAGE);
        return 0;
      }
      if (!arg.startsWith('--')) {
        if (asked !== undefined) throw new Usage('one payment at a time');
        asked = arg;
        continue;
      }
      if (arg === '--ask-seller') {
        askSeller = true;
        continue;
      }
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (name !== '--env' && name !== '--profile' && name !== '--refund' && name !== '--network') throw new Usage(`unknown option ${name.slice(0, 30)}`);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      if (name === '--refund') {
        if (!TRANSACTION.test(value)) throw new Usage('--refund takes a transaction: 0x and 64 hexadecimal characters');
        namedRefund = value.toLowerCase();
        continue;
      }
      if (name === '--network') {
        namedNetwork = value;
        continue;
      }
      named[name === '--env' ? 'env' : 'profile'] = value;
    }
    if (asked === undefined || asked === '') throw new Usage('name the payment: its id, or its transaction');
    if (askSeller && namedRefund !== undefined) throw new Usage('--ask-seller or --refund, one at a time');
    const found = findSettings(named, io);
    settings = loadConfig(found.settings, home);
    // As the server reads it, and as "ledger check" does: a path that is not whole is in the settings' folder.
    folder = found.folder;
    const at = (path: string) => (isAbsolute(path) ? path : resolve(found.folder, path));
    const meant = networksMeant(settings, namedNetwork);
    const wanted = asked;
    config = meant.length === 1 ? meant[0] : networkHolding(meant, wanted, (all) => findPayment(all, wanted) !== undefined, at);
    if (config === undefined) {
      io.err(`receipt: no receipt: neither ledger holds a payment ${plain(asked, 80)}: ${meant.map((one) => `${at(one.ledgerPath)} (${one.network.name})`).join(', ')}. A receipt is made only from a payment the ledger holds`);
      return 1;
    }
    network = config.network;
    ledgerPath = at(config.ledgerPath);
  } catch (error) {
    if (error instanceof WhichNetwork) {
      io.err(`receipt: ${error.message}`);
      return error.code;
    }
    if (error instanceof Usage || error instanceof SettingsNotFound) {
      io.err(`receipt: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof ConfigError || error instanceof SettingsRefused) {
      io.err(`receipt: ${error.message}`);
      return 2;
    }
    throw error;
  }

  let payments: Payment[] = [];
  if (existsSync(ledgerPath)) {
    try {
      payments = Ledger.read(ledgerPath, network);
    } catch (error) {
      io.err(`receipt: the ledger ${ledgerPath} cannot be read (${plain((error as Error).message)}). Check it with: npx @withanchor/cli ledger check ${ledgerPath}`);
      return 1;
    }
  }
  const plainReceipt = paymentReceipt(payments, asked, network, ledgerPath);
  // By itself, and for a payment that has no receipt: only what the ledger says. Nobody is asked, and the chain is not read.
  if ((!askSeller && namedRefund === undefined) || 'refused' in plainReceipt) return printReceipt(plainReceipt, io, 'receipt');

  // Asking a seller about a sale, and checking a refund on the chain, are built for sellers paid over x402.
  if (protocolOf(config.network) === 'mpp') {
    io.err(`receipt: ${network.name} is paid on over MPP, and --ask-seller and --refund are built for payments made over x402. The receipt itself is: npx @withanchor/cli receipt ${plain(asked, 80)}`);
    return 2;
  }
  const listed = network as X402Network;
  const payment = findPayment(payments, asked)!;
  const { token } = network;
  const say = (first: string, more: string[] = []) => {
    io.err(`receipt: ${first}`);
    for (const line of more) io.err(`         ${line}`);
  };
  /** The receipt as the ledger has it, a note on why no refund was recorded, and the exit code. */
  const without = (code: 1 | 3, why: string, more: string[] = []): number => {
    printReceipt(plainReceipt, io, 'receipt');
    say(`${why}. Nothing was recorded`, more);
    return code;
  };
  if (askSeller && payment.refund !== undefined) {
    printReceipt(plainReceipt, io, 'receipt');
    say(`a refund of this payment is already recorded, by ${payment.refund.transaction}. The seller was not asked`);
    return 0;
  }

  // --- Which transaction: the one the person names, or the one the seller points at -----------------------------
  let transaction = namedRefund;
  let said = '';
  if (askSeller) {
    const { resource } = payment.request;
    if (resource === undefined || isTransferResource(resource)) return without(1, 'a transfer has no seller to ask. If money came back for it, name the transaction with --refund <transaction>');
    // Asking is making the paid request again, with no payment in it. A POST's body is not kept, and a GET in its place is another request.
    if (payment.request.method !== undefined && payment.request.method !== 'GET') {
      return without(1, `the seller was not asked: this payment was for a ${payment.request.method}, and its body is not kept, so its request cannot be made again from here`, [
        'If money came back for it, name the transaction with --refund <transaction>.',
      ]);
    }
    let status: SaleStatus;
    try {
      status = await askSaleStatus(resource, {
        network: network.id,
        asset: token.address,
        fetch: io.reach?.fetch ?? fetchOnNewConnection,
        ...(io.reach?.httpTimeoutMs ? { httpTimeoutMs: io.reach.httpTimeoutMs } : {}),
        reference: payment.id,
        context: payment.providerContext,
        // Only the seller that was paid, at the price that was paid, is asked.
        expect: { destination: payment.request.destination, amount: payment.request.amount },
      });
    } catch (error) {
      status = { outcome: 'later', reason: plain((error as Error).message, 200) };
    }
    const byHand = 'If money came back for it, name the transaction with --refund <transaction>.';
    if (status.outcome === 'none') {
      printReceipt(plainReceipt, io, 'receipt');
      say('the seller was asked, and speaks of no refund of this payment. Nothing was recorded');
      return 0;
    }
    if (status.outcome === 'cannot') return without(1, `the seller was not asked: ${plain(status.reason, 300)}`, [byHand]);
    if (status.outcome === 'refused') return without(1, `the seller was asked, and did not say whether this payment was refunded (it says: ${plain(status.reason, 300)})`, [byHand]);
    if (status.outcome === 'later') return without(3, `the seller could not be asked now (${plain(status.reason, 300)})`, ['Ask again later.']);
    if (status.refund.transaction === undefined) {
      return without(3, 'the seller says it is refunding this payment, and names no transaction yet', ['A seller\'s word is not a refund: one is recorded when the chain shows it. Ask again later.']);
    }
    transaction = status.refund.transaction;
    said = `the seller says it refunded this payment, by ${transaction}. `;
  }

  // --- The chain, read here: the seller's word and the person's are both only pointers ----------------------------
  if (network.realFunds && io.reach !== undefined && io.fundsHome === undefined) throw new Error('receipt: a test on a network with real funds must name its own folder for the ledgers');
  const chain = io.reach?.chain ?? chainReaderFor(listed, config.rpcUrl);
  /** What to say and how to end when the check does not show a refund to record. `receipt`: as the ledger has it then. */
  const unless = (checked: Awaited<ReturnType<typeof checkRefund>>, receipt: ReceiptResult): number | undefined => {
    if (checked.outcome === 'shown') return undefined;
    printReceipt(receipt, io, 'receipt');
    if (checked.outcome === 'recorded') {
      say(`${said}That refund is already recorded in the ledger`);
      return 0;
    }
    if (checked.outcome === 'not') {
      say(`${said}That is not a refund of this payment: ${plain(checked.reason, 400)}. Nothing was recorded`);
      return 1;
    }
    say(`${said}That cannot be checked yet: ${plain(checked.reason, 400)}. Nothing was recorded`, ['A finalised block trails the newest by minutes. Ask again later.']);
    return 3;
  };
  const checked = await checkRefund(chain, token.address, payment, payments, transaction!);
  const ended = unless(checked, plainReceipt);
  if (ended !== undefined) return ended;
  if (checked.outcome !== 'shown') throw new Error('receipt: a refund the chain did not show');

  // --- Recorded, by the ledger's one writer ------------------------------------------------------------------------
  let notRecorded: string | undefined;
  let opened: ReturnType<typeof openFirstLedger> | undefined;
  try {
    // Where funds are real, as every writer does before it opens a ledger: each registered ledger is there and as long as it was.
    if (network.realFunds) assertLedgersAsRecorded(home);
    opened = openFirstLedger(settings, (path) => (isAbsolute(path) ? path : resolve(folder, path)));
    // The ledger that has the payment. With two networks both are held, and it is either of them.
    const { ledger } = opened.other?.network === network ? opened.other : opened;
    if (network.realFunds) registerAtStart(listed, home);
    // As the ledger is now, under its lock: it may have gained lines since it was read. What it says now decides.
    const now = ledger.all();
    const again = await checkRefund(chain, token.address, ledger.get(payment.id) ?? payment, now, transaction!);
    const changed = unless(again, paymentReceipt(now, asked, network, ledgerPath));
    if (changed !== undefined) return changed;
    if (again.outcome === 'shown') ledger.recordRefund(payment.id, again.refund);
  } catch (error) {
    if (error instanceof LedgerLocked) notRecorded = `another program holds the ledger, and a ledger has one writer (${plain(error.message, 300)}). A payment server on these settings holds the ledger while it runs: stop it, run this again, and start it again`;
    else if (error instanceof LedgerNotAsRecorded) notRecorded = plain(error.message, 400);
    else if (error instanceof PairedLedger) notRecorded = plain(error.message, 4000);
    else throw error;
  } finally {
    opened?.close();
  }
  if (notRecorded !== undefined) {
    printReceipt(paymentReceipt(payments, asked, network, ledgerPath, { refund: checked.refund, notRecorded }), io, 'receipt');
    say(`not recorded: ${said}The chain shows it, and ${notRecorded}`);
    return 0;
  }
  printReceipt(paymentReceipt(Ledger.read(ledgerPath, network), asked, network, ledgerPath), io, 'receipt');
  say(`recorded in the ledger ${ledgerPath}: ${said}The chain at its finalised block shows ${decimalFromUnits(checked.refund.amount, token.decimals)} ${token.label} coming back by ${checked.refund.transaction}, from ${checked.refund.sender}${checked.fromPaidAddress ? ', the address that was paid' : ', which is not the address that was paid'}`, [
    'A refund gives nothing back to the rule\'s budget.',
  ]);
  return 0;
}

/** What `receipt --help` prints (cli.ts). */
export { USAGE as RECEIPT_USAGE };
