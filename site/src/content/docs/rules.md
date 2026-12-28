---
title: "Spending rules"
description: "Writing and signing a rule: who may be paid, how much, and until when. A rule may list its sellers or allow any."
---

A spending rule says who may be paid (the addresses it lists, or
[any seller](#any-seller)), how much a payment, how much in all,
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

**For real funds, you type the total too.** Before the passphrase, `create`
shows both amounts in USDC and asks you to type the total. It suggests no
answer, and a wrong one signs nothing. It takes a rule to be for real funds
when your settings or `ANCHOR_NETWORK` name such a network, or when the
wallet keystore beside the signing key was made with `--real-funds`. This
is from 0.2.0.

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

On a test network, [`withanchor rule` and `withanchor allow`](/docs/change-rule/)
sign the next rule and add one seller.

## Any seller

A rule lists the addresses that may be paid. It may say instead that any
seller may be paid:

```bash
withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 --any-seller --expires-in 1d
```

With `--any-seller` no `--destination` is needed: an agent can pay
whatever address a paid URL names. `create` says so in one sentence before
it asks for the passphrase. There is no default: such a rule is made only
when you ask for it by name, on a test network and with real funds alike.

**What still limits it:** the most for one payment, the most in all, the
end date, the amount above which you approve each payment, the hard caps
where funds are real, and the signer's own count. None of these changes.

**What it no longer limits:**

- A seller is any URL that answers with an address, so "any seller" is "any
  address". A page or a paid answer that talks an agent into paying a URL
  can cost what is left of the rule's total, and no more.
- The signer signs an amount to an address and cannot tell a purchase from
  a plain transfer. An agent with a shell that asks the signer directly can
  move what is left of the total to any address, with nothing bought. Under
  a rule with a list it cannot.

So under such a rule the total is the whole protection. Set it to what you
are ready to lose, and keep the end date near.

`withanchor send` is not opened by it. A transfer has no seller, so
`send` goes only to an address the rule lists: give `--destination`
beside `--any-seller` for that, and with none listed `send` goes
nowhere. The command holds this, not the signer.
[A refund](/docs/sell-refunds/) is sent the same way, so it needs a rule
that lists the buyer.

A version of Anchor from before 0.2.0 does not use such a rule. Its signer
refuses it and its payment server does not start, and each says that
`anySeller` is a field it does not know.

## Recipients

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
the rule would allow it. A rule that may pay any seller allows every such
address.

## What is left

Two things count what is spent under a rule, and they can differ.

The ledger counts money that moved or may have: a payment the chain shows
to have failed stops counting. `withanchor status` shows that count. The
signer keeps its own: every amount it has signed for under the rule's id,
for good. It cannot know that a payment failed, and nothing may tell it so.
The signer's count decides.

So after payments that were signed for and then failed, `status` shows
room that the signer does not have, and the signer refuses the next
payment. `status`, `send` and the payment server's answer say so.
`status` also shows the command that signs a rule under a new id.

A new id starts a count of its own: a new total on top of what was signed
for before. A new version of the same id makes no room unless its total is
larger.

Both count by the rule's id, and where funds are real, over every network
together: a rule with a total of 1 USDC pays 1 USDC in all, not 1 on each
network. For a total on each, sign a rule for each with its own `--id`.
There `status` counts the ledgers of all those networks. If one cannot be
read, it says that what is left is not known.
