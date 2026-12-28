/**
 * One plain sentence when something needs the person.
 *
 * Some payments cannot be made until a person does something that only a
 * person can do: start the signer, lift a pause, sign a rule, top the
 * wallet up. For each such case there is one sentence here, in Anchor's own
 * words, and the one command to run. The payment server puts it at the end
 * of the note `pay` returns, `withanchor fetch` prints it and `withanchor
 * status` prints it, all from this one file, so that they cannot say
 * different things.
 *
 * What a sentence may hold: an amount, a token's label, a network's name, a
 * time and an address, each from Anchor's own records and each checked for
 * what it is before it is written. Never a seller's words, a URL, a header
 * or a body. A case is recognised by a whole reason, as the engine or an
 * adapter wrote it, and never by a part of one: a reason can hold a seller's
 * own words, and no words of a stranger's may make Anchor say what is here.
 *
 * Every command a sentence names is one the command line has today
 * (packages/cli/test/needs-person.test.ts holds that). A rule that ended or
 * is used up is followed by `withanchor rule`, a seller it does not name by
 * `withanchor allow <url>`, and another network by `withanchor setup
 * --network <name>`. The first two sign for one settings file. Whoever knows
 * which gives the line (packages/cli/src/new-rule.ts); otherwise, and where
 * funds are real, which neither command signs for, the sentence names
 * `status`, which shows what to do.
 *
 * Starting the signer, lifting a pause and signing a rule ask for a
 * passphrase at a terminal. Each sentence that names one says that a person
 * does it. Nothing here signs, reads or asks anything.
 */
import type { Policy } from '@withanchor/core';
import { MPP_NETWORKS } from '@withanchor/mpp';
import { NETWORKS } from '@withanchor/x402';

const CLI = 'npx @withanchor/cli';

/** The commands the sentences name. */
export const PERSON_COMMANDS = {
  /** Starts the signer. */
  signer: `${CLI} signer`,
  /** Lifts a pause. */
  resume: `${CLI} resume`,
  /** Says whether the wallet needs a refill, and where one is sent. */
  wallet: `${CLI} wallet`,
  /** Shows how things stand, with the line that signs a new rule. */
  status: `${CLI} status`,
  /** Signs the next rule, with the one there is as the default. */
  rule: `${CLI} rule`,
  /** Adds the seller of a URL to the rule. `<url>` is for the person to fill in: what a stranger's address looks like is never put into a command. */
  allow: `${CLI} allow <url>`,
  /** Sets Anchor up for another network, whose name follows. */
  setupNetwork: `${CLI} setup --network`,
  /** Signs a rule from its options. Named by `status`, where `rule` does not sign. */
  policyCreate: `${CLI} policy create`,
} as const;

/** One sentence, written without its last mark, and the command that follows it, when there is one. */
export interface ForPerson {
  sentence: string;
  command?: string;
}

/** The sentence and its command on one line, as `pay` gives them. */
export const said = (one: ForPerson): string => (one.command === undefined ? `${one.sentence}.` : `${one.sentence}: ${one.command}`);

/** The same words on two lines, the command on a line of its own, as a terminal shows them. */
export const saidOnLines = (one: ForPerson): string[] => (one.command === undefined ? [`${one.sentence}.`] : [`${one.sentence}:`, `  ${one.command}`]);

/** What a note says before the sentence, so that whoever called knows whose it is and what not to do with it. */
export const PASS_ON = 'Pass this on to the person unchanged, and leave any command in it to them:';

/** The end of a note that holds a sentence for a person. */
export const forThePerson = (one: ForPerson): string => ` ${PASS_ON} ${said(one)}`;

/**
 * What a new rule is signed for. `again`: the rule in force has ended or is
 * about to, and one like it takes its place. `new-total`: its total is used
 * up, so it takes a new id, whose count starts at nothing. `addSeller`: it
 * does not name this address.
 */
export type RuleNeed = 'again' | 'new-total' | { addSeller: string };

/** Writes the line that signs a rule for that need, or undefined when there is none that is safe to run. */
export type RuleCommand = (policy: Policy, need: RuleNeed) => string | undefined;

/**
 * What only whoever read the settings file knows about the commands: how
 * that file is named again. A payment server started with other settings
 * than the ones a bare command finds would otherwise send a person to
 * another wallet.
 */
export interface PersonCommands {
  /** The options that name the settings again, such as `--profile work`. Left out when the bare command finds the same ones. */
  settings?: string;
  /** The line that signs a new rule. Left out, or when it writes none, a sentence names `status`, which shows it. */
  newRule?: RuleCommand;
  /**
   * The same for one of two networks, by its name, where the settings name
   * two: the line then says which rule it signs. Left out, no line is
   * written for either, and never the one for the settings' first network.
   */
  newRuleOn?: (network: string) => RuleCommand;
}

