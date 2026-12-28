/**
 * The question that a signer for real funds asks once.
 *
 * Up to 0.2.0-beta.1 the signer held every payment to 0.10 USDC and all of
 * them to 2.00, whatever the rule said. Without that, a rule signed then is
 * good for everything it states. Whoever signed one may have counted on the
 * smaller limit, so the first start of this version stops until a person
 * has typed that they know. It stops a start and no payment, and it is not
 * a limit.
 *
 * The answer is noted in a file beside the keystore. The file holds the
 * wallet's address and the rule key's fingerprint, and no secret. It is not
 * sealed: whoever can write in that folder can write one and keep the
 * question from being asked. Every start says what the limit is all the
 * same. A note that is missing, that cannot be read, or that is for another
 * wallet or another rule key is no note, and the question is asked again.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEYSTORE_FILE } from './first-run.ts';
import { readSealed, type About } from './seal.ts';

export const LIMITS_FILE = 'limits-read.json';

/** What must be typed, exactly. */
export const LIMITS_ANSWER = 'my rules are the limit';

/** What a person reads before they type it. */
export const LIMITS_QUESTION: readonly string[] = [
  'The fixed limits are gone. Earlier versions of Anchor signed for at most',
  '0.10 USDC a payment and 2.00 USDC in all, whatever your rule said.',
  'This version does not: the rules you signed are the only limit.',
  'That is every rule signed with this rule key that has not ended,',
  'also one you have replaced. If one of them allows more than you mean,',
  'do not go on. See https://withanchor.dev/docs/caps/',
];

/** Of a keystore's own words about itself, those a note is for. */
const whose = (about: About) => ({ wallet: String(about.address), ruleKey: String(about.ruleKey) });

function noted(dir: string, about: About): boolean {
  let note: unknown;
  try {
    note = JSON.parse(readFileSync(join(dir, LIMITS_FILE), 'utf8'));
  } catch {
    return false;
  }
  if (typeof note !== 'object' || note === null) return false;
  const { version, wallet, ruleKey } = note as Record<string, unknown>;
  const mine = whose(about);
  return version === 1 && wallet === mine.wallet && ruleKey === mine.ruleKey;
}

/** Whether the keystore described here has to be asked about: it is not one for tests, and there is no note for it. */
export const asksAboutLimits = (dir: string, about: About): boolean => about.realFunds !== false && !noted(dir, about);

/**
 * Whether a start in this folder will ask, for a command that starts one.
 * False where there is no keystore that can be read: such a start ends
 * before any question.
 */
export function limitsUnread(dir: string): boolean {
  const path = join(dir, KEYSTORE_FILE);
  if (!existsSync(path)) return false;
  try {
    return asksAboutLimits(dir, readSealed(path).about);
  } catch {
    return false;
  }
}

/** Note that it was read, for this wallet and this rule key. Returns false when the note could not be written: it is then asked again. */
export function noteLimitsRead(dir: string, about: About, now: Date = new Date()): boolean {
  try {
    writeFileSync(join(dir, LIMITS_FILE), JSON.stringify({ version: 1, ...whose(about), readAt: now.toISOString() }) + '\n');
    return true;
  } catch {
    return false;
  }
}
