---
title: "Selling for real money"
description: "withanchor sell setup --real-funds: a second seller, for real USDC on Base, from one that works on the test networks."
---

Anchor, the open-source payments engine, sells an API through a proxy.
`withanchor sell setup --real-funds` takes a seller that works on the test
networks and makes a second one from it, which buyers pay with real USDC on
Base.

It comes with version 0.2.0; 0.2.0-beta.1 does not have it. **Nobody has sold
for real money with it yet**: see [what is tested](#what-is-tested).

```bash
withanchor sell setup --real-funds
```

You need a seller first, made with [`sell setup`](/docs/sell-setup/) or
[step by step](/docs/sell/), and one test purchase from it. There is no other
way in. For one with a name, add `--seller <name>`; for a file of your own,
`--config <file>`.

## What changes

- **The money is real.** It goes from the buyer straight to your address.
  Anchor holds no key for it, and nobody can call a payment back.
- **You pay refunds**, from a wallet of yours.
- **It sells over x402 only.** If your test seller also sells over
  [MPP](/docs/sell-mpp/), that is left out: Anchor does not support real funds
  on Tempo. Test money and real money are never in one file.
- **Another facilitator.** x402.org's is for test networks only, so PayAI's
  takes its place. `--facilitator coinbase` takes
  [Coinbase's](/docs/facilitators/). One of your own that the test file names
  is kept.

## What it asks

It needs you at a terminal. Without one it exits 2 and writes nothing, and no
option gives any of these answers.

1. **The address real payments go to**, typed or pasted whole. The test
   seller's is shown and is not taken over by Enter: to keep it, type it. Use
   a wallet whose key you hold and have at hand. At an address an exchange
   gave you, or one whose key you do not have, what buyers pay can be lost.
2. **Each price.** Enter keeps the one shown.
3. **Your refund terms**, where a buyer asks, and for how many days.
4. **The network's name**, `base-mainnet`, once you have seen all of it
   together. Any other answer writes nothing.

It never asks for a key or a passphrase.

## What it does then

It writes a file of its own, in a folder beside the test seller's:
`default-real-funds` for `default`. Every other setting is copied from the
test seller, and the examples its routes name. The test seller's own file and
sales are not changed.

Then it starts the proxy and runs `sell check`, which pays nothing, and goes
on selling until Ctrl-C. The two sellers have the same port, so stop the test
one first, or give this one `--port <n>`.

The proxy is reached from your machine only. Put your HTTPS server in front of
it, and check what buyers get:

```bash
withanchor sell check --url https://api.example.com --seller default-real-funds
```

With `--url https://api.example.com` the command makes that check itself, once
the proxy runs.

**A check that passes is not a sale.** It shows that the official x402 client
can read your terms and build a payment. That real USDC arrives, only a real
purchase shows.

Run it again and it asks nothing: it starts that seller and checks it. The
file is never replaced, and what you change in the test seller later is not
carried over. Edit the new file for that.

## Afterwards

Name the seller in every command:

```bash
withanchor sell start --seller default-real-funds
withanchor sell earnings --seller default-real-funds
```

- **The sales are in the `funds` folder** of your own state folder, in a
  ledger named for the network and your address. Back it up.
- **After a crash or a power cut the proxy may not start**, and names a file
  that ends in `.lock`. The lock keeps a second writer out of your sales. On a
  test network the next start takes over a lock whose writer is gone. With
  real funds it never does. Make sure that no other seller writes those sales,
  then remove that file.
- **Sell to one address from one place.** Two proxies would each know only
  their own sales.
- [Earnings](/docs/sell-earnings/) and [refunds](/docs/sell-refunds/) are as
  for any seller, and so is a
  [message for each sale](/docs/sell-earnings/#a-message-for-each-sale).

## On a server

```bash
withanchor sell setup --real-funds --deploy api.example.com
```

It asks the same, starts nothing, and writes the folder that
[On a server of your own](/docs/sell-deploy/) describes, with one difference:
the sales with real funds are kept in `data/state`, so that they stay when the
container is replaced. Plain `sell setup --deploy` refuses a seller with real
funds.

Docker starts the proxy again after a power cut, and the lock stops it, until
you remove it on the server. The command prints these lines with the name in
them, and they are at the top of `compose.yml`:

```bash
docker compose down
sudo rm data/state/anchor/funds/<the name the log says>.lock
docker compose up -d
```

## What is tested

[`packages/cli/test/sell-real.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/test/sell-real.test.ts)
runs the command with the real proxy on one machine, and one purchase through
to a sale in the ledger for real funds. The person, the API, the facilitator,
the chain and the buyer's key are stand-ins. No real USDC has been paid to a
seller this command made, and the folder for a server has not been run on one.
Anchor's proxy itself has sold for real USDC, with a file written by hand:
[an example](/docs/example-social/).
