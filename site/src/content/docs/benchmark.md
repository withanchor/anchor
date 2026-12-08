---
title: "Benchmark"
description: "Does it pay twice? Method, live results and limits."
---

Everything on this page runs from a clone of the repository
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
purchase, many attempts](/docs/how-it-works/#one-purchase-many-attempts).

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

## First live run

First done on 2026-12-05 (see [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md)). It needs network access and a funded test wallet, so it
has to happen on your machine.

1. Create a **new test wallet**. Never use a wallet that holds real funds.
2. Fund it with test USDC on Base Sepolia from a faucet. It needs no ETH: the
   facilitator pays gas.
3. `cp .env.example .env` and fill in `EVM_PRIVATE_KEY` and `PAY_TO`. Keep
   `.env` on your machine; it is git-ignored. These scripts hold the test
   wallet's key themselves and do not use the signer.
4. Terminal one: `npm run seller`
5. Terminal two: `npm run pay`

Then run these and write down what actually happens. All of them have been
run; [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md) has the ledger lines, timings and transaction links.

| Experiment | How | What to record |
|---|---|---|
| Normal payment | `npm run pay` | Time to `submitted`, time to `completed`, the transaction hash |
| Restart | `npm run pay -- --crash-after-intent` (test only: exits once the intent is on disk, before anything is sent), then `npm run pay -- --recover`. The window is far too short to hit with Ctrl-C | Does it reach `failed` with no transfer? Killing the buyer a moment later, after the request has left, should reach `completed` with one |
| Seller dies mid-settlement | Kill the seller right after starting `npm run pay` | Does the payment settle anyway? How does recovery resolve it? |
| Empty wallet | Pay from a wallet with no test USDC | How long until `failed`? (Expect the expiry wait.) |
| Wrong recipient | Change `PAY_TO` for the buyer only | Should fail before signing |
| Check on a block explorer | Look up the buyer address | Exactly one transfer per completed payment |

### Many payments, killed at random

```bash
npm run chaos -- --n 30  # 30 payments, which is also the default
```

Each payment is 0.01 test USDC. For each one the harness starts a buyer
process, waits for its intent to reach the ledger, and a random time later (up
to 1.5 s) kills either the buyer or the seller outright. When all are done it
stops the seller and recovers from the ledger file alone. Then it reads the
chain: every payment's nonce, and every transfer out of the buyer since the
run began. It reports completed, failed, paid-not-delivered, duplicates and
lost, and exits non-zero if any ledger outcome disagrees with the chain. Each
run writes a new ledger file, `chaos-<time>.ledger.jsonl`. The seller prints
the facilitator's full answer to each verify and settle call, and the harness
repeats any answer that was not a plain success.

The token's signing domain on Base Sepolia is `USDC`, version `2`, which is
what the seller SDK sends. A seller that states another is declined before
anything is signed.
