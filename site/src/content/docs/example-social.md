---
title: "Example: a paid social-data API"
description: "A real seller: a TikTok data API sold per request at social.withanchor.dev, how it is built around Anchor's seller, and its receipts on the chain."
---

[social.withanchor.dev](https://social.withanchor.dev) is a real API sold
with Anchor's seller. It wraps an existing data API, Monid's TikTok
endpoints, and charges 0.01 USDC for each lookup, paid over x402 by any
buyer with a wallet: no account, no API key, no subscription. Since
21 December 2026 it runs on Base, for real USDC: a paid request costs real
money. Before that it ran on Base Sepolia, a test network.

It is the [seller quickstart](/docs/sell/) with a real API behind it:
the same `sell start`, a different `seller.json`, and a server on the
internet instead of your own machine.

The code is public: [withanchor/anchor-social](https://github.com/withanchor/anchor-social), under the Apache License 2.0, as Anchor is.

:::caution[Beta]
Selling is in beta, in version 0.2.0-beta.0, on npm since 18 December
2026. Plain `npx @withanchor/cli` installs 0.1.0, which has no `sell`.
:::

## What it sells

| Route | What comes back | Price |
|---|---|---|
| `GET /v1/tiktok/profile` | a public profile and its statistics, by `handle` or `user_id` | 0.01 USDC |
| `GET /v1/tiktok/video` | one post, its media and metrics, by `url` or `video_id` | 0.01 USDC |
| `GET /v1/tiktok/transcript` | a post's captions with timed segments | 0.01 USDC |
| `GET /v1/tiktok/trending` | a page of the trending feed, `count` 1 to 35 | 0.01 USDC |
| `GET /v1`, `GET /health` | the list of routes; a health check | free |

Ask without paying and it answers `402 Payment Required`, with the price,
the network and the address in a standard x402 `PAYMENT-REQUIRED` header:

```bash
curl -i 'https://social.withanchor.dev/v1/tiktok/profile?handle=tiktok'
```

To read the price with Anchor, paying nothing:

```bash
npx @withanchor/cli@beta quote 'https://social.withanchor.dev/v1/tiktok/profile?handle=tiktok' --network base-mainnet
```

Paying it takes Anchor's setup for [real funds](/docs/mainnet/): a wallet
made for real funds, a rule you signed that names the seller's address,
the signer, and the payment server, which an agent pays through. A test
wallet does not pay it, and `fetch` pays on test networks only. The
payment server never pays more than 0.10 USDC a payment or 2.00 USDC in
total.

Any x402 client that speaks version 2 and holds USDC on Base can pay it
too.

## How it is built

Two processes, and neither holds a wallet key.

- **The wrapper** is an ordinary HTTP API with no dependencies, and it
  knows nothing about payments. It checks each route's input, runs one
  Monid endpoint, and answers clean JSON. Monid's key is read from the
  wrapper's environment only, sent nowhere but to Monid, and redacted from
  every log line. Each Monid run costs the seller $0.00015.
- **Anchor's seller** sits in front of it: `sell start` with the file
  below. It asks each request to pay, verifies the buyer's signed
  authorisation, calls the wrapper, and settles only if the wrapper
  answers 2xx. It keeps the sales ledger and counts a sale once the chain
  shows it at its finalised block.

The seller's file, as the live site runs it (the limits are the defaults,
so they are left out here). In the example's repository the file names
`base-sepolia`; the server sets the network and `realFunds` when it starts
the seller:

```json title="seller.json"
{
  "version": 1,
  "upstream": { "url": "http://127.0.0.1:4030", "timeoutSeconds": 18 },
  "network": "base-mainnet",
  "realFunds": true,
  "payTo": "0xA3b74f01364e8456e4a5128707AC76cc16F6393F",
  "facilitator": { "use": "payai" },
  "routes": [
    { "method": "GET", "path": "/v1/tiktok/profile", "price": "0.01", "flow": "authorization" },
    { "method": "GET", "path": "/v1/tiktok/video", "price": "0.01", "flow": "authorization" },
    { "method": "GET", "path": "/v1/tiktok/transcript", "price": "0.01", "flow": "authorization" },
    { "method": "GET", "path": "/v1/tiktok/trending", "price": "0.01", "flow": "authorization" },
    { "method": "GET", "path": "/v1", "free": true },
    { "method": "GET", "path": "/health", "free": true }
  ],
  "refunds": { "terms": "Not charged if the data is not delivered; refunded in full on request if a delivered answer was empty or wrong.", "contact": "https://withanchor.dev", "windowDays": 7 }
}
```

It names PayAI as its facilitator, which is also Anchor's default where
funds are real. The file named it while the site ran on Base Sepolia,
because on 16 December 2026 the default there, x402.org's, had a sender
out of gas and settled nothing.
See [Choosing a facilitator](/docs/facilitators/).

## Who pays when something fails

The seller settles only on a 2xx, so the wrapper answers 2xx only when it
delivers what was asked for. Bad input is a 400 and Monid is not called;
nothing found is a 404; Monid failing or too slow is a 502 or a 504;
Monid refusing the run (no balance, a budget reached) is a 503. In each
of those the sale is cancelled and the buyer is not charged. The seller
may still pay Monid for a run that found nothing; the wrapper logs every
run's cost.

The wrapper answers within 16 seconds, inside the seller's 18. Monid's
runs took 5 to 11 seconds on 16 December 2026, which leaves a buyer most
of the 60 seconds its payment is good for.

## Where it runs

The seller confirms sales after it answers, and keeps its ledger in a
file, so it needs a process that stays up and a disk: not a serverless
function. The live site is three containers on one small server: the
wrapper on a private network, the seller (built from Anchor's repository at a
fixed commit, its file and ledger on a volume), and the static landing
page. An HTTPS proxy sends `/v1` and `/health` to the seller and the rest
to the page. Monid's key is in a file only root can read, given to the
wrapper's container alone.

## Receipts

Three sales on 16 December 2026, each delivered and confirmed by the
seller at the finalised block: one with real funds on Base, and two with
test USDC on Base Sepolia.

| Network | Buyer | Block | Transaction |
|---|---|---|---|
| Base, 0.01 USDC | Anchor's payment server, through the signer | 71313255 | [`0xf64990ca…d484`](https://basescan.org/tx/0xf64990ca7ec2b7db103c56f7b8a398567230d0c7866cb4aaf4070e7e6757d484) |
| Base Sepolia, 0.01 test USDC | the official x402 client | 72574004 | [`0x964cc3ae…ec13`](https://sepolia.basescan.org/tx/0x964cc3ae394b41abd3fef15b09df26c6c11cd113e8d1bf8d45dc792fc448ec13) |
| Base Sepolia, 0.01 test USDC | Anchor's fetch, through the signer | 72574537 | [`0xc5831beb…78fc`](https://sepolia.basescan.org/tx/0xc5831bebd6f0d7100a044dddf6376edb1f440235f4ae9099accdaf9779b878fc) |

The site ran on Base Sepolia that day. The Base sale was the owner paying
their own address, to test the real-funds path; the seller was switched
to Base for it and back. An
earlier try that day was paid and not delivered: the seller read the
settlement receipt before the block was made. That bug is fixed, and the
seller's earnings list that sale as paid with nothing delivered.

The record, read back from the chain:
[`docs/evidence/social-sales.json`](https://github.com/withanchor/anchor/blob/main/docs/evidence/social-sales.json).

## Before real money

Monid publishes no terms that say whether its data may be resold. For
that reason the live site sold on Base Sepolia only, until 21 December
2026; since then it sells for real USDC on Base. If you wrap someone
else's API, read its terms before you charge for it.
