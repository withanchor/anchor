/**
 * The payment server: an MCP server on stdio with three tools, `quote`, `pay` and `read`, and
 * `pay`, on the network named by ANCHOR_NETWORK (Base Sepolia and test USDC
 * unless told otherwise). `main.ts` is the entry point and calls this.
 *
 * Sellers are paid over x402, or over MPP when the network named is a Tempo
 * one. One server pays on one network, and so over one of the two.
 *
 * See config.ts for the settings. Standard output carries the protocol and
 * nothing else; everything a person might read goes to standard error.
 *
 * It holds no wallet key. Each signature is asked of the separate signer
 * (signer.ts), which a person starts and which checks the rule itself. The
 * server starts whether or not the signer is running: a price can be asked
 * and open payments resolved without one. A payment cannot be made without
 * one, and `pay` says so.
 *
 * On start it loads the signed rule and refuses to go on if the rule is not
 * usable, then asks the chain about every payment an earlier run left open,
 * and only then begins to serve. On a network with real funds it first makes
 * sure the RPC endpoint is that network and can be read at a finalised block,
 * and does not start if it cannot. There it also reads the ledgers of the
 * other networks with real funds, at start and before every payment: the
 * hard cap total is one total across all of them, and a lock file beside the
 * ledgers keeps two servers from counting it at the same moment. It keeps
 * asking the chain on a timer. It ends when its input ends.
 *
 * A rule that is changed while the server runs is read before the next
 * payment, with the same checks as at a start, made by the same functions.
 * One that fails them stops payments until it is right. See rule.ts.
 *
 * A ledger has one writer. If another payment server holds this one's ledger
 * when it starts, as a second session of an agent tool on the same settings
 * does, it starts all the same: it quotes and reads, and takes the ledger
 * over at the first `pay` after the other has stopped. See standby.ts.
 */
import { approvalSeconds, COUNTS_AS_SPENT, decimalFromUnits, hardCapFor, Ledger, LedgerLocked, LedgerNetworkMismatch, PolicyNotUsable, readPublicKey, readSignedPolicy, type Policy } from '@withanchor/core';
import { webhookAlerts } from './alerts.ts';
import { approvalsDir, readApprovals } from './approvals.ts';
import { tempoChainReaderFor, WrongChain as WrongTempoChain, type MppNetwork } from '@withanchor/mpp';
import { BlockNotReadable, chainReaderFor, WrongChain, type X402Network } from '@withanchor/x402';
import { ConfigError, loadConfig, protocolOf, servedOverMpp } from './config.ts';
import { sharedTotal } from './ledgers.ts';
import { assertLedgersAsRecorded, guardedByRegistry, LedgerNotAsRecorded, recordLedgerSize, registerAtStart } from './registry.ts';
import { loadRule, RuleInForce } from './rule.ts';
import { PaymentService } from './service.ts';
import { PAYMENTS_PAUSED, type PersonCommands } from './needs-person.ts';
import { reasonOf, signerLink, tempoSignerLink } from './signer.ts';
import { StandbyService, type ToolService } from './standby.ts';
import { runServer } from './stdio.ts';

const log = (line: string) => console.error(`anchor payment server: ${line}`);

/**
 * End the process with this code by letting it run out of work. Calling
 * process.exit moments after a chain read aborts Node on Windows while it
 * closes that connection, and the exit code is lost. The timer is the
 * backstop for anything that would hold the process open.
 */
function leave(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 5000).unref();
}

export interface ServeOptions {
  /** The settings. A wallet key among them stops the server. */
  env: Record<string, string | undefined>;
  /** Where the ledgers of the networks with real funds are kept. Given in code by the entry point; no setting reaches it. */
  home: string;
  /** How the commands a person is told of name these settings. Given in code, by whoever read the settings file. See `PaymentServiceOptions`. */
  personCommands?: PersonCommands;
}

/** Run the payment server on this process's standard input and output until the input ends. */
export async function serve({ env, home, personCommands }: ServeOptions): Promise<void> {
  try {
    await run(env, home, personCommands);
    leave(0);
  } catch (error) {
    // Only the message: a stack trace has no place in a log someone may paste elsewhere.
    const known =
      error instanceof ConfigError ||
      error instanceof PolicyNotUsable ||
      error instanceof LedgerNetworkMismatch ||
      error instanceof LedgerNotAsRecorded ||
      error instanceof WrongChain ||
      error instanceof WrongTempoChain ||
      error instanceof BlockNotReadable;
    log(`not started: ${known ? error.message : `unexpected error: ${(error as Error).message}`}`);
    leave(1);
  }
}

