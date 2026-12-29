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

## A POST

<span class="new-tag">New in 0.2.0</span>

`Engine.payIntent` also pays for a POST: `method: 'POST'`, with `body` as
the exact bytes to send, at most 65,536, and `contentType`, which is
`application/json` unless given. The body is part of what is bought: the
same URL with another body is another purchase, and the same body asked for
twice is one. The engine hashes the bytes and records the method and the
SHA-256. The body is never written or logged. The x402 adapter asks the
price and pays with the same request, and does not follow a redirect for a
POST. Recovery sends nothing, so it needs no body.

A POST above the amount a rule sets for a person's approval waits for one
like a GET does. The approval names the method and the body's SHA-256 as well
as the URL, so it pays for that body and no other. See
[Approval](/docs/approval/).

The tools take a POST too. `quote` and `pay` take `method`, `body` (text,
sent as UTF-8) and `content_type`. `anchor.fetch` takes `method`, `body`
(a string or bytes) and `contentType`. `withanchor quote` and `withanchor
fetch` take `--method`, `--data` or `--data-file`, and `--content-type`.
Quote with the request you will pay with: a seller may price a POST and not
a GET, or one body and not another. What a POST cannot do yet is in
[known limits](/docs/known-limits/).

Every answer says whether asking again is safe: `ask_again` is `safe` (no
money moved), `check-status` (money may have moved: do not pay again; asking
again for the same purchase sends nothing and says how it stands) or `done`,
with the same in plain words in `ask_again_note`.
