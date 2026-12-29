/**
 * `withanchor send <address> <amount>`: send tokens to an address, under the
 * signed rule, through the signer.
 *
 *   withanchor send 0x1111111111111111111111111111111111111111 0.01 --intent refund-17
 *
 * Nothing is bought and no seller is asked: the transfer is a signed
 * authorisation that a facilitator submits (`TransferAdapter` in
 * `@withanchor/x402`). The rule decides as it does for a purchase: the
 * address must be on its list, the amount within its limits, and above the
 * amount it sets a person approves first. The signer checks again.
 *
 * A rule that may pay any seller does not open this command. A transfer has
 * no seller, so it goes only to an address the rule lists, and under such a
 * rule it is this command that holds that: the rule would allow the address,
 * and the signer, which is shown an address and an amount and not what they
 * are for, would sign. The check is made here, before the signer is asked.
 *
 * It reads the settings every command reads, opens the ledger those settings
 * name, asks the chain about every payment an earlier run left open, sends
 * at most one request to the facilitator, and then asks the chain until it
 * confirms or `--wait` runs out. It holds no key.
 *
 * Where funds are real it has the guards the payment server has there
 * (`serve.ts` in `@withanchor/mcp`), and takes them from that package: the
 * ledger is the network's own, in the folder for real funds, and is not a
 * setting; every registered ledger must be there and as long as recorded;
 * the rule has one total across those networks, counted under one lock; the
 * endpoint must be the right chain and readable at the finalised block
 * before anything is signed; and what this run wrote is put on record
 * before it ends. There a transfer must also have a name, `--intent`.
 *
 * The facilitator is one setting, ANCHOR_FACILITATOR_URL. Left out, the
 * network decides it: x402.org's on Base Sepolia, PayAI's where funds are
 * real. There is no second one to fall back on: a transfer that the
 * facilitator fails is recorded as it stands, and nobody else is asked.
 *
 * It is a command for a person and for a program. No tool of the payment
 * server sends a transfer.
 *
 *   standard output   what was sent; with --json, one line of JSON and nothing else
 *   standard error    why nothing was sent, or that the outcome is open
 *
 *   exit 0   sent, and the chain confirms it (now, or by an earlier run)
 *   exit 1   not sent, and no money moved
 *   exit 2   the command or the settings could not be used
 *   exit 3   the money moved or may have, and the chain has not confirmed it: do not send again
 */
import { isAbsolute, resolve } from 'node:path';
import {
  askAgain,
  checkRealFunds,
  decimalFromUnits,
  DERIVED_INTENT,
  Engine,
  intentStatus,
  type Ledger,
  LedgerLocked,
  loadPolicyForStart,
  MAX_ATTEMPTS,
  NEEDS_RECOVERY,
  PolicyNotUsable,
  unitsFromDecimal,
  type IntentPayResult,
  type Payment,
  type Policy,
  type SignedApproval,
} from '@withanchor/core';
import {
  approvalsDir,
  assertLedgersAsRecorded,
  ConfigError,
  guardedByRegistry,
  HOME,
  intentIdProblem,
  LedgerNotAsRecorded,
  loadConfig,
  openFirstLedger,
  PairedLedger,
  protocolOf,
  readApprovals,
  recordLedgerSize,
  registerAtStart,
  said,
  sharedTotal,
  SIGNER_COUNTS,
  SIGNER_IS_OLD,
  signerIsOld,
  signerLink,
  signerRefusedForTotal,
  signerTotalReason,
  withSettings,
  type ServerConfig,
} from '@withanchor/mcp';
import {
  BlockNotReadable,
  chainReaderFor,
  defaultFacilitatorFor,
  FACILITATOR_URLS,
  facilitatorUrlProblem,
  fetchOnNewConnection,
  isTransferResource,
  TransferAdapter,
  transferRecipient,
  transferResource,
  WrongChain,
  type RpcChainReader,
  type X402Network,
} from '@withanchor/x402';
import type { FetchIo } from './fetch.ts';
import { newRuleLines } from './new-rule.ts';
import { findSettings, SettingsNotFound, SettingsRefused, type FoundSettings } from './settings.ts';

