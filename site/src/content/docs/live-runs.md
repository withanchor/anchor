---
title: "Live runs"
description: "The experiments on Base Sepolia, run by hand, and the chaos run."
---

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
| A POST | Set `RESOURCE_URL=http://localhost:4021/ask`, then `npm run pay -- --data '{"query":"x"}'` | The seller answers with the size and SHA-256 of the body it was given. Are they what the buyer printed? |
| Empty wallet | Pay from a wallet with no test USDC | How long until `failed`? (Expect the expiry wait.) |
| Wrong recipient | Change `PAY_TO` for the buyer only | Should fail before signing |
| Check on a block explorer | Look up the buyer address | Exactly one transfer per completed payment |

## Many payments, killed at random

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
