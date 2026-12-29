---
title: "Prices and the order of work"
description: "The seller's settings file: routes and prices, when the API is called, and when an answer is sent."
---

Anchor, the open-source payments engine, sells an API from one settings
file. [Sell an API](/docs/sell/) makes that file with `sell setup` and starts
the proxy. This page is what the file may say. Selling is in beta, so the
command is `npx @withanchor/cli@beta sell start`.

The file is `seller.json`, in your own state folder under
`selling/default/`. `--seller` names another seller kept beside it, and
`--config` a file of your own. The proxy reads it once, when it starts. It
is strict: a field it does not know stops the start and names the fields it
has, and so does a field named like a credential or a value that looks like
a key. The file holds an address to be paid at, and never a key.

## A whole file

```json
{
  "version": 1,
  "upstream": { "url": "http://127.0.0.1:8080" },
  "payTo": "0x1111111111111111111111111111111111111111",
  "routes": [
    { "method": "GET", "path": "/health", "free": true },
    { "method": "GET", "path": "/v1/quote", "price": "0.01" },
    { "method": "POST", "path": "/v1/orders/*", "price": "0.25", "flow": "upfront" }
  ],
  "refunds": {
    "terms": "Refunded in full if the answer was wrong or never arrived.",
    "contact": "mailto:you@example.com",
    "windowDays": 14
  }
}
```

That is all a file must hold, with your API's address and your own address
in place of these: `version`, `upstream.url`, `payTo`, at least one route,
and `refunds`. The refund terms, a `mailto:` or `https:` contact and the
number of days (0 to 365) are shown to buyers in every 402 answer, and
`sell receipt` prints them on a sale's receipt.

## Routes and prices

A route is a method and a path. The method is `GET`, `POST`, `PUT`, `PATCH`
or `DELETE`, in capitals. The path is exact, or ends in `/*` for everything
under it: one whole segment or more. There are no patterns inside a path.
Two routes that could match the same request are refused, so each request
has one route. A request to a path that is not listed is answered 404, and
the API never sees it.

A route has a `price` or says `"free": true`, never both. The price is
decimal text in the network's token, such as `"0.01"`: a number is refused,
and so is zero. A free route is passed to the API and back untouched.

A route may also carry a `description` and a `mimeType`, as text.

## How a route says it is called

Every 402 answer declares x402's `bazaar` extension: the route's method,
so that a buyer sends a POST where a POST is wanted. A facilitator that
keeps a public catalogue, as Coinbase's does, may list a route that
declares it once a payment settles. The answer's body says the price and
how to pay in plain words, for a caller with no x402 client.

`inputSchema` and `outputSchema` add the shape of the request and of the
answer. Each is the path of a JSON Schema file in the settings file's
folder, at most 1,024 bytes without its spacing, because it travels in a
header. `inputSchema` is the query of a `GET` or `DELETE`, and the JSON
body of the rest. A schema is declared with the first of its own
`examples`. One that requires fields and gives no example with them is
left out, and `sell start` says so.

`sell check` asks the running seller the price of each priced route and
hands each answer to the official x402 client, which Anchor did not write.
It pays nothing. `--url` checks the public address, through whatever is in
front of the seller.

## The order of work

Each priced route chooses, with `flow`, whether the API is called before
the payment is settled or after.

- **`authorization`**, the default. The payment is verified, the API is
  called and its answer held back, the payment is settled, and the answer
  is sent. If the API cannot be reached, times out, answers too much, or
  answers with a status of 400 or above, settle is never asked: the sale
  is `cancelled` and the buyer is not charged. An answer of 400 or above
  is passed back as it is. The cost is yours: the API may do work for a
  payment that then does not settle.
- **`upfront`**. The payment is verified and settled, and only then is the
  API called. It is for a call that cannot be undone, such as an order. If
  the API then fails, the money has moved and nothing was delivered: the
  sale records `delivery_failed`, and it is one to
  [refund](/docs/sell-refunds/).

`sell start` prints each route with its price, and marks the ones settled
before the API is called.

## When the answer is sent

`delivery` is one setting for the whole file.

- **`included`**, the default. The answer is sent only when the facilitator
  says it settled and the proxy's own read of that transaction's receipt,
  at the latest block, shows the exact transfer to your address, in a
  transaction not counted for another sale. If the receipt cannot be read
  in time, the answer is held back and the buyer gets 402 with
  `settlement_unconfirmed`.
- **`facilitator`**. The answer is sent on the facilitator's word. It is
  faster by one read of the chain, and it trusts the facilitator: see
  [the seller's limits](/docs/sell-limits/).

`"finalised"` is refused: it is not built.

Either way a sale is counted as earned only later, when the chain shows it
at its finalised block. That is [earnings](/docs/sell-earnings/).

## Time

A payment is valid for a short time. The proxy refuses one that is valid
for less than it may need: the API's limit, 20 seconds to settle, 10 to
read the receipt and a margin of 5. That is 50 seconds with the default
limit. A buyer that signs for 60 seconds must be able to pay, so
`upstream.timeoutSeconds` can be at most 24.

## Every default

| Setting | Default | What it is |
|---|---|---|
| `listen.host` | `127.0.0.1` | Where the proxy listens |
| `listen.port` | 4021 | Its port |
| `network` | `base-sepolia` | A test network. [Real funds](/docs/sell-real-funds/) also need `"realFunds": true`, on a network Anchor has proven |
| `facilitator.use` | `x402org` | On Base Sepolia. Where funds are real the default is `payai`, and `x402org` is refused. `coinbase` needs a CDP key in the environment. Another facilitator is named with `facilitator.url`, an `https:` address. See [Choosing a facilitator](/docs/facilitators/) |
| `delivery` | `included` | When the answer is sent, as above |
| `routes.flow` | `authorization` | Each priced route's order of work, as above |
| `upstream.timeoutSeconds` | 15 | How long the API may take, from 1 to 24 seconds |
| `upstream.maxRequestBytes` | 1,000,000 | The largest request body. A larger one is answered 413 |
| `upstream.maxResponseBytes` | 5,000,000 | The largest answer of a priced route. A larger one is not sent |
| `limits.perSource` | `{"requests":120,"seconds":60}` | Requests from one source. Over it: 429. `false` turns it off |
| `limits.perBuyer` | `{"requests":60,"seconds":60}` | New payments from one buyer address. Over it: 429. `false` turns it off |
| `redelivery.keepHours` | 24 | How long a paid answer is kept, to [send it again](/docs/sell-redelivery/). 0 keeps none |
| `redelivery.maxTotalBytes` | 1,000,000,000 | The disk all kept answers may take together |

`limits.blockedBuyers` lists buyer addresses whose payments are refused,
403; it is empty by default. `limits.forwardedFrom` lists the addresses of a
front server whose `X-Forwarded-For` is believed, `127.0.0.1` and `::1` by
default. `upstream.headersFromEnv` maps a header the API needs to the name
of an environment variable that holds it: the value is read where the proxy
starts and is never in the file. `saleWebhookFromEnv` names the one for
[a message for each sale](/docs/sell-earnings/#a-message-for-each-sale). `sell init` writes the limits out at their
defaults, so you see what there is to change.

A request refused by a rate limit, by the block list or for the size of
its body is refused before the facilitator is asked and before anything is
written to the sales ledger: nothing is charged, and the payment is not
used.
