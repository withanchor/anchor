---
title: "The signer"
description: "What it protects against and what it does not."
---

A rule is worth something only if whatever pays cannot sign without it.
So the wallet key is not in the payment server, and not in any file or
variable an agent can read.

`@withanchor/signer` is a separate process that holds the wallet key. The
payment server holds none. For each x402 payment it sends the signer six
values (from, to, amount, the two times and the nonce) and the signed rule,
and is given a signature or a refusal with the reason.
[A payment on Tempo](#a-payment-on-tempo) is a second request, with eight.

```bash
withanchor signer init     # once: makes a wallet, seals it, and seals the rule's public key with it
withanchor signer          # asks for the wallet passphrase, then signs until you stop it
withanchor signer stop     # ends it. Needs no passphrase
```

The first two need you at a terminal, and neither takes a passphrase or a key from an
option, a variable or a file.

:::tip[Start it yourself]
Start the signer in a terminal of your own, and not from the program the
agent runs in. Nothing restarts it: a restart needs you.
:::

## It goes on when the terminal closes

Once it is up, the signer runs until you stop it or restart the computer.
It is not a service, and nothing starts it when you log in.

- **On macOS and Linux** you type the passphrase in your terminal. When the
  command says the signer is running, you can close that terminal.
- **On Windows** a second window opens, named "Anchor signer". You type the
  passphrase there. You can minimise that window; closing it stops the
  signer. If one opens and you did not just run `withanchor signer`, close
  it.

What it signs and refuses is written in `signer.log`, in the signer's
folder. The log never holds a key or a passphrase. It is kept to about
10 MB, and it is there to be read: the count is the record.

`withanchor signer --here` keeps the signer in the terminal you start it
in. It ends with that terminal, or with Ctrl-C.

:::caution[The key is in memory for days, not minutes]
A signer holds your wallet key in memory for as long as it runs. It used to
end with its terminal; now that can be days. A program that can read
another program's memory has that much longer to find the key, and the
signed rules are open to use for all that time. Run `withanchor signer stop`
when you are done, or use `--here`.
:::

`withanchor signer stop` takes nobody's permission, as a pause does, because
it only ever stops money. Whoever stops the signer cannot start it again
without the passphrase, at a terminal. A pause is still in force after a
stop and a start.

Run one signer for a keystore. Two at once, on two ports, each keep a count
of their own.

## Stopping every payment

```bash
withanchor pause      # the signer signs nothing from now on. Needs no passphrase
withanchor resume     # lets it sign again. Asks for the rule passphrase, at a terminal
```

A paused signer refuses every request, whatever the rule allows, so no
payment is made on any network it signs on. `pay` answers `not_paid` and
says payments are paused; nothing is sent to a seller and nothing is
recorded.

Pausing takes nobody's permission: any terminal, a script or an agent can
run it, because it only ever stops money. Lifting a pause takes the key
rules are signed with. `withanchor resume` asks you for the rule
passphrase, signs a statement that names that one pause, and the signer
checks it against the key sealed in its keystore. Whoever cannot sign a
rule cannot lift a pause, and a statement that lifted one pause lifts no
other.

The pause is kept in a file in the signer's folder, `paused.json`, so a
signer that is stopped and started again starts paused. If no signer is
running, `withanchor pause` writes that file, and the next signer you start
starts paused and says so.

:::caution[What the file is and is not]
A running signer holds the pause in memory, and nothing done to a file
lifts it. Across a restart, the pause holds only while `paused.json` is
there: it is not sealed, and whoever can delete files in the signer's
folder can make the next start an unpaused one. Read what the signer prints
when you start it.
:::

The design, and what was considered and left out, is in
[`docs/signer.md`](https://github.com/withanchor/anchor/blob/main/docs/signer.md).

What it checks on every request, whoever sends it:

- **The rule is signed by the key sealed in its keystore.** That key was put
  there when the keystore was made, from the sealed rule key and never from
  a public key file. No file, setting or request changes it; replacing
  `public-key.pem` changes nothing, now or after a restart.
- **The rule allows it:** the recipient
  ([any, if the rule says so](/docs/signer-limits/)), the amount, the dates,
  and no older version of a rule than one already used.
- **The totals, from its own count.** It keeps a journal of every signature
  it has given, written to disk before the signature is made, and counts
  from that and not from a ledger. Deleting or replacing a ledger makes no
  room. A signature once given is counted for good, whatever became of the
  payment.
- **The hard caps**, where funds are real.
- **The authorisation itself:** from its own wallet, on a network from the
  fixed list, valid for ten minutes at most, with a nonce it has not signed
  before. It builds what it signs from the values it is sent and its own
  network list. It never signs a message it was handed.

What the payment server does with the answer:

| The signer | `pay` |
|---|---|
| Is running and the rule allows the payment | Pays |
| Is not running, obeys another key than the server's public key file, or holds a wallet for the other kind of network | `not_paid`, with the reason. The seller is not asked for anything, and nothing is recorded or signed |
| Refuses, goes away after that check, or does not answer within 5 seconds | The payment ends `failed`, with the reason. The signature never reached the server, so nothing was sent and no money moved |

`quote` needs no signer, and nor does recovery, which reads the chain.

## A payment on Tempo

A seller paid [over MPP](/docs/mpp/) is paid with one Tempo transaction,
and the signer has a second request for it. It is for Tempo's test network
only: a keystore for real funds refuses every such request, and one for
test networks needs nothing new.

The request holds eight values: from, to, the amount, the memo, the nonce,
the two times, and which of two forms the transaction takes. In one the
seller pays the network fee; in the other the wallet does, in the token.

The checks are the ones above, and the journal line is on disk before the
key is used. Three things differ:

- **It signs one transaction and builds it itself:** one transfer of the
  listed token to the recipient, with the gas values of its own network
  list. It never signs bytes or a hash it is handed.
- **It is valid for 300 seconds at most**, not ten minutes.
- **What is counted depends on who pays the fee.** When the seller pays it,
  the amount. When the wallet pays it, the amount and the most the fee can
  cost, and that sum is what the rule, the totals and a person's approval
  are asked about.

The memo is signed as it is sent, and the signer checks only its length.
What that means is under
[the memo is the seller's](/docs/mpp/#the-memo-is-the-sellers).

Its files are kept outside the project by default, in your own state folder
(the same one as the sealed rule key): `wallet.keystore.json`,
`rule-key.sealed.json`, `signatures.journal.jsonl` and `signer.log`. `--dir` moves them.
The keystore is sealed, so a copy of it is a backup that gives nothing away
without the passphrase. Nobody can recover a lost passphrase.

**What this protects, and what it does not.** The rule holds from the moment
a person starts the signer until it stops, which can be days, provided the code it started from
was the code they meant and the passphrase was not observed. An agent that
can read and write every file in the project and call the signer cannot sign
a rule or widen one, cannot have another public key accepted, cannot get a
signature outside a rule signed by the sealed key or beyond the hard caps,
cannot make room in a total by deleting ledgers, and finds the wallet key in
no file and no variable. [`packages/signer/test/attack.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/signer/test/attack.test.ts) plays that
agent against the real signer, commands and payment server, and tries each
of these.

It still can: spend what the rule allows, through `pay` or by asking the
signer itself (that is counted, and leaves no ledger entry); use any signed
rule that has not expired, not only the one the server was started with; use
up the budget, stop the signer or pause it (which stops payments, and which
it cannot lift); delete the pause file, so that the next signer a person
starts is not paused; guess at a passphrase for as long as it
likes, from a copy of a sealed file; change the code the next signer a
person starts will run; and watch a passphrase being typed. The last three
are closed by running the signer as another user or on another machine, or
by confining the agent, and by nothing in this repository.

The example scripts (`npm run pay`, `npm run chaos`, the benchmark) do not
use the signer. They build the adapter with the test wallet's key from
`.env`, to show the engine and recovery, and no rule protects that key.
