/**
 * Spending policies.
 *
 * A policy is written and signed by the DEVELOPER (Ed25519). The SDK holds only
 * the developer's public key, so neither the agent nor any hosted service can
 * mint or widen a policy. Before every payment the SDK checks the signature,
 * the version (no rollback to an older, looser policy) and the validity window.
 * A signed policy with a field this version does not know is not used at all:
 * the field may be a limit, and a limit that is ignored is a wider policy.
 *
 * Keep the signing key away from the agent: sign policies on a different
 * machine or process from the one the agent runs in.
 *
 * A policy may say `approveAbove`. A payment above that amount is not paid on
 * the policy alone. It needs an APPROVAL: a statement about that one payment,
 * signed with the same key, which means made by whoever can sign a policy
 * and by nobody else. See `Approval`.
 */
import { sign, verify, type KeyObject } from 'node:crypto';
import { COUNTS_AS_SPENT } from './state.ts';
import type { Payment, PaymentRequest } from './ledger.ts';
import { APPROVAL_FIELDS, unknownFieldsProblem } from './rulefields.ts';

export interface Policy {
  id: string;
  version: number;
  agentId: string;
  asset: string;
  /** Smallest-unit decimal strings. */
  maxPerPayment: string;
  maxTotal: string;
  /**
   * A payment above this amount (smallest units) is refused unless a person
   * approved that one payment. A payment of exactly this amount needs no
   * approval. Absent: no payment ever needs one. The other limits are not
   * touched by an approval: it never lifts `maxPerPayment`, `maxTotal` or the
   * list of destinations.
   */
  approveAbove?: string;
  /** How long an approval made under this policy can be used, in seconds. Absent: `DEFAULT_APPROVAL_SECONDS`. */
  approvalLastsSeconds?: number;
  /**
   * True: any address may be paid, and `allowedDestinations` may be empty.
   * Absent or false: only an address on the list. Every other limit holds
   * either way.
   */
  anySeller?: boolean;
  allowedDestinations: string[];
  notBefore: string;
  expiresAt: string;
}

export interface SignedPolicy {
  policy: Policy;
  /** Base64 Ed25519 signature over canonical(policy). */
  signature: string;
}

/**
 * Keys sorted, so the same fields always give the same bytes. They are put in
 * order by their characters alone, which is one order on every computer. An
 * order that follows the computer's language is not: Oromo puts "anySeller"
 * after "asset", and a rule signed there would not check anywhere else.
 */
