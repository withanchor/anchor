/**
 * The two sides of a server that pays on two networks, made from its
 * settings: what the payment server and the `fetch` wrapper both need, once.
 *
 * Both ledgers are opened for writing or neither is (both.ts, pair.ts).
 * Where another program holds one of them, both are read, `held` says who
 * has it, and `takeOver` becomes the writer of both later on, or of neither.
 *
 * Each network has a rule of its own, read again before each payment as with
 * one network. A rule file that cannot be used stops the start, whichever it
 * is, and the message names the network and the file. A rule that has ended
 * is clear: that network pays nothing more, and the start goes on as long as
 * the other one is in force.
 *
 * Nothing here gives out one side's payment service: `BothService` is the
 * one way to a payment.
 */
import type { KeyObject } from 'node:crypto';
import { LedgerLocked, PolicyNotUsable, readPublicKey, readSignedPolicy, verifyPolicy, type Ledger, type Policy } from '@withanchor/core';
import { tempoChainReaderFor, type MppNetwork, type TempoChainReader } from '@withanchor/mpp';
import { chainReaderFor, type ChainReader, type X402Network } from '@withanchor/x402';
import { webhookAlerts, type Alerts } from './alerts.ts';
import { approvalsDir, readApprovals } from './approvals.ts';
import { BothLedgers, BothService, type BothOptions } from './both.ts';
import { ConfigError, protocolOf, type SecondNetwork, type ServerConfig, type ServerNetwork } from './config.ts';
import { RULE_HAS_ENDED, type PersonCommands } from './needs-person.ts';
import { openAlone } from './pair.ts';
import { loadRule, RuleInForce } from './rule.ts';
import { signerLink, tempoSignerLink, type NotReady } from './signer.ts';

export interface SidesOptions extends Pick<BothOptions, 'fetch' | 'httpTimeoutMs' | 'submitTimeoutMs'> {
  responsesDir: string;
  /** Whatever waits on the signer is let go when this aborts. */
  signal: AbortSignal;
  log: (line: string) => void;
  /** How the chains are read. Left out, by each network's RPC endpoint in the settings. */
  chain?: ChainReader;
  tempoChain?: TempoChainReader;
  personCommands?: PersonCommands;
  /** Told the wallet the signer signs as, when it is first known. */
  onWallet?: (address: string) => void;
  /** Told of a network's rule each time another one is taken. */
  onRule?: (side: SideSettings, policy: Policy) => void;
  /** Who pays on a network, for the reason a rule for another asset is refused with. See `RuleChecks`. */
  who?: (network: ServerNetwork) => string;
}

/** What the settings say of one side. */
export type SideSettings = SecondNetwork;

export interface OneSide {
  readonly settings: SideSettings;
  readonly rule: RuleInForce;
  /** Whether the signer can sign a payment on this network now. Never throws. */
  readonly ready: () => Promise<string | NotReady | undefined>;
}

export interface Sides {
  /** Base first, and then Tempo, whichever the settings name first. */
  readonly sides: readonly [OneSide, OneSide];
  /** The two ledgers as they were at the start: open for writing, or only read when `held` is set. */
  readonly ledgers: BothLedgers;
  /** Who holds one of the ledgers, when this process could not become the writer of both. */
  readonly held?: LedgerLocked;
  /** The service that pays over these ledgers, not started. Over ledgers that are only read, one that quotes and reads. */
  service(ledgers: BothLedgers): BothService;
  /** What both ledgers hold now, read and not opened. */
  read(): BothLedgers;
  /**
   * Become the writer of both and do what a start does: both rules are held
   * to what their ledgers have seen, and both chains are asked about what is
   * open, before anything can be paid. Throws, with neither ledger left
   * open, when any of it cannot be done: `LedgerLocked` while one is held.
   */
  takeOver(): Promise<{ ledgers: BothLedgers; service: BothService }>;
  /** Alerts on their way are let arrive, or give up. */
  flush(): Promise<void>;
  /** The host the alerts go to, when there are any. */
  readonly alertsTo?: string;
}

