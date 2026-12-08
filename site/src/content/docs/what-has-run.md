---
title: "What has been run"
description: "How few live payments are behind this so far, and on what."
---

- **A few dozen live payments so far.** The experiments under [Live runs](/docs/live-runs/) have been run once or twice by hand, and the chaos harness has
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
  files](/docs/real-funds-files/).
