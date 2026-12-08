---
title: "One purchase, many attempts"
description: "An intent, its attempts, and when asking again is safe."
---

A payment is one attempt to pay. An intent is the purchase the attempts are
for: an id the caller gives (`intent_id` on the `pay` tool, `intentId` in
`anchor.fetch`, `--intent` on the command line), or, without one, an id
derived from the recipient, the URL, the method, the body and the amount.
`Engine.payIntent` decides from the intent's last attempt
([`packages/core/src/intent.ts`](https://github.com/withanchor/anchor/blob/main/packages/core/src/intent.ts)):

| The last attempt | A call for the intent |
|---|---|
| none | pays: attempt 1 |
| `submitting`, `submitted` or `unknown` | sends nothing, and returns that attempt: "a payment for this is still in progress" |
| `completed` | an intent id of the caller's: sends nothing and returns it. A derived one: pays again, since buying the same thing twice on purpose is allowed |
| `failed` | pays again: the retry, a new payment with its own reference, up to 3 attempts |
| `failed` 3 times in a row | sends nothing |
| `rejected` | pays: a payment the rule refused tried nothing, and is not an attempt |

A payment that failed moved no money: the chain showed its authorisation
expired unused, or the adapter was certain it was never sent. The rule's
total counts every attempt whose money may have moved. Two calls for the
same purchase at the same moment make one payment: the second waits for the
first to record its payment and sends nothing.

Every answer says whether asking again is safe: `ask_again` is `safe` (no
money moved), `check-status` (money may have moved: do not pay again; asking
again for the same purchase sends nothing and says how it stands) or `done`,
with the same in plain words in `ask_again_note`.
