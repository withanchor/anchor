---
title: "What has been run"
description: "How few live payments are behind this so far, and on what."
---

How far Anchor, the open-source payments engine, has been tried.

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
- **Finalised reads have decided six real movements of money.** On Base,
  between 6 and 24 December 2026: five purchases of 0.005 to 0.01 USDC and
  one transfer of 0.01 USDC with `send`. Each settled, and none was
  interrupted. One of the purchases, on 16 December, was paid and not
  delivered: a bug in the seller, fixed since, with buyer and seller the
  same person. Everything else about them is tested against a local fake
  endpoint.
- **Five of the six networks with real funds were added in one sitting.**
  Their constants were looked up and checked against each chain, their
  endpoints were read and sellers on each were asked for a price, but
  nothing has been signed or paid on any of them. The public endpoints
  belong to other people and can change their limits or go away.
- **A handful of live payments have gone through the signer.** With the
  passphrases typed by a person at a terminal, on the test network: a
  payment completed, and one to a recipient outside the rule was refused by
  the engine and then, asked directly, by the signer; the quickstart with a
  seller of your own was run as written, from `npm install` on, once; and
  `withanchor approve` was run once, for one payment. With real funds, on
  Base: four purchases and one transfer, each with its own go-ahead (the
  records:
  [the first](https://github.com/withanchor/anchor/blob/main/docs/evidence/base-mainnet.json),
  [the transfer](https://github.com/withanchor/anchor/blob/main/docs/evidence/transfers.json),
  [two purchases from the worked example](https://github.com/withanchor/anchor/blob/main/docs/evidence/social-sales.json),
  [a POST](https://github.com/withanchor/anchor/blob/main/docs/evidence/compatibility.json)).
  Nothing was interrupted in any of those runs, and
  everything else about the signer is tested offline, with the person stood
  in for.
- **Thirty live purchases with a process killed in them, both sides
  Anchor's.** On Base Sepolia, once: `withanchor fetch` through the signer
  against Anchor's seller, with the buyer's process or the seller's killed
  at a random moment after the payment was on disk. 18 processes were
  killed; 12 purchases had ended first. The count from the chain: thirty transfers on
  the chain and no duplicate, and every purchase ended with its content, 5
  of them only after the seller's finalised read
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/delivery-kills.json)).
  One seed, one facilitator, one purchase at a time.
- **Seventeen more, after the seller learned to read a sale again when
  the buyer re-asks.** On Base Sepolia, once, with a kill in every
  purchase: seventeen transfers on the chain and no duplicate. Of the 2
  sellers killed after the facilitator had answered, each sent the kept
  answer 17 seconds after the kill. The 4 killed while the facilitator was
  being asked waited for the finalised read, as designed
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/delivery-kills-rerun.json)).
  The seed was chosen to land kills there: a demonstration, not a measure.
- **A POST has been paid for live once each way, on a test network, and
  no more.** On 24 December 2026, on Base Sepolia
  through x402.org, Anchor's buyer paid a POST route of a seller built with
  the official seller package, and the official buyer client paid a POST
  route of an Anchor seller. Each was 0.01 test USDC, as was one GET each
  way. All four transfers are on the chain. Both sellers ran on the machine
  that paid them
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/compatibility.json)).
  Every seller and buyer Anchor was run against is under
  [Compatibility](/docs/compatibility/).
- **One POST has been paid for with real funds, once.** On 24 December
  2026 a search API that answers a GET with 404 was paid 0.007 USDC on
  Base for one POST, through the payment server and the signer, under a
  rule signed for that one payment. The answer came back and the transfer
  is on the chain (the same record). One payment is not a rate.
- **Over MPP, on a test network only: five payments, and one that ended
  `failed` with nothing moved.** On 25 December 2026, on Tempo's test
  network, in test OUSD, through the signer. `withanchor fetch` paid
  Anchor's own seller 0.01, with the wallet paying the network fee
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-sale.json)),
  and then a seller made with the reference SDK, which paid the fee itself
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-mppx-seller.json)).
  The payment server then paid Anchor's seller in four cases, run once each
  ([the record](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-payment-server.json)):
  plainly; with the seller's answer lost on its way back; killed before any
  answer, with the signed transaction then sent; and killed with it never
  sent. Three ended `completed` on the chain's word and the fourth `failed`
  after its deadline. Each was signed once, and none was paid twice. In
  the two paid cases that were interrupted the content did not arrive:
  over MPP none is sent again. Every seller ran on the machine that paid
  it. No Tempo network with real funds is on Anchor's list. See
  [the MPP adapter](/docs/mpp/).
- **Nothing can be paid where funds are real** until a person makes a
  keystore for real funds, at a terminal, with a passphrase of their own.
  See [Real funds have their own files](/docs/real-funds-files/).
