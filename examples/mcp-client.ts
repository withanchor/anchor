/**
 * A generic MCP client for the Anchor payment server, in full.
 *
 *   node examples/mcp-client.ts <env file> <url> <max amount> [<intent id> [<body file>]]
 *   node examples/mcp-client.ts .env http://localhost:4021/report 0.01
 *   node examples/mcp-client.ts .env http://localhost:4021/ask 0.01 ask-1 question.json
 *
 * It starts the payment server with the settings in the env file, lists its
 * tools, asks what the URL costs, and pays for it up to the maximum. The
 * intent id is your name for the purchase: run again with the same one and
 * nothing is paid twice. With a body file the URL is called with POST and
 * the file's text as the body; without one, with GET. It uses
 * the official MCP client library and nothing that belongs to one client or
 * one model: any program that speaks the protocol does the same.
 *
 * The signer must be running (`npx @withanchor/cli signer`), and the rule must allow
 * the seller. The server is given the settings file and nothing else from
 * this process's environment.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [envFile, url, maxAmount, intentId, bodyFile] = process.argv.slice(2);
if (!envFile || !url || !maxAmount) {
  console.error('usage: node examples/mcp-client.ts <env file> <url> <max amount> [<intent id> [<body file>]]');
  process.exit(2);
}
// With a body file the URL is called with POST and the file's text as the body. The body is part of the purchase.
const call = bodyFile ? { method: 'POST', body: readFileSync(bodyFile, 'utf8') } : {};
// Your name for this purchase. Run again with the same one and nothing is paid twice.
const intent = intentId ? { intent_id: intentId } : {};

const server = fileURLToPath(new URL('../packages/mcp/src/main.ts', import.meta.url));
const transport = new StdioClientTransport({ command: process.execPath, args: [`--env-file=${envFile}`, server] });
const client = new Client({ name: 'example-client', version: '0.0.1' });
await client.connect(transport);

/** A tool answers with one piece of text, which is JSON. */
const text = (result: unknown) => ((result as { content: Array<{ text: string }> }).content[0]?.text ?? '');

try {
  const { tools } = await client.listTools();
  console.log(`tools: ${tools.map((tool) => tool.name).join(', ')}`);

  const quote = await client.callTool({ name: 'quote', arguments: { url, ...call } });
  console.log(`quote: ${text(quote)}`);

  // A string, not a number: an amount never passes through a float.
  const paid = await client.callTool({ name: 'pay', arguments: { url, max_amount: maxAmount, ...intent, ...call } });
  console.log(`pay: ${text(paid)}`);
} finally {
  await client.close();
}
