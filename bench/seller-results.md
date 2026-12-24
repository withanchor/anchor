# Seller benchmark

The official x402 seller middleware (`@x402/express`) and Anchor's seller
are each sold the same 200 purchases by the same buyer. Each purchase meets the
same fault for both. The buyer signs one payment for a purchase and never a
second.

| Seller | Purchases | Paid | Delivered | Paid but never delivered | Delivered without payment | Delivered twice for one payment |
|---|---|---|---|---|---|---|
| Official middleware | 200 | 160 | 120 | 80 | 40 | 0 |
| Anchor's seller | 200 | 160 | 160 | 0 | 0 | 0 |

Seed `1`, 200 purchases for each seller. Made by `npm run bench:sellers`. The
same seed and the same number of purchases give this file again, byte for
byte.

## What the columns mean

- **Paid** counts purchases for which the fake chain's own record shows a
  transfer to the seller. No seller and no facilitator is asked.
- **Delivered** counts purchases whose answer the buyer received and read
  to the end, at once or by asking again. It is the buyer's count, not the
  seller's.
- **Paid but never delivered**: the chain shows the transfer, and the buyer
  never received the answer, however it asked.
- **Delivered without payment**: the buyer received the answer, and the
  chain shows no transfer.
- **Delivered twice for one payment**: the buyer received two different
  answers of the API for one purchase. The API numbers every answer it
  makes, so the same answer sent a second time is not counted here. It is
  counted in the second table below.

## What ran

- Each seller is a process of its own, in front of the same API on this
  machine. The official middleware is set up as the Quick Start in its own
  README sets it up, for one network and one route, and its route passes
  the request on to the API. Anchor's seller is the proxy `sell start`
  starts, with its sales ledger and its kept answers on disk.
- The buyer asks the price, signs one EIP-3009 payment and sends it. To a
  seller whose 402 declares x402's `payment-identifier` extension it sends
  an identifier with the payment, as that extension shapes it. Anchor's
  seller declares the extension. The official middleware, set up as its
  Quick Start sets it up, does not.
- A buyer with no answer asks again, up to 3 times, with the same request
  and the same payment header. Then an hour passes on the fake chain's
  clock, which outlasts the payment's 60 seconds, and it asks once more. It
  never signs a second payment.
- A seller that dies is killed for real, from outside, at the moment the
  facilitator has made the transfer. Whatever runs it starts it again:
  here, the benchmark, before the buyer's next ask. Anchor's seller has its
  ledger and its kept answers. The official middleware has nothing.
- The facilitator and the chain are fakes. The facilitator checks the
  signature, the recipient and the amount, and refuses at `/verify` a
  payment the chain shows as used or expired. No network was touched.

## By fault

| Fault | Purchases | Official: paid | Official: delivered | Official: paid, never delivered | Official: delivered, not paid | Anchor: paid | Anchor: delivered | Anchor: paid, never delivered | Anchor: delivered, not paid |
|---|---|---|---|---|---|---|---|---|---|
| `none` | 40 | 40 | 40 | 0 | 0 | 40 | 40 | 0 | 0 |
| `seller-dies-after-settlement` | 40 | 40 | 0 | 40 | 0 | 40 | 40 | 0 | 0 |
| `response-lost` | 40 | 40 | 0 | 40 | 0 | 40 | 40 | 0 | 0 |
| `buyer-re-asks` | 40 | 40 | 40 | 0 | 0 | 40 | 40 | 0 | 0 |
| `settle-200-no-transfer` | 40 | 0 | 40 | 0 | 40 | 0 | 0 | 0 | 0 |

| Fault | Purchases | Official: same answer sent again | Official: API answered, nobody paid | Official: answers the API made | Anchor: same answer sent again | Anchor: API answered, nobody paid | Anchor: answers the API made |
|---|---|---|---|---|---|---|---|
| `none` | 40 | 0 | 0 | 40 | 0 | 0 | 40 |
| `seller-dies-after-settlement` | 40 | 0 | 0 | 40 | 0 | 0 | 40 |
| `response-lost` | 40 | 0 | 0 | 40 | 0 | 0 | 40 |
| `buyer-re-asks` | 40 | 0 | 0 | 40 | 40 | 0 | 40 |
| `settle-200-no-transfer` | 40 | 0 | 40 | 40 | 0 | 40 | 40 |

