/**
 * `withanchor fetch <url> --max <amount>`: get a URL, and pay for it under the
 * signed rule if it asks to be paid.
 *
 *   withanchor fetch http://localhost:4021/report --max 0.01
 *   withanchor fetch http://localhost:4021/ask --max 0.01 --data '{"query":"weather"}'
 *
 * The second is a POST with that body (`--method`, `--data`, `--data-file`,
 * `--content-type`: see call.ts). The body is part of the purchase.
 *
 * It is `@withanchor/fetch` at a command line. It reads the settings file
 * `withanchor init` wrote (`.env`, or the one named with `--env`), loads the
 * signed rule those settings point at, and asks the separate signer for the
 * signature. It holds no key, and it pays on a test network only.
 *
 *   standard output   the content, when it is text, and nothing else
 *   standard error    what was paid, to whom, and where the response is kept
 *
 *   exit 0   the content is here
 *   exit 1   it is not, and nothing was paid
 *   exit 2   the command or the settings could not be used
 *   exit 3   it is not here, and the money moved or may have: do not pay again
 *
 * A paid response that did not arrive is asked for again, free, before the
 * command ends, where the seller keeps paid answers. If it comes, it is
 * printed and the exit code is 0, with how the payment stands.
 */
import { resolve } from 'node:path';
import { findSettings, SettingsNotFound, SettingsRefused, type FoundSettings } from './settings.ts';
import { ConfigError, LedgerLocked, openAnchor, PairedLedger, PaymentError, PolicyNotUsable, type Anchor, type AnchorOptions, type PaidResponse } from '@withanchor/fetch';
import { BODY_FILE_IS, CALL_OPTIONS, CALL_USAGE, callFrom, CallRefused } from './call.ts';
import { isWord, personCommandsFor } from './new-rule.ts';
import type { Io } from './policy.ts';
import { readSignedPolicy } from '@withanchor/core';
import { BODY_FILE, loadConfig, PERSON_COMMANDS, RULE_HAS_ENDED, ruleEnded, saidOnLines, withSettings } from '@withanchor/mcp';

export interface FetchIo extends Io {
  /** The environment. As with Node's `--env-file`, what is set here wins over the settings file. */
  env: Record<string, string | undefined>;
  /** The folder the command was run in. */
  cwd: string;
  /** For tests: how the seller and the chain are reached, and how long to wait. Left out, the network. */
  reach?: Pick<AnchorOptions, 'fetch' | 'chain' | 'tempoChain' | 'httpTimeoutMs' | 'submitTimeoutMs'>;
}

const USAGE = `usage: withanchor fetch <url> --max <amount> [--intent <name>] [--method POST] [--data <text> | --data-file <path>] [--content-type <type>] [--env <settings file> | --profile <name>]

  --max     the most to pay, in whole tokens, such as 0.01
  --intent  your name for this purchase, such as order-17. Run again with
            the same name and the same request: once paid, nothing is paid again and what
            was bought is printed; while a payment is open, nothing is sent;
            after one failed, it is tried again, up to 3 attempts in all.
            Without it, the purchase is the URL at its price: run again
            while a payment is open and nothing is sent, after it completed
            and it is bought again
${CALL_USAGE}
  --env     the settings file the payment server reads, by path. Or --profile <name>: a profile in your own state folder.
            With neither: ./.env if it is the payment server's settings, then your default profile, "test"

The content goes to standard output when it is text. What was paid goes to
standard error, with whether it is safe to run again. Exit 0: the content is
here. 1: it is not, and nothing was paid. 3: it is not, and the money moved
or may have; do not pay again.`;

class Usage extends Error {}

const TEXT = /^text\/|[/+](json|xml)\b|^application\/(javascript|x-www-form-urlencoded)\b/i;

/** Print the body when it is text. Returns what to say when it is not. */
async function print(response: PaidResponse, io: Io): Promise<string | undefined> {
  const type = response.headers.get('content-type') ?? '';
  if (!TEXT.test(type)) {
    const bytes = (await response.arrayBuffer()).byteLength;
    return `the response is ${type.slice(0, 80) || 'of no stated type'}, ${bytes} bytes: not printed`;
  }
  const text = await response.text();
  // One line break at the end is the terminal's, not the content's.
  io.out(text.endsWith('\n') ? text.slice(0, -1) : text);
  return undefined;
}

