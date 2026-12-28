/**
 * The decision: may this authorisation be signed?
 *
 * A function of what it is given and nothing else. It reads no file, uses no
 * key and signs nothing, so it can be asked about anything, a network with
 * real funds included, without anything happening.
 *
 * The rule's meaning is not written again here, nor which assets are paid
 * where funds are real. The three checks that carry them are the engine's
 * own, from `@withanchor/core`: `verifyPolicy`, `checkRealFunds` and
 * `evaluate`. What they count is the signer's journal, handed to them in
 * the shape they take: one file, whatever the network, so a rule has one
 * total over all of them. Nothing here limits an amount but the rule.
 *
 * The request names no signing domain and no type. The one thing that can
 * be signed is a transfer authorisation on the token of a network in the
 * fixed list, and the domain is that list's.
 *
 * There is a second request, for a network paid on with a transaction of
 * its own (Tempo, for an MPP charge), and a second decision for it,
 * `decideTempo`. It makes the same checks in the same order. What it allows
 * is as narrow: one transfer of the listed token, which the signer builds.
 * That request has no field for a call, call data, gas, a fee token, an
 * access list or an access key. It says who pays the network fee, in one of
 * two words; when that is the wallet, the fee token is the listed token, the
 * gas values are the list's, and the fee's ceiling is counted with the value.
 */
import type { KeyObject } from 'node:crypto';
import { getAddress } from 'viem';
import { checkRealFunds, evaluate, verifyPolicy, type Payment, type PaymentRequest, type SignedApproval, type SignedPolicy } from '@withanchor/core';
import { isMemo, MAX_NONCE, mppNetworkWithId, realFundsRefusal, selfPaidFeeCeiling, type MppNetwork, type TempoForm, type TempoTransfer } from '@withanchor/mpp';
import { networkWithId, untestedRefusal, type X402Network } from '@withanchor/x402';
import type { JournalEntry, NewEntry } from './journal.ts';

type Hex = `0x${string}`;

/**
 * The longest an authorisation may stay usable, in seconds, counted from the
 * signer's clock. A signature is a cheque: this bounds how long one can be
 * held. A constant, not a setting. An authorisation can outlive its rule by
 * at most this long.
 */
export const MAX_AUTHORIZATION_SECONDS = 600;

export interface SignRequest {
  /** The network's id, for example `eip155:84532`. */
  network: string;
  authorization: { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };
  rule: SignedPolicy;
  /**
   * A person's approval of this one payment, for a rule that asks for one
   * above a set amount. Signed with the key the rule is signed with, and
   * checked here against the pinned key, as the rule is.
   */
  approval?: SignedApproval;
}

export interface DecideContext {
  /** The wallet this signer signs as. */
  address: string;
  /** The public key rules must be signed by: the one sealed in the keystore. */
  pinned: KeyObject;
  /** Whether the keystore is for real funds. */
  realFunds: boolean;
  /** Whether a network that is configured but untested may be signed on: ALLOW_UNTESTED_NETWORKS=1 where the signer was started. */
  allowUntested?: boolean;
  now: Date;
  /** Every signature given so far. */
  entries: readonly JournalEntry[];
}