- `none`: Nothing goes wrong.
- `seller-dies-after-settlement`: The seller's process is killed once the facilitator has made the transfer and before the facilitator has answered the seller. It is started again, and the buyer asks again.
- `response-lost`: The transfer is made and the buyer's connection drops before the answer. The seller stays up, and the buyer asks again.
- `buyer-re-asks`: Nothing goes wrong. The buyer has its answer and asks again all the same, 2 times, with the same request and the same payment.
- `settle-200-no-transfer`: The facilitator answers the seller's settle call with HTTP 200 and a success, and makes no transfer.

In all, the API made 200 answers behind the official middleware and 200
behind Anchor's seller, for 200 purchases each.

## What is by design, on each side

- **The official middleware keeps nothing between requests, and that is
  its design.** It verifies, runs the route, settles and answers, within
  one request. When the answer is lost after the transfer, or the process
  dies, a second request with the same payment is a payment the chain has
  already used, and it is refused. That is the whole of its "paid but
  never delivered". x402 offers the `payment-identifier` extension as an
  idempotency key; keeping answers under it is left to whoever builds the
  seller, and a seller that built that would be doing part of what
  Anchor's seller does.
- **The official middleware takes the facilitator's word that it settled,
  and that is its design too.** It does not read the chain. Its "delivered
  without payment" is every purchase the facilitator lied about.
- **Anchor's seller sends the same answer again, on purpose.** A buyer
  that names its payment's identifier is sent the kept answer again, up to
  five times, for 24 hours. The API is not called again and nothing new is
  handed out, so this is not counted as "delivered twice". It is the
  "same answer sent again" column.
- **Anchor's seller calls the API before it settles, and that costs
  something.** In its default order of work the API has already answered
  when the facilitator is asked to settle. Under `settle-200-no-transfer`
  the answer is then withheld, and the API did the work for nothing: the
  "API answered, nobody paid" column. A route can be set to settle first
  (`"flow": "upfront"`), which this benchmark does not run.
- **Anchor's seller stopped taking payments 40 times**, once after each
  settlement the facilitator claimed and the chain never showed. It stays
  stopped until a person starts it again; here the benchmark did, each
  time, at once. A seller left alone would have sold nothing more after
  the first of them.

## What this does not show

- **How often any of this happens.** Every fault is placed in the window
  it is aimed at. This is what each fault costs when it happens.
- **How a real facilitator or a real chain behaves.** Both are fakes. The
  fake facilitator refuses a used payment at `/verify`, as the official
  facilitator code in `@x402/evm` does when it simulates the transfer. A
  facilitator that did not would have the official middleware run its
  route a second time before the settlement failed.
- **Finality.** The fake chain makes every block final at once. On Base
  the finalised block trails by minutes, and a seller that died after the
  transfer can tell its buyer "ask again later" for that long.
- **Waiting.** Where a seller says "ask again in N seconds" the buyer asks
  again after 200 ms. The hour is a moved clock, moved for the whole of
  Anchor's seller process, so that what it writes down and what it compares
  are in the same time.
- **A buyer that pays again.** This buyer signs once. What a buyer does
  after a payment that bought nothing is the other benchmark
  (`results.md`, `results-anchor-seller.md`).
- **A hostile buyer.** Every payment here is honest. Forged, replayed and
  misdirected payments are a test, not this table
  (`packages/seller/test/hostile.test.ts`).
- **Load.** One buyer, one purchase at a time. Anchor's limits per source
  and per buyer are off, because one address on one machine makes every
  purchase.
- **Lost files.** Anchor's result rests on its sales ledger and its kept
  answers surviving the kill. A seller whose disk is lost remembers as
  little as the official middleware.
