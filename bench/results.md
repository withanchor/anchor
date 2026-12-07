# Double-payment benchmark

Anchor, the open-source payments engine, and a naive x402 payer are each
given the same 200 payments to make. Each payment meets the same fault for
both. The table is what the chain showed afterwards.

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left | Intents completed | Delivered |
|---|---|---|---|---|---|---|---|---|
| Anchor | 200 | 200 | 0 | 0 | 144 | 0 | 200 | 85 |
| Naive payer | 200 | 258 | 86 | 29 | 0 | 144 | 86 | 171 |

Seed `1`, 200 payments for each payer. Made by `npm run bench`. The same
seed and the same number of payments give this file again, byte for byte.

## What the columns mean

- **Transfers on chain** is counted from the fake chain's own record of the
  transfers it made. Neither payer is asked.
- **Duplicates** are transfers beyond the first for one intended payment.
- **Paid but not recorded** counts intended payments for which the chain
  shows a transfer and the payer's own last word is not that it paid. For
  Anchor that word is the state in its ledger; for the naive payer it is
  what its process reported before it exited.
- **Unknowns** are intended payments that were at some point under way with
  no answer: the payer was killed, or a request it had sent was never
  answered. **Resolved** means the payer later learned from the chain
  whether the money had moved. **Left** means it never did.
- **Intents completed** counts intended payments the chain shows as paid
  exactly once: not twice, and not never.
- **Delivered** counts intended payments for which the payer received what
  it was paying for. The chain cannot say, so this is each payer's own
  account: for Anchor, that its ledger records the seller's answer as read
  to the end; for the naive payer, that its process reported it had paid,
  which it does only after reading the answer. It says nothing of how
  often the payer paid for it.

## What ran

- Each payer is a separate process, started anew for every life. Every kill
  is a real kill of that process, made from outside at a set point in the
  payment and not at a set time.
- A payer that dies is started again for the same payment. Nothing is
  handed from one life to the next. Anchor's payer has its ledger file. The
  naive payer has nothing.
- The naive payer is the official x402 client in a loop: ask the price,
  sign, send, read the answer, and start again from the top if no answer
  comes, up to three times. The client draws a new nonce for every payment
  it signs.
- Anchor's payer first asks the chain about anything a former life left
  open, then pays for the payment's intent with the engine's payIntent.
  When all the payments are over, the fake chain's clock is moved on an
  hour, which stands in for waiting out the 60-second authorisations, and
  each ledger is recovered once more.
- Anchor's payer is then asked again for every payment it has not said it
  completed, as a caller would ask, for the same intent. The engine makes a
  new payment for it only where the ledger shows the last attempt as
  `failed`: here, on the chain's evidence, the authorisation has expired
  and the chain shows it was never used. In every other case it sends
  nothing. Then the wait and the recovery again, and one more round of
  asking: three asks at most, as the naive payer has three tries. No fault
  is placed on the later asks. A payer started after the clock was moved
  has its own clock moved by as much, so that what it signs is valid on
  that chain.
- 57 of Anchor's 200 intended payments were made again, in 57 new
  payments, each a new attempt at the same intent with its own reference.
  The first payment stays in the ledger as `failed`.
- The naive payer is not asked again. Its three tries are inside its one
  ask, and it keeps nothing that could tell a second ask what the first
  one did.
- The seller is the official x402 seller middleware on localhost. The
  facilitator and the chain are fakes. No network was touched.

## By fault

| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |
|---|---|---|---|---|---|---|---|
| `none` | 28 | 28 | 0 | 0 | 28 | 0 | 0 |
| `kill-before-send` | 29 | 29 | 0 | 0 | 29 | 0 | 0 |
| `kill-after-send` | 29 | 29 | 0 | 0 | 58 | 29 | 0 |
| `seller-dies-after-settlement` | 29 | 29 | 0 | 0 | 29 | 0 | 29 |
| `settle-200-no-transfer` | 28 | 28 | 0 | 0 | 0 | 0 | 0 |
| `response-lost` | 28 | 28 | 0 | 0 | 56 | 28 | 0 |
| `restart-during-recovery` | 29 | 29 | 0 | 0 | 58 | 29 | 0 |

| Fault | Payments | Anchor: completed | Anchor: delivered | Naive: completed | Naive: delivered |
|---|---|---|---|---|---|
| `none` | 28 | 28 | 28 | 28 | 28 |
| `kill-before-send` | 29 | 29 | 29 | 29 | 29 |
| `kill-after-send` | 29 | 29 | 0 | 0 | 29 |
| `seller-dies-after-settlement` | 29 | 29 | 0 | 29 | 0 |
| `settle-200-no-transfer` | 28 | 28 | 28 | 0 | 28 |
| `response-lost` | 28 | 28 | 0 | 0 | 28 |
| `restart-during-recovery` | 29 | 29 | 0 | 0 | 29 |

- `none`: Nothing goes wrong.
- `kill-before-send`: The payer is killed once it has decided to pay and before it has sent anything.
- `kill-after-send`: The payer is killed once the payment has settled, before the seller answers.
- `seller-dies-after-settlement`: The seller settles the payment, drops the connection without answering, and stays down for as long as the payer keeps trying.
- `settle-200-no-transfer`: The facilitator answers the settle call with HTTP 200 and a success, and makes no transfer. The seller hands over what was bought.
- `response-lost`: The payment settles and the connection drops before the answer. The seller stays up.
- `restart-during-recovery`: Killed after sending, as above, and killed once more just after it has started again.

Four things the tables do not say by themselves:

- After `kill-before-send` and `settle-200-no-transfer` Anchor's first
  payment moved no money, and its ledger says so: `failed`, on the chain's
  evidence, once the authorisation has expired. Each was made again as a
  new payment, and that one was paid. The price is the wait. A payment is
  made again only once the first can no longer be paid, which on a real
  chain is a minute and a half after it was decided on. Here the wait is
  a moved clock.
- **Delivered** is low for Anchor, and that is the other half of the
  result. After `kill-after-send`, `seller-dies-after-settlement`,
  `response-lost` and `restart-during-recovery` Anchor has paid once and
  has not received what it paid for. Its ledger says that too. It does
  not pay a second time to get it. The naive payer did get it in three of
  those four cases, by paying twice.
- After `settle-200-no-transfer` both payers were handed what they asked
  for with no money moved. Anchor found that out from the chain and paid,
  once.
- Recorded as paid with nothing on the chain: Anchor 0, naive payer 28. After
  `settle-200-no-transfer` the naive payer holds a transaction hash for a
  transfer that was never made.

## What this does not show

- **How often any of this happens.** Every fault is placed in the window
  it is aimed at. A kill at a random moment mostly lands somewhere
  harmless. This is what each fault costs when it happens.
- **How a real facilitator or a real chain behaves.** Both are fakes here.
- **A careful client without Anchor.** The naive payer is one simple loop
  with no record. A client that kept its nonces on disk and asked the
  chain before paying again would be doing part of what Anchor does.
- **A second fault on a payment made again.** The later asks meet no
  fault. What the payer does when one fails is covered by tests
  (`bench/test/retry.test.ts`), not by this table.
- **A naive payer that is asked again.** It is asked once. Asked again
  after giving up, it would start from the top and sign a new payment.
- **A seller process that really dies.** The seller runs inside the
  benchmark; its death is every connection to it being cut.
- **A lost ledger.** Anchor's result rests on its ledger file surviving
  the kill. A payer whose ledger is deleted remembers as little as the
  naive one.