export interface SendIo extends FetchIo {
  /** For tests: how long to rest between two looks at the chain while waiting. Left out, two seconds. */
  sendPollMs?: number;
  /**
   * For tests: the folder the ledgers of the networks with real funds are
   * kept in. Left out, the one the payment server uses (`HOME` in
   * `@withanchor/mcp`). Given in code; no setting reaches it.
   */
  fundsHome?: string;
  /**
   * For a command that sends through this one (`sell refund`): it is told
   * where this run stands, and can stop it. Given in code; no option,
   * variable or setting reaches it. It can only stop a transfer: every check
   * here is made whether or not there is one, and nothing is skipped for it.
   */
  watch?: SendWatch;
}

/** What a command that sends through `send` is told, and where it can stop the run. A reason returned means nothing is sent. */
export interface SendWatch {
  /**
   * The settings are read, the ledger is open, the rule is one that can be
   * used and the chain is the right one. Nothing has been asked of the
   * signer, and this run has recorded nothing.
   */
  opened?(about: { ledger: string; network: string; token: string; amount: string; to: string; policy: Policy }): string | undefined;
  /**
   * The signer is there and would sign, and this run is about to ask it:
   * the last moment before a transfer is recorded and sent. `wallet` is the
   * address the signer signs as.
   */
  signing?(about: { wallet: string }): string | undefined;
}

/** What is said after a rule that cannot be used, so that a command that sends through this one knows it was the rule. */
export const SIGN_A_RULE = '      Sign a rule with "npx @withanchor/cli policy create" (run "npx @withanchor/cli policy" for its options).';

/** The setting that names the facilitator a transfer is handed to. */
export const FACILITATOR_SETTING = 'ANCHOR_FACILITATOR_URL';

const DEFAULT_WAIT_SECONDS = 30;
const MOST_WAIT_SECONDS = 600;

const USAGE = `usage: withanchor send <address> <amount> [--label <text>] [--intent <name>] [--wait <seconds>] [--json]
                       [--env <settings file> | --profile <name>]

  <address>  who to send to: 0x and 40 hexadecimal digits. It must be on the rule's list,
             also under a rule that may pay any seller: a transfer has no seller
  <amount>   how much, in whole tokens, such as 0.01
  --label    what the transfer is for, such as refund-17: recorded as transfer:<text>.
             Without it, it is recorded as transfer
  --intent   your name for this transfer, such as refund-17. Where funds are
             real a transfer must have one. One name is one
             transfer: run again with the same name and, once it is sent,
             nothing is sent again; while it is open, nothing is sent; after
             the chain shows it failed, it is tried again, up to ${MAX_ATTEMPTS} attempts in all.
             Without it, the transfer is this address, amount and label: run
             again while one is open and nothing is sent, after it is
             confirmed and it is sent again
  --wait     how long to keep asking the chain for its answer, in seconds,
             0 to ${MOST_WAIT_SECONDS}. Default ${DEFAULT_WAIT_SECONDS}
  --json     print one line of JSON on standard output, for a program
  --env      the settings file the payment server reads, by path. Or --profile <name>: a profile in your own state folder.
             With neither: ./.env if it is the payment server's settings, then your default profile, "test"

The transfer is handed to one facilitator: the one ${FACILITATOR_SETTING} names in
the settings, or else the network's: x402.org's (${FACILITATOR_URLS.x402org}) on
Base Sepolia, PayAI's (${FACILITATOR_URLS.payai}) where funds are real.
No other is tried.

Exit 0: sent, and confirmed on the chain. 1: not sent, and no money moved.
3: the money moved or may have, and the chain has not confirmed it; do not
send again.`;

class Usage extends Error {}

/** What `--json` prints: one object, on one line. */
export interface SendAnswer {
  /** The payment's state in the ledger, or `not_sent` when nothing was recorded. */
  state: Payment['state'] | 'not_sent';
  /** Whether this run handed a transfer to the facilitator. */
  sent_now: boolean;
  reference?: string;
  intent_id?: string;
  attempt?: number;
  /** In whole tokens. */
  amount: string;
  asset: string;
  amount_units: string;
  to: string;
  network: string;
  /** `transfer`, or `transfer:<label>`. */
  what_for: string;
  /** The transaction: the chain's own when `transaction_verified`, otherwise as the facilitator reported it. */
  transaction?: string;
  transaction_verified?: boolean;
  /** `safe`: no money moved. `check-status`: it may have; do not send again. `done`: sent. */
  ask_again: 'safe' | 'check-status' | 'done';
  reason?: string;
}

