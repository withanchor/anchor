---
title: "Other limits"
description: "The payment server, GET and POST, what was paid for, and what is not built."
---

The rest of what Anchor, the open-source payments engine, does not do.

## The payment server

- **An agent whose `pay` call dies learns nothing.** If the server is killed
  while a payment is open, the agent sees a closed connection: no state, no
  reference, no warning. The restarted server resolves the payment from the
  chain. There is no tool of its own for asking what became of it: the
  agent calls `pay` again for the same purchase, which sends nothing while
  that payment may still move money and says how it stands. An agent that
  does not call again, or that gave no `intent_id` and asks at another
  price, does not learn it.
- **The payment server is a prototype.** Standard input and output only,
  networks from a fixed list (Base Sepolia by default; where funds are real,
  a handful of payments have been made, listed under
  [What has been run](/docs/what-has-run/)), one asset for each network, and no authentication of
  whoever is on the other end of the pipe. It fetches whatever URL it is
  given, and what it hands back is the seller's text, untrusted.
- **One process per ledger file.** A ledger has one writer at a time, held
  by a lock file beside it: a second payment server on the same ledger
  starts, answers `quote` and `read`, and pays nothing until the first has
  ended. The lock has been tried on one machine's own disk only: keep a
  ledger off a shared or network drive.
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
  `https://mainnet.base.org` refused every `eth_getLogs` call I made,
  whatever its size, while answering the other reads. When the seller
  reported a hash, it is confirmed from its receipt and no logs are needed.
  When it reported none, as after a timeout, only a log search can find the
  transaction, and that needs `RPC_URL` to name an endpoint that serves
  logs. A payment is confirmed `completed` from the nonce's state either way.

## GET and POST

- **Anchor sends GET, or POST with a body of at most 65,536 bytes, and no
  other method** ([a POST](/docs/attempts/)). It sends no header of the
  caller's, so a seller that wants an API key beside the payment cannot be
  called. x402 says how a seller asks for payment, not what request it
  serves: a seller that is called with POST usually answers a GET with no
  price, and `quote` says `not_payable`. Quote it with POST and its body.
- **A paid GET follows a redirect, and the payment goes with it.** The
  signed authorisation pays only the address and the amount it names, so
  whoever receives it can do no more than have that one payment made. The
  answer then comes from wherever the redirect led. A POST is not sent on.
- **A paid POST whose answer was lost is asked for again only by a call
  that gives the same body.** Asking again is making the paid request again
  with no payment in it, and a POST's body is not kept, only its hash. The
  payment server does not ask by itself, `read` does not, and `withanchor
  receipt --ask-seller` does not. No GET is sent in its place.
- **An approval for a POST does not name the content type.** It names the
  URL, the method and the exact body. The same body sent as another content
  type is paid on the same approval, once.
- **A seller that prices a GET and declares POST is not paid.** Some sellers
  ask for payment on a GET while their 402 answer declares, in the `bazaar`
  extension (`extensions.bazaar.info.input`), that the URL is called with
  POST. A paid GET could buy nothing there. A seller whose 402 answer
  declares another method than the one sent, or for a GET a request body
  with no method, is refused: `quote` answers `unsupported` with the reason and the declared
  `method`, and paying signs nothing and records nothing. Call it with
  that method instead. Of 120 hosts a
  public catalogue lists with POST, asked once each on 24 December 2026, 52
  asked for payment on a plain GET, and 43 of those are refused this way.
- **A seller that wants POST and says so nowhere in its 402 answer cannot be
  told apart,** and can still be paid with a GET: 2 of those 52. A seller
  that declares GET, or says nothing of how it is called, is paid as before.
  `find` marks a listing that declares another method `cannotBePaidYet`.
- **Asking again for an answer already paid for is not stopped by this.** It
  sends no payment.

## What was paid for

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
  are not in the file. Where the seller keeps paid answers and says so, the
  whole answer is asked for again, free; any other seller is not asked.
- **A saved response is the seller's bytes.** It is as untrusted on disk as
  it was on the wire: open it as data, and never run it. Nothing removes old
  files from the folder, and it is not counted against any limit but the
  ceiling on each response.

## Not built

- **No HTTP API, hosted service or dashboard.**
- **Two adapters.** x402, and [MPP](/docs/mpp/), which is for a test network
  only. A mock provider is there for the tests and the demo.