/** The commands here that read the settings file and are named bare. The signer's own does not read it, and a rule's line names it already. */
const READS_SETTINGS: ReadonlySet<string | undefined> = new Set([PERSON_COMMANDS.resume, PERSON_COMMANDS.wallet, PERSON_COMMANDS.status, PERSON_COMMANDS.policyCreate]);

/** The same sentence, with its command naming the settings it is to read. */
export const withSettings = (one: ForPerson, settings: string | undefined): ForPerson =>
  settings === undefined || settings === '' || !READS_SETTINGS.has(one.command) ? one : { ...one, command: `${one.command} ${settings}` };

/** The sentence with the line that signs the rule, or with the command that shows that line. */
const signedWith = (sentence: string, line: string | undefined): ForPerson =>
  line === undefined ? { sentence: `${sentence}; the command for that is shown by`, command: PERSON_COMMANDS.status } : { sentence, command: line };

// ---- The signer

/** No signer answers. */
export const SIGNER_NOT_RUNNING: ForPerson = {
  sentence: 'The signer is not running, so a person has to start it at a terminal',
  command: PERSON_COMMANDS.signer,
};

/** The signer is there and paused. */
export const PAYMENTS_PAUSED: ForPerson = {
  sentence: 'Payments are paused, so a person has to lift the pause at a terminal',
  command: PERSON_COMMANDS.resume,
};

/**
 * How a signer from before 0.2.0 ends a payment it refuses by the limits
 * that were in those versions. From its first letter to its last. They were
 * the same numbers in every one of them, so no other number is one.
 */
const OLD_SIGNER_REFUSAL =
  /^could not sign the authorisation: signer refused: amount (?:is above the hard cap of 0\.1 USDC per payment on eip155:\d{1,20}|would pass the hard cap of 2 USDC in total on eip155:\d{1,20} \(\d{1,40}(?:\.\d{1,40})? USDC already counted\))$/;

/** Whether a failed payment's reason is the refusal of a signer from before 0.2.0, whole. */
export const signerIsOld = (reason: string | undefined): boolean => reason !== undefined && OLD_SIGNER_REFUSAL.test(reason);

/**
 * The signer that runs was started from an earlier version and goes on
 * holding that version's limits. It is stopped where it runs: the published
 * versions have nothing that answers `withanchor signer stop`.
 */
export const SIGNER_IS_OLD: ForPerson = {
  sentence:
    "The signer that is running is from an earlier version of Anchor and holds to that version's own limits, 0.10 USDC a payment and 2.00 USDC in all, " +
    'so a person has to stop it with Ctrl+C in the terminal it runs in, and start it again there',
  command: PERSON_COMMANDS.signer,
};

// ---- The rule

/** How the engine says a rule is past its end. The whole reason. */
export const RULE_HAS_ENDED = 'policy has expired';
/** How the engine says a payment would pass the rule's total, by the ledger's count. The whole reason. */
export const RULE_TOTAL_REFUSAL = 'amount would exceed the total budget';
/** How the engine says the rule does not name the address a seller is paid at. The whole reason. */
export const sellerRefusal = (destination: string): string => `destination ${destination} is not on the allowed list`;

/** An address as every network on the lists writes one. */
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DAY_MS = 86_400_000;

/** A time of the rule's as it is said: `2026-12-31T00:00:00Z`. Made again from the moment, so that nothing else a file holds is repeated. */
const timeOf = (value: string): string => {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 'a time that cannot be read' : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
};

/** Where two networks are paid on there are two rules, and a sentence about one says whose it is. With one there is nothing to say: `network` is left out. */
const ruleOn = (network: string | undefined): string => (network === undefined ? 'rule' : `rule for ${network}`);

/** The rule is past its end. */
export const ruleEnded = (policy: Pick<Policy, 'expiresAt'>, line?: string, network?: string): ForPerson =>
  signedWith(`The ${ruleOn(network)} ended at ${timeOf(policy.expiresAt)}, so a person has to sign a new one at a terminal`, line);

/** Whether the rule is in force and ends within a day. */
export function endsWithinADay(policy: Pick<Policy, 'expiresAt'>, nowMs: number): boolean {
  const left = Date.parse(policy.expiresAt) - nowMs;
  return left > 0 && left <= DAY_MS;
}

/** The rule's file was changed while the server ran, and is not one it can use. Nothing the file holds is repeated. */
export const ruleFileNotUsable = (network?: string): ForPerson => ({
  sentence: `The ${ruleOn(network)} was changed and the new one cannot be used, so nothing is paid ${network === undefined ? '' : 'under it '}until a person puts that right; what is wrong with it is shown by`,
  command: PERSON_COMMANDS.status,
});

