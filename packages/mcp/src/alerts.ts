/**
 * Alerts: a message to a place the developer chose, when something happens
 * that a person would want to know about without watching a terminal.
 *
 *   payment.refused          the rule or a hard cap said no. Nothing was paid. (A price
 *                            above the caller's own maximum is not told: that no is the caller's)
 *   payment.approval_needed  the rule asks a person; the message carries the command
 *   payment.failed           a payment that was tried, and moved no money
 *   payment.unknown          a payment whose money may have moved; the chain is being asked
 *   payment.resolved         a payment that was unknown, and is now confirmed paid
 *   budget.threshold         spending under the rule passed 50%, 80% or 100% of its total
 *   wallet.low               the wallet fell below the level it is to be refilled at. Once
 *                            when the level is crossed, not for each payment after it
 *   test                     sent by `withanchor alerts test`
 *
 * One channel: a webhook. Each alert is one HTTP POST of JSON to the URL in
 * ANCHOR_ALERT_WEBHOOK. The body has `text` and `content`, both the same
 * sentence, so that a Slack or a Discord incoming webhook shows it as it
 * comes; everything else in it is for a program.
 *
 * An alert is never in the path of a payment. It is sent after the ledger
 * has the facts, nothing waits for it, and whether it arrives changes
 * nothing: the ledger is the record, the alert is a courtesy. It is tried
 * twice and then given up on, with a line in the log.
 *
 * What an alert carries: the payment's id and state, the price, the
 * recipient, the reason, and the URL paid for WITHOUT its query string,
 * which is where a URL keeps what is private. The one about the wallet
 * carries its address, what it holds and the level. Never a key, never a
 * signature, never the content that was bought.
 *
 * The webhook URL is itself a secret with most services (whoever has it can
 * post there), so it is never logged, never put in an error and never sent
 * anywhere but to itself.
 */

export type AlertKind = 'payment.refused' | 'payment.approval_needed' | 'payment.failed' | 'payment.unknown' | 'payment.resolved' | 'budget.threshold' | 'wallet.low' | 'test';

export interface Alert {
  event: AlertKind;
  /** One sentence for a person. */
  text: string;
  /** For a program: the payment, the budget. Plain values only. */
  details?: Record<string, unknown>;
}

export interface Delivery {
  delivered: boolean;
  /** Why not, in a few words that name no URL. */
  why?: string;
}

export interface Alerts {
  /** Send an alert and do not wait for it. Never throws. */
  send(alert: Alert): void;
  /** Send an alert and say whether it arrived. Never throws. */
  deliver(alert: Alert): Promise<Delivery>;
  /** Resolves once every alert sent so far has arrived or been given up on. */
  flush(): Promise<void>;
  /** Where alerts go, as it may be shown: the host, never the path. */
  readonly destination: string;
}

export interface WebhookOptions {
  /** The webhook. Checked by `alertWebhookProblem` before this is called. */
  url: string;
  /** Said in every alert: which network, and whether its funds are real. */
  network: { name: string; realFunds: boolean };
  fetch?: typeof fetch;
  /** Give up on one try after this long. Default 4 seconds. */
  timeoutMs?: number;
  /** How long to wait before the second try. Default half a second. */
  retryAfterMs?: number;
  now?: () => Date;
  /** Where a line about an alert that did not arrive goes. Never the URL. */
  log?: (line: string) => void;
}

/**
 * Why this cannot be used as the alert webhook, or undefined if it can: an
 * https URL, or an http one on this machine. The answer never quotes the
 * value, which may hold a token.
 */
export function alertWebhookProblem(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'it is not a URL';
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return 'it must be an https URL (http is taken only for this machine)';
  if (url.username || url.password) return 'it must not carry a user name or a password';
  return undefined;
}

/** A URL as an alert may carry it: no query string, no fragment, no credentials, and not too long. */
export function withoutQuery(resource: string | undefined): string | undefined {
  if (resource === undefined) return undefined;
  try {
    const url = new URL(resource);
    return `${url.origin}${url.pathname}`.slice(0, 300);
  } catch {
    return undefined;
  }
}

export function webhookAlerts(options: WebhookOptions): Alerts {
  const target = new URL(options.url);
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 4000;
  const retryAfterMs = options.retryAfterMs ?? 500;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const pending = new Set<Promise<unknown>>();

  /** One try. `again`: whether trying once more could help. */
  async function post(body: string): Promise<Delivery & { again?: boolean }> {
    try {
      const response = await doFetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        // A webhook that answers with a redirect is not followed: the alert goes where the developer said, or nowhere.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      void response.body?.cancel().catch(() => {});
      if (response.ok) return { delivered: true };
      return { delivered: false, why: `HTTP ${response.status}`, again: response.status === 429 || response.status >= 500 };
    } catch (error) {
      // Only what kind of failure it was. A fetch error can quote the URL.
      return { delivered: false, why: (error as Error).name === 'TimeoutError' ? `no answer within ${timeoutMs} ms` : 'it could not be reached', again: true };
    }
  }

  async function deliver(alert: Alert): Promise<Delivery> {
    const where = `${options.network.name}${options.network.realFunds ? ', REAL FUNDS' : ', test network'}`;
    const text = `Anchor (${where}): ${alert.text}`.slice(0, 1500);
    let body: string;
    try {
      body = JSON.stringify({ text, content: text, event: alert.event, at: now().toISOString(), network: options.network.name, real_funds: options.network.realFunds, ...(alert.details ?? {}) });
    } catch {
      return { delivered: false, why: 'the alert could not be written' };
    }
    let result = await post(body);
    if (!result.delivered && result.again) {
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
      result = await post(body);
    }
    if (!result.delivered) log(`alerts: a ${alert.event} alert did not arrive (${result.why}). The ledger has what happened`);
    return { delivered: result.delivered, ...(result.why === undefined ? {} : { why: result.why }) };
  }

  return {
    destination: target.host,
    deliver,
    send(alert) {
      const sending: Promise<unknown> = deliver(alert)
        .catch(() => {})
        .finally(() => pending.delete(sending));
      pending.add(sending);
    },
    async flush() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
}
