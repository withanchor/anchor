---
title: "Risks and limits"
description: "What can go wrong, and where the promise stops."
---

Anchor, the open-source payments engine, moves money. Read this before you put
money behind it. Each point is stated plainly because it is true today; the
[Limits](https://withanchor.dev/docs/limits/#limits) section of the docs has the details.

- **Early software.** This is version 0.1.0. Nobody outside the project has
  audited or reviewed it.
- **You hold your own keys and funds.** The authors never hold your funds
  and cannot reverse, refund or recover a payment, or a key you lose.
- **Payments on a blockchain are final.** Once a transfer is on the chain,
  nothing in Anchor or anywhere else takes it back.
- **The hard caps are the most a bug can cost you.** Where funds are real,
  Anchor pays at most 0.10 USDC a payment and 2.00 USDC in total, across
  every network together. They are constants in the code, not settings, and
  the signer enforces them as well as the engine. They exist because this is
  early software: whatever goes wrong, a wallet behind Anchor should not lose
  more than the total cap. Fund the wallet with no more than that.
- **What the signer protects against, and what it does not.** It stops an
  agent from paying outside the rule you signed: another recipient, a larger
  amount, a larger total, after the rule expires. An agent cannot write or
  widen a rule. It does not protect against someone who knows the
  passphrase, who can read the signer's memory, or who can change the code
  the signer starts from. If the agent runs as the same operating-system user
  as the signer, assume it could do the last two.
- **The ledger file is the record.** If it is lost:
  - *Still recoverable:* every transfer is on the chain; the signer's journal
    lists every signature it gave, with its amount, recipient and nonce; the
    hard cap total still holds, because the signer counts it; on a network
    with real funds the server notices the ledger is missing and stops paying
    until a person puts it right.
  - *Not recoverable:* which purchase each payment was for, the content a
    seller sent back and its hash, and the outcome of a payment that was
    still open. Anchor cannot recover those payments without the ledger; it
    would take a person reading the chain. On a test network a lost ledger
    also starts the rule's total again.
- **Networks.** Only a network with a recorded real payment through the
  signer is "proven". Base is, by one payment of 0.005 USDC: that shows its
  settings are right, not that every case there has been seen. Base Sepolia
  (test funds) and Base are the networks used by default; the other five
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

## Limits

This is a prototype. What follows is everything we know it does not do, or
has not been shown to do, starting with the promise at the top of this page.

### Where the promise stops

- **A purchase is what the caller says it is.** One payment is never sent
  twice, across timeouts, crashes and restarts, and one purchase (an intent)
  has at most one payment whose money may still move. Which calls are the
  same purchase is the caller's to say, with an intent id. Without one, the
  purchase is the URL, the recipient and the price: a seller that changes
  its price while a payment is open makes a new purchase, which the open
  payment does not hold back, and a purchase that completed is bought again
  when asked for again. A retry needs the last attempt proven failed, which
  on x402 means waiting for its authorisation to expire: minutes, not
  seconds. Calls at the same moment are held together within one process;
  a ledger has one writer.
- **It rests on the ledger file.** The record of what was sent is one file
  on one disk. A payer whose ledger is lost or put back to an older copy
  knows no more than a payer that never had one. The signer's own count
  still bounds the total either way. Where funds are real a missing or
  shortened ledger also stops payments (see [Hard caps where funds are
  real](/docs/mainnet/#hard-caps-where-funds-are-real)); on a test network nothing notices.
- **It believes the chain it is shown.** Outcomes are read from one RPC
  endpoint. Its chain ID is checked, and where funds are real only finalised
  blocks are read, but an endpoint that answers falsely for the right chain
  is not detected. Nothing compares two endpoints.
- **Finding out takes time.** A payment with no answer stays `unknown` until
  its authorisation is used or has expired: about a minute and a half on the
  test network. Where funds are real the finalised block is read, and on
  four of the six networks that trails by 16 to 21 minutes. Until then the
  payment counts as spent.
- **It is about the money, not the goods.** Anchor finds out whether it
  paid. It does not get you what you paid for. In the benchmark the answer
  was lost after the money moved for 115 of 200 payments: Anchor paid once,
  says "paid, not delivered" in its ledger, and stops there. Nothing goes
  back to the seller for the goods, because doing that safely needs the
  seller to recognise a payment it has already been paid for, and that is
  not designed yet.
- **It holds for one adapter.** GET requests only, and only the x402 `exact`
  scheme with EIP-3009. No Permit2, no Solana. For any other provider the
  promise is as good as that provider's way of saying what happened, which
  an adapter has to declare (`capabilities`) and nobody has written yet.
- **`submitted` payments** are resolved only when `recover()` runs. The
  payment server runs it on start and on a timer; the example scripts run it
  in a loop until every payment is final.

### What has been run, and how little

- **A few dozen live payments so far.** The experiments under [First live
  run](/docs/benchmark/#first-live-run) have been run once or twice by hand, and the chaos harness has
  interrupted 35 payments at random with no duplicate and none lost (see
  [`NOTES.md`](https://github.com/withanchor/anchor/blob/main/NOTES.md)). All of it was one payment at a time, through one facilitator
  and one public RPC, on one day. Nothing here shows how concurrent payments
  or a loaded facilitator behave.
- **The benchmark's 200 payments are against fakes.** The facilitator and
  the chain are written for this project, and every fault is placed where
  it does its damage. The live run of it was 30 payments for each payer,
  made once.
- **An HTTP 200 from the facilitator is not a settlement.** In one live run
  it answered the seller's settle call with 200 and no transfer followed. The
  engine waited for the authorisation to expire and marked the payment
  `failed`, which the chain confirmed. Why the facilitator did that is not
  known.
- **Finalised reads have decided one real payment.** One payment of 0.005
  USDC on Base mainnet, on the success path. Everything else about them is
  tested against a local fake endpoint.
- **Five of the six networks with real funds were added in one sitting.**
  Their constants were looked up and checked against each chain, their
  endpoints were read and sellers on each were asked for a price, but
  nothing has been signed or paid on any of them. The public endpoints
  belong to other people and can change their limits or go away.
- **One live payment has gone through the signer.** On the test network,
  with the passphrases typed by a person at a terminal: one payment
  completed, and one to a recipient outside the rule was refused by the
  engine and then, asked directly, by the signer. Everything else about the
  signer is tested offline, with the person stood in for. Nothing was
  interrupted in that run, `withanchor approve` has not been run by a person,
  and the quickstart exactly as written is still run only by a test.
- **Nothing can be paid where funds are real** until a person seals that
  wallet's key into a keystore by hand. See [Real funds have their own
  files](/docs/mainnet/#real-funds-have-their-own-files).

### The signer, the rule and the machine

- **The signer and the agent share an account.** The payment server holds no
  wallet key; the signer does, sealed, and checks every request itself. That
  holds from the moment a person starts the signer until it stops, provided
  the code it started from was the code they meant and the passphrase was
  not observed. An agent with a shell under the same operating-system user
  can change the code the next start runs, arrange to watch a passphrase
  being typed, or read the signer's memory where the system allows it.
  Running the signer as another user or on another machine closes that, and
  nothing here does it for you.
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
- **An approval is as good as the passphrase and the screen.** Asking a
  person above a set amount is built (see [Approval above a set amount](/docs/rules/#approval-above-a-set-amount)),
  and it rests on two things. The rule passphrase: whoever has it can
  approve anything the rule's other limits allow, and can sign a new rule
  without the line. And what `withanchor approve` shows, which it reads from
  the ledger: a ledger that was edited shows what the editor wrote, and
  that is what gets signed. Read the URL, the amount and the recipient
  before typing.
- **The signer takes an approval's word for what is bought.** It is asked
  for a transfer and sees no URL, so it holds an approval to its rule,
  network, recipient, amount, time and single use, and the engine alone
  holds it to the URL. Anything on this machine that reads an unused
  approval can ask the signer directly for the transfer it approves, once:
  the money goes to the approved recipient in the approved amount, and no
  ledger records what for.
- **An approval can be spent on a payment that then fails.** It is used
  from the moment the engine authorises a payment with it. If the signer is
  down, the approval runs out between the two checks, or the seller
  declines, the approval is gone and a person is asked again. That is the
  safe direction, and it costs a second trip to the terminal.
- **Approvals are never tidied away.** Used and expired files stay in
  `.anchor/approvals/` until someone deletes them. More than two hundred
  newer files in the folder hide an older approval from the server.
- **Only what the server refused can be approved.** `withanchor approve` takes
  the id of a refused payment. There is no approving in advance, no
  approving from another machine and no notification: a person learns that
  one is wanted from whatever the caller shows them.
- **No protection from the host.** Anyone who can edit this code or the ledger
  file in the developer's environment can bypass the rules. The design guards
  against the agent, not against the machine it runs on.

### The payment server

- **An agent whose `pay` call dies learns nothing.** If the server is killed
  while a payment is open, the agent sees a closed connection: no state, no
  reference, no warning. The restarted server resolves the payment from the
  chain, but there is no tool for asking what became of it, so the agent
  cannot tell a payment that went through from one that did not.
- **The payment server is a prototype.** Standard input and output only,
  networks from a fixed list (Base Sepolia by default; one payment has been
  made where funds are real), one asset (USDC), and no authentication of
  whoever is on the other end of the pipe. It fetches whatever URL it is
  given, and what it hands back is the seller's text, untrusted.
- **One process per ledger file.** There is no file locking on a ledger, so
  two processes must not share one.
- **Where funds are real, a file left behind stops everything.** A lock left
  by a server killed at the wrong moment, or a ledger that has gone missing,
  means no payment on any of those networks until a person puts it right.
  That is the intent, and it is also a way to be stuck.
- **Older ledger entries name no paying wallet.** A payment recorded before
  the payer was stored is checked against the wallet the adapter holds now.
  In the payment server that is the wallet the signer signs as, once the
  signer has answered, so recover those with a signer that holds the wallet
  that made them. Tested offline only, and not through the signer.
- **Without a hash from the seller, the transaction hash may never be
  recorded on Base mainnet through the public endpoint.**
  `https://mainnet.base.org` refused every `eth_getLogs` call we made,
  whatever its size, while answering the other reads. When the seller
  reported a hash, it is confirmed from its receipt and no logs are needed.
  When it reported none, as after a timeout, only a log search can find the
  transaction, and that needs `RPC_URL` to name an endpoint that serves
  logs. A payment is confirmed `completed` from the nonce's state either way.

### What was paid for

- **A large response is a file, read back in pieces.** An agent that can
  read files on the machine the server runs on has all of it. One that
  cannot calls `read` with the payment's reference, one piece at a time,
  each no larger than the inline limit. Nothing reads a response kept by
  another server or another ledger.
- **A response that could not be saved and is too large to return is gone,**
  apart from its preview, its size and its hash. The answer says so. A
  failed write can leave part of a file behind.
- **"What arrived" is what was read before the connection failed.** Bytes
  the seller sent that were still on their way when the connection was reset
  are not in the file, and nothing asks the seller for them again.
- **A saved response is the seller's bytes.** It is as untrusted on disk as
  it was on the wire: open it as data, and never run it. Nothing removes old
  files from the folder, and it is not counted against any limit but the
  ceiling on each response.

### Not built

- **No HTTP API, hosted service or dashboard.**
- **One real adapter.** x402, and a mock provider for the tests and the demo.
- **One release.** Version 0.1.0; see [Names and publishing](/docs/reference/#names-and-publishing).