/** The rule ends within a day. A warning: the payment it is said of was made. */
export const ruleEndsSoon = (policy: Pick<Policy, 'expiresAt'>, line?: string, network?: string): ForPerson =>
  signedWith(`The ${ruleOn(network)} ends at ${timeOf(policy.expiresAt)}, within a day, and nothing is paid ${network === undefined ? '' : 'under it '}after that until a person signs a new one at a terminal`, line);

/**
 * The rule names its sellers, and the address this one is paid at is not
 * among them. The address is the seller's to choose, so the sentence leaves
 * whether to add it to the person. Undefined for what is not an address.
 */
export function sellerNotNamed(address: string, line?: string, network?: string): ForPerson | undefined {
  if (!ADDRESS.test(address)) return undefined;
  return signedWith(`The ${ruleOn(network)} does not name ${address}, the address this seller is paid at, so it is paid only if a person adds it to the rule at a terminal${line?.includes('<url>') ? ', with the URL that was to be paid in place of <url>' : ''}`, line);
}

/**
 * By the ledger's count, the rule's total has no room. `left` is what is
 * left of it and `price` what was asked, as people write them, with the
 * token; without them nothing is left at all. `left` alone is missing when
 * it could not be counted: then no figure is said.
 */
export const ruleTotalUsedUp = (about: { left?: string; price: string } | undefined, line?: string, network?: string): ForPerson => {
  const why =
    about === undefined
      ? network === undefined ? "The rule's total is used up" : `The total of the ${ruleOn(network)} is used up`
      : about.left === undefined
        ? `The ${ruleOn(network)} has too little left of its total for a payment of ${about.price}`
        : `The ${ruleOn(network)} has ${about.left} left of its total, too little for a payment of ${about.price}`;
  return signedWith(`${why}, so a person has to sign a rule with a new total at a terminal`, line);
};

/** By the signer's own count, the rule's total has no room: a new version of the same id makes none. */
export const signerTotalUsedUp = (line?: string, network?: string): ForPerson =>
  signedWith(`By the signer's own count too little is left of ${network === undefined ? "the rule's total" : `the total of the ${ruleOn(network)}`}, so a person has to sign a rule with a new id and a new total at a terminal`, line);

// ---- The wallet

/**
 * How an adapter says the wallet holds less than a payment needs, from its
 * first letter to its last: an address, two amounts, a token's label and a
 * network's name, and nothing else.
 */
const SHORT_WALLET =
  /^the wallet 0x[0-9a-fA-F]{40} holds (\d{1,40}(?:\.\d{1,40})?) ([A-Za-z0-9.]{1,12}) on [a-z0-9-]{1,40}, less than the price( of| and the most its network fee can cost,) \d{1,40}(?:\.\d{1,40})? \2\. Nothing was signed$/;

/** What a payment's reason says of a wallet that held too little, or undefined when the reason is not that, whole. */
export function shortWallet(reason: string | undefined): { holds: string; feeInPrice: boolean } | undefined {
  const match = reason === undefined ? null : SHORT_WALLET.exec(reason);
  return match ? { holds: `${match[1]} ${match[2]}`, feeInPrice: match[3] !== ' of' } : undefined;
}

/**
 * The wallet holds less than a payment needs, or nothing at all when no
 * price is given. Where the price holds a fee ceiling both numbers are
 * named, as a quote gives them: the price, and the most the network fee in
 * it can cost. Amounts are as people write them, with the token.
 */
export function walletTooLittle(about: { holds: string; network: string; price?: string; feeCeiling?: string }): ForPerson {
  const fee = about.feeCeiling === undefined ? '' : `, of which up to ${about.feeCeiling} is the network fee`;
  const short = about.price === undefined ? '' : `, less than the price of ${about.price}${fee}`;
  return {
    sentence: `The wallet holds ${about.holds} on ${about.network}${short}, so a person has to top it up; where to send the money is shown by`,
    command: PERSON_COMMANDS.wallet,
  };
}

// ---- Another network

/**
 * The seller is paid on a network this payment server is not set up for.
 * Both are names from Anchor's own lists of networks, never the seller's
 * words. `setup` sets test networks up and no others, so where the seller is
 * paid with real funds only there is no command.
 */
export const otherNetwork = (theirs: readonly string[], ours: string): ForPerson => {
  const command = setupCommandFor(theirs);
  return {
    sentence: `This seller is paid on ${theirs.join(' or ')}, and this payment server is set up for ${ours} only, so it is paid only if a person sets up a payment server for that network${command === undefined ? '' : ', at a terminal'}`,
    ...(command === undefined ? {} : { command }),
  };
};

/** The command that sets up the first of these networks that is a test network, or undefined when none is. */
export function setupCommandFor(names: readonly string[]): string | undefined {
  const listed = [...Object.values(NETWORKS), ...Object.values(MPP_NETWORKS)];
  const name = names.find((one) => listed.some((network) => network.name === one && !network.realFunds));
  return name === undefined ? undefined : `${PERSON_COMMANDS.setupNetwork} ${name}`;
}