async function run(env: ServeOptions['env'], home: string, personCommands?: PersonCommands): Promise<void> {
  // Every setting is checked before anything is opened, so a refusal leaves no file behind.
  const config = loadConfig(env, home);

  const { network } = config;
  const { token } = network;
  // The network as the list it is on has it. A Tempo network is never one
  // with real funds here (config.ts refuses it), so the guards below, which
  // are written for the x402 list, have nothing to do for one.
  const tempo = protocolOf(network) === 'mpp' ? servedOverMpp(network as MppNetwork) : undefined;
  const listed = tempo ? undefined : (network as X402Network);

  // What the other networks with real funds have counted against the one
  // total. Read now, before this network's own ledger is opened, so that a
  // ledger that cannot be counted stops the server and leaves no file behind.
  //
  // Before that, and before anything is opened: every ledger with real funds
  // that was ever registered must be there and as long as it was. Opening a
  // ledger that is not there makes an empty one, and a missing ledger is not
  // an empty ledger.
  if (network.realFunds) assertLedgersAsRecorded(home);
  const shared = listed ? guardedByRegistry(sharedTotal(listed, home), listed, home) : {};
  const elsewhere = (shared.countedElsewhere?.() ?? [])
    .filter((payment) => payment.request.asset === token.label && COUNTS_AS_SPENT.has(payment.state))
    .reduce((sum, payment) => sum + BigInt(payment.request.amount), 0n);

  // The ledger is bound to the network. One that belongs to another network
  // is refused here, before anything is served.
  //
  // It has one writer. If another payment server holds it, this one goes on
  // without it: `held` says who has it, and what the file holds is read, not
  // opened, until the ledger is free.
  let ledger: Ledger | undefined;
  let held: LedgerLocked | undefined;
  try {
    ledger = new Ledger(config.ledgerPath, network);
  } catch (error) {
    if (!(error instanceof LedgerLocked)) throw error;
    held = error;
  }
  const asReader = () => new Ledger(config.ledgerPath, network, 'read');
  // Registered from its first moment, and brought up to date with whatever an
  // earlier run left. Ledgers from before there was a registry are registered here too.
  // A server that is not the ledger's writer registers nothing: the writer has.
  const registered = ledger && listed ? registerAtStart(listed, home) : [];
  // The public key is read here, once. A rule is read here and whenever it changes, with these checks.
  const publicKey = readPublicKey(config.publicKeyFile);
  const loadOn = (on: Ledger) => loadRule({ policyPath: config.policyFile, publicKey, ledger: on, network });
  const signedPolicy = loadOn(ledger ?? asReader());
  const { policy } = signedPolicy;
  const chain = listed ? chainReaderFor(listed, config.rpcUrl) : undefined;
  const rule = new RuleInForce({
    signedPolicy,
    read: () => readSignedPolicy(config.policyFile),
    load: async (on) => {
      const signed = loadOn(on);
      // What a start makes sure of where funds are real, for a rule that nothing was started with.
      if (network.realFunds) {
        assertLedgersAsRecorded(home);
        // A reader of its own: the one payments use remembers which chain the endpoint was, and a start does not.
        await chainReaderFor(listed!, config.rpcUrl).check();
      }
      return signed;
    },
    onChange: ({ policy: next }) => {
      log('rule: another rule is in force from here on. This server was not restarted, and checked it as at a start');
      sayRule(next);
    },
  });

  // In place of a wallet key: a link to the separate signer. It is asked
  // before every payment; whatever is waiting on it is let go when the
  // server closes.
  const closing = new AbortController();
  const asked = {
    url: config.signerUrl,
    signedPolicy: rule,
    publicKey,
    signal: closing.signal,
    onWallet: (address: string) => log(`signer: the signer at ${config.signerUrl} signs as ${address}`),
  };
  const link = listed ? signerLink({ ...asked, network: listed }) : undefined;
  const tempoLink = tempo ? tempoSignerLink({ ...asked, network: tempo }) : undefined;
  const ready = (link ?? tempoLink!).ready;

  // Told of refusals, payments that need a person, failures and spending, if a webhook was named. Never in the path of a payment.
  const alerts = config.alertWebhook === undefined ? undefined : webhookAlerts({ url: config.alertWebhook, network, log });

  const tempoChain = tempo ? tempoChainReaderFor(tempo, config.rpcUrl) : undefined;
  const serviceOn = (on: Ledger) =>
    new PaymentService({
      ...(link && chain ? { signer: link.signer, chain } : {}),
      ...(tempoLink && tempoChain ? { mpp: { signer: tempoLink.signer, chain: tempoChain } } : {}),
      signerReady: ready,
      ledger: on,
      developerPublicKey: publicKey,
      signedPolicy: rule,
      network: network.id,
      asset: token.address,
      assetLabel: token.label,
      decimals: token.decimals,
      recoverEveryMs: config.recoverEveryMs,
      maxContentBytes: config.maxContentBytes,
      maxResponseBytes: config.maxResponseBytes,
      responsesDir: config.responsesDir,
      // What a person approved at a terminal, in the folder beside the rule. Read before each payment.
      approvals: () => readApprovals(approvalsDir(config.policyFile)),
      ...(alerts ? { alerts } : {}),
      ...(config.refillBelow === undefined ? {} : { refillBelow: config.refillBelow }),
      ...(personCommands ? { personCommands } : {}),
      ...shared,
      log,
    });
  const service: ToolService = ledger
    ? serviceOn(ledger)
    : new StandbyService({
        held: held!,
        // What the ledger holds at the moment of each call, read and not opened.
        view: () => serviceOn(asReader()),
        // At each `pay`: become the ledger's writer if it is free, exactly as at a start.
        open: async () => {
          const opened = new Ledger(config.ledgerPath, network);
          try {
            for (const other of listed ? registerAtStart(listed, home) : []) log(`registered the ledger of ${other.name}: from now on, if it goes missing or gets shorter, nothing is paid on any network with real funds`);
            // The rule is held to what this ledger has seen of it, as at any start.
            const why = await rule.reread(opened, true);
            if (why !== undefined) throw new PolicyNotUsable(why);
          } catch (error) {
            opened.close();
            throw error;
          }
          ledger = opened;
          const live = serviceOn(opened);
          // Whatever the other server left open is asked about before anything is paid.
          await live.start();
          return live;
        },
        log,
      });

  function amount(units: string): string {
    return `${decimalFromUnits(units, token.decimals)} ${token.label}`;
  }
  /** What a rule allows, at a start and whenever it changes. */
  function sayRule(said: Policy): void {
    log(
      `rule ${said.id}, version ${said.version}: up to ${amount(said.maxPerPayment)} per payment, ${amount(said.maxTotal)} in total, ` +
        `to ${said.anySeller === true ? 'any seller' : said.allowedDestinations.join(', ')}, until ${said.expiresAt}`,
    );
    // Said so that nobody reads this rule as one that names who is paid.
    if (said.anySeller === true) {
      log('rule: it may pay any seller. Whatever address a paid URL names is paid, within those amounts and until that date: what is left of the total is the limit');
    }
    if (said.approveAbove !== undefined) {
      log(
        `rule: a payment above ${amount(said.approveAbove)} needs a person's approval, given at a terminal with "npx @withanchor/cli approve <payment id>" and good for ${approvalSeconds(said)} seconds. ` +
          `Approvals are looked for in ${approvalsDir(config.policyFile)}`,
      );
    }
  }
  log(`on ${network.name} (${network.id})${network.realFunds ? ', REAL FUNDS' : ''}, ledger ${config.ledgerPath}`);
  if (tempo) log('sellers are paid over MPP (a Tempo charge), not over x402. A test network: nothing paid here is real');
  if (held) {
    // The whole of it, here: this log is the person's. What `pay` tells an agent is shorter, and names no way to remove the file.
    log(`ledger: ${held.message}`);
    log('ledger: this server starts all the same. It answers quote and read, and pays nothing until the ledger is free; it tries again at each pay');
  }
  log(`signer: asked at ${config.signerUrl} before every payment. This server holds no wallet key`);
  // Not waited for: the server starts with or without a signer. What it finds is said when it is found.
  void ready().then((why) => {
    if (why === undefined || closing.signal.aborted) return;
    const paused = typeof why !== 'string' && why.person === PAYMENTS_PAUSED;
    log(`signer: ${reasonOf(why)}. A price can still be asked${paused ? '' : '; nothing can be paid until a signer answers'}`);
  });
  sayRule(policy);
  log(alerts ? `alerts: sent to the webhook at ${alerts.destination}` : 'alerts: none. Name a webhook in ANCHOR_ALERT_WEBHOOK to be told of refusals, failures and spending');
  if (network.realFunds) {
    // Said at start so nobody reads the rule's limits as the last word. That there is a cap is one of the rule's checks.
    const cap = hardCapFor(network, token.label)!;
    log(`hard caps on ${network.name}: ${amount(cap.maxPerPayment)} per payment, ${amount(cap.maxTotal)} in total. No rule or setting raises them`);
    log(`that total is one total across every network with real funds; ${amount(elsewhere.toString())} of it is counted on the others so far`);
    for (const other of registered) log(`registered the ledger of ${other.name}: from now on, if it goes missing or gets shorter, nothing is paid on any network with real funds`);
    // Every outcome here is decided by reading the chain at a finalised
    // block. Find out now whether the endpoint can do that, not after a
    // payment has been sent and is waiting on it.
    await chain!.check();
    log(`the RPC endpoint is ${network.name} and can be read at the ${network.readAt} block; outcomes are decided there, which trails the head by minutes`);
  }
  const open = (ledger ?? asReader()).all().filter((p) => p.state === 'submitting' || p.state === 'submitted' || p.state === 'unknown').length;
  if (held) log(open > 0 ? `${open} payment(s) are open in the ledger; its writer asks the chain about them` : 'no payments are open in the ledger');
  else log(open > 0 ? `${open} payment(s) left open by an earlier run; asking the chain before serving` : 'no payments left open by an earlier run');

  const { closed } = await runServer(service, process.stdin, process.stdout, log);
  log('serving the tools quote, pay and read');
  await closed;
  closing.abort();
  service.stop();
  // Whatever was being said to the webhook is let finish; each try gives up by itself.
  await alerts?.flush();
  // Only a server that became the ledger's writer has anything to close or to put on record.
  const wrote = ledger as Ledger | undefined;
  wrote?.close();
  // What this run wrote is on record before the process ends.
  if (listed && wrote) recordLedgerSize(listed, home);
}
