/**
 * The total of a rule for real funds, typed by the person who signs it.
 *
 * It is the most that can be lost under the rule, and whoever signs one says
 * it back in the asset, not in smallest units. No answer is suggested, and
 * Enter alone is a wrong one. The two places that sign a rule ask it here:
 * `policy create` in `@withanchor/cli`, and the signer's first run.
 */
import { decimalFromUnits, unitsFromDecimal, type Policy } from '@withanchor/core';

/** What a wrong total is told. The caller adds what was not done. */
export const NOT_THE_TOTAL = "that is not this rule's total";

/** Ask for the total. False for any answer but this rule's, and then nothing is to be signed. What was typed is not repeated. */
export async function totalTyped(policy: Policy, decimals: number, line: (question: string) => Promise<string>): Promise<boolean> {
  const amount = (units: string) => decimalFromUnits(units, decimals);
  const answer = await line(
    `This rule is for REAL FUNDS: up to ${amount(policy.maxPerPayment)} ${policy.asset} a payment and ${amount(policy.maxTotal)} ${policy.asset} in total, until ${policy.expiresAt}. ` +
      `Type the total, in ${policy.asset}, to sign it: `,
  );
  try {
    return unitsFromDecimal(answer.trim(), decimals) === policy.maxTotal;
  } catch {
    return false;
  }
}
