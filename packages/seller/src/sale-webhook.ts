/**
 * A message to a place the seller chose, once for each sale the chain
 * confirmed: the seller's side of what `alerts.ts` in `@withanchor/mcp` is
 * for a payer.
 *
 * `saleWebhookFromEnv` in the seller's file names an environment variable,
 * and that variable holds the URL. With most services whoever has the URL can
 * post there, so it is a credential and is treated as the API's is: named in
 * the file, read where the proxy starts, never logged and never in an error.
 * Left out, nobody is told of anything.
 *
 * It is never in the path of a sale. The confirmer hands a sale over after
 * the ledger has its `confirmed` line, and goes on at once: nothing waits for
 * the webhook, and what it answers changes nothing. The messages are sent
 * one after another, each tried once, for at most `SALE_WEBHOOK_MS`. With
 * more than `MAX_WAITING` still to send, a further one is dropped, with a line
 * in the log.
 *
 * Never twice, and perhaps not at all. That a message was sent is written
 * nowhere, so one that a crash cut off is not sent by the next start: a sale
 * that a start finds confirmed is not told. And one that got no answer is not
 * tried again, because the webhook may have it. A message too few costs a
 * look at `sell earnings`, which has every sale. One too many looks like a
 * second sale.
 *
 * What it carries: the sale's id, the route as the seller's file has it, the
 * price, the address that paid, the address that was paid, the transaction,
 * and whether the answer was delivered. Never what was asked for (a path that
 * a `/*` route took, a query, a body), never a header, a credential or a
 * payment identifier.
 */
import { decimalFromUnits, type Sale } from '@withanchor/core';
import { fetchOnNewConnection } from '@withanchor/x402';
import { withTimeout } from './proxy-kit.ts';

/** How long the webhook may take to answer one message, and how long a stop waits for what is left. */
export const SALE_WEBHOOK_MS = 4000;
/** How many messages may wait for the one that is being sent. */
export const MAX_WAITING = 1000;

export interface SaleWebhookOptions {
  /** Checked by `saleWebhookProblem` before this is called. */
  url: string;
  /** Where a line about a message that did not arrive goes. Never the URL. */
  log: (line: string) => void;
  /** Default `SALE_WEBHOOK_MS`. */
  timeoutMs?: number;
  now?: () => Date;
}

/** Where a sale was paid: what its amounts are in, and whether they are real. */
export interface SaleNetwork {
  name: string;
  realFunds: boolean;
  token: { label: string; decimals: number };
}

export interface SaleWebhook {
  /** Where the messages go, as it may be shown: the host, never the path. */
  readonly host: string;
  /** Tell of a sale the ledger has as confirmed. Returns at once, and never throws. */
  sold(sale: Sale, network: SaleNetwork): void;
  /** Wait for what is still to be sent, for one time limit in all, and give up on the rest. Never throws. */
  close(): Promise<void>;
}

/**
 * Why this cannot be the webhook, or undefined: an https URL, or an http one
 * on this machine. The answer never quotes the value, which may hold a token.
 */
export function saleWebhookProblem(value: string): string | undefined {
  const url = URL.parse(value);
  if (url === null) return 'it is not a URL';
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return 'it must be an https URL (http is taken only for this machine)';
  if (url.username || url.password) return 'it must not carry a user name or a password';
  return undefined;
}

/** The message for a sale, as JSON. `text` and `content` are one sentence, so that a Slack or a Discord webhook shows it as it comes. */
export function saleMessage(sale: Sale, network: SaleNetwork, at: Date): string {
  const amount = decimalFromUnits(sale.request.authorised, network.token.decimals);
  const text =
    `Anchor (${network.name}${network.realFunds ? ', REAL FUNDS' : ', test network'}): a sale is confirmed. ${amount} ${network.token.label} for ${sale.request.route}, ` +
    `from ${sale.request.payer}, in ${sale.transaction}.${sale.delivered ? '' : ' Its answer was not delivered: see "sell earnings".'}`;
  return JSON.stringify({
    text,
    content: text,
    event: 'sale.confirmed',
    at: at.toISOString(),
    network: network.name,
    real_funds: network.realFunds,
    sale: sale.id,
    route: sale.request.route,
    amount,
    token: network.token.label,
    payer: sale.request.payer,
    pay_to: sale.request.payTo,
    transaction: sale.transaction,
    delivered: sale.delivered,
  });
}

export function saleWebhook(options: SaleWebhookOptions): SaleWebhook {
  const target = new URL(options.url);
  const { log } = options;
  const timeoutMs = options.timeoutMs ?? SALE_WEBHOOK_MS;
  const now = options.now ?? (() => new Date());
  const waiting: Array<{ id: string; body: string }> = [];
  const over = new AbortController();
  let sending: Promise<void> | undefined;

  /** One try. Says what kind of failure it was and no more: a fetch error can quote the URL. */
  async function send({ id, body }: { id: string; body: string }): Promise<void> {
    let why: string | undefined;
    try {
      const response = await fetchOnNewConnection(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        // Not followed: the message goes where the seller said, or nowhere.
        redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), over.signal]),
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok) why = `HTTP ${response.status}`;
    } catch (error) {
      why = over.signal.aborted ? 'the proxy stopped' : (error as Error)?.name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : 'it could not be reached';
    }
    if (why !== undefined) log(`anchor seller: the message that ${id} is confirmed may not have arrived at the webhook (${why}). It is not sent again. The sale is in the ledger`);
  }

  async function sendAll(): Promise<void> {
    // Not one instruction of this runs inside the confirmer's own work.
    await Promise.resolve();
    while (waiting.length > 0 && !over.signal.aborted) await send(waiting.shift()!).catch(() => {});
    sending = undefined;
  }

  return {
    host: target.host,
    sold(sale, network) {
      try {
        if (over.signal.aborted) return;
        if (waiting.length >= MAX_WAITING) {
          log(`anchor seller: ${waiting.length} messages wait for the webhook already, and none is sent for ${sale.id}. The sale is in the ledger`);
          return;
        }
        waiting.push({ id: sale.id, body: saleMessage(sale, network, now()) });
        sending ??= sendAll();
      } catch {
        // A message is a courtesy. The sale is recorded, and what recorded it goes on.
      }
    },
    async close() {
      if (sending) await withTimeout(sending, timeoutMs).catch(() => {});
      over.abort();
      await sending;
      if (waiting.length > 0) log(`anchor seller: stopped with ${waiting.length} message${waiting.length === 1 ? '' : 's'} not sent to the webhook. The sales are in the ledger`);
    },
  };
}
