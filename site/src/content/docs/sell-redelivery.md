---
title: "A lost answer, sent again"
description: "What the seller keeps of a paid answer, for how long, and how it answers a buyer that asks again."
---

A buyer can pay and lose the answer: its connection drops, it stops waiting
while the payment settles, or the proxy is restarted between settling and
sending. Anchor, the open-source payments engine, keeps a paid answer on
the seller's disk and sends it again, free, to the buyer that paid for it.
The proxy that [Sell an API](/docs/sell/) starts does this unless its
settings file turns it off.

## The identifier

While there is room to keep an answer, every 402 the proxy sends declares
x402's `payment-identifier` extension, and says under the `anchor`
extension how long answers are kept and how often one is sent again. A
buyer may then send an identifier with its payment: 16 to 128 letters,
digits, hyphens and underscores. Anything else under that name is answered
400.

The proxy records only the identifier's SHA-256 with the sale, and takes
the identifier out of the payment before the facilitator sees it. Whoever
holds the identifier can fetch that one answer. It cannot be used to pay.

A payment with no identifier is sold as any other, and its answer is not
kept.

## What is kept

The answer's status, the headers the proxy passes on, and the body. Never
the request. There is one file for each sale, in the folder `sales.answers`
beside the sales ledger. It is written before the facilitator is asked to
settle, so a crash after the money moves cannot lose it; on an `upfront`
route, as soon as the API has answered.

**The kept answers are not encrypted, and they may hold your buyers'
data.** The folder holds a `.gitignore`. On Linux and macOS only the user
that runs the proxy can read it; on Windows it has the permissions of the
folder it is in.

An answer is kept for 24 hours from the sale, and sent again at most five
times. `redelivery.keepHours` changes the hours, up to 168, a week; 0 keeps
nothing and declares nothing. `redelivery.maxTotalBytes` is the disk all
kept answers may take together, 1,000,000,000 bytes by default. Five is not
a setting. Upgrading turns this on for a settings file that does not
mention it, and the proxy says so when it starts.

An answer is removed when its time is over, when the sale is refunded, and
when a sale no money moved for can no longer be paid. The proxy looks when
it starts and after each pass of its confirmer.

When there is no room for one more answer, the 402 stops declaring the
extension and sales go on without it. A buyer that was promised earlier and
pays when the room is gone: on an `authorization` route the sale is
cancelled before settling and nothing is charged (402,
`answer_cannot_be_kept`); on an `upfront` route the money has moved, so the
answer is sent and not kept.

## Asking again

A buyer asks again with the same request: the same method, path, query and
body, with a payment header that carries the same identifier. The
identifier is looked up before any payment check. A request whose
identifier belongs to a sale is never verified or settled, whatever
payment it carries, so asking again cannot charge the buyer.

When the sale has settled by its route's own delivery rule and the answer
is still kept, the buyer is sent the kept answer, with the status the API
gave it. Otherwise:

| Status | It says | When |
|---|---|---|
| 409 | `payment_identifier_conflict` | Another method, path, query or body under that identifier. Nothing is sent |
| 410 | `refunded` | A refund was started or made. The answer names the refund's transaction once there is one, says whether the chain has confirmed it, and carries your refund terms |
| 402 | `payment_identifier_not_paid` | No money moved for that sale. A new payment needs a new identifier |
| 503 | `sale_in_progress` | The sale is still being settled or confirmed. `Retry-After` says when to ask again |
| 410 | `answer_expired` | The keep time is over |
| 410 | `redelivery_limit` | The answer has been sent again five times |
| 410 | `answer_unavailable` | The sale was paid and there is no answer to send: none was kept, the file is not what was written, or the payment arrived after the sale was refused or cancelled. It carries your refund terms |

So a 410 means asking again will not help, and the buyer turns to your
refund terms. A 503 means ask again later, with the same identifier. A 402
means nothing was paid for under that identifier. A 409 means the request
is not the one that was paid for.

Two more 503 answers are not about one sale. While the proxy has stopped
taking payments, every priced route answers 503 until a person starts it
again, re-asks included. While the facilitator is not answering, priced
routes answer 503 with `Retry-After`.

If nothing was sent the first time, the ledger records the kept answer as
`delivered`. Every sending after that records `redelivered`. The count is
in the ledger, so a restart does not reset it, and `sell receipt` says how
often a sale's answer was sent again.

A proxy that is stopped after it asked for settlement, and before it sent
the answer, still has the answer on disk. What it does when it is started
again depends on how far the sale had come.

- **The facilitator's answer was written, and the receipt was not yet
  read.** The proxy knows the transaction the facilitator named. When the
  buyer asks again, the proxy reads that transaction's receipt at the
  latest block, and sends the kept answer if the receipt shows the exact
  transfer. This is the read it makes for every sale before it delivers,
  made later. While the chain has no receipt, or cannot be read, the
  re-ask is answered 503 `sale_in_progress` with a `Retry-After` of 5
  seconds. A receipt that does not show the transfer is answered 503 too,
  and the sale is left to the confirmer.
- **The proxy was stopped before the facilitator's answer was written.**
  It knows no transaction. The re-ask is answered 503 `sale_in_progress`
  until the confirmer has read the sale at a finalised block.

In a live run on Base Sepolia before the first case was built, both
cases waited for the finalised read: 17 to 22 minutes
([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/delivery-kills.json)).
In a second run, sellers in the first case answered 17 seconds after the
kill
([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/delivery-kills-rerun.json)).
Until then the buyer is told the purchase is paid, and pays nothing more.

## Asking only what became of a sale

A buyer may ask what became of a sale without asking for its answer: the
same re-ask, marked `ask: "status"` under the `anchor` extension. A sale
with a refund started or made is answered 410 `refunded`, as in the table.
Any other sale is answered 204 with no content. Nothing is sent, nothing is
written, and it does not count among the five. This is what a buyer's
`receipt --ask-seller` sends; see [Refunds](/docs/sell-refunds/).

## What Anchor's buyer does

Anchor's payment server makes a new identifier for every payment, and sends
it only to a seller whose 402 declares the extension. When a paid answer
does not arrive it asks again by itself, five times: at once, then after
1, 5, 15 and 60 minutes. After that it asks only when the agent asks about
the payment. It stops asking for the answer once it has it, at a 410, a
402 or a 409, and when the seller's keep time is over.
[The payment server](/docs/payment-server/) says what the agent sees.

Run live once, by `withanchor fetch` on Base Sepolia; the payment server's
own asking, only offline: see [the seller's limits](/docs/sell-limits/).
