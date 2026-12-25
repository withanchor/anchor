---
title: "Compatibility over MPP"
description: "Which MPP sellers Anchor was run against, what its buyer sends and its seller serves, and what may be said of it. A test network only."
---

MPP, the Machine Payments Protocol, has many payment methods. Anchor, the
open-source payments engine, pays and serves one, on one test network. No
Tempo network with real funds is on Anchor's list. What it does over x402
is under [Compatibility](/docs/compatibility/).

## What is sent and served

| | The buyer | The seller |
|---|---|---|
| Method and intent | `tempo`, `charge` | The same |
| Token | OUSD on Tempo Moderato, a test network | The same |
| Who sends the transaction | The seller. A seller that takes only a transaction the buyer broadcasts is not paid | The seller |
| Who pays the network fee | The seller or the wallet, as the seller says | The buyer. The seller holds no key to pay one with |
| Signature | The account's own key, through the signer | The account's own key. A passkey or an access key is refused |
| Method | GET, or POST with the body it is given | GET, POST, PUT, PATCH or DELETE |
| Not paid, not served | Any intent but a charge, an amount split between recipients, an amount of zero | The same, and a transfer that does not name the challenge it answers |

More is under [the MPP adapter](/docs/mpp/) and
[Selling over MPP](/docs/sell-mpp/).

## What it was run against

| Date | Buyer | Seller | Method | Where | What happened |
|---|---|---|---|---|---|
| 25 Dec 2026 | Anchor | Anchor | GET | Tempo Moderato, a test network | Paid once, 0.01 test OUSD. The wallet paid the network fee |
| 25 Dec 2026 | Anchor | The reference SDK's seller, `mppx` 0.24.1 | GET | Tempo Moderato, a test network | Paid once, 0.01 test OUSD. The seller paid the network fee |
| 25 Dec 2026 | Anchor, through the payment server | Anchor | GET | Tempo Moderato, a test network | Paid three times, 0.01 test OUSD each: plainly, with the answer lost, and with the server killed. A fourth, never sent, ended `failed`. The wallet paid the network fee |

The rows are in
[`docs/evidence`](https://github.com/withanchor/anchor/tree/main/docs/evidence):
`mpp-sale.json`, `mpp-mppx-seller.json` and `mpp-payment-server.json`. Each
names its transactions. For every payment the signer signed once and the
chain shows at most one transfer of the price. Asking again for a purchase
already paid for paid nothing. Every seller ran on the machine that paid it.

The first two rows were paid by `withanchor fetch`. In the third, a relay
between the server and the seller did the interrupting: it threw one answer
away, and held one signed transaction while the server was killed, then
passed it on or dropped it. In the two paid cases it interrupted, the
content did not arrive: over MPP none is sent again.

Both directions against `mppx` 0.24.1 are also run on every change with the
chain faked (`packages/seller/test/mpp-mppx.test.ts`). The buyer has a
chaos run of its own, also with the chain faked, in which the payer is
killed at random and no payment may be made twice (`npm run bench:mpp`).

## What has not been run

An `mppx` client has not paid Anchor's seller on a network, and no POST
has been paid over MPP on one. The payment server has not paid a seller
that pays the fee. Each interrupted case was run once, and no seller was
run by someone else. No payment over MPP has been made with real funds.

## What may be said

Wording about MPP comes from this page, and no further:

- "`withanchor fetch` has paid an Anchor seller and a seller made with the
  MPP reference SDK, `mppx`, once each, in test OUSD on Tempo's test network,
  on 25 December 2026."
- "Anchor's payment server has paid an Anchor seller over MPP on Tempo's
  test network, and in one run each lost an answer and was killed
  mid-payment without paying twice, on 25 December 2026."

Not to be said: that Anchor supports MPP without saying which method and
that it is a test network, that it pays any MPP seller, or anything about
real funds. One payment is not a rate.
