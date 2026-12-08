<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/anchor-wordmark-on-dark.svg">
    <img src="docs/assets/anchor-wordmark-on-light.svg" alt="anchor." width="260">
  </picture>
</p>

<p align="center">
  <strong>Open-source payments for AI agents and apps.</strong><br>
  Give your agent a wallet and a spending rule. It pays for what it needs, inside limits you set.
</p>

<p align="center">
  <a href="https://github.com/withanchor/anchor/actions"><img src="https://github.com/withanchor/anchor/actions/workflows/ci.yml/badge.svg" alt="checks"></a>
  <a href="https://www.npmjs.com/package/@withanchor/cli"><img src="https://img.shields.io/npm/v/@withanchor/cli?label=version" alt="version on npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="licence: Apache 2.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-brightgreen" alt="Node 22.18 or later">
</p>

<p align="center">
  <a href="https://withanchor.dev/docs/">Docs</a> ·
  <a href="https://withanchor.dev/docs/quickstart/">Quickstart</a> ·
  <a href="https://withanchor.dev/docs/benchmark/">Benchmark</a> ·
  <a href="https://withanchor.dev/docs/limits/">Limits</a>
</p>

---

Anchor lets your code and your AI agents pay for things: APIs, data, compute
and other services that charge per use. You decide who can be paid, how much
and until when. Anchor does the paying, in stablecoins, and keeps a record of
every payment.

It runs on your machine, with your keys. There is no account to open and no
hosted service between you and your money.

## What you get

- **Agents that can pay.** An MCP server with three tools, `quote`, `pay` and
  `read`, for Claude Code, Codex, Cursor and other agent tools.
- **Payments from plain code.** A `fetch` wrapper that pays a URL when it asks.
- **Spending rules you sign.** Who can be paid, how much per payment, how much
  in total, until when, and when to ask a person first. An agent cannot change
  its own rule.
- **Your keys stay yours.** A separate signer holds the wallet key and checks
  the rule before every signature. The process that pays holds no key.
- **A record of everything.** Each payment is written to a ledger before money
  moves, with what was paid, to whom, and what came back.
- **It never pays twice.** After a crash or a timeout, Anchor checks the chain
  to find out what happened. It does not send again on a guess.

## Tested where payments break

When a payment times out, most payers retry. If the first one went through,
you have paid twice. We ran 200 payments through injected crashes and lost
answers, with Anchor and with a simple retrying payer:

| | Paid twice | Paid with no record | Purchases completed |
|---|---|---|---|
| **Anchor** | **0** | **0** | **200 of 200** |
| Retrying payer | 86 | 29 | 86 of 200 |

Faults were placed where they do damage, so this shows what a fault costs, not
how often one happens. [Method, live results and limits](https://withanchor.dev/docs/benchmark/).

## Quickstart

On a test network, with test money. A few minutes, and two terminals.

```bash
npm install -g @withanchor/cli

withanchor init     # a test wallet, a rule key and settings, in this folder
# a rule: 0.01 USDC a payment, 0.05 in all, for one day, to the test seller below
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x209693Bc6afc0C5328bA36FaF03C514EF312287C --expires-in 1d
withanchor signer   # leave it running in a second terminal

withanchor quote https://x402.org/protected              # what it costs and who is paid. Pays nothing
withanchor fetch https://x402.org/protected --max 0.01   # pay for it, inside the rule
```

`init` prints your test wallet's address: put test USDC on it at
https://faucet.circle.com, network Base Sepolia, before you pay. The seller is
the x402 project's own test page, which charges 0.01 test USDC. `init`,
`policy create` and `signer` each ask for a passphrase you choose.

To add it to an agent tool, in the same folder: `withanchor mcp install claude-code`,
or your tool's id in place of `claude-code` ([agent setup](https://withanchor.dev/docs/agents/)).

The [full quickstart](https://withanchor.dev/docs/quickstart/) has every step,
what you should see, and how to run a seller of your own.

## Use it with your agent

Anchor speaks MCP, so it works with Claude Code, Codex, Cursor and other
agent tools. See [agent setup](https://withanchor.dev/docs/agents/).

## Status

Version 0.1.0. Early software, not audited.

- **Networks:** Base is proven with a real payment. Others are configured and
  off by default.
- **Real funds are capped in code:** 0.10 USDC per payment, 2.00 USDC in total.
- **Protocol:** x402. More are planned.

Read the [risks and limits](https://withanchor.dev/docs/limits/) before using
real funds. You hold your own keys, and payments on a blockchain are final.

## Documentation

| | |
|---|---|
| [How it works](https://withanchor.dev/docs/how-it-works/) | The ledger, the states and recovery |
| [Spending rules](https://withanchor.dev/docs/rules/) | Writing and signing a rule |
| [The signer](https://withanchor.dev/docs/signer/) | What it protects against and what it does not |
| [Real funds](https://withanchor.dev/docs/mainnet/) | The networks, the caps, and the guide from a new wallet to one capped payment |
| [Reference](https://withanchor.dev/docs/reference/) | Commands, settings and packages |

## Contributing and security

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a
security problem privately, see [SECURITY.md](SECURITY.md).

## Licence

[Apache 2.0](LICENSE)
