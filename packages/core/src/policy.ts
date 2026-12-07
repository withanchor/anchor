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
 */
import { sign, verify, type KeyObject } from 'node:crypto';
import { COUNTS_AS_SPENT } from './state.ts';
import type { Payment, PaymentRequest } from './ledger.ts';
import { unknownFieldsProblem } from './rulefields.ts';

export interface Policy {
  id: string;
  version: number;
  agentId: string;
  asset: string;
  /** Smallest-unit decimal strings. */
  maxPerPayment: string;
  maxTotal: string;
  allowedDestinations: string[];
  notBefore: string;
  expiresAt: string;
}

export interface SignedPolicy {
  policy: Policy;
  /** Base64 Ed25519 signature over canonical(policy). */
  signature: string;
}

/** Stable serialisation: keys sorted, so the same policy always signs the same bytes. */
export function canonical(policy: Policy): Buffer {
  const sorted = Object.fromEntries(Object.entries(policy).sort(([a], [b]) => a.localeCompare(b)));
  return Buffer.from(JSON.stringify(sorted));
}

export function signPolicy(policy: Policy, developerPrivateKey: KeyObject): SignedPolicy {
  return { policy, signature: sign(null, canonical(policy), developerPrivateKey).toString('base64') };
}

export type Decision = { allowed: true } | { allowed: false; reason: string };

const deny = (reason: string): Decision => ({ allowed: false, reason });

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
  const notBefore = Date.parse(policy.notBefore);
  const expiresAt = Date.parse(policy.expiresAt);
  if (Number.isNaN(notBefore) || Number.isNaN(expiresAt)) return deny('policy validity window is not a valid date');
  if (now.getTime() < notBefore) return deny('policy is not valid yet');
  if (now.getTime() >= expiresAt) return deny('policy has expired');
  return { allowed: true };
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
 * confirms it failed.
 */
export function evaluate(policy: Policy, request: PaymentRequest, existing: Payment[]): Decision {
  if (request.agentId !== policy.agentId) return deny('policy is for a different agent');
  if (request.asset !== policy.asset) return deny(`asset ${request.asset} is not allowed`);
  if (!policy.allowedDestinations.includes(request.destination)) {
    return deny(`destination ${request.destination} is not on the allowed list`);
  }
  let amount: bigint;
  try {
    amount = toUnits(request.amount, 'amount');
  } catch (error) {
    return deny((error as Error).message);
  }
  if (amount <= 0n) return deny('amount must be greater than zero');
  if (amount > toUnits(policy.maxPerPayment, 'maxPerPayment')) return deny('amount is above the per-payment limit');

  let spent = 0n;
  for (const p of existing) {
    if (p.policyId === policy.id && COUNTS_AS_SPENT.has(p.state)) spent += BigInt(p.request.amount);
  }
  if (spent + amount > toUnits(policy.maxTotal, 'maxTotal')) return deny('amount would exceed the total budget');
  return { allowed: true };
}
