---
title: "Risks"
description: "What can go wrong. Read this before using real funds."
---

Anchor, the open-source payments engine, moves money. Read this before you put
money behind it. Each point is stated plainly because it is true today; the
[limits pages](https://withanchor.dev/docs/promise/) of the docs have the details.

- **Early software.** Nobody outside the project has
  audited or reviewed it.
- **You hold your own keys and funds.** The authors never hold your funds
  and cannot reverse, refund or recover a payment, or a key you lose.
- **Payments on a blockchain are final.** Once a transfer is on the chain,
  nothing in Anchor or anywhere else takes it back.
- **Nothing in the code limits an amount.** From version 0.2.0, where funds
  are real, what you can lose is everything the rules you signed allow, up
  to all the wallet holds. The rule you sign is the only limit: its most for
  one payment and its total. This is early software, and a bug, or a rule
  signed too large, can cost you that much. Keep no more in the wallet than
  you can lose. Earlier versions also stopped at 0.10 USDC
  a payment and 2.00 USDC in all.
- **What the signer protects against, and what it does not.** It stops an
  agent from paying outside the rule you signed: another recipient, a larger
  amount, a larger total, after the rule expires. An agent cannot write or
  widen a rule. A rule that says any seller may be paid has no other
  recipient to refuse: under one, what is left of its total can go to any
  address. It does not protect against someone who knows the
  passphrase, who can read the signer's memory, or who can change the code
  the signer starts from. If the agent runs as the same operating-system user
  as the signer, assume it could do the last two.
- **The ledger file is the record.** If it is lost:
  - *Still recoverable:* every transfer is on the chain; the signer's journal
    lists every signature it gave, with its amount, recipient and nonce; the
    rule's total still holds, because the signer counts it; on a network
    with real funds the server notices the ledger is missing and stops paying
    until a person puts it right.
  - *Not recoverable:* which purchase each payment was for, the content a
    seller sent back and its hash, and the outcome of a payment that was
    still open. Anchor cannot recover those payments without the ledger; it
    would take a person reading the chain. On a test network the payment
    server starts with a new ledger and counts from nothing; the signer's
    own count is not in the ledger, so the rule's total still holds.
- **Networks.** Only a network with a recorded real payment through the
  signer is "proven". Base is, by one payment of 0.005 USDC: that shows its
  settings are right, not that every case there has been seen. Base Sepolia
  and Tempo Moderato (test funds) are the networks `setup` prepares, and
  Base the one `setup --real-funds` does; the other five
  with real funds are "configured, untested" and refused unless you set
  `ALLOW_UNTESTED_NETWORKS=1`. On an untested network a wrong setting
  would first show up as money paid.
- **Hash lookup on public endpoints.** Whether a payment completed is decided
  from the chain's own record of the authorisation, never from a transaction
  hash. Some public endpoints refuse the log search that finds a hash, so the
  recorded hash may stay "not yet verified" while the payment is correctly
  `completed`.
- **A seller can take the payment and deliver nothing.** Anchor records "paid,
  not delivered" and does not pay again. It cannot get the money back.
- **The benchmark's limits.** It shows behaviour under faults placed where
  they do the most damage, against a facilitator and a chain written for
  this project; the live run was 30 payments for each payer, once, on one
  day, one at a time. It does not show how often faults happen, how
  concurrent payments behave, or anything about real funds. See
  [`bench/results.md`](https://github.com/withanchor/anchor/blob/main/bench/results.md) and [`bench/live-results.md`](https://github.com/withanchor/anchor/blob/main/bench/live-results.md).
- **The law where you are.** Laws on stablecoins and payments differ by
  country. Whether you may use this where you are is yours to find out.