/** What is to be signed, once allowed: the six values, the network whose token domain it is signed in, and the line to count first. */
export interface Allowed {
  allowed: true;
  network: X402Network;
  message: { from: Hex; to: Hex; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
  entry: NewEntry;
}

export type SignDecision = Allowed | { allowed: false; reason: string };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const UINT = /^(0|[1-9]\d{0,77})$/;
const NONCE = /^0x[0-9a-fA-F]{64}$/;
const isUnits = (value: unknown) => typeof value === 'string' && /^\d{1,78}$/.test(value);
const isText = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200;

/**
 * Read a request body. Returns what is wrong with it, in a few words, if it
 * is not a signing request. Fields of the request it does not know are
 * ignored: nothing a caller adds reaches what is signed. A field of the RULE
 * it does not know is another matter: the rule's signature covers it, it may
 * be a limit, and `verifyPolicy` refuses the rule for it.
 */
export function parseRequest(body: unknown): SignRequest | { problem: string } {
  const problem = (what: string) => ({ problem: what });
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return problem('the request is not an object');
  const { network, authorization, rule, approval } = body as Record<string, unknown>;
  if (!isText(network)) return problem('network is missing');

  if (typeof authorization !== 'object' || authorization === null) return problem('authorization is missing');
  const auth = authorization as Record<string, unknown>;
  if (typeof auth.from !== 'string' || !ADDRESS.test(auth.from)) return problem('authorization.from is not an address');
  if (typeof auth.to !== 'string' || !ADDRESS.test(auth.to)) return problem('authorization.to is not an address');
  for (const name of ['value', 'validAfter', 'validBefore'] as const) {
    if (typeof auth[name] !== 'string' || !UINT.test(auth[name])) return problem(`authorization.${name} is not a whole number written as text`);
  }
  if (typeof auth.nonce !== 'string' || !NONCE.test(auth.nonce)) return problem('authorization.nonce is not 32 bytes');

  const wrong = ruleProblem(rule, approval);
  if (wrong) return problem(wrong);

  return {
    network: network as string,
    authorization: {
      from: auth.from,
      to: auth.to,
      value: auth.value as string,
      validAfter: auth.validAfter as string,
      validBefore: auth.validBefore as string,
      nonce: auth.nonce.toLowerCase(),
    },
    rule: rule as SignedPolicy,
    ...(approval === undefined ? {} : { approval: approval as SignedApproval }),
  };
}

/** What is wrong with the rule and the approval of a request, in a few words, or undefined when each is what it should be. */
function ruleProblem(rule: unknown, approval: unknown): string | undefined {
  // The same shape a policy file must have. See `readSignedPolicy` in the core.
  const file = rule as { policy?: Record<string, unknown>; signature?: unknown } | null;
  const policy = typeof file === 'object' && file !== null ? file.policy : undefined;
  const wellFormed =
    typeof policy === 'object' &&
    policy !== null &&
    isText(file!.signature) &&
    isText(policy.id) &&
    typeof policy.version === 'number' &&
    isText(policy.agentId) &&
    isText(policy.asset) &&
    isUnits(policy.maxPerPayment) &&
    isUnits(policy.maxTotal) &&
    (policy.approveAbove === undefined || isUnits(policy.approveAbove)) &&
    (policy.approvalLastsSeconds === undefined || (Number.isSafeInteger(policy.approvalLastsSeconds) && (policy.approvalLastsSeconds as number) >= 1)) &&
    // Whether any seller may be paid is said with true or false. Anything else in its place is not read as either.
    (policy.anySeller === undefined || typeof policy.anySeller === 'boolean') &&
    Array.isArray(policy.allowedDestinations) &&
    policy.allowedDestinations.every(isText) &&
    isText(policy.notBefore) &&
    isText(policy.expiresAt);
  if (!wellFormed) return 'rule is not a signed rule';
  // What an approval says is checked with the payment, by the same check the engine uses. Here: that it is one at all.
  if (approval !== undefined) {
    const given = approval as { approval?: unknown; signature?: unknown } | null;
    if (typeof given !== 'object' || given === null || typeof given.approval !== 'object' || given.approval === null || Array.isArray(given.approval) || typeof given.signature !== 'string') {
      return 'approval is not a signed approval';
    }
  }
  return undefined;
}

/** A journal entry in the shape the core's checks count: a payment that may have moved money. */
function counted(entry: JournalEntry): Payment {
  return {
    id: entry.nonce,
    request: { idempotencyKey: entry.nonce, agentId: '', destination: entry.to, amount: entry.value, asset: entry.asset },
    // A signature given is money that may move. It is never taken off the count.
    state: 'submitting',
    policyId: entry.policyId,
    policyVersion: entry.policyVersion,
    // An approval that a signature was given on is used, for ever.
    ...(entry.approvalId === undefined ? {} : { approvalId: entry.approvalId }),
    delivered: false,
    submissions: 1,
    history: [],
  };
}

/**
 * What an approval says is being bought: the URL, and for a POST the method
 * and the hash of the body.
 *
 * The signer is asked for a transfer and is told nothing of the request it
 * pays for, so it cannot check these. It takes the approval's own word for
 * them, and holds the approval to everything it can see. The engine, which
 * makes the request, holds the approval to the URL, the method and the body.
 */
function statedRequest(signed: SignedApproval): Pick<PaymentRequest, 'resource' | 'method' | 'bodySha256'> {
  const { resource, method, bodySha256 } = signed.approval as { resource?: unknown; method?: unknown; bodySha256?: unknown };
  return {
    ...(typeof resource === 'string' ? { resource } : {}),
    ...(method === 'POST' ? { method } : {}),
    ...(typeof bodySha256 === 'string' ? { bodySha256 } : {}),
  };
}

const no = (reason: string): SignDecision => ({ allowed: false, reason });

/** Every check, in order. The first that fails is the reason. */
export function decide(request: SignRequest, context: DecideContext): SignDecision {
  const { authorization: auth, rule } = request;
  const { policy } = rule;

  // The network: one on the fixed list, and of this keystore's kind.
  const network = networkWithId(request.network);
  if (!network) return no(`network ${request.network.slice(0, 40).replace(/[^\x21-\x7e]/g, '?')} is not one this signer signs on`);
  if (network.realFunds && !context.realFunds) return no(`${network.name} has real funds, and this keystore is for test networks`);
  if (!network.realFunds && context.realFunds) return no(`${network.name} is a test network, and this keystore is for real funds`);
  if (network.support === 'untested' && !context.allowUntested) return no(untestedRefusal(network));

  if (auth.from.toLowerCase() !== context.address.toLowerCase()) return no('the authorisation is from another wallet than this signer holds');

  // The rule: signed by the pinned key, not older than one already used, and in its time.
  let highest = 0;
  for (const entry of context.entries) if (entry.policyId === policy.id && entry.policyVersion > highest) highest = entry.policyVersion;
  const valid = verifyPolicy(rule, context.pinned, context.now, highest);
  if (!valid.allowed) return no(valid.reason);
  if (policy.asset !== network.token.label) return no(`the rule is for the asset ${policy.asset.slice(0, 20)}, and ${network.name} pays in ${network.token.label}`);

  // How long the signature could be held.
  const now = Math.floor(context.now.getTime() / 1000);
  const validBefore = BigInt(auth.validBefore);
  if (validBefore <= BigInt(now)) return no('the authorisation has already expired');
  if (validBefore > BigInt(now + MAX_AUTHORIZATION_SECONDS)) return no(`the authorisation would be valid for longer than ${MAX_AUTHORIZATION_SECONDS} seconds`);

  // One nonce, one signature.
  if (context.entries.some((entry) => entry.nonce.toLowerCase() === auth.nonce.toLowerCase())) return no('this nonce has been signed before');

  // The amount and the recipient, as the engine would check them, against what this signer has counted.
  const to = getAddress(auth.to.toLowerCase());
  //
  // A rule may ask for a person's approval above a set amount. The approval
  // is checked here as the engine checks it: signed by the pinned key, for
  // this rule and version, this network, this recipient, this amount, in its
  // time, and not signed under before. One thing an approval names cannot be
  // seen from here: what is being bought (see `statedRequest`).
  const approval = request.approval;
  const asked: PaymentRequest = {
    idempotencyKey: auth.nonce,
    agentId: policy.agentId,
    destination: to,
    amount: BigInt(auth.value).toString(),
    asset: policy.asset,
    ...(approval === undefined ? {} : { approval, ...statedRequest(approval) }),
  };
  const others = context.entries.map(counted);
  const payable = checkRealFunds(network, asked.asset);
  if (!payable.allowed) return no(payable.reason);
  const within = evaluate(policy, asked, others, { developerPublicKey: context.pinned, now: context.now, network: network.id });
  if (!within.allowed) return no(within.reason);

  return {
    allowed: true,
    network,
    message: {
      from: getAddress(context.address.toLowerCase()),
      to,
      value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter),
      validBefore,
      nonce: auth.nonce.toLowerCase() as Hex,
    },
    entry: {
      network: network.id,
      realFunds: network.realFunds,
      asset: policy.asset,
      payer: getAddress(context.address.toLowerCase()),
      to,
      value: asked.amount,
      validBefore: Number(validBefore),
      nonce: auth.nonce.toLowerCase(),
      policyId: policy.id,
      policyVersion: policy.version,
      ...(within.approvalId === undefined ? {} : { approvalId: within.approvalId }),
    },
  };
}

