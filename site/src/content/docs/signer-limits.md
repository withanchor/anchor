---
title: "The signer, the rule and the machine"
description: "What the signer and the rule do not protect against."
---

What the signer of Anchor, the open-source payments engine, does not protect:

- **The signer and the agent share an account.** The payment server holds no
  wallet key; the signer does, sealed, and checks every request itself. That
  holds from the moment a person starts the signer until it stops, provided
  the code it started from was the code they meant and the passphrase was
  not observed. An agent with a shell under the same operating-system user
  can change the code the next start runs, arrange to watch a passphrase
  being typed, or read the signer's memory where the system allows it.
  Running the signer as another user or on another machine closes that, and
  nothing here does it for you.
- **The wallet key is in memory for days, not minutes.** A signer goes on
  when its terminal is closed, until you stop it or restart the computer.
  For all that time a program that can read another program's memory can
  look for the key, and every signed rule that has not expired is open to
  use. Run `withanchor signer stop` when you are done, or start the signer
  with `--here`, and it ends with its terminal. An agent can stop a signer
  too, and cannot start one again. A pause outlives a stop.
- **One signer for a keystore, held by a file.** Two would each keep a count
  and could pass a rule's total, so a second one does not start while the
  first runs. A signer from before 0.2.0 makes no such file and is not seen:
  stop it before you start a newer one.
- **On Windows, a window named "Anchor signer" can be opened by any
  program.** If one opens and you did not just run `withanchor signer`
  or `withanchor setup`, close it, and type nothing into it.
- **The signer's log is there to be read, and proves nothing.** What it
  signs and refuses is in `signer.log`, in its folder, never with a key or a
  passphrase, and kept to about 10 MB. The journal is the record.
- **A signature asked of the signer directly leaves no ledger entry.** It is
  within the rule and the signer counts it, but there is no record of what
  was bought, no recovery and no delivery. The signer's journal is then the
  only record.
- **The signer's count can be set back at its next start.** A journal put
  back to an earlier copy still opens, and a missing one can be started from
  zero by a person who types that they mean it. The start shows the count so
  that a person can notice. A running signer is not affected.
- **The example scripts hold a wallet key.** `npm run pay`, `npm run chaos`
  and the benchmark read the test wallet's key from `.env` and sign with it
  themselves. No rule a signer enforces protects that key.
- **No policy revocation.** A policy stops by expiring or by a newer version
  being used. A leaked policy stays valid until its expiry. To the signer,
  every signed rule that has not expired is a grant, not only the one the
  server was started with.
- **Under a rule that may pay any seller, the signer signs for any
  address.** It is sent an address and an amount, not what they are for, so
  it cannot tell a purchase from a plain transfer. An agent with a shell
  that asks it directly can move what is left of that rule's total to any
  address, with nothing bought. What holds is the rule's total, its amount
  for one payment, its end date and its approval amount, each counted by
  the signer itself. `withanchor send` keeps to the rule's list, and that
  is the command's doing: the signer does not hold it. Under a rule with a
  list, the signer refuses every other address
  ([Any seller](/docs/rules/#any-seller)).
- **A rule does not say what a payment buys.** It binds the recipient and
  the amount, not the order or the customer the recipient credits. A URL
  can ask for a payment to a listed recipient for an order that is someone
  else's, and the rule allows it. So a recipient that credits accounts,
  such as a shared deposit address, does not belong in a rule
  ([Spending rules](/docs/rules/)).
- **An approval is as good as the passphrase and the screen.** Asking a
  person above a set amount is built (see [Approval above a set amount](/docs/approval/)),
  and it rests on two things. The rule passphrase: whoever has it can
  approve anything the rule's other limits allow, and can sign a new rule
  without the line. And what `withanchor approve` shows, which it reads from
  the ledger: a ledger that was edited shows what the editor wrote, and
  that is what gets signed. Read the URL, the amount and the recipient
  before typing. For a POST, read the body too: it comes from the file you
  name, and an agent may have written that file. What is shown is what the
  approval pays for, to the byte.
- **The signer takes an approval's word for what is bought.** It is asked
  for a transfer and sees no URL, method or body, so it holds an approval to
  its rule, network, recipient, amount, time and single use, and the engine
  alone holds it to the URL, the method and the body. Anything on this
  machine that reads an unused approval can ask the signer directly for the
  transfer it approves, once: the money goes to the approved recipient in
  the approved amount, and no ledger records what for.
- **An approval can be spent on a payment that then fails.** It is used
  from the moment the engine authorises a payment with it. If the signer is
  down, the approval runs out between the two checks, or the seller
  declines, the approval is gone and a person is asked again. That is the
  safe direction, and it costs a second trip to the terminal.
- **Approvals are never tidied away.** Used and expired files stay in the
  `approvals` folder beside the signed rule until someone deletes them. More than two hundred
  newer files in the folder hide an older approval from the server.
- **Only what the server refused can be approved.** `withanchor approve` takes
  the id of a refused payment. There is no approving in advance and no
  approving from another machine. A person learns that one is wanted from
  whatever the caller shows them, or from the `payment.approval_needed`
  alert if a webhook is set (`ANCHOR_ALERT_WEBHOOK`): it carries the command.
- **No protection from the host.** Anyone who can edit this code or the ledger
  file in the developer's environment can bypass the rules. The design guards
  against the agent, not against the machine it runs on.
