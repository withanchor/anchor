---
title: "Approval above a set amount"
description: "Hold back payments above an amount until a person approves each one."
---

A rule may name an amount above which it pays nothing on its own:

```bash
withanchor policy create --asset USDC --max-per-payment 50000 --max-total 500000 --approve-above 10000 --destination 0x209693Bc6afc0C5328bA36FaF03C514EF312287C --expires-in 1h
```

A payment at or below `approveAbove` is paid as before. One above it is
refused and recorded: nothing is signed, and the refusal names the payment
and the command a person runs: `npx @withanchor/cli approve` followed by
that payment's id, given whole in the refusal. Copy it from there.

`approve` reads that payment from the ledger, shows what would be paid, to
whom, for which URL and on which network, and asks for the rule passphrase.
With it, it signs an approval for exactly that payment, with the key the
rule is signed with, and writes it to the `approvals` folder beside the
signed rule (after `setup`, in the profile's folder in your own state
folder; `.anchor/approvals/` for a rule kept in the project). It prints the
file's path. It pays
nothing. Like signing a rule, it takes a person at a terminal: no option,
variable or file supplies the passphrase, and run from a script, through a
pipe or by an agent's tool it stops before it has read or written anything.

For a POST, the approval is also for the body, so the person has to see it.
The ledger holds the hash of a body and never the body. The command in the
refusal therefore ends in `--data-file` and the name of a file that holds
the body: the file `withanchor fetch` was given, or `FILE`, which stands for
one you make. `approve` hashes that file first. If it is not the body that
was refused, to the byte, nothing in it is shown and nothing is signed. A
line end that an editor adds makes it another body. If it is, the size and
the text are shown before the passphrase is asked for: up to 2,000
characters, with anything a terminal would act on spelled out. A longer body
says how much is not shown, and one that is not text shows its size only, so
read the file itself before you approve. A POST with no body needs no file.

The next time the same URL is asked for at the same price, it is paid. That
is a new payment with a new id; the refused one stays refused, because
`rejected` is final. There is no state in which a payment waits: a payment
is refused, or it goes ahead. After approving, ask again with the same intent
id or none: a refused payment is not an attempt, and does not hold the
purchase back.

What an approval is, and is not:

- **For one payment.** It names the rule and its version, the network, the
  URL, the recipient, the amount and the asset, and for a POST the method
  and the SHA-256 of the body. Any of them different, and it is of no use:
  an approval for a GET pays for no POST, and one for a POST pays for no GET
  and no other body. If the seller's price has moved since the refusal, the
  approval pays nothing and a person is asked again.
- **Good once.** The payment it authorises records the approval's id in the
  ledger, on the event that authorises it, and the approval is then used,
  whatever becomes of that payment: declined, failed and unknown included.
  The ledger refuses a log in which one approval authorised two payments,
  and `ledger check` reports one.
- **Good for fifteen minutes**, or for what the rule says with
  `--approval-lasts` (`approvalLastsSeconds`). An approval that claims
  longer than its rule allows is refused whole.
- **Not a way round any other limit.** The recipient list, the per-payment
  limit, the total and the rule's expiry are checked first
  and hold with an approval in hand. A payment refused by one of those is
  never sent to a person: `approve` says an approval would not get it paid.
- **Without the body in it.** The approval holds the body's hash. The body
  is written to no file and no log, and is shown at the terminal only.
- **Not for an older version.** Versions before 0.2.0 refuse an
  approval for a POST: they pay nothing on it. An approval for a GET is what
  it always was, and every version takes it.
- **Checked twice.** The engine checks it, and the signer checks it again
  for itself, with the pinned key and its own count of approvals it has
  signed under. A deleted ledger does not make a used approval new.

The folder is not a control. Anyone who can write to the project can put a
file in that folder; what they cannot do is sign one. The payment
server reads the folder before each payment, looks at the newest two hundred
files, and never writes to it or removes anything. The `pay` tool answers a
refusal of this kind with `"approval_needed": true` and the command in
`"approve_with"`; `@withanchor/fetch` throws a `PaymentError` with
`approveWith`. What this does not cover is under [The signer, the rule and
the machine](/docs/signer-limits/).
