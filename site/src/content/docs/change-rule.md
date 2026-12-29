---
title: "Changing a rule"
description: "Sign another rule or allow one seller more, what each does to the total, and how a running server takes it up."
---

Anchor, the open-source payments engine, pays only inside rules you sign.
`withanchor setup` signs your first. Two commands change them on a test
network, each at a terminal, with the rule's passphrase. Both show what is left of the rule in force before you sign.

```bash
withanchor rule
withanchor allow https://api.example.com/report
```

`rule` asks what `setup` asks: the most for one payment, the most in all,
until when, above what amount you approve, and who may be paid. Enter keeps
the terms of the rule in force and signs as long again. Each question has an
option. **The new rule has an id of its own, so its total is a new one**, on
top of what the old rule has left, and the signer obeys the old rule until
that one ends. The command says how much the two come to.

`allow` is for a rule that names its sellers. It asks the URL for its price
and its address, pays nothing, and shows the old and the new rule side by
side, with the address whole. What you sign is the next version of the same
rule with that one address added. **It adds no money: what is spent stays
counted.** The address is the seller's own word for who is to be paid, so
allow only a URL you know.

With [both test networks](/docs/two-networks/) set up there are
two rules. `rule` asks for one set of terms, shows both new rules and what can
be spent in all, and signs both after one passphrase. `allow` asks the seller
once and adds it to the rule of each network the seller is paid on. With
`--network <name>` either command signs that network's rule only. If it stops
between the two, each rule file is whole, both work, and the command says
which one to sign again.

A payment server that is running reads the rule's file before each payment,
and uses a new rule with no restart. It makes the checks it makes when it
starts. A file that fails one, or is missing or half-written, stops payments
until it is right; the server does not go on under the old rule, because you
may have been narrowing it. A payment under way keeps the rule it was
decided under. A new public key is read only when the server starts.

Where funds are real, `rule` and `allow` do not work. Sign the next rule with
`withanchor setup --real-funds --new-rule`: see [Real funds](/docs/mainnet/).
