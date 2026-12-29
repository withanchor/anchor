---
title: "The payment server"
description: "The MCP server: its three tools, how it starts, and its settings."
---

`@withanchor/mcp` is the server of Anchor, the open-source payments engine, for
MCP clients. An agent connected to it gets three tools:

| Tool | Input | What it does |
|---|---|---|
| `quote` | `url`; `method`, `body`, `content_type` for a POST | Reads the price of a paid URL. Pays nothing, signs nothing, records nothing |
| `read` | `reference`, and `offset` and `length` if wanted | Returns one piece of the response kept for a payment of this ledger, by the reference its `pay` answer gave: text as UTF-8, anything else as base64, with the size and sha256 of the whole and where the next piece starts. Pays nothing and signs nothing. For a payment whose response did not arrive, it has the seller asked for it again, free |
| `pay` | `url`, `max_amount`, `intent_id` if wanted; the same three for a POST | Reads the price, and pays only if it is at most `max_amount` and the signed rule allows the recipient and the amount. Returns the payment's state, its reference, the content that was paid for, the intent and attempt, and whether asking again is safe. What only you can put right ends its `note`, with the command |

`max_amount` is in whole tokens, as a decimal string such as `"0.05"`. A JSON
number is refused: an amount never passes through a float. The tools answer
in JSON text. `intent_id` names the purchase, as in [One purchase,
many attempts](/docs/attempts/): 1 to 100 printable characters, no spaces, no `#`. One
`intent_id` is for one request ([a POST](/docs/attempts/)); given with another, nothing is paid.

The server holds the signed rule and no key. The wallet key is held by a
separate [signer](/docs/signer/), and the server asks it for each
signature. The server does not hold the signing key either, has no tool that
shows, creates, changes or widens a rule, and refuses any input beyond what
the table above lists. It refuses to start if the rule is expired, edited, signed by
another key, older than a version already used, if it is told where the
signing key is, or if there is a wallet key in its environment. [A new
rule needs no restart](/docs/change-rule/). On start it
asks the chain about every open payment, and only then
serves. It asks again on a timer.

A paid response can be lost on the way back. Where the seller keeps paid
answers, which it says in its price, the server asks for the lost one again
by itself: at once, then after about 1, 5, 15 and 60 minutes, and whenever
the agent asks about that payment again. Asking again pays nothing and
signs nothing. It stops when the response comes, when the seller says it no
longer has it, or when the time the seller keeps answers has passed: 24
hours unless the seller says otherwise. The agent gets the response by
calling `pay` again with the same `intent_id`, or with `read`. If it calls
`pay` with no `intent_id` for the same URL at the same price within 24
hours, the lost response is asked for first: if it comes, the answer has
`"earlier_payment": true` with that payment's `reference` and `paid_at`, and
nothing is paid. It is what the seller kept then, so it may be up to 24
hours old. A seller that does not keep paid answers is not asked, and a
second `pay` there pays again, as before.

```bash
# You, at a terminal: make the server's settings file, sign a rule, then start the signer and leave it running.
withanchor init --env .env.server
withanchor policy create --env .env.server --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x000000000000000000000000000000000000dEaD --expires-in 1h
withanchor signer

# The server, from a clone of the repository. Its env file is its own, and has no key in it.
node --env-file=.env.server packages/mcp/src/main.ts
```

`.env.server` holds the settings in the table below and nothing else. In a
clone it is not `.env`: there that file holds the test wallet's key for the
example scripts, and a server started from it does not start. (The settings
`withanchor init` writes hold no key; they are in your own state folder, and
`withanchor mcp` finds them from any folder.)

To try it, the local seller (`npm run seller`) has two
paid pages: `http://localhost:4021/report` at 0.01 test USDC and
`http://localhost:4021/premium` at 0.05. With the rule above the agent can
buy the first and is refused the second. Register the server with your MCP
client the way that client documents; it starts the command above itself.

Settings, from the environment (`.env.example` lists them):

