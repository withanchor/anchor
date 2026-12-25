---
title: "Spending rules"
description: "Writing and signing a rule: who may be paid, how much, and until when."
---

A spending rule says who may be paid, how much a payment, how much in all,
and until when; it may also hold back payments above an amount until a
person approves each one ([Approval above a set amount](/docs/approval/)).
The developer signs it at a terminal, with a key sealed under a passphrase
that no part of the payment path holds. Whatever makes the payments holds
only the public key, so it can check a rule and cannot write one. The agent
cannot read, make, change or widen a rule: no tool takes one, and the
signer checks every payment against the rule's signature again.

## Sign a rule

```bash
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --destination 0x209693Bc6afc0C5328bA36FaF03C514EF312287C --expires-in 1h
withanchor policy show --decimals 6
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

A rule binds who is paid and how much. It does not bind which order or
which customer the recipient credits for the payment. The URL that asks for
a payment says what it is for, and a URL can ask the wallet to pay a listed
recipient for an order that is someone else's. So list only recipients that
sell to whoever pays, where a payment buys the answer and nothing else.
Never list an address shared among customers, such as an exchange's deposit
address, where what arrives is credited to an account: any URL the agent is
given could have the wallet pay into another person's account there, and
the rule would allow it.
