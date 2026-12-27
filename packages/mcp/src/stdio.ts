/**
 * The Model Context Protocol, as much of it as a server with three tools needs,
 * over newline-delimited JSON-RPC 2.0 on a pair of streams (the protocol's
 * stdio transport: one JSON message per line, no embedded newlines).
 *
 * Written from the MCP specification, and tested against the official client
 * SDK. It is written out here, not taken from an SDK, so that the process
 * that decides what is paid has no dependencies beyond the engine, the
 * adapter and the signer's client. It holds no wallet key.
 *
 * Handled: initialize, notifications (accepted and ignored), ping, tools/list
 * and tools/call. Anything else is "method not found".
 */
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { ToolService } from './standby.ts';
import { callTool, toolDefinitions } from './tools.ts';

/** Protocol revisions this server answers to, newest first. Its tools behave the same in all of them. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
/** The version is this package's, in package.json: a test holds the two together. */
export const SERVER_INFO = { name: 'anchor-payments', version: '0.2.0-beta.1' } as const;

/** How a server pays, and what binds it, for the first sentence of what a client is told. */
const PAYS_FOR = {
  x402: 'x402 URLs under a spending rule the developer signed',
  mpp: 'URLs that charge over MPP on Tempo under a spending rule the developer signed',
  both: 'x402 URLs, and URLs that charge over MPP on Tempo, from two wallets, each under a spending rule the developer signed',
} as const;

/** What a client is told of the server. It names the protocol this server pays over, or both. */
const instructionsFor = (protocol: keyof typeof PAYS_FOR) =>
  `Pays for ${PAYS_FOR[protocol]}. \`quote\` reads a price and pays nothing. ` +
  '`pay` pays at most the maximum you give, and only if the rule allows the recipient and the amount. ' +
  `This server cannot show or change ${protocol === 'both' ? 'a' : 'the'} rule. ` +
  'A refusal is final for that call; do not retry it with other values to get around it.';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const printable = (value: unknown) => String(value).replace(/[^\x20-\x7E]/g, '?').slice(0, 80);

async function dispatch(service: ToolService, method: string, params: unknown, log: (line: string) => void): Promise<unknown> {
  switch (method) {
    case 'initialize': {
      const asked = isObject(params) ? params.protocolVersion : undefined;
      const protocolVersion = (PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: instructionsFor(service.unit.protocol) };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: toolDefinitions(service) };
    case 'tools/call': {
      if (!isObject(params) || typeof params.name !== 'string') throw new RpcError(INVALID_PARAMS, 'tools/call needs the name of a tool');
      const result = await callTool(service, params.name, params.arguments, log);
      if (!result) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${printable(params.name)}`);
      return result;
    }
    default:
      throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${printable(method)}`);
  }
}

/**
 * Answer JSON-RPC messages from `input` on `output` until `input` ends.
 * Requests are handled as they arrive and may overlap: a slow payment does
 * not hold up a quote, and two payments can be in flight at once. The
 * returned promise resolves once the input has ended and every answer owed
 * has been written.
 */
export function serveLines(service: ToolService, input: Readable, output: Writable, log: (line: string) => void): Promise<void> {
  const pending = new Set<Promise<void>>();
  const write = (message: Record<string, unknown>) => void output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const fail = (id: unknown, code: number, message: string) => write({ id, error: { code, message } });

  async function handle(line: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(null, PARSE_ERROR, 'Parse error: each line must be one JSON-RPC message');
    }
    if (!isObject(message)) return fail(null, INVALID_REQUEST, 'Invalid request: expected one JSON-RPC message object');
    const hasId = typeof message.id === 'string' || typeof message.id === 'number';
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      // An answer to something this server never asked, or not JSON-RPC at all.
      if (hasId && !('result' in message) && !('error' in message)) fail(message.id, INVALID_REQUEST, 'Invalid request');
      return;
    }
    if (!hasId) return; // a notification: nothing to cancel, nothing to answer
    try {
      write({ id: message.id, result: await dispatch(service, message.method, message.params, log) });
    } catch (error) {
      if (error instanceof RpcError) return fail(message.id, error.code, error.message);
      log(`${printable(message.method)}: failed unexpectedly: ${(error as Error).message}`);
      fail(message.id, INTERNAL_ERROR, 'Internal error');
    }
  }

  return new Promise((resolve) => {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      const work = handle(line).finally(() => pending.delete(work));
      pending.add(work);
    });
    lines.on('close', () => void Promise.allSettled([...pending]).then(() => resolve()));
  });
}

/**
 * Start the service, THEN serve. Recovery of whatever an earlier run left
 * open finishes before the first message is read, so no tool is ever served
 * over a payment this process has not yet asked the chain about. Resolves
 * once it is serving; `closed` resolves when the input ends.
 */
export async function runServer(
  service: ToolService,
  input: Readable,
  output: Writable,
  log: (line: string) => void = () => {},
): Promise<{ closed: Promise<void> }> {
  await service.start();
  return { closed: serveLines(service, input, output, log) };
}
