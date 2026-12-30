---
title: "What setup makes"
description: "withanchor setup: what it asks, what it makes and where, running it again, and upgrading."
---

`withanchor setup` sets up Anchor, the open-source payments engine, on two
test networks: Base Sepolia, where sellers are paid over x402, and Tempo
Moderato, where they are paid over MPP. All of it is test money. The
[Quickstart](/docs/quickstart/) runs it and makes a payment.

```bash
withanchor setup
```

With `--real-funds` it is [another command](/docs/mainnet/), for real USDC on
Base. It pays nothing.

## What it asks

1. **Your rules.** It shows one for each network, and what the two allow
   together: up to 1.00, as it offers them. Enter takes both. `c` changes the
   terms, once for both. *Any seller* means that your agent can pay whatever
   address a paid URL names, up to the total.
2. **One new passphrase, twice.** You type it into the signer, the program
   that holds your wallet's key. On Windows that is a window of its own, named
   "Anchor signer"; paste there with a right click. Several random words from a
   password manager do well. **Nobody can recover it.**
3. **Your agent tool**, by its number, or none. It shows what it would add
   and where, and adds it when you press Enter.

Then it waits up to 15 minutes for test money. It asks Tempo's faucet itself.
For Base Sepolia it names the page, https://faucet.circle.com. Money on either
network ends the wait. Ctrl-C ends it too, and changes nothing else.

Last, it makes one payment, of never more than 0.01, to Anchor's own test
seller, https://test.withanchor.dev/hello. `--pay-url <url>` names something
else to buy. The payment is made once, however often you run `setup`. If the
money or the seller's answer does not come, the setup is done all the same,
and the last screen gives the command that pays later.

A script, a pipe or an agent cannot run it: the passphrase is typed by a
person, at a terminal.

## What it makes

All of it is in your own state folder: `%LOCALAPPDATA%\Anchor` on Windows,
`$XDG_STATE_HOME/anchor` or `~/.local/state/anchor` elsewhere. The last screen
names every file by its whole path.

| What | Where | What it is |
|---|---|---|
| Your wallet | `signer/wallet.keystore.json` | Its key, sealed under your passphrase |
| The rule key | `signer/rule-key.sealed.json` | It signs your rules. Sealed too |
| The signer's count | `signer/signatures.journal.jsonl` | Every signature the signer gave |
| Settings | `payments/test/settings.env` | Paths and the signer's address. No key |
| Your rules | `policy.json` and `policy.tempo-moderato.json`, beside the settings | Signed. Changing one by hand breaks its signature |
| The ledgers | `anchor.ledger.jsonl` and `tempo-moderato.ledger.jsonl`, beside them | Every payment. The two belong together: move or copy both |

The wallet has one address on both networks. The money on each is separate.
One purchase is paid from one of the two, never from both.

**Keep two things:** your passphrase, and a copy of `wallet.keystore.json`.

## The signer goes on running

The signer signs by itself whatever your rules allow. It runs until you stop
it or restart the computer.

```bash
withanchor signer        # start it again, after a restart
withanchor signer stop   # stop it
withanchor pause         # stop every payment, and leave it running
withanchor status        # how everything stands
```

## Running it again

Run `withanchor setup` again whenever it stopped. What is there is kept, and
the first payment is made once. When everything is there it asks nothing,
changes nothing, and shows the last screen again.

- **Another rule, or one seller more:** [`withanchor rule` and
  `withanchor allow`](/docs/change-rule/).
- **One network only, or the second one later:** `--network <name>`. See
  [Two test networks](/docs/two-networks/).
- **A passphrase for each key:** `--two-passphrases`, on the first run.
- **Answers as options:** every question has one. `withanchor setup` with a
  wrong option lists them. The passphrase has none.

## Upgrading

Nothing is converted. Your wallet, your rules, your settings and your ledgers
are used as they are, and what was bought is not paid again. This was checked
from 0.1.0, from the last pre-release of 0.2.0 and from 0.2.0, for settings
with one network.

1. Stop the signer that is running: `withanchor signer stop`, or Ctrl-C in the
   terminal where it runs.
2. Install the new version, and start the signer again: `withanchor signer`.
3. Run `withanchor mcp install <tool>` once more, and restart the tool. Its
   entry names the version it starts.

From 0.2.0 no limit in the code stands behind your rules. With a wallet for
real funds, read [What limits real funds](/docs/caps/) before you upgrade: the
signer asks you once to type that you know.

## The same by hand

`init`, `policy create` and `signer` are the parts `setup` runs, for one
network: [What init makes](/docs/init/), [Spending rules](/docs/rules/) and
[The signer](/docs/signer/). [With a seller of your own](/docs/own-seller/)
runs all of them in order.
