# Refunds: sending a buyer's money back, once

A design for step 4.7.3 of the plan. Nothing here is built. It was written
against `main` at `e77f843` and audited on 23 December 2026; what the audit
changed is listed in section 10. The questions for the owner are in section
11.

**Approved by the owner on 23 December 2026, every question as recommended.**

*28 December 2026: the hard caps this design speaks of were removed for 0.2.0.
A refund is held to the rule it is sent under, and to nothing in the code.*

## The design in short

A refund is a new transfer, made by a person. A payment on the chain cannot be
reversed.

```
withanchor sell refund <sale>
```

The command finds the sale and sends the amount back to the address that paid,
using `withanchor send` and all its guards. The seller's proxy then checks the
chain and records the refund. Anchor never decides who is owed one.

The first part of this step exists already: the seller's refund terms are in
its configuration and in every 402.

## 1. What `sell refund` does

It needs a person at a terminal, as `approve` does. In order:

1. **Find the sale** in the sales ledger, by its id or its transaction, and
   refuse if it cannot be refunded:

   | The sale | |
   |---|---|
   | Confirmed by the chain | Can be refunded, delivered or not |
   | Refused or cancelled, but paid anyway (`late_payment`) | Can be refunded. Needs a change to the core: section 5 |
   | Still being confirmed | Refused: ask again later |
   | No money arrived, not in the ledger, or already refunded | Refused, with the reason |

2. **Show it to the person**: the amount, the buyer's address, the network,
   what was bought, and whether it was delivered. If the seller's refund
   window has passed it says so. The person types `refund` to go on. A
   transfer cannot be taken back.
3. **Write a refund file**, one per sale, beside the sales ledger. This is on
   disk before anything is sent, and a second run cannot make a second file.
   From then on the proxy no longer hands out that sale's kept answer.
4. **Send** the whole amount with `send`, under the name `refund-<sale id>`.
5. **Add the transaction** to the refund file.

`sell refund <sale> --cancel` removes the refund file, so a refund that was
started and given up does not hold the buyer's answer back for good. It works
only when the ledger named in the file shows that nothing was sent, or that
the chain proved the transfer failed.

Partial refunds are a later decision. The documentation will say so.

## 2. Why it is never sent twice

- `send` already guarantees that one name is one transfer (I6, I7). Running
  the command again after a crash asks the chain what happened. It sends
  nothing while the transfer is open or once it is done.
- The refund file names the wallet and the ledger used. The command refuses to
  refund the same sale from another wallet or ledger, where `send` could not
  know about the first one.
- After the sales ledger says `refunded`, the command always refuses.
- `send` gives one name three attempts. If the chain proves all three failed,
  the command goes on under `refund-<sale id>-2`, and writes that in the file
  first.

| Killed | Running it again |
|---|---|
| Before the file is written | Starts from the beginning |
| After the file, before sending | Sends once |
| While sending | Asks the chain. Sends only if the chain proves the first never happened |
| After sending, before the transaction is noted | Finds it in the ledger and notes it |

## 3. Who writes in the sales ledger

Only one program may write in it, and that is the running proxy. So the
command only reads the ledger, and leaves its refund file for the proxy.

The proxy does not trust the file. On its next pass it reads the chain at the
finalised block. It must find a transfer of exactly that amount, in the right
token, to that buyer, made after the sale, in a transaction not used for
another refund. For a refund made with `send`, the transfer must also come
from the wallet the file names. Then it writes `refund_sent` and `refunded`.
If the proxy is not running, it does this when it next starts, and the command
says so.

`sell earnings` and `sell receipt` already show refunds. They would also show
a refund that is started and not yet confirmed, from the refund file.

## 4. Three things that will be felt in practice

**The rule must name the buyer.** Money leaves a wallet only for an address on
a rule the owner signed, and a buyer's address is not on it. So a refund needs
a rule for that address, signed by the person. When there is none, the command
stops and prints the exact `policy create` line: this address, this amount,
one hour. I recommend a separate profile for refunds, so that the everyday
rule is not replaced. I do not recommend a rule that means "any buyer": the
signer cannot see the sales, so it could not check that.

**The hard caps apply.** With real funds, one transfer is at most 0.10 USDC
and all payments together at most 2.00 USDC. Refunds count towards both. A
sale above 0.10 USDC therefore cannot be refunded with this command, and
nothing here changes the caps.

**A payment server on the same ledger must be stopped first**, as for any
`send`. With real funds every profile on a network shares that network's one
ledger, so a seller who also buys there stops their payment server to refund.

Also, the wallet may not be where the proxy is. The proxy often runs on a
server, while the signer is on a person's own computer, or the receiving
address is an ordinary wallet Anchor does not control.

For all of these there is a second form:

```
withanchor sell refund <sale> --sent <transaction>
```

It sends nothing. It records a refund the person has already made themselves,
with any wallet. The proxy makes the same check on the chain before it writes
anything.

## 5. Changes to `packages/core`

**Two.**

1. **Seller:** allow `refund_sent` and `refunded` on a refused or cancelled
   sale that has a `late_payment`, up to the amount that was paid. Today the
   ledger lists that money as owed back and has no way to record that it was
   returned.
