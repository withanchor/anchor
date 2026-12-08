---
title: "Overview"
description: "The open-source payments engine: signed spending rules, a record that survives a crash, and recovery that never pays twice."
---

Anchor, the open-source payments engine, is for code and agents that pay for
things: a spending rule the developer signs, a record of every payment that
survives a crash, one call to the provider, and recovery that asks what
happened and sends nothing.

**It never sends a payment twice, and it always finds out what happened.**

A payment goes wrong in one way that matters. The request leaves, and the
answer does not come: a timeout, a dropped connection, a process killed
part-way. The money may have moved, or not. A payer that tries again may pay
twice. A payer that gives up may have paid and not know it.

Anchor does neither.

1. **The intent is on disk before anything is sent.** One line in an
   append-only ledger, written through to the disk, with everything needed to
   recognise the payment later.
2. **A payment is sent at most once.** No payment is sent again, whatever
   came back, and there is no failover. A purchase is tried again, as a new
   payment, only once its last attempt is known not to have moved money (see
   [One purchase, many attempts](/docs/how-it-works/#one-purchase-many-attempts)).
3. **No answer means `unknown`, and never "failed".** A payment that may have
   moved money counts against the budget until it is known not to have.
4. **`unknown` is settled by evidence.** On start and on a timer, recovery
   asks the chain whether this payment's authorisation was used. Used:
   `completed`. Expired unused: `failed`, and it can never execute. Recovery
   reads; it sends nothing.

These are seven invariants in one file, [`packages/core/src/state.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/state.ts), each with
a test (see [The invariants](/docs/invariants/)). [The benchmark](/docs/benchmark/) is the same promise put to
200 payments and a schedule of faults, beside a payer that has none of this.

The promise is about one payment, and it rests on the ledger file and on
reading the chain. What it does not cover is under [Limits](/docs/limits/#limits). Read that
before trusting any of this with money.

**x402 and repeated payments.** The first adapter is for x402, where a buyer
pays for a URL by signing a transfer authorisation and sending it to the
seller. x402 has an answer of its own to a payment made twice: the
payment-identifier extension, with which a buyer sends an identifier and a
seller that supports it can recognise the same payment coming again. It is
optional, and it is the seller's to offer: for four sellers outside this
project we noted whether they declared it, and none did ([`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md)). And it
does not help a payer that has lost its state. A payer killed part-way does
not know which identifier it sent, or whether it sent anything, and it
starts again with a new one. Anchor asks nothing of the seller for this.
What it needs to recognise a payment is in its own ledger before the payment
leaves, and the question is put to the chain. Anchor reports whether a
seller declares the extension (`quote`) and does not use it yet.

**Status: version 0.1.0.** The six packages are on npm and the code is
public. It is early software and has not been audited.
The tests run offline: the x402 adapter is tested against the official x402
seller SDK with a fake facilitator and a fake chain. Every live experiment
under [First live run](/docs/benchmark/#first-live-run) has been run by hand through x402.org on Base Sepolia
with test USDC, once or twice each, including a buyer and a seller killed
mid-settlement. A chaos run then made 30 payments and killed the buyer or
the seller at a random moment in each: 22 completed, 8 failed, and the chain
showed exactly 22 transfers, with no duplicate and none lost. An agent
connected to the payment server has paid for a URL and received it, been
refused one priced over its rule, and had the server killed under it
mid-payment and the payment resolved from the chain on restart: one
transfer, none, one. It has also paid a seller we do not control, found
through Bazaar discovery and settled by a facilitator we had not used
before. With real funds, under hard caps of 0.10 USDC a payment and 2.00 in
all: one payment of 0.005 USDC on Base mainnet before the separate signer
existed, and one through the payment server and the signer on 7 December
2026 ([its record](https://github.com/withanchor/anchor/blob/main/docs/evidence/base-mainnet.json)). [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md) is the notebook of all of it.

## Security, licence and contributing

- **A security problem**: privately, to security@withanchor.dev, as
  [SECURITY.md](https://github.com/withanchor/anchor/blob/main/SECURITY.md) says. Never in a public issue. An issue about
  anything else asks for the output of `ledger check`, never the ledger, a
  key or a passphrase.
- **Licence**: Apache License 2.0 ([LICENSE](https://github.com/withanchor/anchor/blob/main/LICENSE), [NOTICE](https://github.com/withanchor/anchor/blob/main/NOTICE)).
- **Contributing**: [CONTRIBUTING.md](https://github.com/withanchor/anchor/blob/main/CONTRIBUTING.md). The invariants are
  not relaxed, and every change keeps the tests and the typecheck clean.
- **Changes**: [CHANGELOG.md](https://github.com/withanchor/anchor/blob/main/CHANGELOG.md), and the release notes in
  [`docs/releases/`](https://github.com/withanchor/anchor/tree/main/docs/releases).
