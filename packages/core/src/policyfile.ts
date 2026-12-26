/**
 * The two files a payment server is configured with: the developer's PUBLIC
 * key and a signed policy. Nothing in this file can read a signing key, and
 * it refuses one that is handed to it by mistake.
 *
 * A server calls `loadPolicyForStart` before it serves anything, and does not
 * start if it throws.
 */
import { createPublicKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Ledger } from './ledger.ts';
import { verifyPolicy, type Policy, type SignedPolicy } from './policy.ts';
import { unknownFieldsProblem } from './rulefields.ts';

/** The policy or key on disk cannot be used. The message says why and never quotes a key. */
export class PolicyNotUsable extends Error {}

/** Read the developer's public key (PEM). A private key in its place is refused, not quietly converted. */
export function readPublicKey(path: string): KeyObject {
  let pem: string;
  try {
    pem = readFileSync(path, 'utf8');
  } catch (error) {
    throw new PolicyNotUsable(`cannot read the public key file ${path}: ${(error as NodeJS.ErrnoException).code ?? 'unreadable'}`);
  }
  if (/PRIVATE KEY/.test(pem)) {
    throw new PolicyNotUsable(
      `${path} holds a private key. A payment server takes the developer's public key only; keep the signing key away from it.`,
    );
  }
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new PolicyNotUsable(`${path} is not a public key in PEM form`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new PolicyNotUsable(`${path} is not an Ed25519 public key`);
  return key;
}

const isUnits = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value);
const isText = (value: unknown) => typeof value === 'string' && value.length > 0;

/**
 * Read a signed policy file and check its shape: every field a policy has,
 * and no field this version does not know. This does NOT check the
 * signature; `loadPolicyForStart` does.
 */
export function readSignedPolicy(path: string): SignedPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new PolicyNotUsable(code ? `cannot read the policy file ${path}: ${code}` : `the policy file ${path} is not valid JSON`);
  }
  const file = parsed as { policy?: Partial<Record<keyof Policy, unknown>>; signature?: unknown } | null;
  const policy = file?.policy;
  const wellFormed =
    typeof file === 'object' &&
    file !== null &&
    typeof policy === 'object' &&
    policy !== null &&
    isText(file.signature) &&
    isText(policy.id) &&
    typeof policy.version === 'number' &&
    isText(policy.agentId) &&
    isText(policy.asset) &&
    isUnits(policy.maxPerPayment) &&
    isUnits(policy.maxTotal) &&
    (policy.approveAbove === undefined || isUnits(policy.approveAbove)) &&
    (policy.approvalLastsSeconds === undefined || (Number.isSafeInteger(policy.approvalLastsSeconds) && (policy.approvalLastsSeconds as number) >= 1)) &&
    (policy.anySeller === undefined || typeof policy.anySeller === 'boolean') &&
    Array.isArray(policy.allowedDestinations) &&
    policy.allowedDestinations.every(isText) &&
    isText(policy.notBefore) &&
    isText(policy.expiresAt);
  if (!wellFormed) throw new PolicyNotUsable(`the policy file ${path} is not a signed policy`);
  // A field this version does not know may be a limit. The file is not read as if it were not there.
  const unknown = unknownFieldsProblem(policy, `the rule in ${path}`);
  if (unknown !== undefined) throw new PolicyNotUsable(unknown);
  return parsed as SignedPolicy;
}

export interface PolicyStartOptions {
  policyPath: string;
  publicKeyPath: string;
  now?: Date;
  /** When given, a policy older than one this ledger has already acted on is refused. */
  ledger?: Ledger;
}

/**
 * Load the signed policy and the public key, and make sure the policy is one
 * the engine would act on right now: signed by that key, not expired, not yet
 * to come, and not older than a version already used. Throws `PolicyNotUsable`
 * otherwise. The engine checks all of this again on every payment; this is so
 * that a server with a dead rule says so at once instead of refusing later.
 */
export function loadPolicyForStart(options: PolicyStartOptions): { signedPolicy: SignedPolicy; publicKey: KeyObject } {
  const publicKey = readPublicKey(options.publicKeyPath);
  const signedPolicy = readSignedPolicy(options.policyPath);
  const highestSeen = options.ledger?.highestPolicyVersion(signedPolicy.policy.id) ?? 0;
  const decision = verifyPolicy(signedPolicy, publicKey, options.now ?? new Date(), highestSeen);
  if (!decision.allowed) throw new PolicyNotUsable(decision.reason);
  return { signedPolicy, publicKey };
}
