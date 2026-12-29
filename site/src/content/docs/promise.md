---
title: "Where the promise stops"
description: "What \"never pays twice\" does not cover."
---

Anchor, the open-source payments engine, is a prototype. This page and the ones after it are everything I know
it does not do, or has not been shown to do, starting with the promise on the
[Overview](/docs/).

- **A purchase is what the caller says it is.** One payment is never sent
  twice, across timeouts, crashes and restarts, and one purchase (an intent)
  has at most one payment whose money may still move. Which calls are the
  same purchase is the caller's to say, with an intent id. Without one, the
  purchase is the URL, the recipient and the price: a seller that changes
  its price while a payment is open makes a new purchase, which the open
  payment does not hold back, and a purchase that completed is bought again
  when asked for again. A retry needs the last attempt proven failed, which
  on x402 means waiting for its authorisation to expire: minutes, not
  seconds. Calls at the same moment are held together within one process;
  a ledger has one writer.
- **It rests on the ledger file.** The record of what was sent is one file
  on one disk. A payer whose ledger is lost or put back to an older copy
  knows no more than a payer that never had one. The signer's own count
  still bounds the total either way. Where funds are real a missing or
  shortened ledger also stops payments (see [One total for a rule](/docs/caps/#one-total-for-a-rule)); on a test network nothing notices.
- **It believes the chain it is shown.** Outcomes are read from one RPC
  endpoint. Its chain ID is checked, and where funds are real only finalised
  blocks are read, but an endpoint that answers falsely for the right chain
  is not detected. Nothing compares two endpoints.
- **Finding out takes time.** A payment with no answer stays `unknown` until
  its authorisation is used or has expired: about a minute and a half on the
  test network. Where funds are real the finalised block is read, and on
  four of the six networks that trails by 16 to 21 minutes. Until then the
  payment counts as spent.
- **It is about the money, not the goods.** Anchor finds out whether it
  paid. It does not get you what you paid for. In the benchmark the answer
  was lost after the money moved for 115 of 200 payments: Anchor paid once,
  says "paid, not delivered" in its ledger, and stops there. Nothing goes
  back to the seller for the goods, because doing that safely needs the
  seller to recognise a payment it has already been paid for, and that is
  not designed yet.
- **It holds for one adapter.** GET and POST requests, and only the x402 `exact`
  scheme with EIP-3009. No Permit2, no Solana. A second adapter, for one
  kind of [MPP charge](/docs/mpp/) on Tempo's test network, asks the chain
  in the same way; it is young, tested offline, and has made five
  payments on a network. For any other provider the
  promise is as good as that provider's way of saying what happened, which
  an adapter has to declare (`capabilities`) and nobody has written yet.
- **`submitted` payments** are resolved only when `recover()` runs. The
  payment server runs it on start and on a timer; the example scripts run it
  in a loop until every payment is final.
