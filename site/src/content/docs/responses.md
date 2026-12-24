---
title: "Paid responses"
description: "Where the content a payment bought is kept, and what pay says about it."
---

**What was paid for is kept.** The whole paid response is written to disk as
it arrives, before `pay` answers, at `.anchor/responses/<payment
reference>.<ext>`: beside the settings on a test network (in your state
folder for a profile, in the project for a project's own settings file),
beside the ledgers where funds are real. The name is the payment's
reference and an extension from a fixed list by content type (`.bin` for
anything not on it). No header the seller sends reaches the name, and a file
is never written over. The folder is git-ignored.

What `pay` says about the content:

| The body | The answer |
|---|---|
| Fits the inline limit (16 KiB by default) | `content` holds all of it, `truncated: false`, with `bytes`, `content_type`, `sha256` and `file` |
| Larger | No `content`. `truncated: true`, `bytes`, `content_type`, `sha256` of the whole body, `file`, and a `preview` of at most 512 bytes with a `preview_note` saying it is not the response |
| Larger than the ceiling (10 MiB by default) | Reading stops there. What arrived is kept. `incomplete: true` and `bytes_received`, no `bytes`; the hash is of what was kept |
| Stopped arriving part-way: the connection dropped, or the seller went quiet until the timeout | What arrived is kept, and described as above: `incomplete: true` and `bytes_received`. It is never returned as `content`, however small. If nothing arrived at all, the payment is reported as not delivered and no file is left |
| Could not be written to disk | `content_saved: false` and `save_error`. A small body is still returned whole; of a large one only the preview is left |

**A response that did not arrive is asked for again**, free, where the
seller keeps paid answers and says so in its price:
[the payment server](/docs/payment-server/) says when. A whole answer that
comes this way is kept beside a partial file, never over it, as
`<payment reference>.complete.<ext>`, and is then the one that is read. A
seller that says it refunded the payment instead is not believed until the
chain shows it: see `receipt` under [Commands](/docs/reference/).

A cut piece of a body is never returned as if it were the response. The
ledger's delivery line records the size, the hash and whether it was all of
it, and none of the content. None of this touches the payment: its state is
what it would have been.
