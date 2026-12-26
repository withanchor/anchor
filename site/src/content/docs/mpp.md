---
title: "The MPP adapter"
description: "Paying a seller over MPP on Tempo's test network: what is signed, who pays the fee, what is counted, and how the chain is asked what happened."
---

MPP, the Machine Payments Protocol, is a second way for a seller to ask to
be paid over HTTP. Anchor, the open-source payments engine, pays one kind of
MPP request: a charge on Tempo (`method="tempo"`, `intent="charge"`), in
OUSD.

**It is for a test network only.** The one Tempo network Anchor knows is
`tempo-moderato`, where OUSD is worth nothing. No Tempo network with real
funds is on the list, so nothing here can spend real money. The adapter
is in the beta since 0.2.0-beta.1: 0.2.0-beta.0 does not have it. Selling
this way is on [its own page](/docs/sell-mpp/).

The buyer signs one whole Tempo transaction, a transfer of the token to the
seller, and sends it to the seller in an `Authorization: Payment` header.
The seller puts it on the chain. So, as with [x402](/docs/x402/), the
engine's "provider" is the paid URL, and the adapter asks the **chain** what
happened, not the seller.

| Chain says | Engine state |
|---|---|
| A transfer from the wallet that carries the payment's nonce, in a transaction that succeeded | `completed` (verified) |
| No such transfer, the chain's own time is past the transaction's deadline, and every block the transaction could be in was read whole and does not hold it | `failed` (verified): it can never be included |
| Anything else | stays `unknown`; ask again later |

A receipt from the seller is the seller's claim and decides nothing. A log
search that finds no transfer does not prove there is none: only the blocks
themselves do.

After a crash it works as the x402 adapter does. The nonce is worked out
from the payment's reference, and the transaction's two times from when its
intent was recorded, so nothing is saved between signing and sending. The validity in force (60 seconds unless set otherwise) and the
paying wallet are on the ledger before anything is signed.

## Setting it up

`withanchor init` sets up Base Sepolia. For Tempo, a settings file of its
own needs:

- `ANCHOR_NETWORK=tempo-moderato`. One payment server pays on one network
  with one protocol: this one pays over MPP and nothing else.
- A ledger of its own (`LEDGER_PATH`). A ledger belongs to one network.
- A rule signed for the token: `withanchor policy create --asset OUSD`. A
  rule names one asset, so the rule for USDC does not cover it.
- The signer you already have, in a version that has this adapter. A
  keystore for test networks needs nothing new.

`withanchor quote <url> --network tempo-moderato` reads a price and pays
nothing. `withanchor fetch` and the payment server's `pay` pay with those
settings, a GET or a POST. `withanchor wallet --faucet` gets test OUSD.

## Who pays the network fee

On Tempo the fee is paid in the token, and the seller's request says who
pays it. That decides what is counted.

| The seller says | What can leave the wallet | What is counted |
|---|---|---|
| It pays the fee | The price | The price |
| Nothing, or that it does not | The price and the fee | The price and the most the fee can cost |

The most the fee can cost is fixed in the network list: 400,000 gas at the
highest fee the wallet offers, which is 0.000576 OUSD on the test network.
The fee is not known until the transaction is in a block, so its ceiling is
counted. That sum is what `quote` returns, with the ceiling on a line of
its own; what `--max` and the agent's `max_amount` must cover; what the
rule, an [approval](/docs/approval/) and the signer are asked about; and
what the ledger records.

So when the wallet pays the fee, the ledger's amount is the most that could
have left the wallet, not what did. In the one such payment on record,
0.010576 OUSD was counted and 0.010178 left the wallet. What the fee really
cost is recorded nowhere, `status` and `receipt` show the sum, and the
rule's total is used up by the sum.

If the network's fee is above what the wallet offers, the transaction is
not included, and the payment ends `failed` at its deadline with nothing
moved.

## What is refused

Before anything is signed:

- a request for anything but a Tempo charge in OUSD on the network of the
  settings;
- a recipient or an amount other than what was authorised for this payment;
- an amount split between recipients, an amount of zero, and a seller that
  takes only a transaction the buyer broadcasts itself;
- a request with under 20 seconds left to pay it in;
- any method but GET and POST.

The signer builds the transaction itself and signs none that would be
valid for longer than 300 seconds:
[a payment on Tempo](/docs/signer/#a-payment-on-tempo).

## After it is sent

Any answer but a receipt leaves the payment `unknown`, and so does no
answer. The chain alone settles it, and recovery asks the chain and sends
nothing.

When the wallet pays the fee, the seller is handed a whole signed
transaction. Whoever holds it can put it on the chain once, before its
deadline, and it pays the seller named in it. A seller that answers with an
error and sends it later has been paid: the payment ends `completed` with
nothing delivered.

**A lost answer is not sent again over MPP.** The identifier that lets an
Anchor seller [send a kept answer again](/docs/sell-redelivery/) belongs to
x402. If an answer is lost, the payment is on the chain and the ledger, and
the answer cannot be asked for again. `withanchor receipt --ask-seller` and
`--refund` say so for a payment on Tempo, and `withanchor send` sends no
transfer there.

## The memo is the seller's

A transfer on Tempo carries a memo of 32 bytes, and a recipient can use it
to tell which order or which customer a payment is for.

- **A seller's challenge may name the memo, and the buyer signs it.** The
  adapter and the signer check only that it is 32 bytes. When a challenge
  names none, the memo is worked out from the challenge itself, and the URL
  chooses that too.
- **Nothing shows it.** No rule, approval, quote or ledger line holds the
  memo, and the signer's journal does not either. A rule binds who is paid
  and how much, not which order or customer is credited.
- **So a shared address that credits by memo must not be in a rule.** If a
  rule lists an address shared among customers, such as an exchange's
  deposit address, any URL the agent is given can ask the wallet to pay
  that address with a memo of its own choosing. The rule is kept, and
  another person's account is credited. List only recipients that sell to
  whoever pays. [Spending rules](/docs/rules/) says the same of every rule.
- **A passed-on challenge is not stopped by any setting.** A URL can hand
  the wallet a real challenge that a listed seller gave to someone else,
  and the wallet then pays for that person's order.

## What has been run

On 25 December 2026, on Tempo's test network through the signer, each
payment of 0.01 test OUSD:

- `withanchor fetch` paid Anchor's own seller, the wallet paying the fee
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-sale.json)),
  and an `mppx` seller, which paid the fee
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-mppx-seller.json)).
- The payment server paid Anchor's seller in four cases, once each
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-payment-server.json)):
  plainly; with the answer lost; killed before any answer, the transaction
  then sent; and killed with it never sent. Three ended `completed`, the
  fourth `failed` after its deadline, and none was paid twice.

An `mppx` client has not paid Anchor's seller on a network.
[Compatibility over MPP](/docs/mpp-compatibility/) has the table, and what
has not been run.
