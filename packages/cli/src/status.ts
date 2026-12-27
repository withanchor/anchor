/**
 * `withanchor status`: how things stand, on one screen.
 *
 *   withanchor status
 *
 * It answers what a person asks before and after letting something pay:
 * which rule is in force and until when, how much of its total is spent and
 * how much is left, whether any payment is still open or waiting for them,
 * whether the signer is there and whether it is paused, what the wallet
 * holds, and whether anybody is told when something happens.
 *
 * What is spent and left is the ledger's count, and the signer keeps a
 * count of its own that decides: everything it signed for under the rule,
 * for good, payments that failed afterwards included. The signer tells
 * nobody that count, so this command cannot show it. It says that the count
 * exists and why it can be higher, and it shows what the ledger knows of it:
 * the payments that failed after the signer may have signed for them, and a
 * payment the signer refused for the rule's total. Then it shows the command
 * that signs a rule under a new id, which is the way out (new-rule.ts).
 *
 * It only reads. The ledger is not opened for writing, nothing is signed,
 * sent, recovered or repaired, and the signer is asked what it is and
 * nothing else. So it is safe to run beside a payment server that is
 * running, and what it shows of an open payment is what the ledger last
 * recorded, not what the chain would say now.
 *
 * What only a person can put right is said in the payment server's own
 * sentences, from the same code (needs-person.ts there), each with the
 * command to run on the line below it. A refusal is brought up for a day,
 * and only while it would still be refused.
 *
 * Settings that name two networks have a rule, a ledger and a wallet for
 * each, and one signer. Everything that is one network's own is shown below
 * its name, in the order of the settings.
 *
 * A part that cannot be read says so in its own line and the rest is still
 * shown: a signer that is not running is a fact worth showing, not a reason
 * to show nothing.
 *
 *   exit 0   shown
 *   exit 2   the command or the settings could not be used
 */
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { findSettings, SettingsNotFound, SettingsRefused, type FoundSettings } from './settings.ts';
import { approvalSeconds, COUNTS_AS_SPENT, decimalFromUnits, hardCapFor, Ledger, NEEDS_RECOVERY, readPublicKey, readSignedPolicy, verifyPolicy, type Payment, type Policy, type SignedPolicy } from '@withanchor/core';
import {
  approveCommand,
  ConfigError,
  endsWithinADay,
  loadConfig,
  needsBody,
  PAYMENTS_PAUSED,
  PERSON_COMMANDS,
  protocolOf,
  RULE_HAS_ENDED,
  RULE_TOTAL_REFUSAL,
  ruleEnded,
  requestOf,
  ruleEndsSoon,
  ruleTotalUsedUp,
  saidOnLines,
  sameRequest,
  sellerNotNamed,
  sellerRefusal,
  shortWallet,
  SIGNER_NOT_RUNNING,
  signerRefusedForTotal,
  signerTotalUsedUp,
  walletTooLittle,
  webhookAlerts,
  withSettings,
  type ForPerson,
  type ServerConfig,
  type RuleNeed,
} from '@withanchor/mcp';
import { fingerprintOf, signerControl, type SignerInfo } from '@withanchor/signer';
import { selfPaidFeeCeiling, tempoChainReaderFor, type MppNetwork } from '@withanchor/mpp';
import { chainReaderFor, isTransferResource, type ChainReader, type X402Network } from '@withanchor/x402';
import { BODY_FILE_IS } from './call.ts';
import { NEW_ID_IS_NEW_TOTAL, NEW_VERSION_NO_ROOM, newRuleCommand, newRuleLines, ruleCommandFor, settingsOptions } from './new-rule.ts';
import { networksMeant, WhichNetwork } from './networks.ts';
import type { Io } from './policy.ts';

export interface StatusIo extends Io {
  env: Record<string, string | undefined>;
  cwd: string;
  /** For tests: how the chain is read. Left out, the network's RPC endpoint. The same field `fetch` reads. */
  reach?: { chain?: ChainReader };
}

