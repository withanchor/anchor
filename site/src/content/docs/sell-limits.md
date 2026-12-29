---
title: "The seller's limits"
description: "What selling with Anchor has not been shown to do, what it rests on, and what is not built."
---

Anchor, the open-source payments engine, is early software, and selling is
its newest part. This page is what a seller should know before trusting the proxy
that [Sell an API](/docs/sell/) starts. The buyer's side has pages of its
own, from [Risks](/docs/limits/) on.

## Not run for real yet

The proxy has sold on Base Sepolia, and for real funds in
[one example](/docs/example-social/). A
[kept answer sent again](/docs/sell-redelivery/) has been run on Base
Sepolia, a test network, and nowhere else: once with the answer lost on its
way by a relay
([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/redelivery.json)),
and in the two runs with processes killed mid-purchase that
[What has run](/docs/what-has-run/) describes. The other newer parts have
not been run for real: the question about a sale's status,
[`sell refund`](/docs/sell-refunds/), the proxy's recording of a refund,
and the buyer's two ways to record one. They are tested against a
facilitator and a chain that are fakes, and nothing more. Not known until a
live run:

- whether a real facilitator accepts a payment from which the proxy has
  taken the buyer's identifier, as it does before it asks;
- a refund through a real signer and a real facilitator, and the proxy's
  read of it on a real chain;
- a connection that drops by itself between the payment and the answer:
  every loss so far was made on purpose, by a relay or by killing a
  process;
- the proxy behind a front server, and a disk that is really full.

## Finality

A sale is earned only when the chain shows it at its finalised block, which
on Base trails the newest by minutes. Three things follow.

- A buyer that asks again for a sale cut off by a restart while it settled
  is told 503 `sale_in_progress` until the chain has said. If the proxy had
  written down the transaction the facilitator named, it reads that
  transaction's receipt at the latest block when the buyer asks, and sends
  the kept answer once the receipt shows the transfer. If it was stopped
  before that, only the confirmer's read at the finalised block decides,
  and that is minutes later.
- A refund is recorded minutes after it was sent, and only while the proxy
  runs.
- Under `included`, the default, the answer is sent on a read at the latest
  block. If that block is later replaced and the transfer is gone, the
  answer was sent all the same. Nothing takes it back.

## When the proxy stops

A sale that a facilitator said it settled, and that the chain's finalised
block does not show, ends `unconfirmed`. It is never counted, and the proxy
stops taking payments: every priced route answers 503 until a person looks
and starts it again. Free routes go on. The proxy does not change
facilitator by itself. It stops the same way when the sales ledger cannot
be written.

## The facilitator's word

With `"delivery": "facilitator"` the answer is sent as soon as the
facilitator says it settled. A facilitator that says so when no money moved
gets its buyer the answer for nothing: a test in the repository shows it.
The sale then ends `unconfirmed` and the proxy stops, after the answer has
gone. The default, `included`, is there to close this.

## A lost disk

Everything here rests on two things on the seller's disk: the sales ledger,
and the folder of kept answers beside it.

- Without the ledger the proxy remembers no sale. Earnings, receipts,
  answers sent again and refunds through `sell refund` all read it.
- The kept answers are not encrypted, and they may hold your buyers' data.
- A sales ledger has one writer. A second proxy on the same ledger does not
  start, and there is no store that several proxies share.
- An unreadable line in the ledger stops the proxy from opening it.

Back the ledger up as you would any record of money.

## A refund file holds an answer back

From the moment a file for a sale is in the `sales.refunds` folder, the
proxy answers a buyer that asks again for that sale with 410 `refunded` and
does not send its kept answer. It does so whether or not the file can be
read, and before any money has moved. Such a file writes nothing in the
ledger: the proxy records a refund only when the chain shows it. So anyone
who can write to that folder can hold a paid answer back. `sell refund`
with `--cancel` removes a file whose refund was never sent.

## What the buyer is told

- If the facilitator does not answer the settlement, the buyer gets 402
  `settlement_unknown` with the words "Nothing was delivered". The money
  may have moved all the same. The chain decides later; if it moved, the
  sale is one to deliver again or to refund.
- A sale is recorded `delivered` before the first byte is sent. An answer
  cut off part-way stays `delivered` in the ledger. A buyer that sent an
  identifier can ask again.
- Behind a front server the proxy sees the front's connection, not the
  buyer's. It sees a buyer leave only if the front closes its own
  connection when the buyer does.
- On an `upfront` route whose API fails after the payment settled, the
  buyer is charged and has nothing. The API is not called again; the sale
  is owed a refund.

## The rate limits

- They live in the running proxy. A restart starts them afresh, and two
  proxies in front of one API count apart.
- Each remembers at most 100,000 sources or buyers.
- A flood from many sources at once is not stopped: the bound is for each
  source. That needs limits in front of the proxy.
- There is no limit for each route, and none over all sources together.

## Not built

- **Finding a seller.** Nothing in Anchor lists a seller or helps a buyer
  find one. The settings file accepts a `listing`, and only its name and
  domain are used, on a receipt.
- **`"delivery": "finalised"`**, an answer collected once the chain is
  final. The file refuses it.
- **Partial refunds**, and a refund nobody typed a word for.
- **Anything but x402's `exact` scheme, in USDC, on the networks Anchor
  knows**, and one kind of MPP charge, in OUSD on a test network
  ([Selling over MPP](/docs/sell-mpp/), which has limits of its own). A
  price is fixed for each route, not worked out for each request.
- **Moving earnings.** See [Earnings](/docs/sell-earnings/): only `send`
  moves money, and a person runs it.
