/**
 * The payment server on two networks: Base over x402 and Tempo over MPP, for
 * settings that name a second network (config.ts). Test networks only.
 *
 * What serve.ts does for one network, done for two, in the same order: both
 * ledgers are opened or neither is, both rules are checked, both chains are
 * asked about every payment an earlier run left open, and only then is
 * anything served. Which wallet pays is decided in both.ts.
 *
 * If another program holds either ledger, this server stands by over both
 * (standby.ts): it quotes and reads, and pays nothing. At each `pay` it
 * tries to become the writer of both. It opens the two or neither, so two
 * servers that try at one moment never keep one ledger each: whoever does
 * not get the second lets go of the first, and the next try starts afresh.
 */
import { resolve } from 'node:path';
import { NEEDS_RECOVERY, type Ledger } from '@withanchor/core';
import type { ServerConfig } from './config.ts';
import { PAYMENTS_PAUSED, type PersonCommands } from './needs-person.ts';
import { sayRule } from './rule-log.ts';
import { openSides, type SideSettings } from './sides.ts';
import { reasonOf } from './signer.ts';
import { StandbyService, type ToolService } from './standby.ts';
import { runServer } from './stdio.ts';

/** Run on this process's standard input and output until the input ends. */
export async function runBoth(config: ServerConfig, log: (line: string) => void, personCommands?: PersonCommands): Promise<void> {
  const closing = new AbortController();
  let wallet: string | undefined;
  /** A line about one of the two networks begins with its name. */
  const on = ({ network }: SideSettings) => (line: string) => log(`${network.name}: ${line}`);
  const about = (side: SideSettings) => ({ token: side.network.token, policyFile: side.policyFile });
  const both = openSides(config, {
    responsesDir: config.responsesDir,
    signal: closing.signal,
    log,
    ...(personCommands ? { personCommands } : {}),
    onWallet: (address) => {
      // One signer and one address for both networks: said once.
      if (address !== wallet) log(`signer: the signer at ${config.signerUrl} signs as ${address}`);
      wallet = address;
    },
    onRule: (side, policy) => {
      on(side)('rule: another rule is in force from here on. This server was not restarted, and checked it as at a start');
      sayRule(policy, about(side), on(side));
    },
  });
  const { sides, held } = both;
  /** The ledgers this server is the writer of, once it is. */
  let writing = held ? undefined : both.ledgers;
  try {
    const service: ToolService = held
      ? new StandbyService({
          held,
          view: () => both.service(both.read()),
          open: async () => {
            const taken = await both.takeOver();
            writing = taken.ledgers;
            return taken.service;
          },
          networkOf: (path) => sides.find(({ settings }) => resolve(settings.ledgerPath) === resolve(path))?.settings.network.name,
          log,
        })
      : both.service(both.ledgers);

    log(`on two networks: ${sides.map(({ settings }) => `${settings.network.name} (${settings.network.id}), ledger ${settings.ledgerPath}`).join('; and ')}`);
    log('sellers are paid over x402 on the first and over MPP (a Tempo charge) on the second. Test networks: nothing paid here is real');
    log('one purchase is paid from one of the two wallets, never from both');
    if (held) {
      log(`ledger: ${held.message}`);
      log('ledger: this server starts all the same. It answers quote and read, and pays nothing, on either network, until both ledgers are free; it tries again at each pay');
    }
    log(`signer: asked at ${config.signerUrl} before every payment. This server holds no wallet key`);
    // Not waited for: the server starts with or without a signer. What it finds is said when it is found, and once where it is the same for both.
    void Promise.all(sides.map(({ ready }) => ready())).then((found) => {
      if (closing.signal.aborted) return;
      const said = found.map((why) => (why === undefined ? undefined : `signer: ${reasonOf(why)}. A price can still be asked${typeof why !== 'string' && why.person === PAYMENTS_PAUSED ? '' : '; nothing can be paid until a signer answers'}`));
      if (said[0] !== undefined && said[0] === said[1]) return log(said[0]);
      said.forEach((line, side) => {
        if (line !== undefined) on(sides[side]!.settings)(line);
      });
    });
    for (const { settings, rule } of sides) {
      const { policy } = rule.signed;
      sayRule(policy, about(settings), on(settings));
      if (Date.parse(policy.expiresAt) <= Date.now()) on(settings)('rule: it has ended, so nothing more is paid on this network until a person signs another. The other network is paid on under its own rule');
    }
    log(both.alertsTo ? `alerts: sent to the webhook at ${both.alertsTo}` : 'alerts: none. Name a webhook in ANCHOR_ALERT_WEBHOOK to be told of refusals, failures and spending');
    for (const [side, ledger] of ([both.ledgers.x402.ledger, both.ledgers.mpp.ledger] as Ledger[]).entries()) {
      const open = ledger.all().filter((payment) => NEEDS_RECOVERY.has(payment.state)).length;
      on(sides[side]!.settings)(
        open === 0 ? `no payments ${held ? 'are open in the ledger' : 'left open by an earlier run'}` : held ? `${open} payment(s) are open in the ledger; its writer asks the chain about them` : `${open} payment(s) left open by an earlier run; asking the chain before serving`,
      );
    }

    const { closed } = await runServer(service, process.stdin, process.stdout, log);
    log('serving the tools quote, pay and read');
    await closed;
    closing.abort();
    service.stop();
    await both.flush();
  } finally {
    closing.abort();
    // Whatever happened: neither ledger is left locked.
    writing?.close();
  }
}
