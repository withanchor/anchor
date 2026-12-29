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
went through. We ran 200 payments through injected crashes and lost answers:

| | Paid twice | Paid with no record | Paid exactly once |
|---|---|---|---|
| **Anchor** | **0** | **0** | **200 of 200** |
| Retrying payer | 86 | 29 | 86 of 200 |

[How it was measured, and its limits](https://withanchor.dev/docs/benchmark/).

## Quickstart

On a test network, with test money. Two terminals, a few minutes.

```bash
npm install -g @withanchor/cli@beta

withanchor init     # a test wallet, a rule key and settings, in your own state folder
# a rule: 0.01 USDC a payment, 0.05 in all, for one day, to the test seller below
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x209693Bc6afc0C5328bA36FaF03C514EF312287C --expires-in 1d
withanchor signer   # leave it running in a second terminal

withanchor quote https://x402.org/protected              # what it costs and who is paid. Pays nothing
withanchor fetch https://x402.org/protected --max 0.01   # pay for it, inside the rule
```

Before you pay, put test USDC on the address `init` prints, at
https://faucet.circle.com (network Base Sepolia). Each of `init`,
`policy create` and `signer` asks for a passphrase you choose.
`quote` and `fetch` send a GET. For a seller that is called with POST, add
`--data '<the request body>'` to both.

`@beta` installs 0.2.0-beta.1, the version this quickstart is written for.
Without it npm installs 0.1.0, which keeps its settings in the folder you
run it in.

Every step, what you should see, and a seller of your own:
[the full quickstart](https://withanchor.dev/docs/quickstart/).

## Give it to your agent

Paste this into Claude Code, Codex, Cursor, Gemini CLI or another agent tool:

```text
set up https://withanchor.dev/SKILL.md
```

Or add the payment server yourself, from any folder:
`withanchor mcp install claude-code`, with your tool's id in place of
`claude-code`. [Agent setup](https://withanchor.dev/docs/agents/) lists every
tool.

## Status

Version 0.1.0. Early software, not audited. Selling an API is in beta, as
0.2.0-beta.1: `npx @withanchor/cli@beta sell init`
([Sell an API](https://withanchor.dev/docs/sell/)). It has been run on Base
Sepolia, and with real funds in the example below. From 0.2.0, [`sell setup`](https://withanchor.dev/docs/sell-setup/) does it in one run, and [`--real-funds`](https://withanchor.dev/docs/sell-real-funds/) makes a seller for real USDC from it.

- **Protocol:** x402. **Network:** Base, proven with a real payment. Others are
  configured and off by default. A second protocol, MPP, on a test network only: [the MPP adapter](https://withanchor.dev/docs/mpp/). From 0.2.0, [`withanchor setup`](https://withanchor.dev/docs/init/#everything-in-one-run) sets up both test networks.
- **Real funds:** up to 0.2.0-beta.1, capped in code at 0.10 USDC a payment and 2.00 in total. From 0.2.0, [the rule you sign](https://withanchor.dev/docs/caps/) is the only limit.
- **A lost answer and a refund**, in the beta: a seller on Anchor keeps a
  paid answer and sends it again, free, and `withanchor receipt` records a
  refund the chain shows, with `--ask-seller` or `--refund`. A lost answer
  was sent again once, on Base Sepolia; refunds have only run offline.
  [Commands](https://withanchor.dev/docs/reference/).

Payments on a blockchain are final. Read the
[risks and limits](https://withanchor.dev/docs/limits/) before using real funds.

## Examples

- **A paid social-data API**, live at
  [social.withanchor.dev](https://social.withanchor.dev): TikTok data
  sold at 0.01 USDC a request, with Anchor's seller in front of an
  existing API, and its receipts on the chain.
  [How it is built](https://withanchor.dev/docs/example-social/) ·
  [the code](https://github.com/withanchor/anchor-social).

## Documentation

All of it is at [withanchor.dev/docs](https://withanchor.dev/docs/), one short
page per topic, each with a Markdown copy for agents.

| | |
|---|---|
| [How it works](https://withanchor.dev/docs/how-it-works/) | The ledger, the states and recovery |
| [Spending rules](https://withanchor.dev/docs/rules/) | Writing and signing a rule |
| [The signer](https://withanchor.dev/docs/signer/) | What it protects against, and what it does not |
| [From plain code](https://withanchor.dev/docs/from-code/) | Paying with `@withanchor/fetch` |
| [Real funds](https://withanchor.dev/docs/mainnet/) | The networks, what limits a payment, and a first small one |
| [Compatibility](https://withanchor.dev/docs/compatibility/) | Which x402 sellers and buyers it was run against |
| [Reference](https://withanchor.dev/docs/reference/) | Commands, settings and packages |

## Contributing

Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) first.
Report a security problem privately, as [SECURITY.md](SECURITY.md) says.
Licensed under [Apache 2.0](LICENSE).