/** Run `withanchor fetch ...`. Returns the exit code. */
export async function runFetch(args: string[], io: FetchIo): Promise<number> {
  let url: string;
  let max: string;
  let intent: string | undefined;
  let call: ReturnType<typeof callFrom>;
  let bodyFile: string | undefined;
  let named: { env?: string; profile?: string };
  try {
    const positional: string[] = [];
    const options = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith('--')) {
        positional.push(arg);
        continue;
      }
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (name !== '--max' && name !== '--intent' && name !== '--env' && name !== '--profile' && !CALL_OPTIONS.includes(name)) throw new Usage(`unknown option ${name.slice(0, 30)}`);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      options.set(name, value);
    }
    if (positional.length === 0) throw new Usage('missing the URL');
    if (positional.length > 1) throw new Usage(`one URL at a time, got ${positional.length}`);
    if (!options.has('--max')) throw new Usage('missing --max, the most to pay');
    url = positional[0]!;
    max = options.get('--max')!;
    intent = options.get('--intent');
    named = { env: options.get('--env'), profile: options.get('--profile') };
    try {
      call = callFrom(options, io.cwd);
      bodyFile = options.get('--data-file');
    } catch (error) {
      if (error instanceof CallRefused) throw new Usage(error.message);
      throw error;
    }
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.err(`fetch: ${error.message}`);
    io.err(USAGE);
    return 2;
  }

  // The settings, found as every command finds them: the file or profile named, ./.env, then the
  // default profile. As `node --env-file` would give them: the environment wins over the file.
  let found: FoundSettings;
  try {
    found = findSettings(named, io);
  } catch (error) {
    if (!(error instanceof SettingsNotFound) && !(error instanceof SettingsRefused)) throw error;
    io.err(`fetch: ${error.message}`);
    return 2;
  }
  const { settings } = found;

  let anchor: Anchor;
  const personCommands = personCommandsFor(found, named);
  try {
    anchor = await openAnchor({ env: settings, personCommands, ...io.reach });
  } catch (error) {
    // A ledger that a payment server or another script has open is not opened by a second writer. Nothing was asked of the seller.
    if (!(error instanceof ConfigError) && !(error instanceof PolicyNotUsable) && !(error instanceof LedgerLocked) && !(error instanceof PairedLedger)) throw error;
    io.err(`fetch: ${error.message}`);
    if (error instanceof PolicyNotUsable && error.message === RULE_HAS_ENDED) {
      // The signature was checked before the end was, so this is the rule the developer signed.
      const { policy } = readSignedPolicy(resolve(io.cwd, loadConfig(settings).policyFile));
      for (const line of saidOnLines(withSettings(ruleEnded(policy, personCommands.newRule?.(policy, 'again') ?? PERSON_COMMANDS.policyCreate), personCommands.settings))) io.err(`       ${line}`);
    } else if (error instanceof PolicyNotUsable) {
      // With two networks the message says whose rule it is about, and each is signed by its name.
      io.err(`       Sign a rule with "npx @withanchor/cli policy create${settings.ANCHOR_SECOND_NETWORK ? ' --network <name>' : ''}" (run "npx @withanchor/cli policy" for its options).`);
    }
    return 2;
  }

  // What was paid is said after the last look at the chain, so that the state it gives is the one the ledger ends with.
  let report: (() => void) | undefined;
  const said = (paid: NonNullable<PaidResponse['payment']>, first: string) => {
    const state = anchor.state(paid.reference) ?? paid.state;
    // Confirmed by the chain: nothing about it is open any more, whatever was said when the seller answered.
    const note =
      state === 'completed'
        ? `Paid, and confirmed on the chain. ${intent === undefined ? `Asking again for the same ${call.method === 'POST' ? 'request' : 'URL'} buys it again.` : 'Asking again with the same intent id returns this payment and pays nothing.'}`
        : paid.askAgainNote;
    io.err(first);
    io.err(`       payment ${paid.reference} (${state})${paid.attempt !== undefined && paid.attempt > 1 ? `, attempt ${paid.attempt}` : ''}${paid.providerReference ? `, transaction ${String(paid.providerReference).slice(0, 80).replace(/[^\x20-\x7e]/g, '?')}` : ''}`);
    if (paid.file) io.err(`       the response is kept in ${paid.file}`);
    io.err(`       ${note}`);
    if (paid.forPerson) for (const line of saidOnLines(paid.forPerson)) io.err(`       ${line}`);
  };
  try {
    const response = await anchor.fetch(url, { maxAmount: max, ...call, ...(intent === undefined ? {} : { intentId: intent }) });
    const paid = response.payment;
    const unprinted = await print(response, io);
    if (unprinted) io.err(`fetch: ${unprinted}`);
    if (!paid) {
      io.err('fetch: the URL asked for no payment. Nothing was paid');
      if (response.ok) return 0;
      io.err(`fetch: the URL answered ${response.status}`);
      return 1;
    }
    const what = `${paid.price} ${paid.asset} to ${paid.payTo}`;
    report = () => said(paid, paid.replayed ? `fetch: already paid for this purchase: ${what}. Nothing was paid now` : `fetch: paid ${what}`);
    return 0;
  } catch (error) {
    if (error instanceof PaymentError) {
      // The money moved or may have, and the response is not here. The last look at the chain, and at a
      // seller that keeps paid answers, is taken now and not after this is said: if the response has come
      // by then it is handed over, so that nobody is sent to run again a command that could buy it twice.
      if (error.paid && error.reference !== undefined) {
        await anchor.close();
        const arrived = await anchor.kept(error.reference);
        const bought = arrived?.payment;
        if (arrived && bought) {
          const unprinted = await print(arrived, io);
          if (unprinted) io.err(`fetch: ${unprinted}`);
          const what = `${bought.price} ${bought.asset} to ${bought.payTo}`;
          const settled = bought.state === 'completed' || bought.state === 'submitted';
          said(
            bought,
            settled
              ? `fetch: paid ${what}. Its response did not arrive at first; the seller was asked for it again, free, and sent it`
              : `fetch: ${what} was sent, and the chain has not confirmed it yet. The seller was asked for the response, free, and sent it`,
          );
          return 0;
        }
      }
      io.err(`fetch: ${error.message}`);
      if (error.reference) io.err(`       payment ${error.reference} (${error.state})${error.attempt !== undefined ? `, attempt ${error.attempt}` : ''}`);
      io.err(`       ${error.askAgainNote}`);
      // What only a person can put right, in the same words the payment server gives an agent.
      if (error.forPerson) for (const line of saidOnLines(error.forPerson)) io.err(`       ${line}`);
      // The rule asks a person. Said with the settings file this run used, so the command can be run as it stands.
      if (error.approveWith) {
        // The body the person has to be shown: the file just used, when it can stand in a command, or one they make.
        const inFile = bodyFile !== undefined && isWord(bodyFile);
        const command = inFile ? error.approveWith.replace(new RegExp(` ${BODY_FILE}$`), () => ` ${bodyFile}`) : error.approveWith;
        io.err(`       a person can approve this one payment at a terminal: ${command}${named.env !== undefined ? ` --env ${named.env}` : named.profile !== undefined ? ` --profile ${named.profile}` : ''}`);
        if (command.endsWith(` ${BODY_FILE}`)) io.err(`       ${BODY_FILE_IS}`);
        io.err('       then run this command again');
      }
      if (error.file) io.err(`       what arrived is kept in ${error.file}`);
      return error.paid ? 3 : 1;
    }
    // What `anchor.fetch` says of its own input.
    if (error instanceof TypeError && error.message.startsWith('anchor.fetch: ')) {
      io.err(`fetch: ${error.message.slice('anchor.fetch: '.length)}`);
      io.err(USAGE);
      return 2;
    }
    // The URL could not be reached to be asked. Nothing was paid: payment starts after its answer.
    const cause = error instanceof Error ? ((error.cause as Error | undefined)?.message ?? error.message) : String(error);
    io.err(`fetch: could not get an answer from the URL (${cause.slice(0, 200)}). Nothing was paid`);
    return 1;
  } finally {
    // One more look at the chain for what this run paid, then let go of the ledger.
    await anchor.close();
    report?.();
  }
}

/** What `fetch --help` prints (cli.ts). */
export { USAGE as FETCH_USAGE };
