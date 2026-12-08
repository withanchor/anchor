---
title: "Agents"
description: "The payment server, and the agent tools it works with."
---

Every agent tool that starts a local MCP server is given the same entry: a
command that starts the server with the project's settings file, and no
setting, key or passphrase. One command writes it into a tool's own
configuration, never replacing an `anchor` entry that differs unless you
type `replace`:

```bash
npx @withanchor/cli mcp install claude-code --print   # shows the change, makes none
npx @withanchor/cli mcp install claude-code           # makes it
```

Put your tool's id from the table below in place of `claude-code`, and run
it in the folder where `withanchor init` wrote the settings.

The entry runs `npx -y @withanchor/cli@0.1.0 mcp --env <settings file>`,
which works in the folder of the settings file whatever folder the tool
starts it in. Each tool has a page in [`docs/agents/`](https://github.com/withanchor/anchor/tree/main/docs/agents): the entry, where the
file is on Windows, macOS and Linux, how to see the tools, and a test
payment to ask for.

| Tool | Page | `mcp install` | Status |
|---|---|---|---|
| OpenAI Codex CLI | [codex.md](https://github.com/withanchor/anchor/blob/main/docs/agents/codex.md) | `codex` | documented |
| ChatGPT desktop app | [chatgpt-desktop.md](https://github.com/withanchor/anchor/blob/main/docs/agents/chatgpt-desktop.md) | `codex` | documented |
| Claude Code | [claude-code.md](https://github.com/withanchor/anchor/blob/main/docs/agents/claude-code.md) | `claude-code` | verified |
| Claude Desktop | [claude-desktop.md](https://github.com/withanchor/anchor/blob/main/docs/agents/claude-desktop.md) | `claude-desktop` | documented |
| Cursor | [cursor.md](https://github.com/withanchor/anchor/blob/main/docs/agents/cursor.md) | `cursor` | documented |
| VS Code with GitHub Copilot agent mode | [vscode.md](https://github.com/withanchor/anchor/blob/main/docs/agents/vscode.md) | `vscode` | documented |
| Windsurf | [windsurf.md](https://github.com/withanchor/anchor/blob/main/docs/agents/windsurf.md) | `windsurf` | documented |
| Cline | [cline.md](https://github.com/withanchor/anchor/blob/main/docs/agents/cline.md) | `cline` | documented |
| Gemini CLI | [gemini-cli.md](https://github.com/withanchor/anchor/blob/main/docs/agents/gemini-cli.md) | `gemini-cli` | documented |
| Antigravity | [antigravity.md](https://github.com/withanchor/anchor/blob/main/docs/agents/antigravity.md) | `antigravity` | documented |
| OpenCode | [opencode.md](https://github.com/withanchor/anchor/blob/main/docs/agents/opencode.md) | `opencode` | documented |
| OpenAI Agents SDK | [openai-agents.md](https://github.com/withanchor/anchor/blob/main/docs/agents/openai-agents.md) | in code | documented |
| Vercel AI SDK | [vercel-ai-sdk.md](https://github.com/withanchor/anchor/blob/main/docs/agents/vercel-ai-sdk.md) | in code | documented |
| LangChain and LangGraph | [langchain.md](https://github.com/withanchor/anchor/blob/main/docs/agents/langchain.md) | in code | documented |

"Verified" means a real session in that tool listed the tools and made a
test-network payment, recorded in [`docs/evidence/agents.json`](https://github.com/withanchor/anchor/blob/main/docs/evidence/agents.json); a test fails
if a tool is called verified without it. "Documented" means written from the
tool's documentation and not yet run. Claude Code is the one tool verified so
far.

Code that does not use MCP pays through the fetch wrapper instead, on the
test network: see [From plain code](/docs/reference/#from-plain-code). The tools themselves are under [The
payment server](/docs/limits/#the-payment-server).

## The payment server

`@withanchor/mcp` is a prototype server for MCP clients. An agent connected to
it gets three tools and nothing else:

| Tool | Input | What it does |
|---|---|---|
| `quote` | `url` | Reads the price of a paid URL. Pays nothing, signs nothing, records nothing |
| `read` | `reference`, and `offset` and `length` if wanted | Returns one piece of the response kept for a payment of this ledger, by the reference its `pay` answer gave: text as UTF-8, anything else as base64, with the size and sha256 of the whole and where the next piece starts. Pays nothing, signs nothing, asks no seller anything |
| `pay` | `url`, `max_amount`, and `intent_id` if wanted | Reads the price, and pays only if it is at most `max_amount` and the signed rule allows the recipient and the amount. Returns the payment's state, its reference, the content that was paid for, the intent and attempt, and whether asking again is safe |

`max_amount` is in whole tokens, as a decimal string such as `"0.05"`. A JSON
number is refused: an amount never passes through a float. The tools answer
in JSON text. `intent_id` names the purchase, as described in [One purchase,
many attempts](/docs/how-it-works/#one-purchase-many-attempts): 1 to 100 printable characters, no spaces, no `#`. One
`intent_id` is for one URL; given with another, nothing is paid.

**What was paid for is kept.** The whole paid response is written to disk as
it arrives, before `pay` answers, at `.anchor/responses/<payment
reference>.<ext>`: under the folder the server was started in on the test
network, beside the ledgers where funds are real. The name is the payment's
reference and an extension from a fixed list by content type (`.bin` for
anything not on it). No header the seller sends reaches the name, and a file
is never written over. The folder is git-ignored.

What `pay` says about the content:

| The body | The answer |
|---|---|
| Fits the inline limit (16 KiB by default) | `content` holds all of it, `truncated: false`, with `bytes`, `content_type`, `sha256` and `file` |
| Larger | No `content`. `truncated: true`, `bytes`, `content_type`, `sha256` of the whole body, `file`, and a `preview` of at most 512 bytes with a `preview_note` saying it is not the response |
| Larger than the ceiling (10 MiB by default) | Reading stops there. What arrived is kept. `incomplete: true` and `bytes_received`, no `bytes`; the hash is of what was kept |
| Stopped arriving part-way: the connection dropped, or the seller went quiet until the timeout | What arrived is kept, and described as above: `incomplete: true` and `bytes_received`. It is never returned as `content`, however small. If nothing arrived at all, the payment is reported as not delivered and no file is left |
| Could not be written to disk | `content_saved: false` and `save_error`. A small body is still returned whole; of a large one only the preview is left |

A cut piece of a body is never returned as if it were the response. The
ledger's delivery line records the size, the hash and whether it was all of
it, and none of the content. None of this touches the payment: its state is
what it would have been.

The server holds the signed rule and no key. The wallet key is held by a
separate signer (see [Spending rules and the signer](/docs/signer/)), and the server asks it for each
signature. The server does not hold the signing key either, has no tool that
shows, creates, changes or widens a rule, and refuses any input beyond what
the table above lists. It refuses to start if the rule is expired, edited, signed by
another key, older than a version already used, if it is told where the
signing key is, or if there is a wallet key in its environment. On start it
asks the chain about every payment an earlier run left open, and only then
serves. It asks again on a timer.

```bash
# You, at a terminal: sign a rule, then start the signer and leave it running.
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x000000000000000000000000000000000000dEaD --expires-in 1h
withanchor signer

# The server, from a clone of the repository. Its env file is its own, and has no key in it.
node --env-file=.env.server packages/mcp/src/main.ts
```

`.env.server` holds the settings in the table below and nothing else. It is
not `.env`: that file holds the test wallet's key for the example scripts,
and a server started from it does not start.

To try it against something, the local seller (`npm run seller`) has two
paid pages: `http://localhost:4021/report` at 0.01 test USDC and
`http://localhost:4021/premium` at 0.05. With the rule above the agent can
buy the first and is refused the second. Register the server with your MCP
client the way that client documents; it starts the command above itself.

Settings, from the environment (`.env.example` lists them):

| Variable | Meaning |
|---|---|
| `ANCHOR_NETWORK` | The network, by name: `base-sepolia` (the default), or one with real funds from the list under [Networks](/docs/mainnet/#networks). Anything else is refused at start |
| `ANCHOR_SIGNER_URL` | Where the signer listens. Default `http://127.0.0.1:4025`. Only `http://127.0.0.1:<port>` is accepted: the signer is on this machine |
| `POLICY_FILE` | The signed rule |
| `POLICY_PUBLIC_KEY_FILE` | The developer's public key |
| `LEDGER_PATH` | The ledger file on the test network. Default `mcp.ledger.jsonl`. Refused where funds are real: there the ledger is not a setting |
| `RPC_URL` | Chain RPC. Default the network's public endpoint. Its chain ID is checked before anything is read from it |
| `RECOVER_EVERY_SECONDS` | How often open payments are checked. Default 15 |
| `MAX_CONTENT_BYTES` | The largest paid response handed back inline. Default 16384. A larger one is kept in a file and described |
| `MAX_RESPONSE_BYTES` | The most of a paid response read and kept at all. Default 10485760. Reading stops there |

`EVM_PRIVATE_KEY` and `EVM_PRIVATE_KEY_MAINNET` are not settings of the
server. With either set it does not start, on any network.

To connect an MCP client, register a server that runs over standard input and
output with the command `node` and the arguments `--env-file=<path to the
settings file>` and `<path to packages/mcp/src/main.ts>`, both as whole
paths. [`docs/mcp-clients.md`](https://github.com/withanchor/anchor/blob/main/docs/mcp-clients.md) has the configuration for a client that reads a
JSON file (Cursor's `.cursor/mcp.json`, or `.mcp.json`), for one that is
configured from its command line, and a whole generic client in code
([`examples/mcp-client.ts`](https://github.com/withanchor/anchor/blob/main/examples/mcp-client.ts)). Nothing in the server is written for one client
or one model, and a test starts it from each of those and pays. Standard
output carries the protocol only; the server's log goes to standard error and
never contains a key.

The protocol layer is written out in [`packages/mcp/src/stdio.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/stdio.ts) and is not
taken from an SDK, so the server depends only on the engine, the adapter, the
signer's client and `viem`. The tests drive it with the official MCP client
SDK, which is a dev dependency.
