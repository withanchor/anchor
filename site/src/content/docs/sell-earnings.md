---
title: "Earnings and moving them"
description: "What sell earnings and sell receipt show, what counts as earned, and how money leaves the seller's address."
---

Anchor, the open-source payments engine, never holds a seller's money.
Every buyer's payment goes straight to the address in your settings file,
on the chain. What Anchor keeps is the record: the sales ledger the proxy
writes, and two commands that read it. The seller is the one
[Sell an API](/docs/sell/) sets up.

## What was earned

```bash
npx @withanchor/cli@beta sell earnings
```

Earnings are the sales the chain confirmed at its finalised block, at the
amount it showed there. A facilitator's word that it settled is a claim,
and is not counted. The report has:

- the sales ledger's path, the address paid and the network;
- the confirmed sales **by day**, in UTC, and **by route**;
- `total`: how many sales, and how much;
- `refunded` and `net`, once the chain has confirmed a refund;
- refunds that were started and that the chain has not confirmed yet.
  Nothing is taken off for them until it does;
- sales that are counted and for which nothing was delivered. Each is owed
  a delivery or a refund under your terms;
- under `not counted`, three kinds, listed apart and never added in: sales
  waiting for the chain, which may still count; sales a facilitator claimed
  and the chain does not show; and payments that arrived after a sale was
  refused or cancelled, which are owed back to the buyer or already paid
  back.

On Base the finalised block trails the newest by minutes, so a sale is
listed as waiting for that long before it counts.

## A message for each sale

From version 0.2.0 the proxy can tell a webhook of yours about each sale the
chain confirmed, on test networks and with real funds. By default it tells
nobody. The address is kept in an environment variable, because whoever has it
can post there, and `seller.json` holds the variable's name:

```json
"saleWebhookFromEnv": "SALE_WEBHOOK_URL"
```

`sell setup --sale-webhook SALE_WEBHOOK_URL` writes that line. The address
must be `https`, or `http` on the same machine. The message is JSON. `text`
and `content` hold one sentence, which Slack and Discord show, and the other
fields hold the sale's id, the route as your file has it, the amount, the
network, both addresses, the transaction, and whether the answer was
delivered. What the buyer asked for, headers and credentials are never in it.

**A message comes once or not at all, never twice.** It is sent after the sale
is in the ledger, and tried once, for four seconds. If the webhook is down,
or the proxy crashes just then, it is not sent again: a second one could look
like a second sale. So count with `sell earnings`, which has every sale, and
never by messages. A webhook that fails or hangs holds up no sale.

## One sale's receipt

```bash
npx @withanchor/cli@beta sell receipt sale_YourSaleId
```

A sale is named by its id or by its transaction. The receipt says who was
paid, the buyer's address, what was bought, how much and on which network,
when, the transaction and its block, whether the answer was delivered and
how often it was sent again, any refund, and your refund terms. It is made
only for a sale the chain confirmed:

| Exit | It means |
|---|---|
| 0 | The receipt |
| 1 | The ledger holds no such sale, or holds one that was never paid |
| 3 | The sale is not confirmed yet. Ask again later |

## Where the record is

On a test network the sales ledger is beside the settings file. Where funds
are real it is in the `funds` folder of your own state folder, named for
the network and the receiving address. `sell start` prints its path.

`sell earnings`, `sell receipt` and `sell refund` only read the ledger, and
can run while the proxy does. `--seller` and `--config` name another
seller, as for `sell start`. A sales ledger belongs to one network and one
receiving address for ever.

## Moving what you earned

Nothing in Anchor moves earnings by itself. It never sweeps them, never
sends them on a schedule, and never asks for or keeps the receiving
wallet's key: `sell init` takes an address, and refuses a key typed where
the address goes. How the money leaves depends on whose wallet that
address is.

- **A wallet you hold elsewhere**, such as a hardware wallet. Anchor takes
  no part. Use that wallet's own app. This is the simple way: the proxy
  needs no key, so you can be paid at a safe wallet from the start, and
  then nothing needs moving.
- **The wallet your signer holds.** Its key is sealed in the signer's
  keystore and is never taken out. The one way out that Anchor has is
  [`send`](/docs/reference/), which a person runs: through the signer,
  under a rule you signed that lists the address the money goes to.

Where funds are real, `send` pays [what your rule allows](/docs/caps/), as
every payment does. The signer's wallet is one an agent can spend from, so it
is no place to collect real earnings: be paid at a wallet you hold elsewhere.

To be paid at another address, make a new seller with it, and keep the old
one for its records:

```bash
npx @withanchor/cli@beta sell setup --seller safe
```

Before you move anything, keep what you owe. A sale that was counted and
not delivered, and a payment that arrived after its sale was refused or
cancelled, is owed to its buyer under your terms.
[A refund](/docs/sell-refunds/) is paid from the wallet your signer holds,
or from any wallet and then recorded.

The steps, command by command, are in
[the guide to moving earnings](https://github.com/withanchor/anchor/blob/main/docs/earnings.md).
