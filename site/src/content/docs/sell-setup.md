---
title: "What sell setup asks and does"
description: "withanchor sell setup: from an API you run to one that asks to be paid, on two test networks, with one command."
---

Anchor, the open-source payments engine, puts a price on an API with a proxy
in front of it. `withanchor sell setup` makes that seller in one run: it asks
a few questions, writes the file, starts the proxy, checks it, and goes on
selling in that terminal until Ctrl-C.

[Sell an API](/docs/sell/) runs it on a small sample API, with every answer.
This page explains each question and the rest. It comes with version 0.2.0;
0.2.0-beta.1 does not have it. It is for test networks only: what buyers pay
is test money. Once it works, `--real-funds` makes
[a second seller for real money](/docs/sell-real-funds/) from it.

```bash
withanchor sell setup
```

It asks for an address to be paid at, and never for a key or a passphrase. A
key typed by mistake is refused, not repeated and not kept.

## What it asks

1. **The address of your API.** It sends one GET there, to see that
   something answers. Any answer will do, a 404 too. If nothing answers you
   may go on or give another address.
2. **A URL of it to charge for**, such as
   `http://127.0.0.1:8080/v1/search`. The path is worked out from it. You can
   give more than one.
3. **GET, POST or both.** Both is the default: two routes, at one price.
   Your API is never sent a POST to find out what it takes, because a POST
   can change something. If it refuses one with a status of 400 or more, the
   sale is cancelled before any money moves, over x402 and over MPP, and the
   buyer is not charged. An answer below 400 is a delivery and is charged,
   also one that says "error" in its text.
4. **The price of one request, in dollars.** It is the same in USDC and in
   OUSD.
5. **The address payments go to**, and whether it is your own wallet's or an
   exchange's: see below.
6. **For POST, one example of a body**, if you want to give one. It is kept
   in a file beside the seller's own and shown to
   [everyone who asks the price](/docs/sell-pricing/#how-a-route-says-it-is-called),
   so that an agent knows what to send. Put no key in it, no secret and
   nothing private. It is one JSON object, about a thousand characters at
   most.
7. **Your refund terms**, where a buyer asks, and for how many days.

Nothing is written before the last answer.

## Two ways to be paid

By default your API is on sale over x402, in USDC on Base Sepolia, and over
[MPP](/docs/sell-mpp/), in OUSD on Tempo Moderato. The command does not ask
which: a buyer picks. That is why it asks about your address.

- **Your own wallet's**, whose key you hold, is the same address on both
  networks. It is written in the file twice, once for each.
- **One an exchange gave you**, or a contract wallet's, may not be yours on
  Tempo, and money sent there could be stuck. You are asked for an address of
  your own for Tempo. If you have none, the API is sold over x402 only.

`--network base-sepolia` sells over x402 only from the start. MPP alone is
not possible: a seller's file always has an x402 network.

`sell refund` sends back an x402 sale. An MPP sale you pay back by hand, from
a wallet of your own.

## What it shows at the end

One line for each URL: the address a buyer calls, the price, and who is
paid. Then the command for a test purchase, every file, and the command for
each step by hand.

The check is [`sell check`](/docs/sell-pricing/): the official x402 client
reads the terms of every route and builds a payment for what your file says,
and each MPP challenge is held against the file. No payment is made, and none
is sent to a facilitator to be verified. If the check does not pass, the
command says so and claims nothing; your file stays.

The proxy listens on `127.0.0.1`, which only this machine can reach. For
buyers anywhere else it needs HTTPS in front of it. `--deploy <domain>`
writes the files that run it with that
[on a server of your own](/docs/sell-deploy/), and sells nothing here.

## Running it again

A seller's file that is there is never replaced or edited. Run again, the
command asks nothing: it starts that seller and checks it. If you gave other
options, it says that they were not used. To change a seller, edit
`seller.json` ([what it may say](/docs/sell-pricing/)). To make another
one, give `--seller <name>`, or `--config <file>` for a file of your own.

Stopped part-way, it leaves no seller's file or a whole one, and the next
run goes on.

## Without a terminal

Every question has an option. With all of them given, nothing is asked:

```bash
withanchor sell setup \
  --api http://127.0.0.1:8080 \
  --charge http://127.0.0.1:8080/v1/search \
  --method both \
  --price 0.01 \
  --pay-to 0xYourAddress \
  --pay-to-is own \
  --example none \
  --refund-terms "Refunded in full if the API fails after payment." \
  --refund-contact you@example.com \
  --refund-days 7
```

With one missing and nobody at a terminal, it exits 2, names what is missing
and writes nothing. With nothing answering at the API's address it exits 1,
and writes nothing.

- `--charge` may be repeated. Then `--example` is given once for each URL,
  in the same order, or once as `none`.
- `--example <file>` names a file with one body as JSON.
- `--tempo-pay-to <address|none>` goes with `--pay-to-is exchange`.
- `--port <n>` is the port the proxy listens on, 4021 if left out. The
  command stops before its first question if something listens there.
- `--facilitator <name>` is `x402org`, `payai` or `coinbase`. It is not asked
  about: Base Sepolia's default is
  [x402.org's](/docs/facilitators/). Coinbase's needs its key in the
  environment, and it is written in no file.
- `--sale-webhook <VARIABLE>` names the environment variable with the address
  that is sent [a message for each sale](/docs/sell-earnings/#a-message-for-each-sale).

## The same file by hand

[`sell init`](/docs/sell-by-hand/) writes a seller's file for x402. Two things are lines you add to
its `seller.json` yourself. To sell over MPP as well, with an address that is
yours on Tempo:

```json
"mpp": { "network": "tempo-moderato", "payTo": "0xYourAddress" }
```

To show an example body, name a file beside `seller.json` in the route:

```json
{ "method": "POST", "path": "/v1/search", "price": "0.01", "inputSchema": "schemas/search.json" }
```

That file is a JSON Schema with the body in its `examples`:

```json
{
  "type": "object",
  "properties": { "query": { "type": "string" } },
  "examples": [{ "query": "weather" }]
}
```

Then run `sell start`, and `sell check` from another terminal.

## If your API needs a credential

The command does not ask for one. Add it by hand: in `seller.json`, under
`upstream`, `"headersFromEnv": { "Authorization": "UPSTREAM_AUTHORIZATION" }`
names a header and the environment variable that holds its value. Set that
variable in the terminal, and run the command again.

## How this is tested

[`packages/cli/test/sell-setup.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/test/sell-setup.test.ts)
runs the command with the real proxy on one machine. A default run there ends
with one purchase over x402 and one over MPP by Anchor's own buyer. The
person, the API, the facilitator and both chains are stand-ins. Nobody has
run this command on the live test networks yet.
