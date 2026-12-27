# Connecting an MCP client

The payment server speaks the Model Context Protocol over standard input and
output. Any client that can start a stdio server can use it. Nothing in the
server is written for one client or one model: it answers `initialize`,
`ping`, `tools/list` and `tools/call`, and offers three tools, `quote`, `pay` and
`read`.

What a client has to be told is one command:

```
node --env-file=/path/to/project/.env /path/to/anchor/packages/mcp/src/main.ts
```

- `/path/to/project/.env` is your settings file. `npx @withanchor/cli@beta init`
  keeps it in your own state folder (`mcp install --print` names it), or in
  the project with `init --env .env`. It holds whole paths, so the server
  finds its rule and its ledger whatever folder the client starts it in.
- `/path/to/anchor` is where this repository is.

Use whole paths for both. A client starts the server in a folder of its own
choosing.

The same server is started by the command line tool, which needs no copy of
this repository:

```
npx -y @withanchor/cli@0.2.0-beta.1 mcp --env /path/to/project/.env
```

It works in the folder the settings file is in, whatever folder the client
starts it in, so the ledger and the paid responses stay beside the settings.
That version is the beta, under npm's `beta` tag; plain `npx @withanchor/cli`
runs 0.1.0. `npx @withanchor/cli@beta mcp install <tool>` writes this entry
into one agent tool's configuration, and `--print` shows it without writing it:
[docs/agents/](agents/README.md) has one page for each tool.

Before the server can pay, three things are done by a person at a terminal,
and none of them by the client: `npx @withanchor/cli@beta init`,
`npx @withanchor/cli@beta policy create ...`, and
`npx @withanchor/cli@beta signer`,
which is left running. Without a signer the server still starts and `quote`
still works; `pay` answers `not_paid` and says why.

## A client configured with a JSON file

Many clients read a list of servers from a JSON file with an `mcpServers`
key. Cursor reads `.cursor/mcp.json` in the project, or `~/.cursor/mcp.json`
for every project. Others read the same shape from `.mcp.json` at the root of
the project.

```json
{
  "mcpServers": {
    "anchor": {
      "command": "node",
      "args": ["--env-file=/path/to/project/.env", "/path/to/anchor/packages/mcp/src/main.ts"]
    }
  }
}
```

Do not add a wallet key to an `env` block here, or anywhere else the server
can read: with `EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET` in its
environment the server does not start. The same holds if the client hands
its own environment to the server and one of those is set there.

## A client configured from its command line

Clients that add servers with a command take the same command after `--`:

```bash
your-client mcp add anchor -- node --env-file=/path/to/project/.env /path/to/anchor/packages/mcp/src/main.ts
```

`your-client` stands for the client's own command.

## A generic client, in code

`examples/mcp-client.ts` is a whole client, written with the official MCP
client library and nothing else:

```bash
node examples/mcp-client.ts /path/to/project/.env http://localhost:4021/report 0.01
node examples/mcp-client.ts /path/to/project/.env http://localhost:4021/ask 0.01 ask-1 question.json
```

The second names the purchase `ask-1` and sends a POST with the text of
`question.json` as its body. Run again with the same name, it pays nothing
more.

```ts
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
```

## What the client sees

| Call | Answer |
|---|---|
| `tools/list` | `quote`, `pay` and `read`, each with a JSON schema that takes no extra property |
| `quote` with `url` | JSON text: the price, who would be paid, the network. Nothing is paid, signed or recorded |
| `pay` with `url`, `max_amount`, and `intent_id` if wanted | JSON text: the payment's `state`, its `reference`, the content when it arrived, the `intent_id` and `attempt`, and `ask_again`. `max_amount` is a decimal string such as `"0.05"`; a JSON number is refused |

`isError` is true on a `pay` answer whenever the content did not arrive, so a
client that only looks at that flag does not take a refusal for a purchase.
The `state` says which it was, and `ask_again` whether calling `pay` again is
safe: `safe` (no money moved), `check-status` (money may have moved: a call
for the same purchase sends nothing and says how it stands) or `done`, with
the same in plain words in `ask_again_note`. A purchase is the `intent_id`
when one is given, otherwise the URL at its price; see [One purchase, many
attempts](https://withanchor.dev/docs/attempts/).

When a payment went through and its content did not arrive, the server asks
the seller for it again by itself, free, where the seller keeps paid
answers. A `pay` call for the same purchase returns the content once it has
come, and so does `read`. A `pay` answer with `"earlier_payment": true` is
the content of an earlier payment for the same URL, recipient and price,
with that payment's `reference` and `paid_at`: nothing was paid by that
call. See [The payment server](https://withanchor.dev/docs/payment-server/).

The server writes its log to standard error. It never holds a key, and no
answer or log line contains one.

## Two sessions on one ledger

A ledger has one writer at a time. The payment server holds a lock file
beside it, `<ledger>.lock`, from the moment it starts until it stops. Most
clients start a server for each session, so a second session with the same
settings finds the ledger held.

The second server starts all the same. It answers `quote` and `read`,
including `read` for what the first one paid for. `pay` answers `not_paid`,
with `ask_again: "safe"` and a reason that says another payment server has
the ledger; nothing is signed or recorded. At the first `pay` after the other
server has stopped, the second becomes the writer: it reads the whole ledger,
so a purchase the first one made is not made again, and then pays as usual.

If a server stops without closing its ledger (the process was killed, the
machine lost power), the lock file stays. On a test network the next writer
takes it over when it can see that the process that held it is gone. On a
network with real funds it never does: the server's log says who held the
lock and since when, and a person checks that nothing else is writing the
ledger and removes the file. `pay` tells the agent only that a person is
needed.

With settings for two test networks a server holds both ledgers or neither.
If another program holds one of them, `pay` pays nothing on either network
and says which ledger it is. A small file beside each, `<ledger>.pair`, names
the other, so that no program with settings for one network pays from either.
An older version of Anchor does not look for that file: never start one on
these ledgers. Move or copy both ledgers with their `.pair` files.

## What is tested

`packages/mcp/test/generic-client.test.ts` starts the server from the JSON
block and from the command line above, exactly as they are written here with
the two paths filled in, in a project made by `withanchor init`. It lists the
tools, asks a price and pays with the official client library, and runs
`examples/mcp-client.ts`. It also checks that the code block above is that
file, and that no tool name, description or instruction names a model or a
vendor. The seller is local, and the facilitator and the chain are fakes.