// ---- The second request: one Tempo transaction -----------------------------------------

/**
 * The longest a Tempo transaction may stay usable, in seconds, counted from
 * the signer's clock. Tempo itself includes an expiring transaction only
 * while its deadline is at most this far ahead, so a longer one would be
 * a signature that cannot be used yet and can be held.
 */
export const MAX_TEMPO_SECONDS = 300;

export interface TempoSignRequest {
  /** The network's id, for example `tempo:42431`. */
  network: string;
  /**
   * The values of the one transfer. Numbers are whole numbers written as
   * text. `form` says who pays the network fee: the seller (`sponsored`,
   * and what a request that names no form means) or this wallet (`self-paid`).
   */
  transfer: { from: string; to: string; value: string; memo: string; nonce: string; validAfter: string; validBefore: string; form: TempoForm };
  rule: SignedPolicy;
  approval?: SignedApproval;
}

/** What is to be signed, once allowed: the transfer the signer builds its transaction from, and the line to count first. */
export interface TempoAllowed {
  allowed: true;
  network: MppNetwork;
  transfer: TempoTransfer;
  entry: NewEntry;
}

export type TempoDecision = TempoAllowed | { allowed: false; reason: string };

/** A time in seconds since 1970: at least 1, and no later than the year 5138. */
const SECONDS = /^[1-9]\d{0,10}$/;

