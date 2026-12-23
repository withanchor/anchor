/**
 * Receipts (PLAN-4 task 4.6.4), for both sides of a payment, from each
 * side's own ledger:
 *
 *   withanchor sell receipt <payment>   the seller's, from its sales ledger
 *   withanchor receipt <payment>        the buyer's, from its own ledger
 *
 * A receipt says who was paid, who paid, what was bought, how much, when,
 * by which transaction, and whether it was delivered; the seller's also
 * says whether it was refunded, and the seller's refund terms.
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
 * It only reads. The ledger is not opened for writing and takes no lock,
 * so it is safe beside a running proxy or payment server.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { decimalFromUnits, Ledger, NEEDS_RECOVERY, type Payment, type Sale } from '@withanchor/core';
import { ConfigError, loadConfig } from '@withanchor/mcp';
import { isTransferResource } from '@withanchor/x402';
import { madeAt, plain, startedRefundText, wasDelivered, type StartedRefund } from './earnings.ts';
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

/** The buyer's receipt for the payment `asked` names, or why there is none. */
export function paymentReceipt(payments: readonly Payment[], asked: string, network: { name: string; id: string; token: { label: string; decimals: number } }, ledgerPath: string): ReceiptResult {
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
    row('transaction', confirmedRef ?? (payment.providerRef === undefined ? 'not recorded' : `${payment.providerRef} (reported, not confirmed)`)),
    row('delivered', transfer ? 'nothing to deliver: a transfer' : payment.delivered ? `yes${payment.delivery ? `, ${payment.delivery.bytes} bytes, sha256 ${payment.delivery.sha256}${payment.delivery.complete ? '' : ' (not all of it)'}` : ''}` : 'no: nothing was recorded as delivered'),
    row('payment', payment.id),
  ];
  return { lines };
}

export interface ReceiptIo extends Io {
  cwd: string;
  env: Record<string, string | undefined>;
}

const USAGE = `usage: withanchor receipt <payment> [--env <settings file> | --profile <name>]

A receipt for one payment from your ledger, named by its id or by its
transaction: who was paid, from which address, what was bought, how much,
when, the transaction and whether it was delivered. Only for a payment the
chain confirmed. Reads only: nothing is paid, signed or changed.

The ledger is the one the payment server's settings name, found as every
command finds them: --env, --profile, ./.env if it is the server's settings,
then your default profile, "test".

Exit code: 0 the receipt; 1 no such payment, or one that was not paid;
           2 bad input; 3 not confirmed yet. A seller's receipt is
           "withanchor sell receipt <payment>".`;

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
export function runReceipt(args: string[], io: ReceiptIo): number {
  let asked: string | undefined;
  let ledgerPath: string;
  let network;
  try {
    const named: { env?: string; profile?: string } = {};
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
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (name !== '--env' && name !== '--profile') throw new Usage(`unknown option ${name.slice(0, 30)}`);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      named[name === '--env' ? 'env' : 'profile'] = value;
    }
    if (asked === undefined || asked === '') throw new Usage('name the payment: its id, or its transaction');
    const found = findSettings(named, io);
    const config = loadConfig(found.settings);
    network = config.network;
    // As the server reads it, and as "ledger check" does: a path that is not whole is in the settings' folder.
    ledgerPath = isAbsolute(config.ledgerPath) ? config.ledgerPath : resolve(found.folder, config.ledgerPath);
  } catch (error) {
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
  return printReceipt(paymentReceipt(payments, asked, network, ledgerPath), io, 'receipt');
}
