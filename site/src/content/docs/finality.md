---
title: "Finalised reads"
description: "Where funds are real, recovery reads only finalised blocks. What that costs in time."
---

Recovery decides a payment's outcome by reading the chain: is the nonce
used, and has the expiry passed. On `base-sepolia` it reads the latest
block. On every network with real funds it reads the **finalised** block and
nothing newer, because a recent block can still be reorganised:

- A transfer that only a newer block has seen is not `completed` yet. The
  payment stays `unknown` until the transfer's block is final.
- An expiry counts only once a finalised block is stamped past it. Until
  then an unused nonce means "not yet known", not `failed`.
- The transaction hash is taken only from a block at or below the finalised
  one, whether it is found by a log search or by reading a receipt.

Which block is read is part of the network's setting, not an option. The
reader takes the finalised block by its tag and then reads everything at
that block's number, so the nonce and the time always come from one block,
and it never reads further back than a block it has already seen. An
endpoint that cannot give a finalised block decides nothing: the read fails
and the payment stays `unknown`. On a network with real funds the payment
server makes this check before it serves and does not start if it fails.

The price is time, and how much depends on the network. Measured through
each public endpoint (see [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md)), the finalised block trailed the clock
by:

| Network | Finalised block behind |
|---|---|
| `base-mainnet`, `arbitrum-one`, `optimism`, `ethereum` | 16 to 21 minutes |
| `avalanche`, `polygon` | about 5 seconds |

A payment the seller answered normally is `submitted` at once and its
content is delivered; the move to `completed`, which is the chain's
confirmation, comes that much later. A payment whose answer was lost stays
`unknown` for as long, and counts against the budget and the hard caps
meanwhile.

The transaction hash is found in one of two ways. If the seller reported a
hash, the receipt of that transaction is read, and the hash is recorded only
if the receipt holds the token's own event for this payment's nonce. That is
one receipt and no log search. Otherwise the token's logs are searched, in
spans the endpoint allows (100 blocks on the public Avalanche and Polygon
endpoints, 200 elsewhere). The public Base mainnet endpoint refuses log
searches altogether, so there the second way needs `RPC_URL` to name an
endpoint that serves logs. A payment is confirmed from the nonce either way.
