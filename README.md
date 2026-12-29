<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/anchor-wordmark-on-dark.svg">
    <img src="docs/assets/anchor-wordmark-on-light.svg" alt="anchor." width="260">
  </picture>
</p>

<p align="center">
  <strong>Open-source payments for AI agents.</strong><br>
  Give your agent a wallet and a spending rule. It pays for the APIs and services it needs, inside limits you set.
</p>

<p align="center">
  <a href="https://github.com/withanchor/anchor/actions"><img src="https://github.com/withanchor/anchor/actions/workflows/ci.yml/badge.svg" alt="checks"></a>
  <a href="https://www.npmjs.com/package/@withanchor/cli"><img src="https://img.shields.io/npm/v/@withanchor/cli?label=version" alt="version on npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="licence: Apache 2.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-brightgreen" alt="Node 22.18 or later">
</p>

<p align="center">
  <a href="https://withanchor.dev"><strong>Website</strong></a> ·
  <a href="https://withanchor.dev/docs/">Docs</a> ·
  <a href="https://withanchor.dev/docs/quickstart/">Quickstart</a> ·
  <a href="https://withanchor.dev/docs/agents/">Agent setup</a> ·
  <a href="https://withanchor.dev/docs/limits/">Risks</a>
</p>

---

Anchor, the open-source payments engine, lets your code and your AI agents pay
for APIs, data and services that charge per use. You sign a rule that says who
can be paid, how much and until when. Anchor pays in stablecoins, inside that
rule, and records every payment. It runs on your machine with your keys: no
account, no hosted service.

## Why Anchor

- **Rules you sign.** Who may be paid, amount per payment, total, expiry, and
  when to ask you first. An agent cannot change its own rule.
- **Your key stays out of reach.** A separate signer holds the wallet key and
  checks the rule before every signature.
- **It never pays twice.** Every payment is on disk before money moves. After a
  crash or a timeout, Anchor asks the chain what happened. It never re-sends.
- **Works where you work.** An MCP server for agent tools, a `fetch` for plain
  code, and the `withanchor` command.

## It never pays twice

When a payment times out, most payers retry, and pay twice if the first one
went through. I ran 200 payments through injected crashes and lost answers:

| | Paid twice | Paid with no record | Paid exactly once |
|---|---|---|---|
| **Anchor** | **0** | **0** | **200 of 200** |
| Retrying payer | 86 | 29 | 86 of 200 |

[How it was measured, and its limits](https://withanchor.dev/docs/benchmark/).

## Quickstart

One command and a few questions, on a test network, with test money:

```bash
npm install -g @withanchor/cli
withanchor setup                                                # a test wallet, your rules, the signer, your agent tool

withanchor quote https://test.withanchor.dev/hello              # what it costs and who is paid. Pays nothing
withanchor fetch https://test.withanchor.dev/hello --max 0.01   # pay for it, inside the rule
```

`setup` shows you each rule before you agree to it. Enter takes 0.01 a payment
and 0.50 in all, for 7 days, to any seller. You type one new passphrase, twice.
It fetches test money by itself, on Tempo's test network, and ends with your
first payment, to Anchor's own test seller.

Many other test sellers are paid in test USDC on Base Sepolia: put some on the
address `setup` shows, at https://faucet.circle.com. For a seller called with
POST, add `--data '<the request body>'` to both commands.

[The full quickstart](https://withanchor.dev/docs/quickstart/) ·
[upgrading from an earlier version](https://withanchor.dev/docs/setup/#upgrading)

## Give it to your agent

Paste this into Claude Code, Codex, Cursor, Gemini CLI or another agent tool:

```text
set up https://withanchor.dev/SKILL.md
```

`setup` offers to add Anchor to your agent tool. To do it later:
`withanchor mcp install claude-code`, or [another tool](https://withanchor.dev/docs/agents/).

## Status

Early software, not audited.

- **Protocol:** x402. **Network:** Base, proven with a real payment. Others are
  configured and off by default. A second protocol, MPP, runs on a test
  network only: [the MPP adapter](https://withanchor.dev/docs/mpp/).
- **Real funds:** from 0.2.0, [the rule you sign](https://withanchor.dev/docs/caps/)
  is the only limit. All that your rules allow can be lost, up to all the
  wallet holds. Earlier versions also stopped at 0.10 USDC a payment and 2.00
  in total. `withanchor setup --real-funds` makes a wallet for Base,
  and no payment has been made with one yet:
  [real funds](https://withanchor.dev/docs/mainnet/).
- **Selling an API** is new in 0.2.0: `npx @withanchor/cli sell setup` puts a
  price on an API you run ([Sell an API](https://withanchor.dev/docs/sell/)).
  Anchor's seller has sold on Base Sepolia, and for real USDC in the example
  below.
- **A lost answer and a refund:** a seller on Anchor sends a paid answer
  again, free. `withanchor receipt` records a refund the chain shows, with
  `--ask-seller` or `--refund`. Refunds have only run offline.
  [Commands](https://withanchor.dev/docs/reference/).

Payments on a blockchain are final. Read the
[risks and limits](https://withanchor.dev/docs/limits/) before using real funds.

## Examples

- **A paid social-data API**, live at
  [social.withanchor.dev](https://social.withanchor.dev): TikTok data sold at
  0.01 USDC a request, with Anchor's seller in front of an existing API.
  [How it is built](https://withanchor.dev/docs/example-social/) ·
  [the code](https://github.com/withanchor/anchor-social).

## Documentation

All of it is at [withanchor.dev/docs](https://withanchor.dev/docs/), one short
page per topic, each with a Markdown copy for agents.

| | |
|---|---|
| [How it works](https://withanchor.dev/docs/how-it-works/) | The ledger, the states and recovery |
| [What setup makes](https://withanchor.dev/docs/setup/) | The wallet, the rules and the files, and running it again |
| [Spending rules](https://withanchor.dev/docs/rules/) | Writing and signing a rule |
| [The signer](https://withanchor.dev/docs/signer/) | What it protects against, and what it does not |
| [From plain code](https://withanchor.dev/docs/from-code/) | Paying with `@withanchor/fetch` |
| [Real funds](https://withanchor.dev/docs/mainnet/) | A wallet on Base, the networks, and what limits a payment |
| [Compatibility](https://withanchor.dev/docs/compatibility/) | Which x402 sellers and buyers it was run against |
| [Reference](https://withanchor.dev/docs/reference/) | Commands, settings and packages |

## Contributing

Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) first.
Report a security problem privately, as [SECURITY.md](SECURITY.md) says.
Licensed under [Apache 2.0](LICENSE).
