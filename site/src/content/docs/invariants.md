---
title: "Invariants"
description: "The seven rules every payment keeps, each with a test."
---

The state machine in [`packages/core/src/state.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/state.ts) is the product. Everything else serves it.

| # | Invariant | Enforced in | Test |
|---|---|---|---|
| I1 | A payment only moves along a listed transition | `assertTransition` | "only listed transitions are allowed" |
| I2 | `completed`, `failed` and `rejected` are terminal | `TRANSITIONS` | "terminal states have no exits" |
| I3 | A payment enters `submitting` at most once; the engine never re-sends | `Ledger.append`, `Ledger.apply` | "nothing leads back into submitting" |
| I4 | `submitting` is on disk before the provider is called | `Ledger.append` (fsync), `Engine.pay` | "a crash mid-submit is recovered from disk" |
| I5 | `unknown` is resolved only by evidence from the provider | `assertTransition` | "unknown is resolved only by a verified event" |
| I6 | One idempotency key maps to one payment | `Engine.pay`, `Ledger.create` | "the same idempotency key never acts twice" |
| I7 | One intent has at most one payment in `submitting`, `submitted` or `unknown` | `Engine.payIntent`, `Ledger.append`, `Ledger.apply`, `checkLedger` | "the ledger refuses a second open attempt for one intent" |

```
created ──> authorized ──> submitting ──> submitted ──> completed
   │                           │  │           │  │
   └──> rejected               │  └──> failed <──┘
                               └──> unknown ──> submitted | completed | failed
                                               (verified events only)
```
