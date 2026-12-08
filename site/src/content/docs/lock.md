---
title: "The lock and the registry"
description: "How two servers cannot pass the total together, and why a missing ledger is not an empty one."
---

Two servers on two networks cannot pass the total by paying in the same
instant. Counting the other ledgers, checking the caps and the rule, and
recording the payment as authorised are one step, and a server takes that
step alone, holding the file `real-funds.lock` beside the ledgers for the
milliseconds it takes. A server that cannot get the lock within two seconds
pays nothing and says so. No server ever takes the lock from another: one
that is killed inside the step leaves the file behind, and then nothing is
paid on any of these networks until someone removes it by hand.

The lock holds one line: the id of the process that took it, when that
process started, and when it took the lock. A payment refused because of it
is told the whole path of the file, those three things, and whether a
process with that id is running now. Not running means the lock was left
behind. Running is not proof that it was not: an id is given out again once
a process has ended, and the message says so. Either way what to do is the
same and is a person's to do: make sure no payment server is running on a
network with real funds, remove the file, and start the server again. On
start it asks the chain about every payment left open. The server never
removes the lock by itself, whatever it finds in it.

The total is counted from the ledger files, so it is only as lasting as the
files. That is why the payment server has exactly one ledger for each such
network and takes no setting for it (see [Real funds have their own
files](/docs/real-funds-files/)). The lock is a file in
the same folder too: it holds between servers that keep their ledgers in
that folder, on one machine.

A ledger that has gone missing is not an empty ledger. Each ledger with real
funds is registered when it is first made, or first seen: one small file in
`real-funds.registry/` beside the ledgers, saying the ledger exists and how
long it was when last recorded. A registered ledger that is not there, or is
shorter than recorded, means no payment on any of these networks, and a
server that finds one at start does not start and makes no empty ledger in
its place. The refusal names the ledger, its record, both lengths, and what
to do, which is to put the file back. The server never repairs this by
itself: it makes no ledger where one is missing, removes no record and never
lowers the length in one.

This is a guard against a mistake, such as a ledger deleted by a clean-up.
It is not more than that. Whoever deletes a ledger and its record together
is not stopped; what holds then is the signer's own count, which a payment
server cannot reach. The record knows a ledger's length and not its
content, so a ledger swapped for another at least as long is not noticed.
And the record is brought up to date when the server starts, in each
payment's step and when the server ends, not after every line: a cut that
leaves the file at least as long as it was at the last of those is not
noticed either.
