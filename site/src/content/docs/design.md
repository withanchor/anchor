---
title: "Design choices"
description: "Choices worth knowing, and what was left out."
---

- **Recovery asks, it never resends.** A timed-out payment becomes `unknown` and
  is resolved by `getStatus`. No payment is ever sent again, and there is no
  failover between providers. A new attempt at the same purchase is a new
  payment, made only once the last one is known to have failed.
- **`not_found` is only trusted if the provider earns it.** An adapter sets
  `capabilities.authoritativeStatus` to say that "no record" means "never
  received". If it cannot promise that, the payment stays `unknown`.
- **Budgets are counted conservatively.** A payment that might have moved money
  counts as spent until a provider confirms it failed.
- **The caller can cap the price, and cannot raise the rule.** `payUpTo`
  takes a resource and a maximum, not an amount. The engine asks the adapter
  for the price first (`quote`, an optional part of the adapter interface),
  records the payment with the quoted amount and recipient, and writes the
  intent only if the price is within the caller's maximum and the signed
  policy allows that recipient and amount. If no price can be had, nothing is
  recorded. A price above the maximum is recorded as `rejected`. When the
  adapter is then asked to pay it reads the seller again, and declines if the
  amount or recipient is no longer the recorded one.
- **Reported and verified are different.** Each ledger event says whether the
  SDK observed it or the provider confirmed it.
- **Delivery is tracked apart from payment.** A payment's state is only about
  the money. Whether what was paid for arrived is a separate fact, reported
  by the SDK when it sees the goods arrive. So the ledger can say "paid, not
  delivered": the money moved and the answer never came back, which is what
  happens when the buyer or the seller dies mid-payment. A delivery is never
  read as proof of payment. A delivery line can carry what arrived as three
  facts: how many bytes, their SHA-256, and whether that was all of it. It
  never carries the content.
- **The engine holds only the developer's public key.** It can check a policy
  but cannot create or widen one. Sign policies somewhere the agent cannot reach.
- **Amounts are integer strings in the asset's smallest unit.** No floats.
