# Redelivery: getting a lost answer again without paying again

A design for step 4.7.1 of the plan. Nothing here is built. It was written
against `main` at `e77f843` and audited on 23 December 2026; what the audit
changed is listed in section 11. The questions for the owner are in section
12.

**Approved by the owner on 23 December 2026, every question as recommended.**

## The problem

A buyer pays, the money moves, and the answer never arrives: the connection
drops, the buyer stops waiting, or a program is restarted. Today the ledger
says "paid, not delivered", and the only way to get the answer is to pay
again.

## The design in short

1. The buyer sends a secret name, an **identifier**, with each payment.
2. The seller keeps each paid answer on its own disk for 24 hours.
3. If the answer was lost, the buyer asks again with the identifier and **no
   signature**. The seller sends the kept answer.

Nothing in step 3 can pay. There is no signature in the request, so there is
nothing for a seller or a facilitator to settle.

## 1. The identifier

It uses x402's own `payment-identifier` extension, so it is not limited to
Anchor sellers.

- It is `ap_` followed by the SHA-256, in hex, of
  `anchor/x402/payment-identifier/v1/<payment reference>/<delivery secret>`.
  That is 67 characters; the extension allows 16 to 128. The prefix is
  **permanent**, like the one in `nonceFor`, and different from it.
- The **delivery secret** is 32 random bytes, made for each payment. It is
  written on the payment's `submitting` line, which is on disk before anything
  is sent, in the record the adapter already keeps there for recovery. So it
  survives a crash, and the core does not change.
- **Why a secret is needed.** The payment reference is not private: `pay`
  answers, receipts and alerts all show it. An identifier made from the
  reference alone could be worked out by anyone who saw one. No command, log
  or alert shows the secret.
- This changes one line of the plan, which says the identifier is derived from
  the payment reference. It still is, together with the secret.
- A payment made before this feature has no secret, and so no identifier.
- The buyer sends the identifier to every seller whose 402 declares the
  extension, and to no other. Sellers that require one start to work.

**Whoever holds the identifier can fetch that one answer.** So Anchor's seller
takes it out of the payment before passing the payment to the facilitator, and
writes only its SHA-256 in the sales ledger. A seller that is not Anchor's may
let its facilitator see it. It can never be used to pay.

## 2. What the seller keeps

| | |
|---|---|
| What | The answer's status, the headers the proxy already passes on, and the body. Never the request body, only its SHA-256, as today |
| For which sales | Those whose buyer sent an identifier |
| When | Written to disk **before** the facilitator is asked to settle, so a crash after settling cannot lose it. In the `upfront` flow, as soon as the API has answered |
| How | Written under a temporary name, flushed, then renamed. Its SHA-256 is kept beside it and checked before it is sent |
| How long | 24 hours from the sale. The seller can set 1 to 168 hours, or 0 to turn it off |
| How large | One answer: the existing limit, 5 MB by default. All of them: 1 GB by default, and the seller can change it |
| Where | A folder beside the sales ledger, one entry per sale. It holds a `.gitignore` so it is never committed. On Linux and macOS only the seller's own user can read it; on Windows it has the permissions of the folder it is in |
| Removed | When its time is up, when the sale is refunded, or when the sale ended without settling and its authorisation can no longer be used. Checked at start and on the confirmer's timer |

- The kept answers are **not encrypted**. They may hold a buyer's data, and
  the seller's documentation will say so.
- The 402 states how long answers are kept.
- **When the folder is full** the 402 stops declaring the extension, and sales
  go on without it. If there is no room for an answer already promised, the
  sale is cancelled before settling and nothing is charged. In the `upfront`
  flow the money has already moved, so the answer is sent and not kept.
- **Upgrading turns this on** for a seller whose configuration does not
  mention it. The proxy says so when it starts.

## 3. What the seller answers

The identifier is looked up before any payment check. A request with a known
identifier is never verified or settled, even if it carries a new signature.

| The re-ask | Answer |
|---|---|
| Same request, sale settled, answer kept | The kept answer. Free |
| A different method, path, query or body | 409. Nothing is sent |
| The sale is still being settled or confirmed | 503, with a time to ask again |
| The keep time is over | 410: it is gone, and asking again will not help |
| A refund was started or made | 410, with the refund's transaction once there is one (see `refunds.md`) |
| The seller has no answer, because its API failed after settling | 410, with the refund terms |
| No money moved, or the identifier is unknown | 402, as for any request without a good payment |

- An answer is sent again only when the sale has settled by the route's own
  delivery rule: the same bar as the first time (S1).
