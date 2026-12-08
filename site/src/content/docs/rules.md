---
title: "Spending rules"
description: "Writing and signing a rule."
---

A spending rule says who may be paid, how much a payment, how much in all,
and until when; it may also hold back payments above an amount until a
person approves each one. The developer signs it at a terminal, with a key
sealed under a passphrase that no part of the payment path holds. The agent
cannot read, make, change or widen a rule: no tool takes one, and the
signer checks every payment against the rule's signature again. The
details are under [Signed spending rules](#signed-spending-rules).

## Signed spending rules

A rule (a policy) says who may be paid, how much per payment, how much in
total and until when. The developer signs it. Whatever makes the payments
holds only the public key, so it can check a rule and cannot write one.

```bash
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x209693Bc6afc0C5328bA36FaF03C514EF312287C --expires-in 1h
withanchor policy show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
```

The address is the one the x402 test seller at https://x402.org/protected is
paid at, as in the [Quickstart](/docs/quickstart/). For another seller, put
the address that `withanchor quote <its URL>` shows as `pay to`.

Amounts are whole numbers of the asset's smallest unit: USDC has six decimal
places, so `10000` is 0.01 USDC.

**Signing a rule takes a person.** `create` asks for the rule passphrase at
a terminal, with nothing shown, and takes it from nowhere else: no option,
variable or file supplies one. Run from a script, through a pipe or by an
agent's tool, it stops before it has asked, signed or written anything.

`create` writes three files:

| File | What it is | Who needs it |
|---|---|---|
| `rule-key.sealed.json` | The developer's Ed25519 signing key, sealed under the passphrase (scrypt, AES-256-GCM). Made the first time, reused after that, never rewritten | Only `policy create`, and only with the passphrase. By default it is kept outside the project, in your own state folder beside the signer's files (`%LOCALAPPDATA%\Anchor\signer` on Windows, `$XDG_STATE_HOME/anchor/signer` or `~/.local/state/anchor/signer` elsewhere). `--signing-key` puts it wherever you like |
| `public-key.pem` | The matching public key. By default under `.anchor/`, which is git-ignored | The payment server |
| `policy.json` | The rule and its signature. By default under `.anchor/` | The payment server, which sends it to the signer with every request |

`create` prints the fingerprint of the key it signed with. The signer prints
the fingerprint of the key it obeys when it starts. A rule is of use only if
the two are the same, so compare them.

A signing key in plain text is refused. An earlier version of this command
wrote one, as `.anchor/signing-key.pem`, and whoever can read that file can
sign a rule. Seal it under a passphrase with
`withanchor policy seal-key --from .anchor/signing-key.pem`. That leaves the
plain file where it is; delete it yourself once the sealed key has signed a
rule.

`create` does not write over a rule that is there. Over a rule still in
force it needs `--replace`; over one that has expired it asks, and goes on
only if you type `replace`. The rule it replaces is kept beside the new one
as `policy.json.replaced-<time>`, and never deleted. If the new rule is
signed with another key, the old public key is kept the same way, and
`create` says so plainly: a running signer still has the old key pinned in
its keystore and refuses rules signed with the new one, until it is
restarted from a keystore made with the new key.

Each new rule for the same id gets the next version number, and once a
version has been used for a payment every older one is refused. `show` prints
the limits, the recipients and the expiry, and checks the signature when it
is given the public key. It has no option that takes the signing key and
needs nobody at a terminal. No command prints the key or the passphrase, and
the loader a server uses
(`loadPolicyForStart`) refuses a private key handed to it in place of the
public one.

Write recipients the way the seller will state them. For x402 that is the
checksummed form of the address: the rule compares recipients as exact text.

### Approval above a set amount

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
rule is signed with, and writes it to `.anchor/approvals/`. It pays
nothing. Like signing a rule, it takes a person at a terminal: no option,
variable or file supplies the passphrase, and run from a script, through a
pipe or by an agent's tool it stops before it has read or written anything.

The next time the same URL is asked for at the same price, it is paid. That
is a new payment with a new id; the refused one stays refused, because
`rejected` is final. There is no state in which a payment waits: a payment
is refused, or it goes ahead. After approving, ask again with the same intent
id or none: a refused payment is not an attempt, and does not hold the
purchase back.

What an approval is, and is not:

- **For one payment.** It names the rule and its version, the network, the
  URL, the recipient, the amount and the asset. Any of them different, and
  it is of no use. If the seller's price has moved since the refusal, the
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
  limit, the total, the rule's expiry and the hard caps are checked first
  and hold with an approval in hand. A payment refused by one of those is
  never sent to a person: `approve` says an approval would not get it paid.
- **Checked twice.** The engine checks it, and the signer checks it again
  for itself, with the pinned key and its own count of approvals it has
  signed under. A deleted ledger does not make a used approval new.

The folder is not a control. Anyone who can write to the project can put a
file in `.anchor/approvals/`; what they cannot do is sign one. The payment
server reads the folder before each payment, looks at the newest two hundred
files, and never writes to it or removes anything. The `pay` tool answers a
refusal of this kind with `"approval_needed": true` and the command in
`"approve_with"`; `@withanchor/fetch` throws a `PaymentError` with
`approveWith`. What this does not cover is under [The signer, the rule and
the machine](/docs/limits/#the-signer-the-rule-and-the-machine).
