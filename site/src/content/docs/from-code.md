---
title: "From plain code"
description: "Pay for a URL from a script with @withanchor/fetch, no MCP needed."
---

`@withanchor/fetch` is Anchor, the open-source payments engine, for a script or a
service of your own. [`withanchor setup`](/docs/quickstart/) makes the wallet,
the rule and the settings it uses:

```ts
import { openAnchor, PaymentError } from "@withanchor/fetch";

const anchor = await openAnchor(); // the payment server's settings, from the environment
try {
  const response = await anchor.fetch('https://test.withanchor.dev/hello', { maxAmount: '0.01' });
  console.log(await response.text());
  console.log(response.payment); // absent when the URL asked for nothing
} catch (error) {
  if (!(error instanceof PaymentError)) throw error;
  console.error(error.message, error.paid ? '(do not pay again for this)' : '(nothing was paid)');
} finally {
  await anchor.close();
}
```

`openAnchor()` takes its settings from the environment of the process, so
run the script with the settings file `setup` wrote. `setup` prints this line
with the path filled in, and `withanchor wallet` shows the path again, after
`settings`:

```bash
node --env-file=<your settings file> your-file.js
```

Without it, `openAnchor()` stops with `POLICY_FILE is not set`.

It reads the settings the payment server reads, loads the same signed rule,
keeps the same kind of ledger and asks the same separate signer for each
signature. It holds no wallet key, and nothing given to `fetch` reaches the
rule.

| The URL | What comes back |
|---|---|
| asks for no payment | The seller's own response, as it came. Nothing is signed or recorded |
| asks for a payment the rule and `maxAmount` allow | It is paid once. The paid response comes back, with `response.payment` saying what was paid, to whom, and where the whole response is kept |
| asks for more than `maxAmount`, or for what the rule does not allow | `PaymentError` with `paid: false`. Nothing was signed |
| was paid, or may have been, and the content is not here | `PaymentError` with `paid: true`. Paying again would pay twice; `withanchor ledger check` and the next start find out what happened |

`maxAmount` is a decimal string, never a number. `intentId` is optional and
names the purchase ("One purchase, many attempts"). A second call with the
same `intentId` and URL makes no request and no payment while its payment is
open or once it completed, in this process or a later one; a completed one
hands back what the first call bought, read from the file it was kept in and
checked against the hash in the ledger. After a failed payment it is the
retry. An `intentId` given with another URL is an error, and nothing is paid.
Without one, the purchase is the URL at its price. `response.payment` and
`PaymentError` carry `intentId`, `attempt`, `askAgain` and `askAgainNote`,
and `forPerson` when only you can put something right: one `sentence`, and
the `command` you run at a terminal, if there is one.

`response.payment.state` is the state when the seller answered: usually
`submitted`, the seller's word. `close()` asks the chain about it once more,
and `anchor.state(reference)` gives the state the ledger has now, also after
`close()`: then usually `completed`, confirmed on the chain.
`withanchor fetch` prints that one.

When `fetch` throws a `PaymentError` with `paid: true`, the money moved or
may have and the response is not here. It may still come: a seller that
keeps paid answers is asked for it again, free, while the Anchor is open
and in `close()`. `anchor.kept(error.reference)` hands it over once the
whole of it is on disk, also after `close()`, and is undefined until then.
It pays nothing and asks nobody. `withanchor fetch` does this before it
ends. When the seller, asked again, answered that it is still confirming
the payment, the error's `message` for the next `fetch` of that purchase
says so, and when to ask again.

What it does not do:

- **GET and POST, and no headers of yours.** `fetch` takes `method: 'POST'`
  with a `body`, a string or bytes of at most 65,536 bytes, and a
  `contentType` (`application/json` unless given). The body is part of the
  purchase. Headers, or any other option, are refused, not dropped. A
  redirect is not followed for a POST.
- **Only test networks.** Where funds are real, `openAnchor` throws. Real
  funds are paid by the payment server and by nothing else.
- **The seller's status and headers are not kept for a paid response.** What
  comes back is read from the kept file: status 200 and the content type it
  was saved as.
- **A ledger has one writer.** A script that runs beside a payment server
  needs a ledger of its own (`LEDGER_PATH`). Two processes on one ledger file
  do not see each other's payments, and the totals each counts would be
  short. The signer's own count still holds across both.
