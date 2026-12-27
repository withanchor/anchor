/**
 * The three tools, and nothing else: `quote`, `pay` and `read`.
 *
 * There is no tool that reads, creates, changes or widens the spending rule,
 * and no input of either tool reaches it. Inputs are checked here, strictly:
 * anything that is not exactly what a tool takes is refused, not ignored.
 *
 * `quote` and `pay` call a URL with GET, or with POST and a body when the
 * caller says so. The body is text, sent as UTF-8, and is part of what is
 * bought. It is never logged, and no answer repeats it.
 */
import { MAX_ATTEMPTS, unitsFromDecimal } from '@withanchor/core';
import { callProblem, MAX_BODY_BYTES, type CallOptions } from './request.ts';
import { intentIdProblem } from './service.ts';
import type { ToolService } from './standby.ts';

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

export function toolDefinitions(service: ToolService): ToolDefinition[] {
  const { label, protocol } = service.unit;
  const url = { type: 'string', description: 'The http or https URL of the paid resource.' };
  const call = {
    method: { type: 'string', description: 'Optional. "GET", the default, or "POST". Use the method the seller says the URL is called with.' },
    body: {
      type: 'string',
      description:
        `Optional, with "method": "POST" only. The request body, as text; it is sent as UTF-8, exactly as given, at most ${MAX_BODY_BYTES} bytes. ` +
        'For a JSON API, the JSON written out as one string, such as {"query":"weather"}. The body is part of the purchase: another body is another purchase.',
    },
    content_type: { type: 'string', description: 'Optional, with a body only. Its media type. Default "application/json".' },
  };
  return [
    {
      name: 'quote',
      description:
        (protocol === 'mpp'
          ? `Ask what a paid URL costs. Returns the price in ${label}, who would be paid and the network. The URL is one that charges over MPP on Tempo. It pays nothing and signs nothing. ` +
            'When the seller does not pay the network fee, the wallet does: the price then includes "fee_ceiling", the most that fee can cost, ' +
            'and the price is what a payment is counted at and the most that can leave the wallet for it. '
          : protocol === 'both'
            ? `Ask what a paid URL costs. The URL is one that charges over x402, over MPP on Tempo, or over either. Returns the price in ${label}, who would be paid and the network: ` +
              'the one that would be paid on now, and, where the seller takes both, the price on the other network in "other". It pays nothing and signs nothing. ' +
              'On Tempo, when the seller does not pay the network fee, the wallet does: the price then includes "fee_ceiling", the most that fee can cost, ' +
              'and the price is what a payment is counted at and the most that can leave the wallet for it. '
          : `Ask what a paid URL costs. Returns the price in ${label}, who would be paid, the network, the x402 protocol version ` +
            'and whether the seller declares the payment-identifier extension. It pays nothing and signs nothing. ') +
        'The URL is called with GET, or with POST and the body given: quote with the same method and body that pay will be called with, ' +
        'since a seller may price a POST and not a GET, or one body and not another.',
      inputSchema: { type: 'object', properties: { url, ...call }, required: ['url'], additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    {
      name: 'pay',
      description:
        `Pay for a URL and return its content. The URL is called with GET, or with POST and the body given in "body". The price is read from the seller. The payment is made only if the price is at most ` +
        `max_amount and the spending rule signed by the developer allows that recipient and amount; this tool cannot change the rule. ` +
        (protocol === 'both'
          ? 'There are two wallets, one on Base and one on Tempo, each with a rule of its own. One purchase is paid from one of them, never from both: this server chooses, and "network" in the answer says which. ' +
            'A purchase that failed on one is not tried on the other. '
          : '') +
        `A refusal says why, and nothing is signed. A refusal with "approval_needed": true means the rule asks for a person's approval above a set amount: ` +
        `only a person at a terminal can give it, with the command in "approve_with", and until then calling again changes nothing. ` +
        `For a POST the approval is for that one body, and the command needs a file that holds it exactly: write the body to a file for the person if you can. ` +
        `Calls for the same purchase are one purchase, named by intent_id, or, without one, by the request (the URL, the method and the body), the recipient and the price: ` +
        `while a payment for it may still move money, calling again sends nothing and says how it stands; after one that failed, calling again is the retry, ` +
        `up to ${MAX_ATTEMPTS} attempts; after one that completed, calling again with the same intent_id pays nothing, while without one it buys the same thing again. ` +
        `Every answer has "ask_again": "safe" (no money moved), "check-status" (money may have moved: do not pay again, call again to see how it stands) or "done", ` +
        `and "ask_again_note", which says the same in words. The whole response is saved to a file on the machine ` +
        `this server runs on. A small one is also returned in "content". A large one is not: the answer then has "truncated": true, ` +
        `its size, type, sha256 and the file's path, with a "preview" that is only the first bytes and is not the response. ` +
        `If a payment went through and its response did not arrive, this server asks the seller for it again by itself, free, where the seller keeps paid answers: ` +
        `calling again with the same intent_id returns it once it has come. Calling again without an intent_id, within 24 hours, for the same URL, recipient and price, ` +
        `asks for that lost response first: if it comes, it is returned with "earlier_payment": true, that payment's "reference" and "paid_at", and nothing is paid; ` +
        `it is what the seller kept then, so it may be up to 24 hours old. Otherwise, paying again does not fetch a response again; it pays again. ` +
        `For a POST, this server does not keep the body, so it asks for a lost response only when pay is called again with the same method and body.`,
      inputSchema: {
        type: 'object',
        properties: {
          url,
          max_amount: { type: 'string', description: `The most to pay, in ${protocol === 'both' ? 'dollars: USDC on Base Sepolia or OUSD on Tempo Moderato, whichever wallet pays' : label}, as a decimal string such as "0.05". A string, not a number.` },
          intent_id: {
            type: 'string',
            description:
              'Optional. Your own name for this purchase, 1 to 100 printable characters with no spaces and no #, such as "order-17". ' +
              'Give the same one to ask again about the same purchase: it is never paid twice, and once paid it is not paid again. One intent_id is for one request: one URL, one method, one body.',
          },
          ...call,
        },
        required: ['url', 'max_amount'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    {
      name: 'read',
      description:
        'Read back, in pieces, the response a payment of this server already paid for, by the "reference" its pay answer gave. ' +
        'For a response too large to return whole ("truncated": true), when you cannot open the file yourself. ' +
        'Each answer holds one piece in "content" (text as utf8, anything else as base64), "next_offset" for the next piece, ' +
        '"done" at the end, and the size and sha256 of the whole response. It pays nothing and signs nothing. ' +
        'For a payment whose response did not arrive, it has the seller asked for it again, free, and says to call again.',
      inputSchema: {
        type: 'object',
        properties: {
          reference: { type: 'string', description: 'The "reference" from the pay answer.' },
          offset: { type: 'integer', description: 'Optional. Where to start, in bytes from the beginning. Default 0. Use the "next_offset" of the last piece.' },
          length: { type: 'integer', description: 'Optional. The most bytes to return. At most the inline limit of this server, which is also the default.' },
        },
        required: ['reference'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
  ];
}

function inputs(args: unknown, allowed: string[]): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new InvalidInput('the arguments must be an object');
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new InvalidInput(`this tool takes only ${allowed.length > 2 ? `${allowed.slice(0, -1).join(', ')} and ${allowed.at(-1)}` : allowed.join(' and ')}`);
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

/** How the caller says the URL is called: GET unless it says POST, with the body it gives, as UTF-8. */
function callOf(args: Record<string, unknown>): CallOptions {
  const { method, body, content_type: contentType } = args;
  if (method !== undefined && method !== 'GET' && method !== 'POST') throw new InvalidInput('method must be "GET" or "POST"');
  if (body !== undefined && typeof body !== 'string') throw new InvalidInput('body must be a string: the text to send, such as JSON written out');
  if (contentType !== undefined && typeof contentType !== 'string') throw new InvalidInput('content_type must be a string');
  // A body far over the limit is not encoded just to be counted.
  if (typeof body === 'string' && body.length > MAX_BODY_BYTES) throw new InvalidInput(`body is at most ${MAX_BODY_BYTES} bytes`);
  const call: CallOptions = {
    ...(method === undefined ? {} : { method }),
    ...(body === undefined ? {} : { body: new TextEncoder().encode(body) }),
    ...(contentType === undefined ? {} : { contentType }),
  };
  const problem = callProblem(call);
  if (problem !== undefined) throw new InvalidInput(problem);
  return call;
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
export async function callTool(service: ToolService, name: string, args: unknown, log: (line: string) => void): Promise<ToolResult | undefined> {
  if (name !== 'quote' && name !== 'pay' && name !== 'read') return undefined;
  try {
    if (name === 'read') {
      const given = inputs(args, ['reference', 'offset', 'length']);
      if (given.reference === undefined) throw new InvalidInput('reference is missing');
      if (typeof given.reference !== 'string') throw new InvalidInput('reference must be a string');
      const offset = given.offset ?? 0;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw new InvalidInput('offset must be a whole number, 0 or more');
      const length = given.length;
      if (length !== undefined && (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1)) throw new InvalidInput('length must be a whole number above zero');
      const piece = service.readResponse(given.reference, offset, length as number | undefined);
      if ('refused' in piece) return answer(`${piece.refused} Nothing was read, nothing was paid, and no money moved.`, true);
      return answer(piece, false);
    }
    if (name === 'quote') {
      const given = inputs(args, ['url', 'method', 'body', 'content_type']);
      const url = urlOf(given);
      const quote = await service.quote(url, callOf(given));
      return answer(quote, quote.status === 'unavailable' && quote.cause === 'error');
    }
    const given = inputs(args, ['url', 'max_amount', 'intent_id', 'method', 'body', 'content_type']);
    const url = urlOf(given);
    const how = callOf(given);
    const maximum = maximumOf(given, service.unit.decimals);
    const intentId = given.intent_id;
    if (intentId !== undefined) {
      const problem = intentIdProblem(intentId);
      if (problem !== undefined) throw new InvalidInput(`intent_id: ${problem}`);
    }
    const paid = await service.pay(url, maximum, { ...how, ...(intentId === undefined ? {} : { intentId: intentId as string }) });
    log(`pay: ${paid.state}${paid.reference ? ` ${paid.reference}` : ''}${paid.reason ? ` (${paid.reason})` : ''}`);
    return answer(paid, !paid.delivered);
  } catch (error) {
    if (error instanceof InvalidInput) return answer(`Invalid input: ${error.message}.${name === 'read' ? ' Nothing was read, nothing was paid, and no money moved.' : ''}`, true);
    log(`${name}: failed unexpectedly: ${(error as Error).message}`);
    return answer('The payment server hit an unexpected error and did not complete this call. Its log has the detail. Do not assume a payment was or was not made.', true);
  }
}