const USAGE = `usage: withanchor status [--env <settings file> | --profile <name>] [--network <name>]

Shows the rule in force, what is spent and left under it, payments that are
open or waiting for your approval, the signer and whether it is paused, what
the wallet holds, and where alerts go. Reads only: nothing is paid, signed
or changed.

  --env   the settings file the payment server reads, by path. Or --profile <name>: a profile in your own state folder.
          With neither: ./.env if it is the payment server's settings, then your default profile, "test"
  --network
          where they name two networks, show this one only`;

class Usage extends Error {}

const DAY_MS = 86_400_000;

/** Text from a file or from another program, as it may be shown at a terminal. */
const plain = (text: string, longest = 200): string => text.slice(0, longest).replace(/[^\x20-\x7e]/g, '?') + (text.length > longest ? '...' : '');

/**
 * How a payment over MPP ends when it was signed for and then not sent:
 * what the signer handed back was not the payment asked for. The signer has
 * counted it all the same. These are the adapter's own words, from their
 * first letter.
 */
const SIGNED_AND_NOT_SENT = ['the transaction was not signed by the wallet ', 'the signed transaction '];

/** Amounts of a network's token, as people write them. */
const amountOf = ({ token }: ServerConfig['network']) => (units: string | bigint) => `${decimalFromUnits(units.toString(), token.decimals)} ${token.label}`;