2. **Buyer:** a new fact, `refund`, beside `reference` and `delivery`, with
   the transaction, the amount and the sender. It is written only as
   `verified`, once per payment, and moves nothing. It comes with
   `Ledger.recordRefund`, `Payment.refund` and the same rule in the ledger
   check.

**Older versions cannot open a ledger that holds one of these lines.** They
stop with an error; they do not misread it. In practice: the payment server of the
first beta, 0.2.0-beta.0, would refuse to start on a ledger in which a newer command had
recorded a refund, until it is upgraded too. The release notes must say to
upgrade every program that opens a ledger before the first refund is recorded.

There is a way to avoid this on the buyer's side: keep refunds in a small file
beside the ledger. Then the core gets no new fact and nothing breaks, but the
plan's words, "the buyer's ledger records the refund", are no longer true.

Outside the core, `packages/x402` gets one new chain read: "does this
transaction show this amount of this token reaching this address, and from
whom?" Both sides use it.

## 6. How the buyer finds out

There are three ways:

- **A payment that was never delivered.** The payment server is already
  asking for its answer (`redelivery.md`). The seller's reply becomes "a
  refund was made, by this transaction".
- **Any other payment to an Anchor seller.** `withanchor receipt <payment>
  --ask-seller` asks for the sale's status only. Anchor's seller answers with
  no content and does not count it as a redelivery. A seller that is not
  Anchor's is not asked: it would send the content.
- **Any payment at all.** `withanchor receipt <payment> --refund
  <transaction>` checks a transaction the person names. This is the only way
  for a payment that carried no identifier.

**This is less than the plan says.** The plan has the buyer's ledger record a
refund "when it next checks the payment's status". Only the first way is
automatic. For a payment that was delivered, someone has to ask.

In every case the seller's word is only a pointer. The buyer checks the chain
itself: the exact amount, to its own address, after the payment, in a
transaction not already recorded as another refund.

**What that check proves.** It proves the transfer. It cannot prove the
transfer was meant as this refund: a seller could name another transfer of the
same amount. So the fact records who sent it, and the receipt says plainly
whether that is the address that was paid or another one.

The ledger has one writer. When a payment server holds it, the receipt command
shows the refund and says it was not recorded.

A refund does **not** give money back to the rule's budget or to the hard
caps. Otherwise a seller could make a rule spend more than its owner signed.

## 7. The rules still hold

- **I1 to I7:** the refund is an ordinary payment by the seller, made with
  `send`. The buyer's payment stays `completed`, which is final (I2).
- **S4:** `refunded` comes only from a finalised read of the chain.
- **S5:** no new state and no new move.
- **Funds:** the signer, the signed rule, the caps and the ledger registry all
  apply, unchanged. A program or an agent cannot issue a refund.

## 8. Tests

All offline, against a pretend chain and a test signer:

- a refund appears in both ledgers and on the chain;
- a second refund is refused, also from another wallet or ledger;
- a refund of an unknown, unconfirmed or unpaid sale is refused;
- a kill at each point in section 2 never sends twice;
- `--sent` with a transaction for the wrong amount, address or token, or one
  already used, records nothing;
- `--cancel` is refused once anything was or may have been sent;
- a buyer told of a refund the chain does not show records nothing;
- a recorded refund gives nothing back to the buyer's budget;
- without a person at a terminal, or without the typed word, nothing happens.

A real refund on Base Sepolia needs your signer and your rule, so it waits for
you.

## 9. Left out

Partial refunds, automatic refunds, deciding disputes, any change to the hard
caps, and several refunds in one transaction.

## 10. Changed by the audit

1. **The person types `refund` before anything is sent** (section 1). The
   first draft only showed the details.
2. **`--cancel`** (section 1). A refund that was started and given up would
   have held the buyer's kept answer back for good.
3. **What the buyer's check proves is stated**, and the fact records the
   sender (section 6). The first draft called the refund confirmed by the
   chain without saying that the chain cannot tell a refund from any other
   transfer of the same amount.
4. **How the buyer asks** is defined: a status-only question, and a way to
   check a transaction by hand (section 6). As first written, asking would
   have fetched the content.
5. **The difference from the plan is stated** (section 6).
6. **What the break with older versions means in practice**, and a way to
   avoid it (section 5).
7. Smaller: a name that has used its three attempts, the sender check for
   refunds made with `send`, and the shared ledger with real funds.

## 11. Questions for the owner

1. **Are the two changes to `packages/core` in section 5 approved**, knowing
   that older versions cannot open a ledger that uses them? Recommended: yes,
   with the release note. The other choice is the side file for the buyer.
2. **Does each refund need a rule signed for that buyer's address?**
   Recommended: yes. It is slower, and it keeps the promise that money goes
   only where you signed.
3. **Should `--sent` exist**, to record a refund made with another wallet?
   Recommended: yes. Without it, sales above 0.10 USDC and sellers with an
   ordinary wallet cannot record refunds at all.
4. **Is it enough that a buyer learns of a refund by itself only for a payment
   that was never delivered**, and by asking for any other? Recommended: yes.
   Watching the chain for refunds of every past payment is a large job for a
   rare event.
