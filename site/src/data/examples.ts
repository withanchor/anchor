/**
 * The rule shown on the landing page: what `policy create` writes for
 *
 *   withanchor policy create --agent research-agent --asset USDC \
 *     --max-per-payment 10000 --max-total 500000 --approve-above 5000 \
 *     --destination <the seller's address> --expires-in 1d
 *
 * run at 09:00 UTC on 8 December 2026, with its fields in the order the
 * command writes them. The recipient is shortened, and the signature is
 * shown as what it is rather than as base64. The tests check the fields,
 * their order and the notes against packages/cli and packages/core.
 */
export interface ExampleLine {
  key: string;
  value: string | number | string[];
  /** Shown beside the value, as a reader's note: what the amount is in USDC. */
  note?: string;
}

export const policyExample = {
  lines: [
    { key: 'id', value: 'pol_research-agent' },
    { key: 'version', value: 1 },
    { key: 'agentId', value: 'research-agent' },
    { key: 'asset', value: 'USDC' },
    { key: 'maxPerPayment', value: '10000', note: '0.01 USDC' },
    { key: 'maxTotal', value: '500000', note: '0.50 USDC' },
    { key: 'approveAbove', value: '5000', note: 'ask me above 0.005' },
    { key: 'allowedDestinations', value: ['0x110c...b784'] },
    { key: 'notBefore', value: '2026-12-08T09:00:00.000Z' },
    { key: 'expiresAt', value: '2026-12-09T09:00:00.000Z' },
  ] satisfies ExampleLine[],
  signature: 'signed with your key',
};

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The example as the HTML of a code block, notes aligned in one column. */
export function policyExampleHtml(): string {
  const { lines, signature } = policyExample;
  const NOTE_COLUMN = 37;
  const body = lines.map((line, i) => {
    const comma = i < lines.length - 1 ? ',' : '';
    const code = `    ${JSON.stringify(line.key)}: ${JSON.stringify(line.value).replace(/","/g, '", "')}${comma}`;
    return line.note ? `${escape(code.padEnd(NOTE_COLUMN))}<span class="t-comment">${escape(line.note)}</span>` : escape(code);
  });
  return ['{', '  "policy": {', ...body, '  },', `  "signature": <span class="t-key">${escape(JSON.stringify(signature))}</span>`, '}'].join('\n');
}