/** How long from now, in the largest unit that fits. */
function lasting(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

/** The promise's answer, or undefined once `ms` have passed or it failed. */
async function soon<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout;
  const late = new Promise<undefined>((done) => {
    timer = setTimeout(() => done(undefined), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer!);
  }
}

/** Run `withanchor status ...`. Returns the exit code. */
export async function runStatus(args: string[], io: StatusIo): Promise<number> {
  let found: FoundSettings;
  let each: ReturnType<typeof networksMeant>;
  /** The network that the commands which sign a rule work on. */
  let signs: ServerConfig['network'];
  const named: { env?: string; profile?: string } = {};
  try {
    let network: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith('--')) throw new Usage('unexpected argument');
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (name !== '--env' && name !== '--profile' && name !== '--network') throw new Usage(`unknown option ${name.slice(0, 30)}`);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      if (name === '--network') network = value;
      else named[name === '--env' ? 'env' : 'profile'] = value;
    }
    // Found as every command finds them: the file or profile named, ./.env, then the default profile. The environment wins over the file.
    found = findSettings(named, io);
    const settings = loadConfig(found.settings);
    each = networksMeant(settings, network);
    signs = settings.network;
  } catch (error) {
    if (error instanceof Usage || error instanceof SettingsNotFound) {
      io.err(`status: ${error.message}`);
      io.err(USAGE);
      return 2;
    }
    if (error instanceof ConfigError || error instanceof SettingsRefused || error instanceof WhichNetwork) {
      io.err(`status: ${error.message}`);
      return 2;
    }
    throw error;
  }

  const now = io.now?.() ?? new Date();
  const here = (path: string) => (isAbsolute(path) ? path : resolve(io.cwd, path));
  const more = (line: string) => io.out(`           ${line}`);
  const settingsNamed = settingsOptions(found, named)?.join(' ');
  /** The payment server's sentence, and the command below it, which reads the settings this command read. */
  const tell = (one: ForPerson | undefined) => {
    if (one) for (const line of saidOnLines(withSettings(one, settingsNamed))) more(line);
  };
  /** Whether something in the ledger happened within the last day. */
  const lately = (payment: Payment) => now.getTime() - Date.parse(payment.history.at(-1)?.at ?? '') <= DAY_MS;

  // Which settings this is the status of: with a project file and profiles, it is not always the one a person has in mind.
  io.out(`settings   ${found.path}${found.profile === undefined ? '' : ` (the profile "${found.profile}")`}`);

  /** What one network has of its own: its rule, and what its ledger holds. */
  const show = (config: ServerConfig) => {
    const { network } = config;
    const { token } = network;
    const amount = amountOf(network);
    // `rule`, `allow` and `policy create` sign for the settings' first network. For the other one what is needed is said, and no line is given.
    const first = network === signs;
    const ruleLine = ruleCommandFor(found, named);
    const tellRule = (one: ForPerson | undefined) => tell(one === undefined || first ? one : { sentence: one.sentence });
    /** The line that signs the rule. Where none can be written it is the bare command: `status` does not send anyone to `status`. */
    const lineFor = (policy: Policy, need: RuleNeed): string => ruleLine(policy, need) ?? PERSON_COMMANDS.policyCreate;
    io.out(`network    ${network.name} (${network.id})${network.realFunds ? ', where FUNDS ARE REAL' : ', a test network'}`);
    if (network.realFunds) {
      const cap = hardCapFor(network, token.label);
      if (cap) more(`hard caps: ${amount(cap.maxPerPayment)} a payment, ${amount(cap.maxTotal)} in total across every network with real funds. No rule raises them`);
    }

    // ---- The rule, as the payment server would load it.
    let signed: SignedPolicy | undefined;
    let ruleKey: string | undefined;
    try {
      const publicKey = readPublicKey(here(config.publicKeyFile));
      ruleKey = fingerprintOf(publicKey);
      signed = readSignedPolicy(here(config.policyFile));
      const { policy } = signed;
      const usable = verifyPolicy(signed, publicKey, now, 0);
      io.out(`rule       ${plain(policy.id, 60)}, version ${policy.version}${usable.allowed ? '' : `. IT CANNOT BE USED: ${plain(usable.reason)}`}`);
      // A rule that may pay any seller is said as that. What it lists is then only where a transfer may go.
      const listed = policy.allowedDestinations.map((to) => plain(to, 60)).join(', ');
      more(`up to ${amount(policy.maxPerPayment)} a payment, ${amount(policy.maxTotal)} in total, to ${policy.anySeller === true ? 'any seller' : listed}`);
      if (policy.anySeller === true) more(listed === '' ? '"withanchor send" goes nowhere: this rule lists no address' : `"withanchor send" goes only to ${listed}`);
      if (policy.approveAbove !== undefined) more(`above ${amount(policy.approveAbove)} it asks for your approval, which is good for ${lasting(approvalSeconds(policy) * 1000)}`);
      const expires = Date.parse(policy.expiresAt);
      if (expires > now.getTime()) more(`until ${plain(policy.expiresAt, 40)}, ${lasting(expires - now.getTime())} from now`);
      // A line is written from a rule only when the developer's key signed it: what an edited file holds is not offered to be signed.
      if (usable.allowed && endsWithinADay(policy, now.getTime())) tellRule(ruleEndsSoon(policy, lineFor(policy, 'again')));
      if (expires <= now.getTime()) tellRule(ruleEnded(policy, usable.allowed || usable.reason === RULE_HAS_ENDED ? lineFor(policy, 'again') : PERSON_COMMANDS.policyCreate));
      if (!usable.allowed) signed = usable.reason.includes('expired') || usable.reason.includes('not valid yet') ? signed : undefined;
    } catch (error) {
      signed = undefined;
      io.out(`rule       none that can be read (${plain((error as Error).message)})`);
      if (first) more('Sign one with: npx @withanchor/cli policy create   (run "npx @withanchor/cli policy" for its options)');
    }

    // ---- The ledger, read without opening it for writing.
    const ledgerPath = here(config.ledgerPath);
    let payments: Payment[] | undefined;
    if (!existsSync(ledgerPath)) {
      payments = [];
    } else {
      try {
        payments = Ledger.read(ledgerPath, network);
      } catch (error) {
        io.out(`payments   the ledger ${ledgerPath} cannot be read (${plain((error as Error).message)})`);
        more(`Check it with: npx @withanchor/cli ledger check ${ledgerPath}`);
      }
    }
    if (payments !== undefined) {
      if (signed) {
        const { policy } = signed;
        let spent = 0n;
        for (const payment of payments) if (payment.policyId === policy.id && COUNTS_AS_SPENT.has(payment.state)) spent += BigInt(payment.request.amount);
        const total = BigInt(policy.maxTotal);
        const left = total > spent ? total - spent : 0n;
        io.out(`spent      ${amount(spent)} of ${amount(total)} under this rule; ${amount(left)} left${left === 0n ? '. Nothing more is paid under it' : ''}`);
        more('A payment whose money may have moved counts as spent until the chain says it did not.');
        more("That is this ledger's count. The signer keeps its own, and its count decides: it may allow less than is shown here.");
        more('The signer counts everything it has signed for under this rule, for good, payments that failed afterwards included.');

        // What this ledger knows of the signer's count. Both count by the rule's id, across its versions.
        const steps = (payment: Payment) => payment.history.filter((event) => event.kind === undefined);
        const went = (payment: Payment, state: Payment['state']) => steps(payment).some((event) => event.to === state);
        const under = payments.filter((payment) => payment.policyId === policy.id);
        // Failed, and handed on before it failed or signed and held back: the signer signed for it, or may have.
        const signedFor = under.filter((payment) => {
          if (payment.state !== 'failed') return false;
          const note = steps(payment).at(-1)?.note ?? '';
          return went(payment, 'unknown') || went(payment, 'submitted') || SIGNED_AND_NOT_SENT.some((start) => note.startsWith(start));
        });
        let failedAfter = 0n;
        for (const payment of signedFor) failedAfter += BigInt(payment.request.amount);
        const counting = left > failedAfter ? left - failedAfter : 0n;
        if (signedFor.length > 0) {
          const [they, them] = signedFor.length === 1 ? ['1 payment', 'it'] : [`${signedFor.length} payments`, 'them'];
          more(
            `${they} under this rule failed after the signer may have signed for ${them}: ${amount(failedAfter)} in all. ` +
              `Counting ${signedFor.length === 1 ? 'it' : 'those'}, ${amount(counting)} is left, not ${amount(left)}.`,
          );
        }
        // The signer's last word under this rule as it stands: a refusal for its total, unless it has signed since.
        let refused: Payment | undefined;
        for (const payment of under.filter((one) => one.policyVersion === policy.version && went(one, 'submitting')).reverse()) {
          const last = steps(payment).at(-1);
          if (payment.state === 'failed' && signerRefusedForTotal(last?.note)) refused = payment;
          // Failed before the signer answered, as when it was not running: that says nothing of its count.
          else if (payment.state === 'failed' && !signedFor.includes(payment)) continue;
          break;
        }
        if (refused) {
          more(`THE SIGNER REFUSED a payment of ${amount(refused.request.amount)} under this rule at ${plain(steps(refused).at(-1)?.at ?? '', 40)}: by its own count, less than that is left.`);
        }
        // The way out, where the signer has said it has no room or the ledger shows it cannot have any. An expired rule is signed again anyway.
        const inForce = Date.parse(policy.expiresAt) > now.getTime();
        if (inForce && (refused !== undefined || (signedFor.length > 0 && counting === 0n && left > 0n))) {
          const command = newRuleCommand(policy, found, named, now);
          if (refused !== undefined && command !== undefined) {
            tellRule(signerTotalUsedUp(command));
            more(NEW_ID_IS_NEW_TOTAL);
            more(NEW_VERSION_NO_ROOM);
          } else {
            if (refused !== undefined) tellRule(signerTotalUsedUp(PERSON_COMMANDS.policyCreate));
            if (first) for (const line of newRuleLines(policy, found, named, now)) more(line);
          }
          more("The signer's terminal shows each refusal, and its count when it starts.");
        }

        // The last payment this rule refused, if a person can put that right and it would be refused again now.
        const last = payments.filter((payment) => payment.state === 'rejected').at(-1);
        const why = last !== undefined && lately(last) && Date.parse(last.history.at(-1)!.at) >= Date.parse(policy.notBefore) ? last.history.at(-1)!.note : undefined;
        if (inForce && refused === undefined) {
          const price = BigInt(last?.request.amount ?? '0');
          if (left === 0n) tellRule(ruleTotalUsedUp(undefined, lineFor(policy, 'new-total')));
          else if (why === RULE_TOTAL_REFUSAL && price > left) tellRule(ruleTotalUsedUp({ left: amount(left), price: amount(price) }, lineFor(policy, 'new-total')));
        }
        if (inForce && last !== undefined && policy.anySeller !== true) {
          const { destination } = last.request;
          // `allow` reads an address from a seller's URL. A transfer has none, and its address is typed at `rule`.
          const need: RuleNeed = isTransferResource(last.request.resource) ? 'again' : { addSeller: destination };
          if (why === sellerRefusal(destination) && !policy.allowedDestinations.includes(destination)) tellRule(sellerNotNamed(destination, lineFor(policy, need)));
        }
      }

      const counts = new Map<string, number>();
      for (const payment of payments) counts.set(payment.state, (counts.get(payment.state) ?? 0) + 1);
      const said: Record<string, string> = { completed: 'paid', submitted: 'paid and being confirmed', rejected: 'refused', failed: 'failed', unknown: 'unknown', submitting: 'interrupted', authorized: 'allowed and not sent', created: 'recorded only' };
      const byState = [...counts].map(([state, count]) => `${count} ${said[state] ?? state}`).join(', ');
      io.out(payments.length === 0 ? `payments   none yet in ${ledgerPath}` : `payments   ${payments.length} in ${ledgerPath}: ${byState}`);

      const open = payments.filter((payment) => NEEDS_RECOVERY.has(payment.state));
      for (const payment of open.slice(-5)) {
        more(`OPEN: ${payment.id}, ${amount(payment.request.amount)} to ${plain(payment.request.destination, 60)}, ${payment.state} since ${plain(payment.history.at(-1)?.at ?? '', 40)}`);
      }
      if (open.length > 0) more(`${open.length === 1 ? 'Its money' : 'Their money'} may have moved. Do not pay for ${open.length === 1 ? 'it' : 'them'} again: the payment server asks the chain and records what happened.`);

      // Refused for want of an approval, not long ago, and not paid since.
      if (signed?.policy.approveAbove !== undefined) {
        const window = approvalSeconds(signed.policy) * 1000 + 24 * 3_600_000;
        const waiting = payments.filter((payment, at) => {
          if (payment.state !== 'rejected') return false;
          const last = payment.history.at(-1);
          if (!last?.note?.includes("person's approval") || now.getTime() - Date.parse(last.at) > window) return false;
          // The same thing asked for again: the same URL, called the same way with the same body.
          const asked = requestOf(payment);
          const same = (other: Payment) => (asked === undefined ? other.request.resource === undefined : sameRequest(other, asked)) && other.request.amount === payment.request.amount && other.request.destination === payment.request.destination;
          return !payments!.slice(at + 1).some(same);
        });
        for (const payment of waiting.slice(-5)) {
          more(`WAITING FOR YOU: ${amount(payment.request.amount)} to ${plain(payment.request.destination, 60)}${payment.request.resource ? ` for ${payment.request.method === 'POST' ? 'POST ' : ''}${plain(payment.request.resource, 120)}` : ''}`);
          more(`  approve it at a terminal with: ${approveCommand(payment)}`);
        }
        if (waiting.slice(-5).some(needsBody)) more(`  ${BODY_FILE_IS}`);
      }
    }

    return { config, payments, ruleKey };
  };

  const shown = [];
  for (const config of each) {
    // One network is told of as it always was. Of two, each stands by itself.
    if (each.length > 1) io.out('');
    shown.push(show(config));
  }
  if (each.length > 1) io.out('');

  // ---- The signer: asked what it is, and nothing else. One signer, whatever the network.
  const { signerUrl, alertWebhook } = each[0];
  let info: SignerInfo | undefined;
  try {
    info = await signerControl({ url: signerUrl, timeoutMs: 3000 }).info();
  } catch {
    info = undefined;
  }
  if (!info) {
    io.out(`signer     does not answer at ${signerUrl}`);
    tell(SIGNER_NOT_RUNNING);
  } else {
    io.out(`signer     at ${signerUrl}, signs as ${info.address}${info.realFunds ? ' (a wallet for REAL FUNDS)' : ' (a test wallet)'}`);
    more(`It is running. Stop it with: npx @withanchor/cli signer stop${settingsNamed ? ` ${settingsNamed}` : ''}`);
    if (info.paused) {
      more(`PAUSED since ${plain(info.paused.at, 40) || 'a time it did not state'}: it signs nothing.`);
      tell(PAYMENTS_PAUSED);
    }
    // One public key is for the rules of both.
    if (shown.some(({ ruleKey }) => ruleKey !== undefined && info.ruleKey !== ruleKey)) more('IT OBEYS ANOTHER RULE KEY than the one this project\'s rule is signed with, and would refuse this rule.');
    for (const { config: { network } } of shown) {
      if (info.realFunds !== network.realFunds) more(`It holds a wallet for ${info.realFunds ? 'real funds' : 'test networks'}, and ${network.name} is ${network.realFunds ? 'a network with real funds' : 'a test network'}: it signs nothing here.`);
      else if (!info.networks.includes(network.id)) more(`It does not sign on ${network.name}.`);
    }
  }

  // ---- What the wallet holds, asked of each chain now. The wallet is the signer's, or the one that last paid there.
  for (const { config, payments } of shown) {
    const { network } = config;
    const { token } = network;
    const amount = amountOf(network);
    let lastPayer: unknown;
    for (const payment of payments ?? []) if (typeof payment.providerContext?.payer === 'string') lastPayer = payment.providerContext.payer;
    const wallet = info?.address ?? (typeof lastPayer === 'string' && /^0x[0-9a-fA-F]{40}$/.test(lastPayer) ? (lastPayer as `0x${string}`) : undefined);
    if (!wallet) {
      io.out(`wallet     not known${each.length > 1 ? ` on ${network.name}` : ''}: no signer answers, and no payment in the ledger names one`);
    } else {
      // The chain the network is on, read as its own package reads it: a Tempo network's, or an x402 network's.
      const tempo = protocolOf(network) === 'mpp';
      const chain = tempo ? tempoChainReaderFor(network as MppNetwork, config.rpcUrl) : (io.reach?.chain ?? chainReaderFor(network as X402Network, config.rpcUrl));
      const held = chain.balanceOf ? await soon(chain.balanceOf(token.address, wallet), 5000) : undefined;
      io.out(held === undefined ? `wallet     ${wallet}: what it holds could not be read from the chain just now` : `wallet     ${wallet} holds ${amount(held)} on ${network.name}`);
      if (held !== undefined) {
        // The last payment, if it failed because the wallet held too little for it and the wallet still does.
        const last = payments?.at(-1);
        const short = last?.state === 'failed' && lately(last) ? shortWallet(last.history.at(-1)?.note) : undefined;
        const holds = { holds: amount(held), network: network.name };
        if (last && short && held < BigInt(last.request.amount)) {
          tell(walletTooLittle({ ...holds, price: amount(last.request.amount), ...(tempo && short.feeInPrice ? { feeCeiling: amount(selfPaidFeeCeiling(network as MppNetwork)) } : {}) }));
        } else if (held === 0n) tell(walletTooLittle(holds));
      }
      if (held === 0n && !network.realFunds) more(tempo ? `Test ${token.label} comes from Tempo's faucet: see Tempo's documentation for the test network.` : 'Test USDC is handed out at https://faucet.circle.com (choose Base Sepolia).');
    }
  }

  // ---- Alerts.
  io.out(alertWebhook === undefined ? 'alerts     none. To be told of refusals, failures and spending: npx @withanchor/cli alerts' : `alerts     sent to the webhook at ${webhookAlerts({ url: alertWebhook, network: each[0].network }).destination}`);
  return 0;
}