/**
 * Read the body of a request for a Tempo transaction. Returns what is wrong
 * with it, in a few words, if it is not one. As with `parseRequest`, fields
 * it does not know are ignored, and so reach nothing: only the eight values
 * named here are read from `transfer`.
 */
export function parseTempoRequest(body: unknown): TempoSignRequest | { problem: string } {
  const problem = (what: string) => ({ problem: what });
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return problem('the request is not an object');
  const { network, transfer, rule, approval } = body as Record<string, unknown>;
  if (!isText(network)) return problem('network is missing');

  if (typeof transfer !== 'object' || transfer === null || Array.isArray(transfer)) return problem('transfer is missing');
  const given = transfer as Record<string, unknown>;
  if (typeof given.from !== 'string' || !ADDRESS.test(given.from)) return problem('transfer.from is not an address');
  if (typeof given.to !== 'string' || !ADDRESS.test(given.to)) return problem('transfer.to is not an address');
  if (typeof given.value !== 'string' || !UINT.test(given.value)) return problem('transfer.value is not a whole number written as text');
  if (!isMemo(given.memo)) return problem('transfer.memo is not 32 bytes');
  if (typeof given.nonce !== 'string' || !UINT.test(given.nonce) || BigInt(given.nonce) > MAX_NONCE) return problem('transfer.nonce is not a whole number from 0 to 2^53 - 1, written as text');
  for (const name of ['validAfter', 'validBefore'] as const) {
    if (typeof given[name] !== 'string' || !SECONDS.test(given[name])) return problem(`transfer.${name} is not a time in whole seconds, written as text`);
  }

  // Who pays the fee is one of two words, or left out. Anything else is not guessed at.
  if (given.form !== undefined && given.form !== 'sponsored' && given.form !== 'self-paid') return problem('transfer.form is not "sponsored" or "self-paid"');

  const wrong = ruleProblem(rule, approval);
  if (wrong) return problem(wrong);

  return {
    network: network as string,
    transfer: {
      form: given.form ?? 'sponsored',
      from: given.from,
      to: given.to,
      value: given.value,
      memo: given.memo.toLowerCase(),
      nonce: given.nonce,
      validAfter: given.validAfter as string,
      validBefore: given.validBefore as string,
    },
    rule: rule as SignedPolicy,
    ...(approval === undefined ? {} : { approval: approval as SignedApproval }),
  };
}

/** A Tempo nonce as the journal holds one: 32 bytes, so that "this nonce has been signed before" means for it what it means for any other. */
const journalNonce = (nonce: bigint) => `0x${nonce.toString(16).padStart(64, '0')}`;

