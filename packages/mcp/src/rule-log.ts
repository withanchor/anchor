/** What a rule allows, as a payment server's log says it at a start and whenever it changes. */
import { approvalSeconds, decimalFromUnits, type Policy } from '@withanchor/core';
import { approvalsDir } from './approvals.ts';

export function sayRule(rule: Policy, about: { token: { label: string; decimals: number }; policyFile: string }, log: (line: string) => void): void {
  const amount = (units: string) => `${decimalFromUnits(units, about.token.decimals)} ${about.token.label}`;
  log(
    `rule ${rule.id}, version ${rule.version}: up to ${amount(rule.maxPerPayment)} per payment, ${amount(rule.maxTotal)} in total, ` +
      `to ${rule.anySeller === true ? 'any seller' : rule.allowedDestinations.join(', ')}, until ${rule.expiresAt}`,
  );
  // Said so that nobody reads this rule as one that names who is paid.
  if (rule.anySeller === true) {
    log('rule: it may pay any seller. Whatever address a paid URL names is paid, within those amounts and until that date: what is left of the total is the limit');
  }
  if (rule.approveAbove !== undefined) {
    log(
      `rule: a payment above ${amount(rule.approveAbove)} needs a person's approval, given at a terminal with "npx @withanchor/cli approve <payment id>" and good for ${approvalSeconds(rule)} seconds. ` +
        `Approvals are looked for in ${approvalsDir(about.policyFile)}`,
    );
  }
}
