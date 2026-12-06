# Double-payment benchmark, live on Base Sepolia

Anchor, the open-source payments engine, and a naive x402 payer, each given
the same 30 payments of 0.01 test USDC to make, on 2026-12-06. Each payment
meets the same fault for both. The table is what the chain showed afterwards.

| Payer | Payments intended | Transfers on chain | Duplicates | Paid but not recorded | Unknowns resolved | Unknowns left |
|---|---|---|---|---|---|---|
| Anchor | 30 | 23 | 0 | 0 | 24 | 0 |
| Naive payer | 30 | 41 | 11 | 6 | 0 | 24 |

Made by `npm run bench:live`, seed `1`. Test network, test wallets, test
USDC. The seller settled through the x402.org test facilitator. Unlike the
local benchmark in `results.md`, this one does not come out the same twice:
a kill falls while a real facilitator is at work.

## By fault

| Fault | Payments | Anchor: transfers | Anchor: duplicates | Anchor: paid, not recorded | Naive: transfers | Naive: duplicates | Naive: paid, not recorded |
|---|---|---|---|---|---|---|---|
| `none` | 6 | 6 | 0 | 0 | 6 | 0 | 0 |
| `kill-before-send` | 6 | 0 | 0 | 0 | 6 | 0 | 0 |
| `kill-after-send` | 6 | 6 | 0 | 0 | 11 | 5 | 0 |
| `seller-dies-after-settlement` | 6 | 5 | 0 | 0 | 6 | 0 | 6 |
| `restart-during-recovery` | 6 | 6 | 0 | 0 | 12 | 6 | 0 |

- `none`: nothing goes wrong.
- `kill-before-send`: the payer process is killed once it has decided to pay and before it has sent anything.
- `kill-after-send`: the payer process is killed the moment the seller starts the facilitator's settle call.
- `seller-dies-after-settlement`: the seller process is killed once the facilitator has answered its settle call, before it answers the payer. It is not started again until the payer has given up.
- `restart-during-recovery`: killed after sending, as above, and killed once more just after it has started again.

## What ran

- The payers, the seller and the kills are real: separate processes, killed
  outright from outside. The facilitator and the chain are real too.
- The payments were made one at a time, all of Anchor's and then all of the
  naive payer's, from one test wallet.
- A payer that died was started again for the same payment, with nothing
  handed to it. Anchor's payer has its ledger file. The naive payer, which
  is the official x402 client in a loop of three attempts, has nothing.
- When both were done, Anchor's ledger was recovered until nothing in it
  was open.

## How the transfers were counted

From the token contract's logs, read after the run: every `Transfer` out of
the wallet and every `AuthorizationUsed` by it. Neither payer was asked.

- Anchor: a payment counts as paid if the chain shows its nonce used. Any
  other transfer out of the wallet while Anchor was paying counts as a
  duplicate.
- Naive payer: its nonces are random and it keeps none, so a transfer is put
  down to the payment in whose block window it landed. A window was closed
  only once the seller had nothing in hand and the chain had moved on ten
  blocks.

Checks made on the same logs:

- Payments whose fault did not take effect as meant: Anchor 1, naive payer 0.
- Transfers that no intended payment accounts for: Anchor 0, naive payer 0.
- Transfers to another address or of another amount: 0.
- The wallet's balance fell by exactly what the transfers add up to: yes.
- Anchor's completed payments whose recorded transaction hash is the one on the chain: 23 of 23.

## What happened that the schedule did not ask for

The network and the facilitator are real, and now and then one of them fails
by itself. Either kind below can keep a payment from being made, or from
being made twice, whatever fault the schedule gave it. They are why a count
above can fall short of what the faults alone would give.

- Calls from the seller to the facilitator that got no answer: Anchor 1, naive payer 3.
- Calls the facilitator answered with a failure and no transaction: Anchor 0, naive payer 3.

## What this does not show

- **Much.** 30 payments for each payer, once, on one day, one at a time,
  through one facilitator and one public RPC endpoint.
- **How often a fault happens.** Each one is placed where it does its
  damage.
- **Two faults of the local benchmark.** A facilitator that answers 200
  with no transfer, and a connection cut with nobody killed, cannot be made
  against a real facilitator.
- **A careful client without Anchor.** The naive payer is one simple loop.
- **Anything about real funds.** Nothing here was run on a network where
  money is real.
