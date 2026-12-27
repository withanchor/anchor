---
title: "Commands"
description: "The repository scripts, the withanchor command, and the packages."
---

From a clone of the repository
(`git clone https://github.com/withanchor/anchor.git`). Needs Node 22.18 or
newer. The `npm run` scripts on this page are the repository's, and are
not there once the command is installed from npm.

```bash
npm install
npm test         # all offline
npm run demo     # the full flow against the mock provider, with a timeout and a restart
npm run typecheck
npm run bench    # the double-payment benchmark: offline, several minutes
```

`npm run bench:live` is the same benchmark on Base Sepolia. It needs `.env`
with a funded test wallet, and network access, and takes about 25 minutes.

`npm run ledger -- check <file>` reads a ledger file and says whether it is
sound: every line reads, every event is one the ledger would have written,
the last line is finished, and which payments are waiting for recovery. It
changes nothing. It exits 0 only when the file is clean; 1 means something is
wrong with the file, and 3 means the file is sound and payments in it need
recovery.

`withanchor` is the command line: `init`, `policy`, `signer`, `quote`,
`fetch`, `send`, `approve`, `status`, `wallet`, `receipt`, `alerts`, `pause`,
`resume`, `ledger`, `mcp` and `sell`; `withanchor --help` lists them. It is
the one command of `@withanchor/cli`, so
`npx @withanchor/cli <command>` runs it. `npm run withanchor --` is the same
thing, and so are the older
`npm run policy --`, `npm run signer --` and `npm run ledger --`.

`withanchor status` shows how things stand, on one screen: the rule in force
and when it ends, what is spent and left under it by the ledger's count
([the signer keeps its own](/docs/rules/#what-is-left)), payments that are
open or waiting for your approval, whether the signer answers and whether
it is paused, what the wallet holds, and where alerts go. What only
you can put right is said, with the command.
It only reads: nothing is written, signed, sent or recovered.

`withanchor wallet` says whether the wallet
[needs a refill](/docs/init/#topping-up-the-wallet), and where one is sent.

`withanchor alerts` says where alerts are sent, and `withanchor alerts test`
sends one now. Alerts are a line in the settings file,
[`ANCHOR_ALERT_WEBHOOK`](/docs/payment-server/#alerts).

`withanchor send <address> <amount>` sends tokens to an address, with
nothing bought. The address must be on the rule's list, also under a rule
that may pay [any seller](/docs/rules/#any-seller), and the amount within
its limits; the signer checks again. `--label <text>` records what the transfer is for, and
`--intent <name>` names it: one name is one transfer, however often the
command is run. Without a name, running it again while a transfer is open
sends nothing, and running it again after that one is confirmed sends
another. It asks the chain before it ends. Exit 0 means sent and confirmed;
1, not sent; 3, the money moved or may have, and the chain has not confirmed
it. The payment server has no tool for it. See
[transfers](/docs/x402/#transfers) for how one is sent and which facilitator
sends it.

Where funds are real, `send` has the guards the payment server has there:
the hard caps, one total across those networks, the ledger of the network
in the folder for real funds, and reads at the finalised block. A transfer
there must have a name, `--intent`. The chain's answer comes minutes later,
so the first run usually ends with exit 3: run it again with the same name,
and it sends nothing and says what the chain shows. The wallet, the rule
and the settings are those of
[the guide for real funds](https://github.com/withanchor/anchor/blob/main/docs/mainnet.md).
One transfer of real funds is on record, in
[the evidence](https://github.com/withanchor/anchor/blob/main/docs/evidence/transfers.json).

`withanchor signer` starts the signer, which goes on when its terminal is
closed; `--here` keeps it in the terminal. `withanchor signer stop` ends it:
exit 0 means it has ended, or none was running. See
[the signer](/docs/signer/#it-goes-on-when-the-terminal-closes).

`withanchor pause` stops every payment at once, and `withanchor resume`
lets them go on. See [the signer](/docs/signer/#stopping-every-payment).

`withanchor fetch <url> --max <amount>` pays for a URL, on a test network,
and prints what it bought. Exit 0 means the content is here; 1, it is not
and nothing was paid; 3, it is not here and the money moved or may have.
After exit 3, do not pay again. `--data <text>` makes it a POST with that
body, as it does for `withanchor quote`. `--intent <name>` names the purchase: run
again with the same name and URL, nothing is paid a second time, and what
was bought is printed. Without a name the purchase is the URL at its price,
and a run after that payment completed buys it again. So a purchase meant
to be paid once must be named with `--intent`.

When the seller's answer to a paid request is lost on the way, `fetch`
takes one more look before it ends: it asks the chain about the payment,
and asks a seller that keeps paid answers for the answer again, free. If
the answer comes, the command prints it and ends with exit 0, and says how
the payment stands: confirmed on the chain, or sent and not confirmed yet.
An answer does not settle a payment the chain has not shown. If the answer
does not come, the command prints no content and ends with exit 3. Do not
pay again: run the same command again with the same `--intent`, and it
pays nothing and prints the content once it is here. This has run once on
a real network: one purchase on Base Sepolia, a test network, against
Anchor's own seller through x402.org's facilitator, with the answer cut off
on its way
([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/redelivery.json)).
The chain showed that payment at once; an answer handed over while the
chain has not shown the payment is tested offline only. Sellers that keep
answers are described under [a lost answer](/docs/sell-redelivery/).

If the seller says it is still confirming the payment, the command says so,
and when to ask again: see [Responses](/docs/responses/).

`withanchor receipt <payment>` prints a receipt for one payment the chain
confirmed, named by its id or its transaction: who was paid, what was
bought, how much, when, whether it was delivered, and a refund when the
ledger records one. By itself it only reads. Two options record a refund,
and neither pays or signs anything. `--ask-seller` asks the seller whether
it refunded the payment and for nothing else: only an Anchor seller is
asked, and only for a payment that carried an identifier.
`--refund <transaction>` checks a transaction you name, and is the only
way for any other payment. Either way the chain is read at its finalised
block, and a refund is recorded only when it shows exactly what was paid
coming back to the address that paid, after the payment. The receipt says
who sent it. A refund gives nothing back to the rule's budget. While a
payment server holds the ledger, the receipt shows the refund and says it
was not recorded. Exit 0 is a receipt, also when the seller speaks of no
refund; 1, no receipt, or the transaction is not a refund of this payment,
or the seller was not asked or did not say; 3, not yet: the chain has not
confirmed the payment or cannot show the refund, or the seller could not
be reached or names no transaction. Ask again later.

`withanchor sell` puts a price on an API you run: see
[Sell an API](/docs/sell/), and the pages from
[Prices and the order of work](/docs/sell-pricing/) on.

Before a payment is signed, the wallet's balance is read from the chain. A
wallet that holds less than the price is refused there, with what it holds
and what was asked; nothing is signed, and the payment ends `failed` with no
money moved. If the balance cannot be read in time, the payment goes on as
it did before there was a check.

`@withanchor/core` has no runtime dependencies. `@withanchor/x402` depends on
`viem` for signing and chain reads, and on `undici` to reach a seller on a new
connection for every request: a pooled connection the seller is closing at
that moment would lose a paid request's answer, and leave its payment
`unknown` for minutes. The official x402 and Express packages are
dev dependencies, used by the tests and the local seller.