- If nothing was sent the first time, the ledger records `delivered`. After
  that every sending records `redelivered`, with the same SHA-256 (S2).
- **One sale is sent again at most 5 times in all.** Without a total, one
  cent would buy hundreds of downloads of a large answer. A thousand re-asks
  at once give one `delivered` line, at most five `redelivered` lines and no
  charge.
- Two payments that arrive together under one identifier: the first is the
  sale. The second is answered from the table and never settled.
- The proxy finds a sale by its identifier from a list it builds from the
  ledger when it starts. The ledger itself does not enforce "one identifier,
  one sale"; making it do so would be a change to the core, and is not
  proposed.

### Asking for the sale's status only

A buyer can ask what became of a sale without asking for its answer. This is
how `withanchor receipt <payment> --ask-seller` learns of a refund
(`refunds.md`, section 6).

The request is the re-ask above with one mark more. Beside the identifier,
the payment's `extensions` carry:

```json
"anchor": { "info": { "ask": "status" } }
```

Nothing else changes: the same URL, the same identifier, an empty payment,
no signature. The 402 does not change either.

| The sale | Answer to a status question |
|---|---|
| A refund was started or made | 410 `refunded`, with the refund's transaction once there is one: the same answer as to any re-ask |
| Any other sale the identifier names | 204. No content |
| A different method, path, query or body | 409, as for any re-ask |
| The identifier is unknown | 402, as for any request without a good payment |

- A 204 sends nothing, reads no kept answer and writes nothing in the sales
  ledger. It is not a `delivered` or a `redelivered`, and it takes nothing
  from the five times a sale's answer is sent again.
- The 204 says only "no refund to speak of". It does not say whether the
  answer is still kept.
- **Only an Anchor seller is asked.** A seller that does not know the mark
  would take the request for an ordinary re-ask and send the content. So the
  buyer sends it only to a seller whose 402 declares `payment-identifier`
  and, under `extensions.anchor.info`, a `redelivery` entry: the sign of an
  Anchor seller that keeps answers. Any other seller is sent nothing.
- This rests on re-asking and the status question shipping in the same
  release, which they do: no published Anchor seller answers a re-ask and
  does not know the mark. A seller built from a commit in between would send
  the kept answer, counted as a redelivery.
- What the seller answers is a pointer. The buyer reads the chain itself
  before it records anything (`refunds.md`, section 6).

## 4. What the buyer does

A named step, `redeliver`, in `packages/x402`. It has no access to the signer.

**What it sends.** It asks the URL for its price. If the seller declares the
extension, it sends the ordinary paid request with an empty payment:

```
PAYMENT-SIGNATURE: { x402Version, resource, accepted,
                     payload: {},
                     extensions: { "payment-identifier": { info: { required, id }, schema } } }
```

There is no authorisation and no signature in it.

- **When.** The payment server and the fetch wrapper do it by themselves for
  a payment that was sent and not delivered: on the next recovery pass (15
  seconds), then after about 1, 5, 15 and 60 minutes. They also do it at once
  when the caller asks about that payment again.
- **Before the chain has confirmed, too.** On Base, confirmation takes many
  minutes. Asking early is safe because it cannot pay. It never changes the
  payment's state: only the chain settles `unknown` (I5).
- **When it stops.** On an answer, on a 410, or when the seller's stated keep
  time has passed since the payment (24 hours when the seller states none).
  After a 410 the caller is told that nothing more can be fetched, and to see
  the seller's refund terms.
- **What the caller gets.** The answer is saved under the payment's reference,
  as any paid answer is, and `read` returns it. The ledger records the
  delivery.
- **A body cut off half-way** is asked for again too. The partial file is
  never written over: the complete one is kept beside it, and `read` returns
  the complete one.
- **A seller that is not Anchor's.** This works where the seller looks up the
  identifier before it verifies the payment, as x402's own guide shows. A
  seller that verifies first answers 402, and the buyer stops. This has not
  been tried against a real third-party seller.

**One change to `pay`.** An agent that lost an answer often just calls `pay`
again with no `intent_id`. Today that buys it a second time. With this design,
if the same URL, recipient and price has a payment from the last 24 hours that
was paid and not delivered, `pay` asks for that answer first. If it comes, it
is returned and nothing is paid. If it cannot be had, `pay` goes on as it does
today.

The answer then says that it belongs to the earlier payment, with that
payment's reference and time. **It may be up to 24 hours old**, which matters
for data that changes.

## 5. Changes to `packages/core`

