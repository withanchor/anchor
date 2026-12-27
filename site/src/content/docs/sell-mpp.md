---
title: "Selling over MPP"
description: "One more field in the seller's file, and every priced route is also sold over MPP, in OUSD on Tempo's test network. What changes, what the seller refuses, and what is not built."
---

Anchor, the open-source payments engine, sells an API over x402. With one
more field in the file that [Sell an API](/docs/sell/) makes (from 0.2.0,
[`sell setup`](/docs/sell-setup/) writes it), the same proxy also sells
every priced route over MPP: a charge on Tempo, in OUSD.

**It is for a test network only.** The one Tempo network Anchor knows is
`tempo-moderato`, where OUSD is worth nothing. No Tempo network with real
funds is on the list, and a file that names one is refused. This is in the
beta since 0.2.0-beta.1: 0.2.0-beta.0 does not have it. The buyer's side is
[the MPP adapter](/docs/mpp/).

## The field

```json
"mpp": {
  "network": "tempo-moderato",
  "payTo": "0x1111111111111111111111111111111111111111"
}
```

- **`payTo` is written out**, and is never taken from the file's own
  `payTo`. A plain address is the same account on Base and on Tempo. An
  exchange's deposit address or a contract wallet on Base is not yours on
  Tempo. Write an address you hold on Tempo, and never an address shared
  among customers: [a buyer's rule should not list one](/docs/mpp/#the-memo-is-the-sellers).
- **One price.** A route's `price` is in dollars, and USDC and OUSD both
  have six decimals, so `"0.01"` is the same amount in each.
- **Every priced route is offered over both.** There is no setting for one
  route, no price for one protocol, and no MPP without x402.
- **Both networks are the same kind.** A file whose x402 network has real
  funds and whose `mpp.network` is a test network is refused. Otherwise a
  route priced in real USDC could be bought with test OUSD.

An unpaid request is then answered `402` with the x402 terms as before and,
beside them, an MPP challenge in `WWW-Authenticate: Payment`. A challenge
lasts five minutes.

## What changes

| | An x402 sale | An MPP sale |
|---|---|---|
| The payment arrives as | A signed authorisation, in `PAYMENT-SIGNATURE` | A whole signed Tempo transaction, in `Authorization: Payment` |
| Who is asked before the API | The facilitator | The Tempo endpoint: is the transaction on the chain already, and would its transfer succeed |
| Who puts it on the chain | The facilitator | The proxy, which sends the buyer's transaction as it is |
| Who pays the network fee | The facilitator | The buyer, in OUSD |
| Its ledger | `sales.ledger.jsonl` | A second file, `sales-tempo-moderato.ledger.jsonl` |
| A lost answer, a refund | [Sent again](/docs/sell-redelivery/), [`sell refund`](/docs/sell-refunds/) | Neither |

The proxy still holds no wallet key. It builds nothing and signs nothing,
and it cannot pay a buyer's fee. There is no facilitator: in the lines of an
MPP sale's ledger, the source called `facilitator` is the Tempo endpoint.

The rules a seller relies on are kept. Nothing is delivered until the
proxy itself has read the receipt of the transaction the buyer signed. One
signed transaction is one sale, delivered once, and it is sent to the chain
at most once, also after a restart. A sale counts as earned only after a
read at the finalised block shows the transfer of the exact amount to your
address. [The order of work](/docs/sell-pricing/#the-order-of-work) is the
same, except for time: on a route that calls the API first, an MPP buyer
must leave 15 seconds on its transaction, and the API gets what is left.

## The one secret

MPP has a seller bind each challenge to its terms. The proxy does it with 32
random bytes in a file beside the settings file, `mpp-challenge.secret`.

- The proxy makes it the first time it starts with `mpp` in the file. No
  command makes it and nobody types it. It is never printed.
- It is not a wallet key and can move no money. The proxy works out a
  route's amount, token and address from its own file, never from what a
  buyer sends back, so a leaked secret lets someone forge a challenge that
  lasts longer. It does not let anyone pay less or pay someone else.
- If the settings file is in a project folder, keep the secret out of the
  repository: add `mpp-challenge.secret` to `.gitignore`.
- Delete it and the next start makes a new one. Challenges handed out
  before that are refused before anything is sent, so nothing is charged.

## Earnings

`withanchor sell earnings` reports the two ledgers apart and never adds
USDC to OUSD. On a test network both files are beside the settings file.

## When something is down

With `mpp` set, a `402` offers whichever protocol can be settled at that
moment: both, x402 alone while the Tempo endpoint is not answering, MPP
alone while the facilitator is not, and `503` only when neither can.

A sale the chain later refuses to confirm stops every priced route, on both
protocols, as it does for x402.

## What the proxy refuses

- **A wallet that signs with a passkey or an access key cannot pay this
  seller.** Only a plain signature by the paying account is read.
- **A transfer that does not name the challenge it answers.** The buyer's
  transfer must carry the memo that binds it to one challenge. This is
  against the letter of the specification, which has a seller accept a
  plain transfer. A buyer that sends one is refused before anything is
  sent, and told why. Anchor's buyer and `mppx` clients set the memo.
- **A transaction that the seller would have to pay the fee for**, a
  transaction the buyer has already broadcast, an amount split between
  recipients, and a credential in any header but `Authorization`.
- **A second payment with a challenge already used**, while the proxy
  runs. It remembers used challenges in memory only, so for five minutes
  after a restart one challenge could carry a second signed transaction.
  That is a second payment and a second sale, never a second delivery for
  one payment.

After a buyer's transaction has been sent, a failure is answered without a
fresh challenge, so that a client does not pay again by reflex. That too is
against the letter of the specification.

Because the credential travels in `Authorization`, an API whose own callers
must send that header cannot be sold over MPP in the same request. A
`Payment` credential is never passed on to your API.

## Not built

- **A lost answer is not sent again.** Nothing is kept for an MPP sale. A
  buyer whose answer was lost has paid and holds nothing, and asking again
  is a new payment. `withanchor sell earnings` lists a sale that was paid
  and not delivered.
- **Refunds.** `withanchor sell refund` refunds x402 sales only, and says so
  for an MPP sale. What you owe back you send from a wallet of your own,
  and the sales ledger does not record it.
- **Tempo's main network**, a price for one protocol, and MPP without x402.

## Checking it

`withanchor sell check` reads each priced route's MPP challenge as well as
its x402 terms and holds it against the file: a charge on Tempo, for the
route's price in OUSD, to `mpp.payTo`, with the buyer paying its own fee.
Nothing is paid, nothing is signed for MPP, and Tempo is asked nothing.

## What has been run

Four sales, on 25 December 2026, on Tempo's test network: Anchor's buyer
paid this proxy 0.01 test OUSD each time, each answer was sent once, and
each sale was confirmed at a finalised block
([one record](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-sale.json),
[three more](https://github.com/withanchor/anchor/blob/main/docs/evidence/mpp-payment-server.json)).
In two of them the buyer never received the answer.

Everything else is tested offline, with a fake chain: the
refusals, a restart at each step, and both directions against the reference
SDK, `mppx`, at one pinned version. An `mppx` client has not paid it on a
network. [The seller's limits](/docs/sell-limits/) has what holds for the
proxy as a whole.
