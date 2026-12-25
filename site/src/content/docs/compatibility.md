---
title: "Compatibility"
description: "Which x402 sellers and buyers Anchor was run against, by version, network, method and date. MPP has a page of its own."
---

x402 says how a seller asks to be paid and how a buyer pays. It leaves open
the chain, the token, the way a transfer is authorised and the request
underneath. Two programs that both speak x402 may still be unable to trade.

This page says what Anchor, the open-source payments engine, sends and
serves, and what it was run against, each with its date. A claim about
Anchor's compatibility made anywhere else should be one this page makes.

## What the buyer sends and signs

| | |
|---|---|
| x402 version | 2. A seller on version 1 is not paid. |
| Scheme | `exact` |
| Transfer | A signed authorisation (EIP-3009). Permit2 and the others are not signed. |
| Token | USDC as Circle issues it, and no other token |
| Networks | Base, with a real payment on record, and Base Sepolia for tests. Arbitrum One, Optimism, Avalanche, Polygon and Ethereum are [listed and untested](/docs/mainnet/). No Solana. |
| Method | GET, or POST with the body it is given. No other method. |
| Extensions | It reads `bazaar`, and does not pay with another method than the seller declares. It sends `payment-identifier` to a seller that declares it. |

It sends no header of the caller's, so a seller that wants an API key beside
the payment cannot be called. More is under
[GET and POST](/docs/known-limits/#get-and-post).

## What the seller serves

Anchor's seller is built on the official packages, `@x402/core` and
`@x402/evm`. It serves x402 version 2, `exact`, in USDC by a signed
authorisation, on the same networks, for routes called with GET, POST, PUT,
PATCH or DELETE. Each priced route declares `bazaar`: its method, and its
input and output where
[the seller gives them](/docs/sell-pricing/#how-a-route-says-it-is-called).
It declares `payment-identifier` while there is room to keep answers, and
an extension of Anchor's own. A buyer that sends back none of them is
served. `withanchor sell check` has the official client read every priced
route of a running seller, unpaid.

## What it was run against

| Date | Buyer | Seller | Method | Where | What happened |
|---|---|---|---|---|---|
| 24 Dec 2026 | Anchor | The official seller package, `@x402/express` 2.34.0 | GET, POST | Base Sepolia, x402.org | Paid once each, 0.01 test USDC |
| 24 Dec 2026 | The official client, `@x402/core` and `@x402/evm` 2.34.0 | Anchor | GET, POST | Base Sepolia, x402.org | Paid once each, 0.01 test USDC |
| 24 Dec 2026 | Anchor | Exa, search | POST | Base, real funds | Paid once, 0.007 USDC |
| 16 Dec 2026 | Anchor | Anchor, [the worked example](/docs/example-social/) | GET | Base, real funds, PayAI | Paid twice, 0.01 USDC each. The first was not delivered: a seller bug, since fixed |
| 16 Dec 2026 | The official client, then Anchor | Anchor, the worked example | GET | Base Sepolia, PayAI | Paid once each |
| 14 Dec 2026 | The official client, then Anchor | Anchor | GET | Base Sepolia, x402.org | Paid once each |
| 7 Dec 2026 | Anchor | CoinGecko, pool search | GET | Base, real funds | Paid once, 0.005 USDC |

Both directions, for GET and POST, are also run on every change with the
chain and the facilitator faked
(`packages/seller/test/compatibility.test.ts`). The live rows are in
[`docs/evidence`](https://github.com/withanchor/anchor/tree/main/docs/evidence):
`compatibility.json`, `sales.json`, `social-sales.json` and
`base-mainnet.json`. Each payment names its transaction.

One POST has been paid for with real funds, once. No seller on Solana, on
version 1 or by Permit2 has been paid, because Anchor does not pay them.

## Over MPP

Anchor also pays and sells one kind of MPP charge, in OUSD on Tempo's test
network, and nothing over MPP with real funds. What it sends, serves and
was run against, and the wording that may be used for it, is under
[Compatibility over MPP](/docs/mpp-compatibility/).

## One catalogue, counted

On 24 December 2026 the list of x402 resources that Coinbase publishes was
read in full: 52,656 distinct listings on 3,830 hosts. Each was put beside
the first table above.

| Listings | Count | Share |
|---|---|---|
| Fit as listed, GET | 24,302 | 46.2% |
| Fit as listed, POST | 27,387 | 52.0% |
| Fit only on a test network or an untested one | 110 | 0.2% |
| Not HTTP resources | 289 | 0.5% |
| x402 version 1 | 263 | 0.5% |
| Another asset, scheme or transfer method | 187 | 0.4% |
| Solana only, or no network Anchor lists | 117 | 0.2% |
| Another method | 1 | 0.00% |

By host, 3,702 of 3,830 (96.7%) have at least one listing that fits.

Then up to 30 hosts for each method were asked their price, unpaid, one
listing a host, through the same `quote` that `pay` reads a seller with: 29
of 30 answered a GET with a price Anchor reads, and 25 of 30 a POST with an
empty JSON object.

How it was counted:

- One public catalogue is read in full, page by page: the list of x402 resources that Coinbase publishes. No seller is asked anything, nothing is signed and nothing is paid.
- Entries with the same resource, method and offers are counted once.
- A listing fits as listed when it is x402 version 2, an HTTP resource, declares GET or POST, and has an offer with scheme exact, in USDC as Circle issues it, on a network where Anchor has a real payment on record, paid by a signed authorisation (EIP-3009) over the token contract's own name and version.
- Each listing gets one verdict, the first that applies. A host is counted once, by its most common verdict.

What it does not show:

- A listing is not a seller, and fitting is not being paid. No listing in this count was paid, and a seller may answer otherwise today than the catalogue says it did.
- One catalogue, run by Coinbase. It leans to Base and to sellers on Coinbase's facilitator, and says nothing of sellers that are not listed in it.
- Listings are not services: some hosts list more than a thousand routes that differ by one word. Read the count by host beside the count by listing.
- A POST that fits may still need a body only its seller can describe. Anchor sends the body it is given, and does not make one from a schema.
- The catalogue changes by the hour. These are the counts at the time printed above, and a page that could not be read makes them partial.

`npm run survey`, in the repository, reads the catalogue again and prints
these tables with the same two lists. It needs no key.

## What may be said

Wording about compatibility comes from this page, and no further:

- "Anchor's buyer and the official x402 packages pay each other's sellers,
  with GET and with POST: tested on every change, and paid once each way on
  Base Sepolia on 24 December 2026."
- "98% of the listings in Coinbase's x402 catalogue fit what Anchor's buyer
  sends and signs, as listed on 24 December 2026."

"Pays" is said only of what was paid. Not to be said: that Anchor pays any
x402 seller, that it pays 98% of them, or more of a seller in the table
than its row says. One payment is not a rate.