| Variable | Meaning |
|---|---|
| `ANCHOR_NETWORK` | The network, by name: `base-sepolia` (the default), `tempo-moderato` (Tempo's test network, over MPP), or one with real funds from the list under [Networks](/docs/mainnet/#networks). Anything else is refused at start |
| `ANCHOR_SIGNER_URL` | Where the signer listens. Default `http://127.0.0.1:4025`. Only `http://127.0.0.1:<port>` is accepted |
| `POLICY_FILE` | The signed rule |
| `POLICY_PUBLIC_KEY_FILE` | The developer's public key |
| `LEDGER_PATH` | The ledger file on the test network. Default `mcp.ledger.jsonl`. Refused where funds are real: there the ledger is not a setting |
| `RPC_URL` | Chain RPC. Default the network's public endpoint. Its chain ID is checked before anything is read from it |
| `RECOVER_EVERY_SECONDS` | How often open payments are checked. Default 15 |
| `MAX_CONTENT_BYTES` | The largest paid response handed back inline. Default 16384. A larger one is kept in a file and described |
| `MAX_RESPONSE_BYTES` | The most of a paid response read and kept. Default 10485760. Reading stops there |
| `ANCHOR_ALERT_WEBHOOK` | Optional. A webhook that is told what a person would want to know. See [Alerts](#alerts) |
| `ANCHOR_SECOND_...` | Optional. [A second test network](/docs/two-networks/#by-hand) |
| `ANCHOR_REFILL_BELOW` | Optional. See [topping up](/docs/init/#topping-up-the-wallet) |

`EVM_PRIVATE_KEY` and `EVM_PRIVATE_KEY_MAINNET` are not settings of the
server. With either set it does not start.

## Alerts

<span class="new-tag">New in 0.2.0</span>

With `ANCHOR_ALERT_WEBHOOK` set, the payment server and `@withanchor/fetch`
send one HTTP POST of JSON to that URL when:

- a payment is refused by the rule;
- a payment waits for your approval, with the command that approves it;
- a payment fails, or its outcome is not known, and again when the chain
  has said what became of it;
- spending under the rule passes 50%, 80% and 100% of its total;
- the wallet [runs low](/docs/init/#topping-up-the-wallet).

The body has `text` and `content`, the same sentence, so a Slack or
Discord incoming webhook shows it as it comes. The rest is for a program:
`event`, `at`, `network`, `real_funds`, and the payment or the budget.

An alert is never in the path of a payment. It is sent after the ledger has
the facts, nothing waits for it, and it is tried twice, then given up
on. The ledger is the record; an alert that did not arrive changes nothing.

It carries the payment's id and state, the price, the recipient, the reason,
and the URL paid for without its query string. Never a key, a signature or
what was bought. The webhook must be `https`, or `http` on this machine. The URL is usually
a secret, so it is never logged or printed whole;
`npx @withanchor/cli alerts` shows only its host, and
`npx @withanchor/cli alerts test` sends one alert to try it.

To connect an MCP client, register a server that runs over standard input and
output with the command `node` and the arguments `--env-file=<path to the
settings file>` and `<path to packages/mcp/src/main.ts>`, both as whole
paths. [`docs/mcp-clients.md`](https://github.com/withanchor/anchor/blob/main/docs/mcp-clients.md) has the configuration for a client that reads a
JSON file (Cursor's `.cursor/mcp.json`, or `.mcp.json`), for one
configured from its command line, and a whole generic client in code
([`examples/mcp-client.ts`](https://github.com/withanchor/anchor/blob/main/examples/mcp-client.ts)). Nothing in it is written for one client or model,
and a test starts it from each and pays. Standard
output carries the protocol only; the server's log goes to standard error and
never contains a key.

The protocol layer is in [`packages/mcp/src/stdio.ts`](https://github.com/withanchor/anchor/blob/main/packages/mcp/src/stdio.ts) and not
taken from an SDK, so the server depends only on the engine, the adapter, the
signer's client and `viem`. The tests drive it with the official MCP client
SDK, a dev dependency.
