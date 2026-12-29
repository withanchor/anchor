/**
 * The `withanchor` command: one name for the commands a developer runs.
 *
 *   withanchor setup                          everything for a first test payment, in one run
 *   withanchor setup --real-funds             a wallet for real USDC on Base, with its rule and signer; pays nothing
 *   withanchor init                           a test wallet, a rule key, settings and ignore lines
 *   withanchor policy create|seal-key|show ...
 *   withanchor rule                           sign the next rule, with the one in force as the default
 *   withanchor allow <url>                    add one seller to the rule, and no money
 *   withanchor signer [init|start] ...        the separate signer, which goes on when its terminal is closed
 *   withanchor signer stop                    end it
 *   withanchor quote <url> [--network <name>] what a paid URL costs, and who would be paid; pays nothing
 *   withanchor fetch <url> --max <amount>     get a URL, paying for it under the rule if it asks
 *   withanchor send <address> <amount>        send tokens to an address on the rule's list
 *   withanchor approve <payment id>           a person's yes to one payment the rule holds back
 *   withanchor status                         the rule, what is spent and left, the signer, the wallet
 *   withanchor wallet [--wait]                whether the wallet needs a refill, its address, what it holds
 *   withanchor receipt <payment>              a receipt for one payment, from the buyer's ledger
 *   withanchor alerts [test]                  where alerts are sent; or send one now
 *   withanchor pause                          stop every payment, now
 *   withanchor resume                         let payments go on; asks for the rule passphrase
 *   withanchor ledger check <file>
 *   withanchor mcp [install <tool>]           the payment server, for an agent tool; or add it to one
 *   withanchor sell setup                     from an API to a seller that is running, in one run
 *   withanchor sell setup --real-funds        a second seller from that one, for real USDC on Base
 *   withanchor sell init|start                put a price on an API, and run the proxy in front of it
 *   withanchor sell check                     whether the official x402 client can pay each priced route
 *   withanchor sell earnings|receipt          what the confirmed sales earned; a receipt for one sale
 *   withanchor sell refund <sale>             send a buyer's money back, once, by a person at a terminal
 *
 * `runCli` is given everything it touches, so that a test can stand in for
 * the person and for the terminal. `run.ts` gives it the real ones.
 */
import { SIGNER_USAGE } from '@withanchor/signer';
import { ALERTS_USAGE, runAlerts } from './alerts.ts';
import { runAllow } from './allow.ts';
import { APPROVE_USAGE, runApprove, type ApproveIo } from './approve.ts';
import { FETCH_USAGE, runFetch, type FetchIo } from './fetch.ts';
import { INIT_USAGE, runInit, type InitIo } from './init.ts';
import { LEDGER_USAGE, runLedger } from './ledger.ts';
import { MCP_USAGE, runMcp, type McpIo } from './mcp.ts';
import { runRule } from './rule.ts';
import { runSell, type SellIo } from './sell.ts';
import { PAUSE_USAGE, RESUME_USAGE, runPause, runResume } from './pause.ts';
import { POLICY_USAGE, runPolicy } from './policy.ts';
import { QUOTE_USAGE, runQuote } from './quote.ts';
import { RECEIPT_USAGE, runReceipt } from './receipt.ts';
import { runSend, SEND_USAGE, type SendIo } from './send.ts';
import { runRealSetup } from './setup-real.ts';
import { runSetup, type SetupIo } from './setup.ts';
import { runSignerStop, SIGNER_STOP_USAGE } from './signer-stop.ts';
import { runStatus, STATUS_USAGE } from './status.ts';
import { runWallet, WALLET_USAGE } from './wallet.ts';
import { cliVersion } from './version.ts';

export { cliVersion };

export interface CliIo extends InitIo, FetchIo, SendIo, ApproveIo, McpIo, SellIo, SetupIo {
  /**
   * Run the signer with these arguments and resolve with its exit code. The
   * signer holds the wallet key, so the real one is a process of its own.
   */
  signer: (args: string[]) => Promise<number>;
}