function sortedJson(fields: object): Buffer {
  const sorted = Object.fromEntries(Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return Buffer.from(JSON.stringify(sorted));
}

/** Stable serialisation: keys sorted, so the same policy always signs the same bytes. */
export function canonical(policy: Policy): Buffer {
  return sortedJson(policy);
}

export function signPolicy(policy: Policy, developerPrivateKey: KeyObject): SignedPolicy {
  return { policy, signature: sign(null, canonical(policy), developerPrivateKey).toString('base64') };
}

/**
 * The answer to "may this go ahead?".
 *
 * `approvalId`, on a yes: the payment was above the policy's `approveAbove`
 * and this approval is what let it through. Whoever acts on the yes records
 * the id, so that the approval is never used again.
 *
 * `approvalNeeded`, on a no: every other limit allows the payment, and what
 * stands in the way is a person's approval: there is none, or the one given
 * cannot be used. The reason says which.
 */
export type Decision = { allowed: true; approvalId?: string } | { allowed: false; reason: string; approvalNeeded?: true };

const deny = (reason: string): Decision => ({ allowed: false, reason });

const isUnits = (value: unknown): value is string => typeof value === 'string' && /^\d{1,78}$/.test(value);
const isSeconds = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/**
 * Is this signed policy one the SDK may act on right now?
 * `highestSeenVersion` comes from the ledger and blocks rollback.
 */
export function verifyPolicy(
  signed: SignedPolicy,
  developerPublicKey: KeyObject,
  now: Date,
  highestSeenVersion: number,
): Decision {
  let ok = false;
  try {
    ok = verify(null, canonical(signed.policy), developerPublicKey, Buffer.from(signed.signature, 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) return deny('policy signature is not valid for the developer key');
  const { policy } = signed;
  // After the signature, so that only a field the developer signed is ever named.
  const unknown = unknownFieldsProblem(policy);
  if (unknown !== undefined) return deny(unknown);
  if (!Number.isInteger(policy.version) || policy.version < 1) return deny('policy version is not a positive integer');
  if (policy.version < highestSeenVersion) {
    return deny(`policy version ${policy.version} is older than version ${highestSeenVersion} already used`);
  }
  // A limit that cannot be read is not a limit that is absent.
  if (policy.approveAbove !== undefined && !isUnits(policy.approveAbove)) {
    return deny('approveAbove is not a whole number of smallest units, written as text');
  }
  if (policy.approvalLastsSeconds !== undefined && !isSeconds(policy.approvalLastsSeconds)) {
    return deny('approvalLastsSeconds is not a whole number of seconds above zero');
  }
  if (policy.anySeller !== undefined && typeof policy.anySeller !== 'boolean') {
    return deny('anySeller is not true or false');
  }
  const notBefore = Date.parse(policy.notBefore);
  const expiresAt = Date.parse(policy.expiresAt);
  if (Number.isNaN(notBefore) || Number.isNaN(expiresAt)) return deny('policy validity window is not a valid date');
  if (now.getTime() < notBefore) return deny('policy is not valid yet');
  if (now.getTime() >= expiresAt) return deny('policy has expired');
  return { allowed: true };
}

// ---------- approvals ----------

/** How long an approval can be used when the policy does not say: a quarter of an hour. */
export const DEFAULT_APPROVAL_SECONDS = 900;

/** How long an approval made under this policy can be used, in seconds. */
export function approvalSeconds(policy: Policy): number {
  return policy.approvalLastsSeconds ?? DEFAULT_APPROVAL_SECONDS;
}

/**
 * A person's yes to one payment that is above a policy's `approveAbove`.
 *
 * It names the payment exactly: under which policy and version, on which
 * network, for what, to whom, how much of what, and for a POST with which
 * body. It is good from `approvedAt` until `expiresAt`, and that span is
 * never longer than the policy allows.
 * It pays once: the id is recorded with the payment it authorised, and an id
 * that is on record is refused.
 *
 * It is signed with the key the policy is signed with. So it is made where a
 * policy is made, by a person at a terminal, and an agent that cannot sign a
 * policy cannot approve its own payment.
 */
export interface Approval {
  /** An id of its own. This is what is recorded as used. */
  id: string;
  policyId: string;
  policyVersion: number;
  /** The id of the network the payment is made on, as its ledger is bound to it. */
  network: string;
  /** What is being paid for (for x402: the URL). */
  resource: string;
  /**
   * How the resource is called. Written for a POST only, and then always
   * with `bodySha256`. Absent: a GET with no body, which is what every
   * approval made before a POST could be approved says. An approval for a
   * GET never fits a POST, and one for a POST never fits a GET.
   */
  method?: 'POST';
  /**
   * For a POST: the SHA-256 of the exact bytes of the request body, as 64
   * lower-case hex characters. For a POST with no body, of no bytes. It is
   * the value the ledger records for the payment. The body itself is never
   * in an approval.
   */
  bodySha256?: string;
  destination: string;
  /** Smallest-unit decimal string. Exactly this amount, not up to it. */
  amount: string;
  asset: string;
  approvedAt: string;
  expiresAt: string;
}

export interface SignedApproval {
  approval: Approval;
  /** Base64 Ed25519 signature over the approval's bytes: a fixed first line, then its fields with keys sorted. */
  signature: string;
}

/**
 * The first line of what is signed for an approval. A policy's bytes begin
 * with `{`, so a signature over a policy can never stand as one over an
 * approval, or the other way round, whatever fields either has. Changing
 * this line makes every approval signed before the change unusable.
 */
const APPROVAL_FIRST_LINE = 'anchor approval v1\n';

function approvalBytes(approval: object): Buffer {
  return Buffer.concat([Buffer.from(APPROVAL_FIRST_LINE), sortedJson(approval)]);
}

export function signApproval(approval: Approval, developerPrivateKey: KeyObject): SignedApproval {
  return { approval, signature: sign(null, approvalBytes(approval), developerPrivateKey).toString('base64') };
}

/** The payment an approval is held to. */
export interface ApprovedPayment {
  policy: Policy;
  /** The id of the network the payment would be made on. With none, no approval fits. */
  network: string | undefined;
  /** What is being paid for. With none, no approval fits. */
  resource: string | undefined;
  /** How the resource is called. Undefined: a GET, as a payment recorded before a POST could be paid for says. */
  method: 'GET' | 'POST' | undefined;
  /** For a POST: the SHA-256 of the body that is sent, in lower-case hex. With none, no approval fits a POST. */
  bodySha256: string | undefined;
  destination: string;
  amount: string;
  asset: string;
}

const isText = (value: unknown, longest = 200): value is string => typeof value === 'string' && value.length > 0 && value.length <= longest;
const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/**
 * Is this an approval, signed by the developer key, for exactly this payment,
 * and in its time? It says nothing of whether the approval has been used:
 * that is asked of the record of payments, by `evaluate`.
 *
 * It takes whatever it is handed and never throws: what is not an approval
 * is refused like one that does not fit.
 */
export function verifyApproval(signed: SignedApproval, developerPublicKey: KeyObject, now: Date, payment: ApprovedPayment): Decision {
  const refuse = (why: string): Decision => deny(`the approval cannot be used: ${why}`);
  const given = signed as unknown;
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return refuse('it is not a signed approval');
  const { approval: stated, signature } = given as { approval?: unknown; signature?: unknown };
  if (typeof stated !== 'object' || stated === null || Array.isArray(stated) || !isText(signature, 1000)) return refuse('it is not a signed approval');

  // The signature first, so that nothing is said about, or repeated from, a statement nobody signed.
  let ok = false;
  try {
    ok = verify(null, approvalBytes(stated), developerPublicKey, Buffer.from(signature, 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) return refuse('its signature is not valid for the developer key');

  const unknown = unknownFieldsProblem(stated, 'the approval', APPROVAL_FIELDS, 'approval');
  if (unknown !== undefined) return deny(unknown);
  const approval = stated as Record<keyof Approval, unknown>;
  const wellFormed =
    isText(approval.id) &&
    isText(approval.policyId) &&
    Number.isSafeInteger(approval.policyVersion) &&
    isText(approval.network) &&
    isText(approval.resource, 2048) &&
    // One way to write each: a GET says neither, a POST says both.
    (approval.method === undefined ? approval.bodySha256 === undefined : approval.method === 'POST' && isSha256(approval.bodySha256)) &&
    isText(approval.destination) &&
    isUnits(approval.amount) &&
    isText(approval.asset) &&
    isText(approval.approvedAt) &&
    isText(approval.expiresAt);
  if (!wellFormed) return refuse('it does not say everything an approval says');

  // Exactly this payment, under exactly this version of the rule.
  const { policy } = payment;
  if (approval.policyId !== policy.id) return refuse('it was given under another rule');
  if (approval.policyVersion !== policy.version) {
    return refuse(`it was given under version ${String(approval.policyVersion)} of the rule, and this is version ${policy.version}`);
  }
  if (payment.network === undefined || approval.network !== payment.network) return refuse('it is for a payment on another network');
  if (payment.resource === undefined || approval.resource !== payment.resource) return refuse('it is for something else than what is being paid for');
  // Called the same way: a GET for a GET, and a POST for a POST with exactly that body.
  const approved = approval.method ?? 'GET';
  const asked = payment.method ?? 'GET';
  if (approved !== asked) return refuse(`it is for a ${approved}, and this is a ${asked}`);
  if (asked === 'POST' && (payment.bodySha256 === undefined || approval.bodySha256 !== payment.bodySha256)) return refuse('it is for another request body');
  if (approval.destination !== payment.destination) return refuse('it is for another destination');
  if (approval.asset !== payment.asset) return refuse('it is for another asset');
  if (!isUnits(payment.amount) || BigInt(approval.amount as string) !== BigInt(payment.amount)) return refuse('it is for another amount');

  // In its time, and for no longer than the rule allows an approval to last.
  const from = Date.parse(approval.approvedAt as string);
  const until = Date.parse(approval.expiresAt as string);
  if (Number.isNaN(from) || Number.isNaN(until) || until <= from) return refuse('its dates are not a span of time');
  const longest = approvalSeconds(policy);
  if (until - from > longest * 1000) return refuse(`it would last longer than the ${longest} seconds this rule allows`);
  if (now.getTime() < from) return refuse('it is not valid yet');
  if (now.getTime() >= until) return refuse('it has expired');
  return { allowed: true };
}

/** What `evaluate` needs in order to check an approval: the key, the time, and the network the payment is on. */
export interface ApprovalCheck {
  /** The key an approval must be signed by: the one policies are signed by. */
  developerPublicKey: KeyObject;
  now: Date;
  /** The id of the network the payment would be made on. */
  network: string | undefined;
}

function toUnits(value: string, label: string): bigint {
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a non-negative integer string of smallest units`);
  return BigInt(value);
}

/**
 * Does the policy allow this request, given everything already spent under it?
 *
 * Budget is counted conservatively: any payment that might have moved money
 * (including `unknown` and in-flight ones) counts as spent until a provider
 * confirms it failed. The count is by the policy's id, over all its versions
 * and over everything `existing` holds, whichever ledger it came from. An
 * amount that cannot be counted refuses the payment: a total that is not
 * known is not zero.
 *
 * An amount above the policy's `approveAbove` is allowed only with an
 * approval for exactly this payment that none of `existing` has used, and
 * only when `approvals` is given: without the key and the time there is no
 * checking one, and what cannot be checked is refused. That check comes
 * last, so a payment the other limits refuse is never said to need a
 * person, and never uses an approval up.
 */
export function evaluate(policy: Policy, request: PaymentRequest, existing: readonly Payment[], approvals?: ApprovalCheck): Decision {
  if (request.agentId !== policy.agentId) return deny('policy is for a different agent');
  if (request.asset !== policy.asset) return deny(`asset ${request.asset} is not allowed`);
  if (policy.anySeller !== true && !policy.allowedDestinations.includes(request.destination)) {
    return deny(`destination ${request.destination} is not on the allowed list`);
  }
  let amount: bigint;
  let approveAbove: bigint | undefined;
  try {
    amount = toUnits(request.amount, 'amount');
    approveAbove = policy.approveAbove === undefined ? undefined : toUnits(policy.approveAbove, 'approveAbove');
  } catch (error) {
    return deny((error as Error).message);
  }
  if (amount <= 0n) return deny('amount must be greater than zero');
  if (amount > toUnits(policy.maxPerPayment, 'maxPerPayment')) return deny('amount is above the per-payment limit');

  let spent = 0n;
  for (const p of existing) {
    if (p.policyId !== policy.id || !COUNTS_AS_SPENT.has(p.state)) continue;
    if (typeof p.request.amount !== 'string' || !/^\d+$/.test(p.request.amount)) {
      return deny("the rule's total could not be counted: a payment under it has an amount that is not a whole number of smallest units");
    }
    spent += BigInt(p.request.amount);
  }
  if (spent + amount > toUnits(policy.maxTotal, 'maxTotal')) return deny('amount would exceed the total budget');

  if (approveAbove === undefined || amount <= approveAbove) return { allowed: true };

  const above = `amount ${amount} is above ${approveAbove}, the most this rule pays without a person's approval`;
  const needed = (why: string): Decision => ({ allowed: false, reason: `${above}. ${why}`, approvalNeeded: true });
  if (request.approval === undefined) return needed('It needs an approval for this one payment');
  if (!approvals) return needed('An approval was given and cannot be checked here');
  const fits = verifyApproval(request.approval, approvals.developerPublicKey, approvals.now, {
    policy,
    network: approvals.network,
    resource: request.resource,
    method: request.method,
    bodySha256: request.bodySha256,
    destination: request.destination,
    amount: request.amount,
    asset: request.asset,
  });
  if (!fits.allowed) return needed(fits.reason[0]!.toUpperCase() + fits.reason.slice(1));
  const { id } = request.approval.approval;
  if (existing.some((p) => p.approvalId === id)) {
    return needed('The approval cannot be used: it has already been used for a payment, and an approval pays once');
  }
  return { allowed: true, approvalId: id };
}
