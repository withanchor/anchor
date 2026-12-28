---
title: "Refunds"
description: "Paying a buyer back with sell refund: what it needs, what it records, and what the buyer sees."
---

A payment on a chain cannot be reversed, so a refund is a new transfer,
made by a person. Anchor, the open-source payments engine, never decides
who is owed one. It sends the money once, and records the refund only when
the chain shows it. The seller is the one [Sell an API](/docs/sell/) sets
up.

```bash
npx @withanchor/cli@beta sell refund sale_YourSaleId
```

A sale is named by its id or by its transaction, as `sell earnings` and
`sell receipt` show them. The command shows the amount, the buyer's
address, the network, what was bought and whether it was delivered, and
says so if the refund window you state has passed; that does not stop it.
It goes on only when you type `refund`. It needs a person at a terminal:
no option, variable or input says yes for them.

A refund is everything the sale received, to the address that paid. There
are no partial refunds.

| The sale | |
|---|---|
| Confirmed by the chain | Can be refunded, delivered or not |
| Refused or cancelled, and paid anyway | Can be refunded |
| Still being settled or confirmed | Refused for now |
| No money arrived, not in the ledger, or already refunded | Refused, with the reason |

## What it needs

The transfer is made by [`send`](/docs/reference/), from the wallet your
signer holds, with every check `send` has. So it needs what `send` needs:

- **The signer, running**, and the payment settings that reach it.
  `--env` or `--profile` name those settings. `--wait` says how many
  seconds to keep asking the chain, from 0 to 600.
- **A rule that names the buyer.** Money leaves a wallet only for an
  address on a rule its owner signed, and a buyer's address is not on
  yours. When no rule allows the refund, the command stops before anything
  is recorded and prints the `policy create` line to run: that address,
  that amount, one hour, with `--replace` when a rule is in force. Signing
  it replaces the rule those settings have. To leave your everyday rule as
  it is, give refunds a profile of their own, made with
  `npx @withanchor/cli@beta init --profile refunds`.
- **The payment ledger to itself.** A payment server on the same settings
  holds the ledger while it runs: stop it, refund, and start it again.

Where funds are real, [the rule is the only limit](/docs/caps/) on a refund,
as on any transfer: it must list the buyer and allow the whole amount in one
payment. The betas also stop at 0.10 USDC a transfer; above that, use
`--sent`, below.

## It is sent once

Before anything is sent, a refund file for the sale is written in the
folder `sales.refunds` beside the sales ledger. From that moment the proxy
answers a buyer that asks again for that sale's answer with 410 `refunded`,
and does not send the kept answer.

The transfer has a name, `refund-` and the sale's id, and one name is one
transfer however often the command is run. Run again after a crash, it
asks the chain what became of the first, and sends nothing while that
transfer is open or once it is done. It refuses to go on from another
wallet or another ledger than the file names.

## Exit codes

| Exit | It means |
|---|---|
| 0 | The refund was sent and the chain confirms it; or it was recorded; or it was cancelled |
| 1 | Nothing was sent, recorded or removed, and the reason is said |
| 2 | The command could not be used: no person at a terminal, or its options |
| 3 | The refund may have been sent and the chain has not confirmed it. Run it again later, and do not send it any other way |

## A refund you made yourself

The wallet may not be on this machine, or you may not want to sign a rule for the amount.
Then pay the buyer back with any wallet and record it: the same command
with `--sent` and the transaction's hash. It sends nothing, and takes no
payment settings. It asks you to type `refund`, and writes the refund file
only when the chain, at its finalised block, shows that transaction paying
the whole amount to the buyer after the sale. If the chain has no receipt
for it there yet, it exits 3: run it again later.

## Giving up a refund that was started

The same command with `--cancel` removes the refund file, so that a refund
that was started and never made does not hold the buyer's answer back. It
asks you to type `cancel`. It is refused once anything was or may have
been sent: it works only when the ledger named in the file shows no
transfer for the refund, or only ones the chain showed were never made.
For a refund recorded with `--sent`, it works only when the chain shows
that transaction is not the refund.

## When the ledger shows it

The command only reads the sales ledger. The running proxy is its one
writer. When it starts, and on each pass of its confirmer, a minute apart,
the proxy reads each refund file and does not trust it. It reads the chain
at its finalised block and must find a transfer of exactly that amount, in
that token, to that buyer, in a transaction not used for another refund or
for a sale. Only then does it write `refund_sent` and `refunded`.

Until then `sell earnings` and `sell receipt` show the refund as started
and not confirmed, and take nothing off for it. On Base the finalised block
trails the newest by minutes. A proxy that is not running records nothing
until it next starts.

## What the buyer sees

Nothing is sent to the buyer but the money. A buyer on Anchor finds out in
one of three ways, and in each it reads the chain itself before it records
anything:

- its payment server, when it asks again for an answer that did not arrive
  and is told `refunded`;
- `receipt` with `--ask-seller`, which asks your proxy for the sale's
  status only, and only for a payment that carried an identifier;
- `receipt` with `--refund` and a transaction you tell them.

The buyer's receipt then says who sent the refund: the address that was
paid, or another. A refund made by `sell refund` comes from the signer's
wallet, which may not be the address you are paid at, and the receipt says
so.

**A refund gives nothing back to a buyer's budget.** What the buyer's rule
has spent stays spent.

## Before the first refund

A ledger that holds a refund has lines an older Anchor does not know. An
older version stops with an error on such a ledger; it does not misread
it. Upgrade every program that opens a ledger before the first refund is
recorded.

No refund has been made through a real signer, a real facilitator and a
real chain yet: see [the seller's limits](/docs/sell-limits/).
