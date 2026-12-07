/**
 * The two tools, and nothing else: `quote` and `pay`.
 *
 * There is no tool that reads, creates, changes or widens the spending rule,
 * and no input of either tool reaches it. Inputs are checked here, strictly:
 * anything that is not exactly what a tool takes is refused, not ignored.
 */
import { unitsFromDecimal } from '@withanchor/core';
import type { PaymentService } from './service.ts';

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, { type: string; description: string }>;
    required: string[];
    additionalProperties: false;
  };
  annotations: { readOnlyHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
}

/** Bad input from the caller. The message is shown to it. */
export class InvalidInput extends Error {}

export function toolDefinitions(service: PaymentService): ToolDefinition[] {
  const { label } = service.unit;
  const url = { type: 'string', description: 'The http or https URL of the paid resource.' };
  return [
    {
      name: 'quote',
      description:
        `Ask what a paid URL costs. Returns the price in ${label}, who would be paid, the network, the x402 protocol version ` +
        'and whether the seller declares the payment-identifier extension. It pays nothing and signs nothing.',
      inputSchema: { type: 'object', properties: { url }, required: ['url'], additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    {
      name: 'pay',
      description:
        `Pay for a URL and return its content. The price is read from the seller. The payment is made only if the price is at most ` +
        `max_amount and the spending rule signed by the developer allows that recipient and amount; this tool cannot change the rule. ` +
        `A refusal says why, and nothing is signed. A refusal with "approval_needed": true means the rule asks for a person's approval above a set amount: ` +
        `only a person at a terminal can give it, with the command in "approve_with", and until then calling again changes nothing. Every call is a new payment: after an answer whose state is "submitted", ` +
        `"completed" or "unknown", do not call again for the same thing. The whole response is saved to a file on the machine ` +
        `this server runs on. A small one is also returned in "content". A large one is not: the answer then has "truncated": true, ` +
        `its size, type, sha256 and the file's path, with a "preview" that is only the first bytes and is not the response. ` +
        `Paying again does not fetch it again; it pays again.`,
      inputSchema: {
        type: 'object',
        properties: {
          url,
          max_amount: { type: 'string', description: `The most to pay, in ${label}, as a decimal string such as "0.05". A string, not a number.` },
        },
        required: ['url', 'max_amount'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
  ];
}

function inputs(args: unknown, allowed: string[]): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new InvalidInput('the arguments must be an object');
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new InvalidInput(`this tool takes only ${allowed.join(' and ')}`);
  return args as Record<string, unknown>;
}

function urlOf(args: Record<string, unknown>): string {
  const value = args.url;
  if (value === undefined) throw new InvalidInput('url is missing');
  if (typeof value !== 'string') throw new InvalidInput('url must be a string');
  if (value.length > 2048) throw new InvalidInput('url is too long');
  let parsed: URL | undefined;
  try {
    parsed = new URL(value);
  } catch {
    parsed = undefined;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new InvalidInput('url must be an http or https URL');
  return value;
}

function maximumOf(args: Record<string, unknown>, decimals: number): string {
  const value = args.max_amount;
  if (value === undefined) throw new InvalidInput('max_amount is missing');
  // A JSON number is refused even when it looks harmless: amounts never pass through a float.
  if (typeof value !== 'string' || value.length > 60 || !/^\d+(\.\d+)?$/.test(value)) {
    throw new InvalidInput('max_amount must be a decimal number written as a string, such as "0.05"');
  }
  if ((value.split('.')[1] ?? '').length > decimals) throw new InvalidInput(`max_amount has more than ${decimals} decimal places`);
  if (BigInt(unitsFromDecimal(value, decimals)) <= 0n) throw new InvalidInput('max_amount must be above zero');
  return value;
}

const answer = (value: unknown, isError: boolean): ToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  isError,
});

/**
 * Run a tool. Returns undefined for a name that is not a tool. Bad input and
 * anything that goes wrong come back as an error result the caller can read;
 * the detail of an unexpected failure goes to the log, not to the caller.
 */
export async function callTool(service: PaymentService, name: string, args: unknown, log: (line: string) => void): Promise<ToolResult | undefined> {
  if (name !== 'quote' && name !== 'pay') return undefined;
  try {
    if (name === 'quote') {
      const url = urlOf(inputs(args, ['url']));
      const quote = await service.quote(url);
      return answer(quote, quote.status === 'unavailable' && quote.cause === 'error');
    }
    const given = inputs(args, ['url', 'max_amount']);
    const url = urlOf(given);
    const maximum = maximumOf(given, service.unit.decimals);
    const paid = await service.pay(url, maximum);
    log(`pay: ${paid.state}${paid.reference ? ` ${paid.reference}` : ''}${paid.reason ? ` (${paid.reason})` : ''}`);
    return answer(paid, !paid.delivered);
  } catch (error) {
    if (error instanceof InvalidInput) return answer(`Invalid input: ${error.message}.`, true);
    log(`${name}: failed unexpectedly: ${(error as Error).message}`);
    return answer('The payment server hit an unexpected error and did not complete this call. Its log has the detail. Do not assume a payment was or was not made.', true);
  }
}
