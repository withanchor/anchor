---
title: "How it works"
description: "The ledger, the states and recovery."
---

```text
 agent ──quote / pay──▶ payment server ──"sign this?"──▶ signer
                         │    ▲                           (wallet key, checks the rule)
            intent first │    │ recovery: asks the chain,
                         ▼    │ sends nothing
                       ledger─┘
                         │
                         └──signed payment, once──▶ seller ──▶ facilitator ──▶ chain
```

An agent asks the payment server to pay for a URL, with the most it will pay.
The server reads the price, checks it against the rule the developer signed,
and writes the payment's intent to its ledger before anything leaves. It then
asks the separate signer, which holds the wallet key and checks the same rule
again, for one signature, and sends the signed payment to the seller once;
the seller's facilitator puts the transfer on the chain. If no answer comes,
the payment is `unknown`, and only the chain settles it: on start and on a
timer the server asks whether that authorisation was used, and sends
nothing. Code that does not use MCP gets the same through the fetch wrapper.

## One purchase, many attempts

A payment is one attempt to pay. An intent is the purchase the attempts are
for: an id the caller gives (`intent_id` on the `pay` tool, `intentId` in
`anchor.fetch`, `--intent` on the command line), or, without one, an id
derived from the recipient, the URL, the method, the body and the amount.
`Engine.payIntent` decides from the intent's last attempt
([`packages/core/src/intent.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/intent.ts)):

| The last attempt | A call for the intent |
|---|---|
| none | pays: attempt 1 |
| `submitting`, `submitted` or `unknown` | sends nothing, and returns that attempt: "a payment for this is still in progress" |
| `completed` | an intent id of the caller's: sends nothing and returns it. A derived one: pays again, since buying the same thing twice on purpose is allowed |
| `failed` | pays again: the retry, a new payment with its own reference, up to 3 attempts |
| `failed` 3 times in a row | sends nothing |
| `rejected` | pays: a payment the rule refused tried nothing, and is not an attempt |

A payment that failed moved no money: the chain showed its authorisation
expired unused, or the adapter was certain it was never sent. The rule's
total counts every attempt whose money may have moved. Two calls for the
same purchase at the same moment make one payment: the second waits for the
first to record its payment and sends nothing.

Every answer says whether asking again is safe: `ask_again` is `safe` (no
money moved), `check-status` (money may have moved: do not pay again; asking
again for the same purchase sends nothing and says how it stands) or `done`,
with the same in plain words in `ask_again_note`.

## The x402 adapter

In x402 the buyer never talks to the facilitator. The buyer signs an EIP-3009
transfer authorisation and sends it to the seller in a `PAYMENT-SIGNATURE`
header; the seller's facilitator broadcasts it. So the engine's "provider" is
the paid URL, and the adapter asks the **chain** what happened, not the seller.

| Chain says | Engine state |
|---|---|
| The authorisation's nonce is used | `completed` (verified) |
| Nonce unused, and chain time is past the expiry plus a margin | `failed` (verified): it can never execute |
| Nonce unused, expiry not reached | stays `unknown`; ask again later |

Four choices make that work after a crash:

- **The nonce is derived from the payment reference** (`nonceFor`). Recovery
  recomputes it; nothing has to be saved between signing and sending.
- **Timestamps are derived from the ledger's intent time**, not the clock.
- **The validity is recorded with the intent.** An authorisation is valid for
  `maxValiditySeconds` (default 60). The value in force is written to the
  ledger's `submitting` line, before anything is signed, and recovery judges
  the payment by that recorded value. Changing the setting never changes how
  an open payment is judged. A payment recorded before this was stored is
  given the old 300 seconds.
- **The paying wallet is recorded with the intent too.** Recovery asks the
  chain about that wallet's nonce, which needs no key, so it reaches the
  right answer even if the process was restarted holding a different key.
  The adapter refuses to sign as any wallet other than the recorded one.
- **Failure is declared on chain time**, read before the final nonce check, so
  a settlement landing just before expiry is not missed.

Other behaviour to know:

- `quote(url)` asks a paid URL, unpaid, what it wants. It returns the price
  in smallest units, the recipient, the asset, the network, the protocol
  version and whether the seller declares the payment-identifier extension.
  It uses no key, signs nothing and writes nothing. A URL that cannot be paid
  comes back as `unavailable` with a cause: `not_payable` (it answered
  without asking for payment), `unsupported` (another version, scheme,
  network or asset; what the seller does offer is listed) or `error`
  (unreachable, too slow, or requirements that are missing or malformed).
  Paying reads the seller through the same code, so a quote and a payment
  cannot disagree about what the seller said.
- `find({ network, asset, maxAmount })` asks a Bazaar discovery endpoint
  which paid HTTP services exist and keeps those this adapter could pay: the
  `exact` scheme, on that network, in that asset, listed at or below the
  maximum. `npm run find` prints them for Base Sepolia; add `--quote` to ask
  each seller its price now, and `--network <name>` to look on any other
  listed network. The script holds no key and will not run with a wallet variable
  set; it quotes through an adapter whose signer only counts its calls and
  throws, and prints the count, which is zero. A listing is a lead, not a
  price: it is what a
  directory says a seller said earlier, so the filters are applied here
  whatever the directory does with the query, entries that cannot be read
  are skipped, and seller text is cut to one short printable line. Each
  service comes with the HTTP method its listing declares; the adapter pays
  with GET only, and a seller that wants POST answers a quote as
  `not_payable`. `find`
  makes one GET that says nothing about who is asking. It uses no key and
  writes nothing, and a directory that is down comes back as `unavailable`
  with the reason. Paying never depends on it, and the payment server does
  not offer it as a tool.
- The seller's requested recipient and amount must equal what the policy
  authorised, or nothing is signed.
- Any failure before signing is a certain `failed`. Anything after sending that
  lacks a transaction hash is `unknown`, including a plain rejection by the
  seller. That payment resolves to `failed` only once the authorisation
  expires: with the default 60-second validity and the 30-second margin,
  about a minute and a half later. This is deliberately conservative.
- When the seller says why it refused, that reason is kept as a `reported`
  note on the `unknown` event, cut to one short printable line. It is a record
  of what we were told. It is never used to decide that a payment failed.
- A transaction hash from the seller makes the payment `submitted`, as a
  `reported` event. Only the chain makes it `completed`.
- Once recovery has marked a payment `completed`, the adapter finds the token
  contract's `AuthorizationUsed` event for the payment's nonce and the engine
  stores that transaction hash as a `verified` reference. The lookup reads the
  chain and sends nothing. If it fails, the payment is still `completed` and
  the lookup is tried again after a restart.
- The hash the seller reported is used in that lookup as a place to look and
  nothing more. The engine hands it to the adapter, the adapter reads that
  transaction's receipt, and the hash becomes `verified` only if the receipt
  succeeded, is in a block the reader reads, and holds that event from the
  token contract for this payer and nonce. A reported hash that fails any of
  these is never recorded as verified; the logs are searched instead.
- `settlement_pending` with a transaction hash is treated as `submitted`, never
  as failure.

### What the tests prove, and what they do not

[`packages/x402/test/x402.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/test/x402.test.ts) runs the adapter against the official `@x402/express`
seller middleware on localhost. That checks the wire format, the headers and
the EIP-712 signature against the official SDK (version 2.33.0).

The facilitator and the chain in those tests are fakes written for this
project. The tests therefore say **nothing** about how x402.org or Base Sepolia
really behave: whether the public facilitator returns `settlement_pending`,
how long it takes, what it does on a duplicate, or whether the token's
`authorizationState` call works as coded in [`packages/x402/src/chain.ts`](https://github.com/withanchor/anchor/blob/main/packages/x402/src/chain.ts).
