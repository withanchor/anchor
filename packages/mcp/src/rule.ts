/**
 * The signed rule a payment server pays under, and how it is changed while
 * the server runs.
 *
 * A person signs another rule at a terminal (`withanchor rule`, `withanchor
 * allow <url>`, `withanchor policy create`), which writes the rule's file.
 * Before each payment the server reads that file again. A file that holds
 * the rule in force changes nothing. Any other is taken only after the
 * checks of a start, made by the function a start makes them with
 * (`loadRule`): the signature against the public key this server already
 * holds, the dates, no version older than one that was used, the asset, and
 * where funds are real everything a start looks at there. The public key
 * file is not read again: whoever can write both files could otherwise give
 * a running server another key. A change of key needs a restart.
 *
 * A file that cannot be used stops payments until it is right. The other
 * way, going on with the rule in hand, was not taken: a person who changes
 * a rule may be narrowing it, and a payment they had just forbidden must not
 * be made because their new file did not load. It is also what a restart at
 * that moment would do. Nothing is lost by waiting: nothing is recorded or
 * sent, payments already made are still answered from the ledger, and
 * recovery, which needs no rule, goes on.
 *
 * A payment under way keeps the rule it was decided under. One engine and
 * one ledger serve every rule, so the invariants hold across a change; which
 * rule a signature is asked for under is kept with the call that asks
 * (`during`), and never read from what is in force by then.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { KeyObject } from 'node:crypto';
import { hardCapFor, PolicyNotUsable, readSignedPolicy, verifyPolicy, type Ledger, type SignedPolicy } from '@withanchor/core';
import { ConfigError } from './config.ts';
import { RULE_HAS_ENDED } from './needs-person.ts';

export interface RuleChecks {
  policyPath: string;
  /** The developer's PUBLIC key, as it was read at the start. */
  publicKey: KeyObject;
  /** The versions already used under each id are this ledger's to say. */
  ledger: Ledger;
  /** The network paid on. */
  network: { id: string; name: string; realFunds: boolean; token: { label: string } };
  /** Who pays, for the reason a rule for another asset is refused with. Default: `this server pays`. */
  who?: string;
  now?: Date;
  /**
   * Take a rule that is right in everything but its end, which has passed.
   * For a server that holds two networks: such a rule is clear, it pays
   * nothing more, and the other network's rule is not held up by it. The
   * engine and the signer refuse every payment under it. Left out, it is
   * refused here, as any rule that cannot be used.
   */
  orEnded?: boolean;
}

/**
 * Read the signed rule and make every check of a start on it. Throws
 * `PolicyNotUsable` or `ConfigError` with the reason. The engine checks the
 * signature, the dates and the version again at every payment.
 */
export function loadRule({ policyPath, publicKey, ledger, network, who = 'this server pays', now, orEnded = false }: RuleChecks): SignedPolicy {
  const signed = readSignedPolicy(policyPath);
  const { policy } = signed;
  const decision = verifyPolicy(signed, publicKey, now ?? new Date(), ledger.highestPolicyVersion(policy.id));
  // That it has ended is the last thing `verifyPolicy` looks at: a rule it says this of is right in all the rest.
  if (!decision.allowed && !(orEnded && decision.reason === RULE_HAS_ENDED)) throw new PolicyNotUsable(decision.reason);
  if (policy.asset !== network.token.label) throw new ConfigError(`the rule is for the asset ${policy.asset}, but ${who} in ${network.token.label}`);
  if (network.realFunds && !hardCapFor(network, network.token.label)) throw new ConfigError(`no hard cap is set for ${network.token.label}, so nothing can be paid on ${network.name}`);
  return signed;
}

export interface RuleInForceOptions {
  /** The rule the server started with. */
  signedPolicy: SignedPolicy;
  /** Read the file again. Throws when it cannot be read as a signed rule. */
  read: () => SignedPolicy;
  /** The checks of a start, on the file as it is now, for a server that writes this ledger. Throws with the reason. */
  load: (ledger: Ledger) => SignedPolicy | Promise<SignedPolicy>;
  /** Told of the rule each time another one is taken. */
  onChange?: (signed: SignedPolicy) => void;
}

const sameRule = (a: SignedPolicy, b: SignedPolicy): boolean => JSON.stringify(a) === JSON.stringify(b);

export class RuleInForce {
  private held: SignedPolicy;
  private readonly options: RuleInForceOptions;
  /** The rule of the payment under way in this call, if there is one. */
  private readonly deciding = new AsyncLocalStorage<SignedPolicy>();
  /** Readings follow one another, so that a later one never ends with an older file. */
  private last: Promise<unknown> = Promise.resolve();
  /** The highest version of each id this server has held, whether or not anything was paid under it: an older file put back is not taken. */
  private readonly highest = new Map<string, number>();

  constructor(options: RuleInForceOptions) {
    this.options = options;
    this.held = options.signedPolicy;
    this.highest.set(this.held.policy.id, this.held.policy.version);
  }

  /** The rule of the payment under way here; outside one, the rule in force. */
  get signed(): SignedPolicy {
    return this.deciding.getStore() ?? this.held;
  }

  /** Do this under the rule in force now, whatever is in force before it ends. */
  during<T>(work: () => T): T {
    return this.deciding.run(this.held, work);
  }

  /**
   * Look at the file, and take the rule in it if it is another one that can
   * be used. A reason means that it cannot, and that nothing may be paid.
   * `fully`: make the checks even if the rule is the one in hand, for a
   * server that has just become the writer of a ledger. Never throws.
   */
  reread(ledger: Ledger, fully = false): Promise<string | undefined> {
    const reading = this.last.then(async () => {
      try {
        if (!fully && sameRule(this.options.read(), this.held)) return undefined;
        const signed = await this.options.load(ledger);
        const { id, version } = signed.policy;
        const highest = this.highest.get(id) ?? 0;
        if (version < highest) return `policy version ${version} is older than version ${highest}, which this server has had`;
        this.highest.set(id, version);
        if (!sameRule(signed, this.held)) {
          this.held = signed;
          this.options.onChange?.(signed);
        }
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    });
    this.last = reading;
    return reading;
  }
}

/** A rule that is never read again: for a caller that made its own, and for a command that runs once. */
export const fixedRule = (signedPolicy: SignedPolicy): RuleInForce => new RuleInForce({ signedPolicy, read: () => signedPolicy, load: () => signedPolicy });

/** What a payment service and a signer link are given: a rule, or one that can change. */
export const ruleInForce = (given: SignedPolicy | RuleInForce): RuleInForce => (given instanceof RuleInForce ? given : fixedRule(given));
