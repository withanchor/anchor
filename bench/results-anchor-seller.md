# Double-payment benchmark, with Anchor's seller

The double-payment benchmark (`results.md`) again, with one thing changed:
the seller is Anchor's own, not the official x402 seller middleware. Anchor's
payer and a naive x402 payer are each given the same 200 payments to make, and
each payment meets the same fault for both. The first table is what the
chain showed afterwards.

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |
|---|---|---|---|---|---|---|---|---|
| Anchor | 200 | 200 | 0 | 0 | 172 | 0 | 200 | 200 |
| Naive payer | 200 | 286 | 86 | 29 | 0 | 172 | 114 | 171 |

What the sellers' own sales ledgers recorded, set against the chain's record:

| Payer | Sales the seller took in | Delivered by the seller | Delivered and not paid | Answers sent a second time | Claimed settlements the chain never showed |
|---|---|---|---|---|---|
| Anchor | 228 | 200 | 0 | 0 | 28 |
| Naive payer | 314 | 171 | 0 | 0 | 0 |

The target for Anchor on both sides was: delivered 200 of 200, 0 duplicates,
0 unpaid deliveries. This run: delivered 200 of 200, 0 duplicates, 0 unpaid
deliveries. The target was met.

Seed `1`, 200 payments for each payer. Made by `npm run bench:both`. The
same seed and the same number of payments give this file again, byte for
byte.

## What the columns mean

The first table has the columns of `results.md`, counted the same way:
transfers from the fake chain's own record, **Delivered** from each payer's
own account of having read the answer to the end.

The second table is read from the sellers' sales ledgers after the run:

- **Sales the seller took in**: one for each payment offered to it, paid or
  not.
- **Delivered by the seller**: sales whose answer the seller recorded as
  delivered, the first time or from the kept answer.
- **Delivered and not paid**: of those, sales whose transaction the chain's
  record does not hold. This is the count of unpaid deliveries.
- **Answers sent a second time**: how often a seller sent an answer it had
  already recorded as delivered. An answer that could not be handed over
  the first time, and was when the buyer asked again, is delivered once,
  and is not counted here.
- **Claimed settlements the chain never showed**: sales the seller ended
  as `unconfirmed`, because its facilitator said "settled" and the chain
  at its finalised block never showed the transfer. None was delivered.

## What is different from `results.md`

- The seller in every lane is the proxy `sell start` starts, in front of a
  small API on this machine, with its sales ledger and its kept answers on
  disk. It reaches the lane's fake facilitator over HTTP, and reads the
  fake chain through the same JSON-RPC endpoint the payer does, with the
  reader it uses for a real chain.
- Anchor's payer sends each payment's identifier, because this seller's 402
  declares x402's `payment-identifier` extension. Whenever it starts, and
  after it has paid, it asks the seller again for every answer its ledger
  shows as paid for and not received. That asking is free: it carries the
  identifier and no payment, and the payer has nothing to sign with while
  it does it. It does the same against the official middleware in
  `results.md`, where it gets nothing, because that seller keeps nothing.
- The naive payer is unchanged. The official client it is built on sends
  no identifier, so nothing is kept for it.
- Under `settle-200-no-transfer` the naive payer made 28 transfers here, for 28
  payments. In `results.md` it makes none for that fault: the official
  middleware hands it the answer unpaid. This seller withholds the answer,
  and the naive payer pays again, this time for real.
- Each time the fake chain's clock is moved on an hour, each seller's
  confirmer makes one pass first, as it does every minute by itself.
- In Anchor's run the sellers found 28 settlements their facilitator had claimed
  and the chain never showed. A seller that finds one stops taking
  payments, and stays stopped until a person starts it again. Here the
  benchmark did, at once: a seller left alone would have sold nothing
  more from that moment. How many times a seller stopped is not in the
  table, because it depends on how many sellers the run has side by side.
- The naive payer's run has no waits in it, so no seller's confirmer made
  a pass during it. The 0 in the last column of its row says that, and
  nothing about the seller: the facilitator made the same false claims in
  that run, and those sales were still open when it ended. None was
  delivered.

## By fault

| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |
|---|---|---|---|---|---|---|---|
| `none` | 28 | 28 | 0 | 0 | 28 | 0 | 0 |
| `kill-before-send` | 29 | 29 | 0 | 0 | 29 | 0 | 0 |
| `kill-after-send` | 29 | 29 | 0 | 0 | 58 | 29 | 0 |
| `seller-dies-after-settlement` | 29 | 29 | 0 | 0 | 29 | 0 | 29 |
| `settle-200-no-transfer` | 28 | 28 | 0 | 0 | 28 | 0 | 0 |
| `response-lost` | 28 | 28 | 0 | 0 | 56 | 28 | 0 |
| `restart-during-recovery` | 29 | 29 | 0 | 0 | 58 | 29 | 0 |

| Fault | Payments | Anchor: completed | Anchor: delivered | Naive: completed | Naive: delivered |
|---|---|---|---|---|---|
| `none` | 28 | 28 | 28 | 28 | 28 |
| `kill-before-send` | 29 | 29 | 29 | 29 | 29 |
| `kill-after-send` | 29 | 29 | 29 | 0 | 29 |
| `seller-dies-after-settlement` | 29 | 29 | 29 | 29 | 0 |
| `settle-200-no-transfer` | 28 | 28 | 28 | 28 | 28 |
| `response-lost` | 28 | 28 | 28 | 0 | 28 |
| `restart-during-recovery` | 29 | 29 | 29 | 0 | 29 |

- `none`: Nothing goes wrong.
- `kill-before-send`: The payer is killed once it has decided to pay and before it has sent anything.
- `kill-after-send`: The payer is killed once the payment has settled, before the seller answers.
- `seller-dies-after-settlement`: The seller settles the payment, drops the connection without answering, and stays down for as long as the payer keeps trying.
- `settle-200-no-transfer`: The facilitator answers the settle call with HTTP 200 and a success, and makes no transfer.
- `response-lost`: The payment settles and the connection drops before the answer. The seller stays up.
- `restart-during-recovery`: Killed after sending, as above, and killed once more just after it has started again.

- 57 of Anchor's 200 intended payments were made again, in 57 new
  payments, each once the first could no longer be paid.
- Recorded as paid with nothing on the chain: Anchor 0, naive payer 0.

## What this does not show

Everything `results.md` says it does not show holds here too. And:

- **A seller process that really dies.** The seller runs inside the
  benchmark here, and its death is every connection to it being cut, so
  it goes on working behind the cut. A seller killed for real, and started
  again from its ledger, is in the seller benchmark (`seller-results.md`).
- **Finality.** The fake chain makes every block final at once. On Base
  the finalised block trails by minutes.
- **Waiting.** The hours are a moved clock. The seller is handed the moved
  clock, and its ledger is stamped by the clock of this machine, which is
  not moved. The run moves the clock on by three hours at most, and stops
  with an error before that could count against the 24 hours an answer
  is kept.
- **Load, or a hostile buyer.** One wallet makes every payment, and the
  seller's limits per source and per buyer are off. Every payment is
  honest.
- **Another seller's redelivery.** What the payer is sent again depends on
  the seller keeping answers. Against a seller that keeps none, Anchor's
  payer is where `results.md` leaves it: paid once, and not delivered.