/** The two networks of these settings as `BothLedgers` takes them. For settings that name a second one. */
export function sidesOf(config: ServerConfig): { x402: SideSettings & { network: X402Network }; mpp: SideSettings & { network: MppNetwork } } {
  const { second } = config;
  if (second === undefined) throw new Error('these settings name one network');
  const { network, policyFile, ledgerPath, rpcUrl, refillBelow } = config;
  const first: SideSettings = { network, policyFile, ledgerPath, rpcUrl, ...(refillBelow === undefined ? {} : { refillBelow }) };
  const [x402, mpp] = protocolOf(network) === 'x402' ? [first, second] : [second, first];
  return { x402: x402 as SideSettings & { network: X402Network }, mpp: mpp as SideSettings & { network: MppNetwork } };
}

/**
 * The first network's ledger, open for a command that writes one line of
 * work to it by itself (`send`, a refund recorded by `receipt`). With one
 * network, as `openAlone`. With two, both ledgers are held while it works,
 * as by a server that pays on both, so that what the other one holds cannot
 * change under it: `other` is that ledger, and is open for writing as much
 * as the first one is: a refund goes to whichever has the payment. `at`
 * makes a path of the settings whole.
 */
export function openFirstLedger(config: ServerConfig, at: (path: string) => string = (path) => path): { ledger: Ledger; other?: { ledger: Ledger; network: ServerNetwork }; close(): void } {
  if (config.second === undefined) {
    const ledger = openAlone(at(config.ledgerPath), config.network);
    return { ledger, close: () => ledger.close() };
  }
  const { x402, mpp } = sidesOf(config);
  const both = BothLedgers.open({ x402: { path: at(x402.ledgerPath), network: x402.network }, mpp: { path: at(mpp.ledgerPath), network: mpp.network } });
  const [first, other] = protocolOf(config.network) === 'x402' ? [both.x402, both.mpp] : [both.mpp, both.x402];
  return { ledger: first.ledger, other, close: () => both.close() };
}

/** An error about one network's rule, with the network and the file it is about. */
function about({ network, policyFile }: SideSettings, error: unknown): Error {
  const message = `the rule for ${network.name} (${policyFile}): ${(error as Error).message}`;
  return error instanceof ConfigError ? new ConfigError(message) : new PolicyNotUsable(message);
}