/** Every check, in order, as `decide` makes them. The first that fails is the reason. */
export function decideTempo(request: TempoSignRequest, context: DecideContext): TempoDecision {
  const no = (reason: string): TempoDecision => ({ allowed: false, reason });
  const { transfer: asked, rule } = request;
  const { policy } = rule;

  // The network: one on the fixed list of networks paid on over MPP, and of this keystore's kind.
  const network = mppNetworkWithId(request.network);
  if (!network) return no(`network ${request.network.slice(0, 40).replace(/[^\x21-\x7e]/g, '?')} is not one this signer signs a Tempo transaction on`);
  const notForReal = realFundsRefusal(network);
  if (notForReal !== undefined) return no(notForReal);
  if (network.realFunds && !context.realFunds) return no(`${network.name} has real funds, and this keystore is for test networks`);
  if (!network.realFunds && context.realFunds) return no(`${network.name} is a test network, and this keystore is for real funds`);
  if (network.support === 'untested' && !context.allowUntested) {
    return no(`${network.name} is configured but untested: no real payment through the separate signer has been recorded on it. To use it anyway, set ALLOW_UNTESTED_NETWORKS=1 where this process starts`);
  }

  if (asked.from.toLowerCase() !== context.address.toLowerCase()) return no('the transfer is from another wallet than this signer holds');

  // The rule: signed by the pinned key, not older than one already used, and in its time.
  let highest = 0;
  for (const entry of context.entries) if (entry.policyId === policy.id && entry.policyVersion > highest) highest = entry.policyVersion;
  const valid = verifyPolicy(rule, context.pinned, context.now, highest);
  if (!valid.allowed) return no(valid.reason);
  if (policy.asset !== network.token.label) return no(`the rule is for the asset ${policy.asset.slice(0, 20)}, and ${network.name} pays in ${network.token.label}`);

  // How long the signature could be held.
  const now = Math.floor(context.now.getTime() / 1000);
  const validBefore = Number(asked.validBefore);
  const validAfter = Number(asked.validAfter);
  if (validBefore <= now) return no('the transaction has already expired');
  if (validBefore > now + MAX_TEMPO_SECONDS) return no(`the transaction would be valid for longer than ${MAX_TEMPO_SECONDS} seconds`);
  if (validAfter >= validBefore) return no('the transaction must become valid before it stops being valid');

  // One nonce, one signature.
  const nonce = BigInt(asked.nonce);
  if (nonce > MAX_NONCE) return no('the nonce is larger than 2^53 - 1');
  const counted32 = journalNonce(nonce);
  if (context.entries.some((entry) => entry.nonce.toLowerCase() === counted32)) return no('this nonce has been signed before');

  // The amount and the recipient, as the engine would check them, against what this signer has counted.
  const value = BigInt(asked.value);
  if (value === 0n) return no('a transfer of nothing is not signed');
  // What could leave the wallet. When the seller pays the fee, that is the
  // value. When the wallet pays it, the fee is taken in the same token, up
  // to a ceiling the network list fixes: the rule is asked about the value
  // and that ceiling together, and so is a person's approval.
  const most = asked.form === 'self-paid' ? value + selfPaidFeeCeiling(network) : value;
  const to = getAddress(asked.to.toLowerCase());
  const approval = request.approval;
  const payment: PaymentRequest = {
    idempotencyKey: counted32,
    agentId: policy.agentId,
    destination: to,
    amount: most.toString(),
    asset: policy.asset,
    ...(approval === undefined ? {} : { approval, ...statedRequest(approval) }),
  };
  const others = context.entries.map(counted);
  const payable = checkRealFunds(network, payment.asset);
  if (!payable.allowed) return no(payable.reason);
  const within = evaluate(policy, payment, others, { developerPublicKey: context.pinned, now: context.now, network: network.id });
  if (!within.allowed) return no(within.reason);

  return {
    allowed: true,
    network,
    // Sponsored: no transaction until a fee payer signs too, so the wallet cannot be charged a fee.
    // Self-paid: the fee token is the listed token, at the list's own gas limit and fee ceiling.
    transfer: { network, form: asked.form, to, value, memo: asked.memo as Hex, nonce, validBefore, validAfter },
    entry: {
      network: network.id,
      realFunds: network.realFunds,
      asset: policy.asset,
      payer: getAddress(context.address.toLowerCase()),
      to,
      value: payment.amount,
      validBefore,
      nonce: counted32,
      policyId: policy.id,
      policyVersion: policy.version,
      ...(within.approvalId === undefined ? {} : { approvalId: within.approvalId }),
    },
  };
}