/** Which attempt at its transfer a payment is: failed ones before it since the last that completed, plus one. */
function attemptOf(ledger: Ledger, payment: Payment): number | undefined {
  const intentId = payment.request.intentId;
  if (intentId === undefined) return undefined;
  let attempt = 0;
  for (const other of intentStatus(ledger.all(), intentId).payments) {
    if (other.state === 'completed' && other.id !== payment.id) attempt = 0;
    else if (other.state === 'failed' || other.id === payment.id) attempt += 1;
    if (other.id === payment.id) return attempt;
  }
  return undefined;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** What someone else wrote, made safe to print on one line. */
const plain = (text: string, most = 300) => text.replace(/[^\x20-\x7E]/g, '?').slice(0, most);

/** Run `withanchor send ...`. Returns the exit code. */
export async function runSend(args: string[], io: SendIo): Promise<number> {
  let to: `0x${string}`;
  let amount: string;
  let label: string | undefined;
  let intent: string | undefined;
  let waitSeconds = DEFAULT_WAIT_SECONDS;
  let json = false;
  let named: { env?: string; profile?: string };
  let resource: string;
  try {
    const positional: string[] = [];
    const options = new Map<string, string>();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!arg.startsWith('--')) {
        positional.push(arg);
        continue;
      }
      if (arg === '--json') {
        json = true;
        continue;
      }
      const equals = arg.indexOf('=');
      const name = equals < 0 ? arg : arg.slice(0, equals);
      if (!['--label', '--intent', '--wait', '--env', '--profile'].includes(name)) throw new Usage(`unknown option ${plain(name, 30)}`);
      const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
      if (value === undefined || value === '') throw new Usage(`${name} needs a value`);
      options.set(name, value);
    }
    if (positional.length === 0) throw new Usage('missing the address to send to');
    if (positional.length === 1) throw new Usage('problem' in transferRecipient(positional[0]!) ? 'missing the address to send to' : 'missing the amount');
    if (positional.length > 2) throw new Usage(`one address and one amount, got ${positional.length} words`);
    const recipient = transferRecipient(positional[0]!);
    if ('problem' in recipient) throw new Usage(recipient.problem);
    to = recipient.address;
    amount = positional[1]!;
    // A number is never taken through a float: the amount is the digits that were typed.
    if (amount.length > 60 || !/^\d+(\.\d+)?$/.test(amount)) throw new Usage('the amount is a decimal number in whole tokens, such as 0.01');
    if (!/[1-9]/.test(amount)) throw new Usage('the amount must be above zero');
    label = options.get('--label');
    try {
      resource = transferResource(label);
    } catch (error) {
      throw new Usage(`--label: ${(error as Error).message}`);
    }
    intent = options.get('--intent');
    const problem = intent === undefined ? undefined : intentIdProblem(intent);
    if (problem !== undefined) throw new Usage(`--intent: ${problem}`);
    const wait = options.get('--wait');
    if (wait !== undefined) {
      if (!/^\d{1,4}$/.test(wait) || Number(wait) > MOST_WAIT_SECONDS) throw new Usage(`--wait is a whole number of seconds, from 0 to ${MOST_WAIT_SECONDS}`);
      waitSeconds = Number(wait);
    }
    named = { env: options.get('--env'), profile: options.get('--profile') };
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    io.err(`send: ${error.message}`);
    io.err(USAGE);
    return 2;
  }

  // The settings, found as every command finds them. The environment wins over the file.
  // Where funds are real the ledger is not among them: it is the network's own, in `home`.
  const home = io.fundsHome ?? HOME;
  let found: FoundSettings;
  let config: ServerConfig;
  try {
    found = findSettings(named, io);
    config = loadConfig(found.settings, home);
  } catch (error) {
    if (!(error instanceof SettingsNotFound) && !(error instanceof SettingsRefused) && !(error instanceof ConfigError)) throw error;
    io.err(`send: ${error.message}`);
    return 2;
  }
  // A transfer with no seller is signed and sent as x402 does it. On a Tempo network sellers are paid over MPP, and no such transfer is built.
  if (protocolOf(config.network) === 'mpp') {
    io.err(`send: ${config.network.name} is paid on over MPP, and a transfer with no seller is built for the x402 networks only. Nothing was sent`);
    return 2;
  }
  const network = config.network as X402Network;
  const { token } = network;
  const real = network.realFunds;
  if (real) {
    // A test that pays through fakes must name a folder of its own: a made-up payment never goes into a real ledger.
    if (io.reach !== undefined && io.fundsHome === undefined) throw new Error('send: a test on a network with real funds must name its own folder for the ledgers');
    // Without a name, "the same transfer" is only a guess from its address and amount. Where funds are real nothing rests on a guess.
    if (intent === undefined) {
      io.err(`send: on ${network.name} funds are real, and a transfer there must have a name: give it one with --intent <name>. One name is one transfer, however often this is run. Nothing was sent`);
      return 2;
    }
    const payable = checkRealFunds(network, token.label);
    if (!payable.allowed) {
      io.err(`send: ${payable.reason}. Nothing was sent`);
      return 2;
    }
  }
  // The value is never printed: an address someone pasted may hold a credential.
  const facilitatorUrl = found.settings[FACILITATOR_SETTING] || FACILITATOR_URLS[defaultFacilitatorFor(network)];
  const unusable = facilitatorUrlProblem(facilitatorUrl);
  if (unusable !== undefined) {
    io.err(`send: ${FACILITATOR_SETTING} cannot be used: ${unusable}`);
    return 2;
  }
  if ((amount.split('.')[1] ?? '').length > token.decimals) {
    io.err(`send: the amount has more than ${token.decimals} decimal places, the most ${token.label} has`);
    io.err(USAGE);
    return 2;
  }
  const units = unitsFromDecimal(amount, token.decimals);
  const human = (smallest: string) => `${decimalFromUnits(smallest, token.decimals)} ${token.label}`;
  const here = (path: string) => (isAbsolute(path) ? path : resolve(io.cwd, path));
  const rerun = named.env !== undefined ? ` --env ${named.env}` : named.profile !== undefined ? ` --profile ${named.profile}` : '';

  // Where funds are real, before anything is opened: every ledger with real funds that was ever
  // registered must be there and as long as it was, and what the other networks have counted
  // against the one total must be readable. Opening a ledger that is not there makes an empty
  // one, and a missing ledger is not an empty ledger. On a test network `shared` is empty.
  let shared: ReturnType<typeof sharedTotal>;
  try {
    if (real) assertLedgersAsRecorded(home);
    shared = guardedByRegistry(sharedTotal(network, home), network, home);
    shared.countedElsewhere?.();
  } catch (error) {
    io.err(`send: ${error instanceof LedgerNotAsRecorded ? error.message : `the ledgers of the other networks with real funds could not be counted: ${plain((error as Error).message)}`}`);
    io.err('      Nothing was sent.');
    return 2;
  }

  // A ledger has one writer. A payment server on these settings holds it for as long as it runs.
  // With settings for two networks the other ledger is held as well: a name that is used in it is used.
  let opened: ReturnType<typeof openFirstLedger>;
  try {
    opened = openFirstLedger(config, here);
  } catch (error) {
    if (error instanceof PairedLedger) {
      io.err(`send: ${error.message}`);
      io.err('      Nothing was sent.');
      return 2;
    }
    if (!(error instanceof LedgerLocked)) throw error;
    io.err(`send: ${error.message}`);
    io.err('      Nothing was sent. A payment server on these settings holds the ledger while it runs: stop it, send, and start it again.');
    return 2;
  }

  const { ledger } = opened;
  const closing = new AbortController();
  /** Say how it ended: to a person, and with --json to a program. */
  const say = (code: number, lines: string[], answer: SendAnswer): number => {
    const person = code === 0 && !json ? io.out : io.err;
    lines.forEach((line, index) => person(index === 0 ? `send: ${line}` : `      ${line}`));
    if (json) io.out(JSON.stringify(answer));
    return code;
  };

  try {
    // Registered from its first moment, and brought up to date with whatever an earlier run left.
    if (real) registerAtStart(network, home);

    let signedPolicy;
    let publicKey;
    try {
      ({ signedPolicy, publicKey } = loadPolicyForStart({ policyPath: here(config.policyFile), publicKeyPath: here(config.publicKeyFile), ledger, ...(io.now ? { now: io.now() } : {}) }));
    } catch (error) {
      if (!(error instanceof PolicyNotUsable)) throw error;
      io.err(`send: ${error.message}. Nothing was sent`);
      io.err(SIGN_A_RULE);
      return 2;
    }
    const { policy } = signedPolicy;
    if (policy.asset !== token.label) {
      io.err(`send: the rule is for the asset ${plain(policy.asset, 30)}, but ${network.name} is paid in ${token.label}. Nothing was sent`);
      return 2;
    }
    // The rule compares addresses as they are written. An address on its list is sent as the rule writes it.
    const listed = policy.allowedDestinations.find((address) => address.toLowerCase() === to.toLowerCase());
    const destination = listed ?? to;
    const whatFor = label === undefined ? '' : ` for ${label}`;
    const where = `${network.name}${real ? ' (REAL FUNDS)' : ''}`;
    const about = (payment?: Payment): Pick<SendAnswer, 'amount' | 'asset' | 'amount_units' | 'to' | 'network' | 'what_for'> => ({
      amount: decimalFromUnits(payment?.request.amount ?? units, token.decimals),
      asset: token.label,
      amount_units: payment?.request.amount ?? units,
      to: payment?.request.destination ?? destination,
      network: network.name,
      what_for: payment?.request.resource ?? resource,
    });

    // Where funds are real every outcome is decided by reading the chain at a finalised block. Find
    // out now whether the endpoint is that chain and can do that, not after a transfer has been
    // sent and is waiting on it.
    const chain = io.reach?.chain ?? chainReaderFor(network, config.rpcUrl);
    if (real) {
      try {
        const { check } = chain as Partial<RpcChainReader>;
        if (check === undefined) throw new BlockNotReadable(`the chain reader for ${network.name} cannot be checked`);
        await check.call(chain);
      } catch (error) {
        if (!(error instanceof WrongChain) && !(error instanceof BlockNotReadable)) throw error;
        io.err(`send: ${error.message}. Nothing was sent`);
        io.err('      RPC_URL in the settings names the endpoint. Nothing was signed or recorded.');
        return 2;
      }
    }

    // A command that sends through this one may stop here, before the signer is asked and before anything is recorded.
    const notNow = io.watch?.opened?.({ ledger: here(config.ledgerPath), network: network.id, token: token.address, amount: units, to: destination, policy });
    if (notNow !== undefined) {
      return say(1, [`nothing was sent: ${notNow}`, 'Nothing was signed or recorded.'], { state: 'not_sent', sent_now: false, ...(intent === undefined ? {} : { intent_id: intent }), ...about(), ask_again: 'safe', reason: notNow });
    }

    // A rule that may pay any seller opens purchases, not transfers. The rule would allow this address
    // and the signer cannot tell a transfer from a purchase, so the list is held here: before the signer
    // is asked, and before anything is recorded. Under a rule that lists its sellers the rule itself
    // refuses the address, below, and the refusal is recorded as it always was.
    if (policy.anySeller === true && listed === undefined) {
      const reason = `${destination} is not on the rule's list${policy.allowedDestinations.length === 0 ? ': the rule lists no address' : ''}`;
      return say(
        1,
        [
          `nothing was sent: ${reason}`,
          'The rule may pay any seller, and that is for purchases: a transfer has no seller, so "withanchor send" goes only to an address the rule lists.',
          'Nothing was signed or recorded. A rule that lists this address is signed with "npx @withanchor/cli policy create" and --destination.',
        ],
        { state: 'not_sent', sent_now: false, ...(intent === undefined ? {} : { intent_id: intent }), ...about(), ask_again: 'safe', reason },
      );
    }

    let wallet: string | undefined;
    const link = signerLink({ url: config.signerUrl, network, signedPolicy, publicKey, signal: closing.signal, onWallet: (address) => (wallet = address) });
    const submitTimeoutMs = io.reach?.submitTimeoutMs ?? 60_000;
    const engine = new Engine({
      ledger,
      // Where funds are real: the one total with the other networks, counted and recorded in one step under one lock.
      ...shared,
      provider: new TransferAdapter({
        signer: link.signer,
        chain,
        network: network.id,
        asset: token.address,
        facilitatorUrl,
        fetch: io.reach?.fetch ?? fetchOnNewConnection,
        httpTimeoutMs: io.reach?.httpTimeoutMs ?? 30_000,
        // A chain that is slow to say what the wallet holds must never be what leaves a transfer's outcome unknown.
        balanceTimeoutMs: Math.max(1, Math.min(3000, Math.floor(submitTimeoutMs / 4))),
      }),
      developerPublicKey: publicKey,
      submitTimeoutMs,
    });

    const isThis = (payment: Payment) => payment.request.resource === resource && payment.request.amount === units && payment.request.destination.toLowerCase() === destination.toLowerCase();
    // With no name of its own, the transfer is its address, amount and label. One of those left open by an earlier run is this one.
    const leftOpen =
      intent === undefined
        ? ledger.all().filter((payment) => NEEDS_RECOVERY.has(payment.state) && isThis(payment) && (payment.request.intentId ?? DERIVED_INTENT).startsWith(DERIVED_INTENT)).at(-1)
        : undefined;

    // What a process does first, every time: ask the chain about what was left open. It sends nothing.
    await engine.recover();

    if (intent !== undefined) {
      // One name is one transfer. Another address, amount or label under it would be answered with the wrong payment.
      const other = intentStatus(ledger.all(), intent).payments.find((payment) => !isThis(payment));
      if (other) {
        const kind = isTransferResource(other.request.resource) ? 'transfer' : 'payment';
        io.err(`send: the intent ${intent} is already the name of another ${kind}: ${human(other.request.amount)} to ${plain(other.request.destination, 60)}, recorded as ${plain(other.request.resource ?? 'nothing', 120)}. Nothing was sent`);
        io.err('      Give this transfer a name of its own.');
        return 2;
      }
      // With two networks a name is one purchase over both ledgers. The payment server is told of this one by its own ledger, and this command of the other one here.
      const [there] = opened.other === undefined ? [] : intentStatus(opened.other.ledger.all(), intent).payments;
      if (there) {
        const { name, token: theirs } = opened.other!.network;
        io.err(`send: the intent ${intent} is already the name of a payment on ${name}: ${decimalFromUnits(there.request.amount, theirs.decimals)} ${theirs.label} to ${plain(there.request.destination, 60)}, recorded as ${plain(there.request.resource ?? 'nothing', 120)}. Nothing was sent`);
        io.err('      Give this transfer a name of its own.');
        return 2;
      }
    }

    let result: IntentPayResult;
    const before = leftOpen === undefined ? undefined : ledger.get(leftOpen.id);
    if (before?.state === 'completed') {
      // The earlier run's transfer went through, and this run is how the person found out. It is not sent a second time.
      result = { intentId: before.request.intentId!, derived: true, outcome: 'already-paid', payment: before };
    } else {
      // Is there a signer, and is it the one this rule is for? Asked before anything is recorded, unless the ledger already has the answer.
      const status = intent === undefined ? undefined : intentStatus(ledger.all(), intent);
      const fromLedger = status !== undefined ? status.next !== 'pay' && status.next !== 'retry' : before !== undefined && NEEDS_RECOVERY.has(before.state);
      if (!fromLedger) {
        let why: Awaited<ReturnType<typeof link.ready>>;
        try {
          why = await link.ready();
        } catch {
          why = 'the signer could not be asked';
        }
        if (why !== undefined) {
          const reason = typeof why === 'string' ? why : why.reason;
          // Not running, or paused: said as the payment server says it. Another signer than this rule's is said by its reason.
          const person = typeof why === 'string' ? undefined : why.person;
          return say(
            1,
            [
              `nothing was sent: ${reason}`,
              person !== undefined
                ? `Nothing was signed or recorded. ${said(withSettings(person, rerun.trim()))}`
                : 'Nothing was signed or recorded. A person starts the signer, at a terminal, with: npx @withanchor/cli signer',
            ],
            { state: 'not_sent', sent_now: false, ...(intent === undefined ? {} : { intent_id: intent }), ...about(), ask_again: 'safe', reason },
          );
        }
        // The last moment before a transfer is recorded and sent: a command that sends through this one may still stop it.
        if (io.watch?.signing !== undefined) {
          const stopped = wallet === undefined ? 'the signer did not say which wallet it signs as' : io.watch.signing({ wallet });
          if (stopped !== undefined) {
            return say(1, [`nothing was sent: ${stopped}`, 'Nothing was signed or recorded.'], { state: 'not_sent', sent_now: false, ...(intent === undefined ? {} : { intent_id: intent }), ...about(), ask_again: 'safe', reason: stopped });
          }
        }
      }
      // What a person approved at a terminal, for this transfer. Whatever goes wrong in reading them, there are none.
      let approvals: SignedApproval[] = [];
      if (policy.approveAbove !== undefined) {
        try {
          approvals = readApprovals(approvalsDir(here(config.policyFile))).filter((signed) => (signed as { approval?: { resource?: unknown } } | null)?.approval?.resource === resource);
        } catch {
          approvals = [];
        }
      }
      result = await engine.payIntent(
        { agentId: policy.agentId, asset: token.label, resource, amount: units, destination, ...(intent === undefined ? {} : { intentId: intent }), ...(approvals.length > 0 ? { approvals } : {}) },
        signedPolicy,
      );
    }

    const first = result.payment;
    if (!first) {
      const reason = result.reason ?? 'no payment was made';
      return say(1, [`nothing was sent: ${plain(reason)}`], { state: 'not_sent', sent_now: false, ...(result.intentId === undefined ? {} : { intent_id: result.intentId }), ...about(), ask_again: 'safe', reason });
    }

    // Ask the chain, and keep asking until it has answered or the wait is over. Asking sends nothing.
    const until = Date.now() + waitSeconds * 1000;
    let payment = first;
    while (NEEDS_RECOVERY.has(payment.state)) {
      await engine.recover();
      payment = ledger.get(first.id) ?? payment;
      if (!NEEDS_RECOVERY.has(payment.state) || Date.now() >= until) break;
      await sleep(Math.min(io.sendPollMs ?? 2000, Math.max(0, until - Date.now())));
    }

    const sentNow = result.outcome === 'paid' && payment.history.some((event) => event.to === 'submitting');
    const attempt = result.attempt ?? attemptOf(ledger, payment);
    const nth = attempt !== undefined && attempt > 1 ? `, attempt ${attempt}` : '';
    const reference = payment.verifiedRef ?? payment.providerRef;
    const transaction = reference === undefined ? '' : payment.verifiedRef !== undefined ? `, transaction ${reference}` : `, transaction ${plain(reference, 80)} as the facilitator reported it`;
    const line = `payment ${payment.id} (${payment.state})${nth}${transaction}`;
    const again = intent === undefined ? 'as it stands' : 'with the same --intent';
    const ask = askAgain(payment);
    const answer = (reason?: string): SendAnswer => ({
      state: payment.state,
      sent_now: sentNow,
      reference: payment.id,
      // A name the caller gave. One derived from the transfer itself is no use to a program.
      ...(payment.request.intentId !== undefined && !payment.request.intentId.startsWith(DERIVED_INTENT) ? { intent_id: payment.request.intentId } : {}),
      ...(attempt === undefined || payment.state === 'rejected' ? {} : { attempt }),
      ...about(payment),
      ...(reference === undefined ? {} : { transaction: reference, transaction_verified: payment.verifiedRef !== undefined }),
      ask_again: ask,
      ...(reason === undefined ? {} : { reason }),
    });
    const sentWhat = `${human(payment.request.amount)} to ${payment.request.destination} on ${where}${whatFor}`;

    if (payment.state === 'completed') {
      const next = intent === undefined ? 'Running this again sends it again. A transfer with a name, --intent <name>, is never sent twice.' : 'Running this again with the same --intent sends nothing.';
      return say(0, [sentNow ? `sent ${sentWhat}` : `already sent: ${sentWhat}. Nothing was sent now`, line, `Confirmed on the chain. ${next}`], answer());
    }

    if (payment.state === 'rejected') {
      const { approveAbove } = policy;
      const needsPerson = result.approvalNeeded === true && approveAbove !== undefined;
      const said = plain(result.reason ?? 'the rule does not allow it');
      const reason = needsPerson ? `${human(payment.request.amount)} is above ${human(approveAbove)}, the most this rule pays without a person's approval` : said;
      return say(
        1,
        [
          `nothing was sent: the rule refused it: ${reason}`,
          line,
          ...(needsPerson ? [`a person can approve this one transfer at a terminal: npx @withanchor/cli approve ${payment.id}${rerun}`, 'then run this command again'] : ['Nothing was signed. No money moved.']),
        ],
        answer(reason),
      );
    }

    if (payment.state === 'failed') {
      const ended = payment.history.filter((event) => event.kind === undefined).at(-1);
      // The ledger had room under the rule's total and the signer, by its own count, had none. Running this
      // again changes nothing, so it is not offered: what is said is whose count it was, why, and what a person does.
      if (signerRefusedForTotal(ended?.note)) {
        const reason = signerTotalReason('transfer');
        return say(
          1,
          [
            `nothing was sent: ${reason}`,
            line,
            `${SIGNER_COUNTS} The ledger does not count those, so it showed room the signer does not have.`,
            "No money moved. Running this again will be refused the same way: the signer's count does not go down.",
            ...newRuleLines(policy, found, named, io.now?.() ?? new Date(), config.second === undefined ? undefined : network.name),
            `What the ledger counts under this rule: npx @withanchor/cli status${rerun}`,
          ],
          { ...answer(reason), sent_now: false },
        );
      }
      const byChain = ended?.source === 'verified';
      const used = result.outcome === 'attempts-used' || (attempt !== undefined && attempt >= MAX_ATTEMPTS);
      const reason = result.outcome === 'attempts-used' ? plain(result.reason ?? 'its attempts are used') : byChain ? 'the chain shows the transfer was not made, and its authorisation can no longer be used' : plain(result.reason ?? ended?.note ?? 'it was not sent');
      const next = used
        ? `This transfer has used all ${MAX_ATTEMPTS} of its attempts: running this again sends nothing. ${intent === undefined ? 'Give it a name with --intent to try again.' : 'Give it a new --intent to try again.'}`
        : `Safe to run again: no money moved.${attempt === undefined ? '' : ` Running this again ${again} is attempt ${attempt + 1} of ${MAX_ATTEMPTS}.`}`;
      // A signer from an earlier version goes on refusing by that version's limits until a person starts another.
      const old = signerIsOld(ended?.note) ? [said(SIGNER_IS_OLD)] : [];
      return say(1, [`${sentNow && byChain ? 'not sent' : 'nothing was sent'}: ${reason}`, line, ...old, next], answer(reason));
    }

    // submitting, submitted or unknown: the money moved or may have, and the chain has not said.
    const waited = waitSeconds === 0 ? 'The chain was asked once' : `The chain was asked for ${waitSeconds} seconds`;
    const reason =
      payment.state === 'submitted'
        ? 'the facilitator reported the transfer, and the chain does not show it yet'
        : plain((sentNow ? result.reason : undefined) ?? payment.history.filter((event) => event.note !== undefined).at(-1)?.note ?? 'the facilitator did not say what it did');
    const head = sentNow
      ? `the outcome is not known yet (${payment.state}): ${reason}. The money may have moved`
      : `a transfer of ${sentWhat} is still open (${payment.state}), and its outcome is not known yet. The money may have moved. Nothing was sent now`;
    return say(
      3,
      [
        head,
        line,
        `${waited} and has not confirmed it.`,
        ...(network.readAt === 'finalized' ? [`On ${network.name} the chain is read at the finalized block, which trails the newest by minutes. Run this again in a while, ${again}.`] : []),
        `Do not send this again any other way. Running this command again ${again} sends nothing while this payment is open, and says how it stands.` +
          (intent === undefined ? ' A transfer with a name, --intent <name>, is never sent twice.' : ''),
      ],
      answer(reason),
    );
  } finally {
    closing.abort();
    opened.close();
    // What this run wrote is on record before the command ends. Nothing on a test network.
    recordLedgerSize(network, home);
  }
}

/** What `send --help` prints (cli.ts). */
export { USAGE as SEND_USAGE };
