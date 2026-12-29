---
title: "Two test networks"
description: "One payment server on Base Sepolia and Tempo Moderato: setting both up, adding the second later, and two ledgers that belong together."
---

Anchor, the open-source payments engine, can pay on two test networks from one
payment server: over x402 on
Base Sepolia and over MPP on Tempo Moderato. The wallet's address, the signer
and the settings file are one. The rule, the ledger and the money are each
network's own. One purchase is paid from one of the two wallets, never from
both, and a purchase that failed on one is not tried on the other. This is
for test networks only.

`withanchor setup` sets up both: see the [Quickstart](/docs/quickstart/).
`withanchor setup --network base-sepolia` sets up that network only, and
`--network tempo-moderato` the other.

## Adding the second one

To add the second network to a setup for one, name it:

```bash
withanchor setup --network tempo-moderato
```

You sign one rule. Then these lines are added to the end of
`payments/test/settings.env`, and nothing else in that file changes:

```bash
ANCHOR_SECOND_NETWORK=tempo-moderato
ANCHOR_SECOND_POLICY_FILE=<whole path>/policy.tempo-moderato.json
ANCHOR_SECOND_LEDGER_PATH=<whole path>/tempo-moderato.ledger.jsonl
```

They are written last. If the command stops before that, the setup for one
network works as before, and the same command goes on from there. Restart
your agent tool afterwards: a payment server that is running goes on with
one network until then. An entry that an earlier version of Anchor wrote
starts that earlier version, which knows one network only. Put it right
before the restart, with `withanchor mcp install <tool>`.

If you have a profile named `tempo-moderato`, its rule and its ledger are
used, because that ledger knows what was paid and what is open. It must have
the same wallet and the same rule key. If it has not, nothing is changed and
the command says why. Its own settings file is left. Remove an agent tool
entry that uses it: the two servers cannot run at one moment.

## By hand

In settings you wrote yourself, add the three lines, naming a ledger
that does not exist yet or the one you have for that network, and sign its
rule with
`withanchor policy create --network tempo-moderato --asset OUSD` and its
limits. In a git project, run `withanchor init` once more there, or add
`*.ledger.jsonl.pair*` to `.gitignore`.

| Setting | Meaning |
|---|---|
| `ANCHOR_SECOND_NETWORK` | `base-sepolia` or `tempo-moderato`, the one that `ANCHOR_NETWORK` does not name |
| `ANCHOR_SECOND_POLICY_FILE` | That network's signed rule. The public key is the same for both |
| `ANCHOR_SECOND_LEDGER_PATH` | That network's ledger |
| `ANCHOR_SECOND_RPC_URL` | Optional. As `RPC_URL`, for that network |
| `ANCHOR_SECOND_REFILL_BELOW` | Optional. As `ANCHOR_REFILL_BELOW`, for that network |

## Commands

A command that is about one of the two takes `--network <name>`:

| Command | With `--network` | Without it |
|---|---|---|
| `setup` | sets up that network, adds it to a setup for the other, or signs that rule | both |
| `rule`, `allow` | signs that rule | both, after one passphrase |
| `policy create`, `policy show` | that rule | the first network in the settings |
| `status`, `wallet` | that network | both |
| `approve`, `receipt` | looks in that ledger | looks in both, and asks if both have the payment |
| `quote` | that network, which may be one with real funds | both test networks |

`fetch` and the payment server's `pay` take no network: they pay from one of
the two wallets, and say from which. `send` pays on Base.

## Two ledgers that belong together

Once a server has held two ledgers together, a file `<ledger>.pair` beside
each names the other. A program with settings for one network then refuses to
pay from either: it could pay a second time for what the other ledger holds.
Three things cannot be stopped from inside, so they are yours to keep:

- **Never start an older version of Anchor on these ledgers**, 0.1.0 and the
  0.2.0 betas included. It does not look for the `.pair` file.
- **Never point settings for one network at one of them** in a place where
  its `.pair` file is not beside it.
- **Move or copy both ledgers, each with its `.pair` file**, and keep them as
  they were to each other: each file says where the other ledger is.