**One.** `Ledger.recordDelivery` does nothing today when a delivery is already
recorded. It would write a second line when the recorded delivery was
incomplete and the new one is complete. Ledgers written this way can still be
read by older versions.

Everything else the seller needs is already in the sales ledger:
`redelivered`, the request fingerprint and `paymentIdentifier`. That last
field, unused today, would hold the identifier's SHA-256, and its comment
would say so.

`sell earnings` and `sell receipt` also need a fix in `packages/cli`: today a
sale marked `delivery_failed` and delivered later still shows as undelivered.

## 6. The rules still hold

- **I1, I2, I5:** a delivery is a fact beside the payment. It moves nothing.
- **I3, I4, I6, I7:** a re-ask is not a payment. It creates none, signs
  nothing and never enters `submitting`.
- **S1, S2:** as in section 3.
- **S3, S4, S5:** no new sale state and no new move. Settling happens once.
- **Recovery:** the identifier is worked out from what the ledger holds, never
  from memory or the clock.

## 7. The wait: the open questions in `buyer-wait.md`

The seller may answer up to 45 seconds after the request arrived, and the
buyer stops at 30. Redelivery repairs that afterwards; it is better not to
cause it. I recommend building that proposal first, as part of this step:

- **E, then C.** First the seller cancels, without charging, when the buyer
  has already gone. Then the buyer waits until its authorisation expires,
  about 60 seconds.
- **Hold the seller kit to it as well**, not only Anchor's own proxy.
- **No setting** for the wait until someone asks.

## 8. Tests

All offline, each written to fail first:

- a lost answer is delivered again, free;
- a crash between settling and sending, then a restart: still delivered;
- the same identifier with a different request is refused;
- a re-ask after the keep time is refused, and the buyer is told so;
- a re-ask never reaches the signer, `/verify` or `/settle`;
- a thousand re-asks at once: one `delivered` line and no second charge;
- a sixth redelivery of one sale is refused;
- a re-ask that carries a new valid signature is not charged;
- someone who knows only the payment reference cannot fetch the answer;
- a full folder: no promise is made and nothing is lost;
- a seller that does not declare the extension is never sent an identifier.

## 9. Not proven until a live run

The overnight build can only test against pretend facilitators. Three things
need one paid request on Base Sepolia, with the owner's signer, before
redelivery is called proven. They belong with the thirty live payments of
plan step 3.6:

- x402.org's and PayAI's facilitators accept a payment that carries the
  buyer's identifier;
- they accept one from which Anchor's seller has removed it;
- one third-party seller, if one that declares the extension can be found.

If a facilitator refuses a payment without the identifier, the seller leaves
it in for that facilitator, and the documentation says who sees it.

## 10. Left out

- `"delivery": "finalised"` (answer 202 now, collect later). Kept answers make
  it possible, but the buyer has to learn what a 202 means. A step of its own.
  `docs/seller.md` and one error message say it arrives with this step: both
  are corrected in the build.
- Encrypting kept answers.
- A store shared by several proxies.
- Calling the seller's API again when it failed after payment. That sale is
  owed a refund.

## 11. Changed by the audit

1. **The identifier needs a secret** (section 1). The first draft made it from
   the payment reference alone and said the reference never leaves the ledger.
   It does: `pay` answers, receipts and alerts show it.
2. **A total limit on redeliveries**, 5 for each sale, in place of 10 an hour
   (section 3).
3. **What the re-ask looks like** is written down, and the claim about sellers
   that are not Anchor's is narrowed to what is known (section 4).
4. **A partial file is not written over** (section 4). The payment server
   promises that today.
5. **`pay` says when it returns an earlier payment's answer**, and how old it
   is (section 4).
6. Kept answers are written whole or not at all, and are kept until a
   cancelled sale can no longer be paid late (section 2).
7. Section 9 is new.

## 12. Questions for the owner

1. **Keep answers for 24 hours by default, on for every seller, up to 1 GB,
   sent again at most 5 times?** Recommended: yes.
2. **Should `pay` without an `intent_id` fetch a lost answer before buying
   again**, knowing the answer may be up to 24 hours old and is marked as the
   earlier payment's? Recommended: yes.
3. **Is the one change to `packages/core` in section 5 approved?**
   Recommended: yes.
4. **Build E, then C, from `buyer-wait.md` first, as in section 7?**
   Recommended: yes.
5. **Is the identifier made from the reference and a secret kept on the
   payment's ledger line, as in section 1?** Recommended: yes. It departs
   from the plan's wording by adding the secret.