export function openSides(config: ServerConfig, options: SidesOptions): Sides {
  const { x402, mpp } = sidesOf(config);
  const files = { x402: { path: x402.ledgerPath, network: x402.network }, mpp: { path: mpp.ledgerPath, network: mpp.network } };
  // The public key is read here, once.
  const publicKey = readPublicKey(config.publicKeyFile);

  let ledgers: BothLedgers;
  let held: LedgerLocked | undefined;
  try {
    ledgers = BothLedgers.open(files);
  } catch (error) {
    if (!(error instanceof LedgerLocked)) throw error;
    held = error;
    ledgers = BothLedgers.read(files);
  }
  try {
    const parts = [sideOf(x402, ledgers.x402.ledger), sideOf(mpp, ledgers.mpp.ledger)] as const;
    const [base, tempo] = parts;
    assertOneInForce(ledgers);

    const onBase = signerLink({ ...asked(base.rule), network: x402.network });
    const onTempo = tempoSignerLink({ ...asked(tempo.rule), network: mpp.network });
    const chain = options.chain ?? chainReaderFor(x402.network, x402.rpcUrl);
    const tempoChain = options.tempoChain ?? tempoChainReaderFor(mpp.network, mpp.rpcUrl);
    const service = (on: BothLedgers): BothService =>
      new BothService({
        ledgers: on,
        developerPublicKey: publicKey,
        recoverEveryMs: config.recoverEveryMs,
        maxContentBytes: config.maxContentBytes,
        maxResponseBytes: config.maxResponseBytes,
        responsesDir: options.responsesDir,
        log: options.log,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.httpTimeoutMs ? { httpTimeoutMs: options.httpTimeoutMs } : {}),
        ...(options.submitTimeoutMs ? { submitTimeoutMs: options.submitTimeoutMs } : {}),
        x402: { ...base.given, signer: onBase.signer, signerReady: onBase.ready, chain },
        mpp: { ...tempo.given, signer: onTempo.signer, signerReady: onTempo.ready, chain: tempoChain },
      });

    return {
      sides: [{ settings: x402, rule: base.rule, ready: onBase.ready }, { settings: mpp, rule: tempo.rule, ready: onTempo.ready }],
      ledgers,
      ...(held ? { held } : {}),
      service,
      read: () => BothLedgers.read(files),
      async takeOver() {
        const opened = BothLedgers.open(files);
        let live: BothService | undefined;
        try {
          // Each rule is held to what its ledger has seen of it, as at any start.
          for (const [side, { rule }] of parts.entries()) {
            const why = await rule.reread(side === 0 ? opened.x402.ledger : opened.mpp.ledger, true);
            if (why !== undefined) throw new PolicyNotUsable(why);
          }
          assertOneInForce(opened);
          live = service(opened);
          // Whatever the other program left open, on either network, is asked about before anything is paid.
          await live.start();
          return { ledgers: opened, service: live };
        } catch (error) {
          live?.stop();
          opened.close();
          throw error;
        }
      },
      async flush() {
        await Promise.all(parts.map(({ alerts }) => alerts?.flush()));
      },
      ...(base.alerts ? { alertsTo: base.alerts.destination } : {}),
    };

    /** Throw when neither wallet can pay any more, by its rule's end. */
    function assertOneInForce(on: BothLedgers): void {
      const each = [
        [base, on.x402.ledger],
        [tempo, on.mpp.ledger],
      ] as const;
      if (!each.every(([{ rule }, ledger]) => hasEnded(rule, ledger, publicKey))) return;
      throw new PolicyNotUsable(`the rules for ${x402.network.name} (${x402.policyFile}) and ${mpp.network.name} (${mpp.policyFile}) have both ended, so there is no rule to pay under`);
    }
  } catch (error) {
    ledgers.close();
    throw error;
  }

  /** The rule, the alerts and the approvals of one side. */
  function sideOf(settings: SideSettings, ledger: Ledger): { rule: RuleInForce; alerts?: ReturnType<typeof webhookAlerts>; given: Pick<BothOptions['x402'], 'signedPolicy' | 'approvals' | 'alerts' | 'refillBelow' | 'personCommands'> } {
    const { network, policyFile, refillBelow } = settings;
    const named = <T>(read: () => T): T => {
      try {
        return read();
      } catch (error) {
        throw about(settings, error);
      }
    };
    const load = (on: Ledger) => named(() => loadRule({ policyPath: policyFile, publicKey, ledger: on, network, orEnded: true, ...(options.who ? { who: options.who(network) } : {}) }));
    const rule = new RuleInForce({
      signedPolicy: load(ledger),
      read: () => named(() => readSignedPolicy(policyFile)),
      load,
      onChange: ({ policy }) => options.onRule?.(settings, policy),
    });
    // One sender for each network: an alert names the one it is about.
    const alerts = config.alertWebhook === undefined ? undefined : webhookAlerts({ url: config.alertWebhook, network, log: options.log });
    return {
      rule,
      ...(alerts ? { alerts } : {}),
      given: {
        signedPolicy: rule,
        approvals: () => readApprovals(approvalsDir(policyFile)),
        ...(alerts ? { alerts: alerts as Alerts } : {}),
        ...(refillBelow === undefined ? {} : { refillBelow }),
        ...personCommandsOf(settings),
      },
    };
  }

  /** With two networks a line that signs a rule names the one it is for. Whoever cannot write such a line sends a person to `status`. */
  function personCommandsOf({ network }: SideSettings): { personCommands?: PersonCommands } {
    const { personCommands } = options;
    if (personCommands === undefined) return {};
    const { settings, newRuleOn } = personCommands;
    return { personCommands: { ...(settings === undefined ? {} : { settings }), ...(newRuleOn === undefined ? {} : { newRule: newRuleOn(network.name) }) } };
  }

  function asked(rule: RuleInForce) {
    return { url: config.signerUrl, signedPolicy: rule, publicKey, signal: options.signal, ...(options.onWallet ? { onWallet: options.onWallet } : {}) };
  }
}

function hasEnded(rule: RuleInForce, ledger: Ledger, publicKey: KeyObject): boolean {
  const { signed } = rule;
  const decision = verifyPolicy(signed, publicKey, new Date(), ledger.highestPolicyVersion(signed.policy.id));
  return !decision.allowed && decision.reason === RULE_HAS_ENDED;
}
