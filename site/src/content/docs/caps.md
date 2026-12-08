---
title: "Hard caps"
description: "0.10 USDC a payment and 2.00 in all, across every network with real funds. Constants, not settings."
---

On a network with real funds the engine applies two limits that are not
settings. They are constants in [`packages/core/src/caps.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/caps.ts):

| | USDC |
|---|---|
| One payment | at most 0.10 |
| All payments, on every network with real funds together | at most 2.00 |

They are checked before the signed rule, so a rule can allow less and never
more. No environment variable, option, rule or tool input raises them or
turns them off; changing one means editing that file. The total counts every
payment in the ledger that may have moved money, whichever rule or agent made
it, and a payment whose outcome is unknown counts until the chain says it
failed. An asset with no cap listed cannot be paid on such a network at all.

:::note[On a test network]
None of this applies on a test network: there the rule alone decides.
:::

**The total is one total.** Each network with real funds has a ledger of
its own, because a ledger belongs to one network. The 2.00 is still counted
across all of them: before every payment the payment server reads the
ledgers of the other networks with real funds, from disk, and adds what they
hold. So `ANCHOR_NETWORK` chooses where a payment is made and never how much
may be spent, and the most that can be paid across all six networks is 2.00,
not 2.00 on each. The other ledgers are only read; each still has one
writer. If one of them cannot be read, or holds another network's payments,
nothing is paid until that is put right: a total that cannot be counted is
not taken to be zero. Only a file that is not there counts as empty. A file
that cannot be opened, or one with a line in it that cannot be read, stops
every payment; the one exception is a last line with no line ending, which
is a line still being written and is read as not yet there. A server's own
ledger is held to the same: it does not start on a ledger with a line it
cannot read. If its last run died part-way through a line, that unfinished
line is moved to a file beside the ledger, `<ledger>.torn`, when it starts
again, before anything is written after it. No payment that was sent can be
in such a line: the provider is called only after the line that records the
intent is whole on disk.
