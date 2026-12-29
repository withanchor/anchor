/**
 * `withanchor alerts` and `withanchor alerts test`: where alerts go, and
 * whether one arrives.
 *
 *   withanchor alerts         say whether a webhook is set, and what it is sent
 *   withanchor alerts test    send one test alert now, and say whether it arrived
 *
 * Alerts are the payment server's and the fetch wrapper's (see `alerts.ts`
 * in `@withanchor/mcp`): a message to a webhook when a payment is refused,
 * needs a person, fails or is left unknown, and when spending under the rule
 * passes 50%, 80% and 100% of its total. The webhook is a line in the
 * settings file, ANCHOR_ALERT_WEBHOOK.
 *
 * The webhook's URL is never printed whole. With most services, whoever has
 * the URL can post to it, so only its host is shown.
 *
 *   exit 0   said; or the test alert arrived
 *   exit 1   no webhook is set to test, or the test alert did not arrive
 *   exit 2   the command or the settings could not be used
 */
import { findSettings, SettingsNotFound, SettingsRefused } from './settings.ts';
import { ConfigError, loadConfig, webhookAlerts } from '@withanchor/mcp';
import type { Io } from './policy.ts';

export interface AlertsIo extends Io {
  env: Record<string, string | undefined>;
  cwd: string;
}

const USAGE = `usage: withanchor alerts [test] [--env <settings file> | --profile <name>]

  alerts        say where alerts are sent, and what is sent
  alerts test   send one test alert now, and say whether it arrived
  --env         the settings file the payment server reads, by path. Or --profile <name>: a profile in your own state folder.
                With neither: ./.env if it is the payment server's settings, then your default profile, "test"

To be sent alerts, add a line to the settings file:
  ANCHOR_ALERT_WEBHOOK=https://...
A Slack or Discord incoming webhook works as it is; so does any URL that
takes a POST of JSON. The URL is a secret: the settings file is not committed.`;

const WHAT_IS_SENT = [
  '           A message is sent when a payment is refused, when one waits for your approval,',
  '           when one fails or its outcome is not known, and when spending under the rule',
  '           passes 50%, 80% and 100% of its total. Never a key, and never what was bought.',
];

class Usage extends Error {}

/** Run `withanchor alerts ...`. Returns the exit code. */
export async function runAlerts(args: string[], io: AlertsIo): Promise<number> {
  let test = false;
  let envPath: string;
  let config;
  try {
    const named: { env?: string; profile?: string } = {};
    const positional: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith('--')) {
        positional.push(arg);
        continue;
      }
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (name !== '--env' && name !== '--profile') throw new Usage(`unknown option ${name.slice(0, 30)}`);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      named[name === '--env' ? 'env' : 'profile'] = value;
    }
    if (positional.length > 1 || (positional.length === 1 && positional[0] !== 'test')) throw new Usage('the only thing to ask for is "test"');
    test = positional.length === 1;
    // Found as every command finds them: the file or profile named, ./.env, then the default profile. The environment wins over the file.
    const found = findSettings(named, io);
    envPath = found.path;
    config = loadConfig(found.settings);
  } catch (error) {
    if (error instanceof Usage || error instanceof SettingsNotFound) {
      io.err(`alerts: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof ConfigError || error instanceof SettingsRefused) {
      io.err(`alerts: ${error.message}`);
      return 2;
    }
    throw error;
  }

  if (config.alertWebhook === undefined) {
    io.out('alerts     none. Nobody is told of anything; the ledger still records it all.');
    io.out(`           To be told, add a line to ${envPath}:`);
    io.out('             ANCHOR_ALERT_WEBHOOK=https://...   (a Slack or Discord incoming webhook, or any URL that takes a POST of JSON)');
    for (const line of WHAT_IS_SENT) io.out(line);
    if (test) io.err('alerts: there is no webhook to test');
    return test ? 1 : 0;
  }

  const alerts = webhookAlerts({ url: config.alertWebhook, network: config.network, ...(io.now ? { now: io.now } : {}) });
  io.out(`alerts     sent to the webhook at ${alerts.destination}`);
  if (!test) {
    for (const line of WHAT_IS_SENT) io.out(line);
    io.out('           Send one now with: npx @withanchor/cli alerts test');
    return 0;
  }
  const sent = await alerts.deliver({ event: 'test', text: 'this is a test alert, sent by "withanchor alerts test". Nothing was paid.' });
  if (sent.delivered) {
    io.out('delivered  The webhook took the test alert. Look for it where the webhook posts.');
    return 0;
  }
  io.err(`alerts: the test alert did not arrive (${sent.why ?? 'no reason given'}). Check the URL in ANCHOR_ALERT_WEBHOOK`);
  return 1;
}

/** What `alerts --help` prints (cli.ts). */
export { USAGE as ALERTS_USAGE };
