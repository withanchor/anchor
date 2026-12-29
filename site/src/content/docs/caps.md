---
title: "What limits real funds"
description: "From version 0.2.0 the rules you sign are the only limit. What you can lose is all they allow, up to what the wallet holds."
---

**What you can lose is everything the rules you signed allow, up to all the
wallet holds.** From version 0.2.0 nothing in the code of
Anchor, the open-source payments engine, limits an amount.
A bug, a rule signed too large, or an agent talked into paying the wrong
address can cost you that much, and a payment on a chain cannot be taken
back. Keep no more in the wallet than you can lose.

:::caution[Earlier versions were different]
Earlier versions also stopped at 0.10 USDC a payment and 2.00 USDC
in all, whatever a rule said. From 0.2.0 that is gone. A rule you signed for
more than that, and that has not ended, is now good for all it says.
:::

## What still holds a payment back

| | Who says it |
|---|---|
| The most for one payment | the rule |
| The total | the rule, over every network with real funds together |
| Who is paid | the rule: a list of addresses, or any seller |
| Until when | the rule's end date |
| Above which amount you are asked | the rule, if you gave it one |
| Which asset | the code: only USDC is paid where funds are real |

The engine checks the rule before a payment, and the signer checks it again
by a count of its own. No environment variable, option or tool input changes
what a rule allows, and an agent cannot sign one. How to sign one is on
[Your rules](/docs/rules/).

**Rules add up.** Each rule id has a total of its own, and nothing limits the
sum of several. The signer obeys every rule signed with your rule key that
has not ended, also one you have replaced or whose file you deleted, if
somebody has a copy.

## Ending a rule early

A rule cannot be called back. It ends in one of these ways:

- **Its end date passes.** Give a rule for real funds a near one.
- **A newer version of the same id is used.** Sign one, and pay once under it.
  From then on the signer refuses the older version. Signing alone is not
  enough: the signer learns of a version when it signs under it.
- **You move to a new keystore**, with a new rule key and a new wallet. The new
  signer obeys nothing the old key signed. Send what is left in the old
  wallet on first.

To stop everything at once, now, run `withanchor pause`: [the signer signs
nothing](/docs/signer/#stopping-every-payment) until you resume it.

## When you upgrade

The first time a signer for real funds starts with a version that has no
limit of its own, it asks you before it asks for the passphrase:

```text
Type "my rules are the limit" to go on:
```

If a rule you signed earlier allows more than you mean, do not go on. End
that rule first. Anything but those words starts nothing. The question comes
once for a wallet and its rule key, and never for test money. A signer that
was started before the upgrade keeps its old limits until you stop it and
start it again.

## One total for a rule

<span class="new-tag">New in 0.2.0</span>

Each network with real funds has a ledger of its own, because a ledger
belongs to one network. A rule's total is still counted across all of them:
before every payment the payment server reads the ledgers of the other
networks with real funds, from disk, and adds what they hold under the same
rule id. So `ANCHOR_NETWORK` chooses where a payment is made and never how
much may be spent. The count takes in every payment that may have moved
money, and one whose outcome is unknown counts until the chain says it
failed. The other ledgers are only read; each still has one writer.

If one of them cannot be read, or holds another network's payments,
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