export const CLI_USAGE = `usage: withanchor <command> ...
       npx @withanchor/cli <command> ...   (the same, without installing it)

  setup                everything for a first test payment: a test wallet, a rule, the signer,
                       settings and your agent tool. Run it again to go on from where it stopped
  setup --real-funds   the same for a wallet with real USDC on Base, apart from the test one.
                       You choose every limit. It makes no payment
  init                 make a test wallet, a rule key, settings and ignore lines
  rule                 sign the next spending rule, with the one you have as the default. A new total
  allow <url>          let one more seller be paid under the rule you have. Adds no money
                       With settings for two networks, both are for both rules, and
                       --network <name> is for one
  policy create ...    sign a spending rule (run "withanchor policy" for the options)
  policy show ...      read a signed rule
  signer               start the signer. It goes on when this terminal is closed; --here keeps it here.
                       "withanchor signer stop" ends it; "withanchor signer init" makes a keystore by itself
  quote <url> [--network <name>]
                       what a paid URL costs, and who would be paid. Pays nothing.
                       With no network named, on both test networks
  fetch <url> --max <amount>
                       get a URL, paying for it under the rule if it asks.
                       Both send GET, or POST with --data <text>
  send <address> <amount>
                       send tokens to an address on the rule's list. Buys nothing
  approve <payment id> approve one payment that the rule asks a person about
  status               the rule in force, what is spent and left, the signer and the wallet
  wallet               whether the wallet needs a refill, yes or no; its address in full,
                       and what it holds. --wait stays until money arrives
  receipt <payment>    a receipt for one payment the chain confirmed, from your ledger;
                       --ask-seller or --refund <transaction> records a refund the chain shows
  alerts [test]        where alerts are sent, and how to be sent them; "test" sends one now
  pause                stop every payment, now: the signer signs nothing
  resume               lift a pause. Asks for the rule passphrase
  ledger check [<file>]
                       check a ledger file; with no file, the one your settings name
  mcp                  start the payment server for an agent tool (run by the tool)
  mcp install <tool>   add the payment server to an agent tool's configuration
  sell setup           from an API of yours to one that is on sale, in one run, on test networks.
                       Asks a few questions, starts the proxy, checks it and goes on selling;
                       --deploy <domain> writes the files for a server of yours instead
  sell setup --real-funds
                       a second seller from one that works there, for real USDC on Base. Shows
                       what changes and has a person type the network's name. Pays nothing
  sell init            put a price on an API: a few questions, and a seller's configuration
  sell start           run the proxy in front of that API, asking buyers to pay
  sell check           whether the official x402 client can pay each priced route. Pays nothing
  sell earnings        what the sales the chain confirmed earned, by day and by route
  sell receipt <payment>
                       a receipt for one sale the chain confirmed
  sell refund <sale>   send a buyer's money back, once. A person types "refund" at a terminal
  --help               this list
  --version            the version of this command`;

/** What a command takes, for `<command> --help`. Setup, rule, allow and sell answer that for themselves. */
function usageOf(command: string | undefined, rest: string[]): string | undefined {
  if (command === 'signer') return rest[0] === 'stop' ? SIGNER_STOP_USAGE : SIGNER_USAGE;
  const usage: Record<string, string> = {
    init: INIT_USAGE,
    policy: POLICY_USAGE,
    quote: QUOTE_USAGE,
    fetch: FETCH_USAGE,
    send: SEND_USAGE,
    approve: APPROVE_USAGE,
    status: STATUS_USAGE,
    wallet: WALLET_USAGE,
    receipt: RECEIPT_USAGE,
    alerts: ALERTS_USAGE,
    pause: PAUSE_USAGE,
    resume: RESUME_USAGE,
    ledger: LEDGER_USAGE,
    mcp: MCP_USAGE,
  };
  return command !== undefined && Object.hasOwn(usage, command) ? usage[command] : undefined;
}

/** Run `withanchor <command> ...`. Returns the exit code. */
export async function runCli(args: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  if (command === '--help' || command === '-h' || command === 'help') {
    io.out(CLI_USAGE);
    return 0;
  }
  if (command === '--version') {
    io.out(cliVersion());
    return 0;
  }
  // Asked what a command takes: its usage, on standard output, and nothing is done.
  if (rest.includes('--help') || rest.includes('-h')) {
    const usage = usageOf(command, rest);
    if (usage !== undefined) {
      io.out(usage);
      return 0;
    }
  }
  if (command === 'setup') return rest.includes('--real-funds') ? runRealSetup(rest, io) : runSetup(rest, io);
  if (command === 'init') return runInit(rest, io);
  if (command === 'rule') return runRule(rest, io);
  if (command === 'allow') return runAllow(rest, io);
  if (command === 'policy') return runPolicy(rest, io);
  // Ending a signer is asked of the signer that runs, and needs no process of its own.
  if (command === 'signer') return rest[0] === 'stop' ? runSignerStop(rest.slice(1), io) : io.signer(rest);
  if (command === 'quote') return runQuote(rest, io);
  if (command === 'fetch') return runFetch(rest, io);
  if (command === 'send') return runSend(rest, io);
  if (command === 'approve') return runApprove(rest, io);
  if (command === 'status') return runStatus(rest, io);
  if (command === 'wallet') return runWallet(rest, io);
  if (command === 'receipt') return runReceipt(rest, io);
  if (command === 'alerts') return runAlerts(rest, io);
  if (command === 'pause') return runPause(rest, io);
  if (command === 'resume') return runResume(rest, io);
  if (command === 'ledger') return runLedger(rest, io);
  if (command === 'mcp') return runMcp(rest, io);
  if (command === 'sell') return runSell(rest, io);
  io.err(command ? `withanchor: unknown command ${command.slice(0, 30)}` : 'withanchor: missing command');
  io.err(CLI_USAGE);
  return 2;
}
