---
title: "Benchmark"
description: "Does it pay twice? 200 payments under injected faults, Anchor against a retrying payer."
---

This is how Anchor, the open-source payments engine, was measured. Everything
here runs from a clone of the repository
(`git clone https://github.com/withanchor/anchor.git`, then `npm install`).

`npm run bench` gives two payers the same 200 payments to make: Anchor's,
and a naive one, which is the official x402 client in a retry loop with no
record of what it has done. Each payment meets one fault from a seeded
schedule, the same fault for both: the payer killed before or after it sends,
the seller dying after it has settled, the facilitator answering 200 with no
transfer behind it, the answer lost, a second kill during recovery. Every
payer is a separate process and every kill is a real kill. The transfers are
then counted from the chain's record, not from either payer's.

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |
|---|---|---|---|---|---|---|---|---|
| Anchor | 200 | 200 | 0 | 0 | 144 | 0 | 200 | 85 |
| Naive payer | 200 | 258 | 86 | 29 | 0 | 144 | 86 | 171 |

That is seed 1, as [`bench/results.md`](https://github.com/withanchor/anchor/blob/main/bench/results.md) has it, with the table by fault, what
each column means and what the run does not show. The same seed gives the
same file. Three limits belong beside the table and not only in that file:
the facilitator and the chain are fakes; every fault is placed where it does
its damage, so this is what a fault costs and not how often it happens; and
the naive payer is one simple loop, not the best a careful client could do.

The naive payer is not x402 at its best either. It does not use the
payment-identifier extension, and the benchmark's seller does not offer it.
Where a seller does, a payer that sends the same identifier again can be
recognised. That would not have changed the rows where the payer was
killed: a payer that keeps no record comes back not knowing what it sent,
and pays as if for the first time.

**Intents completed** is paid exactly once. Anchor paid all 200, and 57 of
them at a second try: the ones killed before they were sent and the ones the
facilitator did not broadcast. Its ledger had each of those as `failed`, on
the chain's evidence that the authorisation had expired unused, and only then
did the engine make a new payment for the same purchase, with a reference of
its own. A payment whose outcome is not known is never made again. The second
try waits for the first to expire: a minute and a half on a real chain, a
moved clock here. The retry is the engine's `payIntent`, which the
benchmark's payer calls as any caller would; it is described under [One
purchase, many attempts](/docs/attempts/).

**Delivered** is the other side, and there Anchor's figure is the lower one.
For 115 payments the answer was lost after the money had moved. Anchor paid
once, did not receive what it paid for, and says so in its ledger. It does
not pay a second time to get it. The naive payer did get it for 86 of them,
by paying twice. One more limit belongs here: Anchor's result rests on its
ledger file surviving the kill.

The same comparison has been run once on Base Sepolia, with the real x402.org
test facilitator, a seller that is a process of its own and 30 payments for
each payer (`npm run bench:live`, test wallets and test USDC only). The
transfers were counted from the token contract's logs:

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left |
|---|---|---|---|---|---|---|
| Anchor | 30 | 23 | 0 | 0 | 24 | 0 |
| Naive payer | 30 | 41 | 11 | 6 | 0 | 24 |

[`bench/live-results.md`](https://github.com/withanchor/anchor/blob/main/bench/live-results.md) has the table by fault and the limits. It is a small
run, made once, and it does not come out the same twice: the facilitator and
the network failed a few times by themselves, which spared the naive payer
one duplicate and cost Anchor one payment that was never made. Only five of
the seven faults can be made against a real facilitator. That run was made
before the payer made a failed payment again, so its seven payments with no
transfer stayed unpaid, and it was not counted for the last two columns.
[`bench/live.ts`](https://github.com/withanchor/anchor/blob/main/bench/live.ts) now asks Anchor's payer again, as the local benchmark does,
and counts both columns; it has not been run since.

## The seller's side

`npm run bench:sellers` asks the other question: does a buyer that paid get
what it paid for? The official x402 seller middleware (`@x402/express`) and
Anchor's seller are each sold the same 200 purchases, by one buyer that
signs one payment for each and never a second. Each purchase meets one of
five faults, the same for both sellers: none, the seller killed once the
transfer is made, the answer lost, the buyer asking again, and a
facilitator that answers 200 with no transfer behind it.

| Seller | Purchases | Paid | Delivered | Paid but never delivered | Delivered without payment | Delivered twice for one payment |
|---|---|---|---|---|---|---|
| Official middleware | 200 | 160 | 120 | 80 | 40 | 0 |
| Anchor's seller | 200 | 160 | 160 | 0 | 0 | 0 |

That is seed 1, as [`bench/seller-results.md`](https://github.com/withanchor/anchor/blob/main/bench/seller-results.md) has it, with the table by fault,
what each column means, what is by design on each side and what the run
does not show. Its conditions belong beside the table. It ran on a fake
chain, through a fake facilitator: no network was touched. Every fault is
placed on purpose, in the window it is aimed at, so this is what a fault
costs and not how often it happens. The official middleware is set up as
the Quick Start in its own README sets it up, for one network and one
route. It keeps nothing between requests and takes the facilitator's word
that it settled, and both are its design. There is one buyer, every
payment is honest, and purchases come one at a time.

Anchor's seller pays for its row elsewhere. It sent the same kept answer
again 40 times, to the buyer that asked again. Under the false settlement
its API answered 40 times and nobody paid. And it stopped taking payments
40 times, once after each settlement the chain never showed; the benchmark
started it again each time, and a seller left alone would have sold
nothing more after the first. Its result rests on its sales ledger and its
kept answers surviving the kill.

`npm run bench:both` puts the two sides together: the two payers of the
first table, against Anchor's seller in place of the official middleware.
Anchor's payer made one transfer for each of its 200 payments, none of
them a duplicate, and was delivered all 200 of 200; against the official
middleware, above, it was delivered 85. The naive payer made 286 transfers
for its 200 payments, 86 of them duplicates, and received 171.
[`bench/results-anchor-seller.md`](https://github.com/withanchor/anchor/blob/main/bench/results-anchor-seller.md) has the tables, and the same
conditions hold: a fake chain, a fake facilitator, every fault placed.
