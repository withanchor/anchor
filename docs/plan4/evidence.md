# Evidence for the PLAN-4 decisions

Task 4.1.1, read on 2026-12-08. No code. Each item says what was found and
where. Quotes are short and exact; "not found" means looked for and not
there, with where. Pages that only render in a browser were read from their
HTML. Every claim that a decision rests on was read twice: once by the
research pass and once more directly from the source while writing this
(marked **checked**).

Sources change. Anything here that a later step depends on should be read
again when that step starts.

---

## 1. Dexter as the default facilitator

**What it is.** A free x402 facilitator, `https://x402.dexter.cash` (its
root redirects to `https://dexter.cash/facilitator`), run by Dexter Labs
Corporation. The x402 project's own list describes it as a "Free public x402
facilitator across Solana and EVM chains with no fees and no account
required" (https://docs.x402.org/dev-tools/facilitators.md).

### Terms of use
- https://dexter.cash/terms, "Last updated: September 16, 2026"
  (**checked**). "The Services are operated by Dexter Labs Corporation"
  (**checked**); Wyoming law; binding individual arbitration with a
  class-action and jury waiver.
- **There are no terms for the facilitator as such.** The terms cover
  Dexter's wallet and agent product; x402 appears only as something the
  Services may "initiate". A seller using the facilitator has no written
  promise about it.
- Liability capped at "the greater of (a) US$100 or (b) the fees you paid
  directly to Dexter" in the past 12 months: for a free facilitator, $100.
  "As is", "as available", no warranty of uninterrupted service, and Dexter
  "does not guarantee that a particular feature, network, integration…
  will remain supported."
- Dexter may suspend or end access for a breach, unlawful conduct, fraud,
  abuse or a security threat, and "may use security controls, rate limits,
  verification steps, or temporary restrictions".
- Fees: "Dexter charges no facilitator fee" (facilitator page). A separate
  Solana-to-Base "bridge" scheme charges 0.1% (https://dexter.cash/facilitator/base).
- Data: privacy policy https://dexter.cash/privacy (16 September 2026):
  IP address, device type, request timestamps, errors, wallet addresses and
  transaction history; kept "as long as reasonably necessary".
- Oddity: the terms' contact section lists `support@dexter.cash` and also an
  address at an unrelated-looking domain, `branch.bet`.

### Networks it settles on
From the live `GET https://x402.dexter.cash/supported` (**checked**):
- Solana mainnet and devnet; Base mainnet (`eip155:8453`: `exact`, `upto`,
  `batch-settlement`, `bridge`) and Base Sepolia (`exact`, `upto`);
  Polygon, Arbitrum, Optimism, Avalanche, BNB, SKALE, World Chain, Monad and
  Robinhood Chain. x402 version 1 names (`base`, `base-sepolia`, …) are
  served too. USDC everywhere but Robinhood Chain.
- **Base uses Permit2, not EIP-3009, in version 2** (**checked**): the v2
  `exact` entries for `eip155:8453` and `eip155:84532` both carry
  `"assetTransferMethod":"permit2"`. The v1 `base` and `base-sepolia`
  entries carry no method.

> **Consequence for Anchor.** Anchor's buyer signs EIP-3009 authorisations
> only and declines any other method (`packages/x402/src/x402.ts:476`,
> `unsupported transfer method`). Its "never twice" proof rests on the
> EIP-3009 nonce derived from the payment reference. So, as `/supported`
> reads today: an Anchor buyer cannot pay a seller that uses Dexter over
> x402 v2 on Base, and an Anchor seller defaulting to Dexter would offer
> its own buyers a method they refuse. Whether Dexter also verifies and
> settles EIP-3009 on v2 Base when asked (it lists only one method per
> network) was not tested: that needs a Base Sepolia payment, which this
> task does not make. Permit2 also needs a one-time token approval to the
> Permit2 contract by the payer, which an EIP-3009 payment does not. This
> bears directly on DECISIONS-4 line 2.

### Does it screen transactions?
**Not found.** Nothing on the facilitator page, its Base page, the docs
(`docs.dexter.cash/docs/facilitator-and-chains`, `…/get-paid/settlement/`),
the terms or the privacy policy says it screens payers or recipients. The
terms put the duty on the user: "…sanctions, anti-money-laundering,
consumer-protection, and financial laws" (**checked**).

### Uptime and outages
- **No public status page with history.** `dexter.cash/status` is drawn in
  the browser from `x402.dexter.cash/health`; `status.dexter.cash` is an
  internal sign-in page.
- `GET /health` on 2026-12-08 said `"status":"ok"`, but most EVM gas and
  price feeds were marked stale since 2026-12-04, and the Solana fee payer
  showed `fee_payer_rpc_unavailable` with a balance barely above the rent
  floor. The facilitator page said "Endpoint online · Last settlement 29
  days ago"; where that figure comes from is not stated.
- The Base settling address `0x402Feee072D655B85e08f1751AF9ddbCd249521f`
  had sent 86,057 transactions and held 0.00111 ETH (read from
  `mainnet.base.org`): much use in the past, thin gas now.
- **Dated outages** found in other projects' issue trackers, none in
  Dexter's own record:
  - 2026-10-13, Base Sepolia: HTTP 503 `invalid_settlement_response`, at
    the same moment as PayAI also answered 503: "an outage on both
    third-party facilitators at once"
    (https://github.com/zkproofport/proofport-ai/issues/29, still open).
  - 2026-11-15 about 23:00 UTC to at least 2026-11-16 00:50 UTC, Solana
    mainnet `/verify`: "429 Too Many Requests: max usage reached" and 503s
    while `/health` stayed "ok"
    (https://github.com/Dexter-DAO/dexter-x402-sdk/issues/98, still open,
    no reply seen).
- How it handled them: no post-mortem, incident note or reply found.

### Limits per caller, account
- "No account required" (facilitator page). No API key anywhere.
- No published rate limits. The terms reserve the right to impose them, and
  forbid requests "outside the published interfaces and limits", which are
  not published. Per-network minimum payments in `/supported` (e.g. 650
  units on Solana mainnet); none on Base.

### Code and operator
- The facilitator's code is **not public**: the Dexter-DAO GitHub
  organisation has an MIT client SDK and other tools, but no facilitator
  repository. The terms call the Services "proprietary software".
- Operator: Dexter Labs Corporation.

---

## 2. A fallback facilitator

**Recommended: PayAI, `https://facilitator.payai.network`.** It is the one
high-volume facilitator found that settles x402 v1 and v2 `exact` on Base
mainnet with EIP-3009 and needs no account to start. **But it is not
account-free for long**, and it was down at the same moment as Dexter once.

### Terms of use
- https://payai.network/terms-of-service, "Last Updated: 4 November 2026";
  PayAI Network, LLC, Delaware; arbitration. Liability limited to fees paid
  in the past 12 months. No clause for suspending a user unilaterally;
  either party may end the agreement after an uncured material breach.
- Fees: "$1 = 1,000 credits"; a Base mainnet `exact` payment by EIP-3009
  costs 1.25 credits ($0.00125); Base Sepolia is free
  (https://facilitator.payai.network/pricing, as of 2026-12-08).
- Data: privacy policy https://payai.network/privacy-policy (10 December
  2025): IP addresses, server logs, usage data.

### Networks
Live `/supported` (**checked**): v1 `base`, `base-sepolia`; v2
`eip155:8453` and `eip155:84532` `exact` with **no transfer method named,
so EIP-3009 by default**, which Anchor's buyer signs; experimental
`batch-settlement`; also BNB, Avalanche, Sei, Polygon, X Layer, SKALE,
Arbitrum and Solana.

### Screening
**Yes** (**checked**): "5.5 Sanctions Screening. PayAI screens the payer and
recipient addresses of each settlement against the digital currency
addresses on the U.S. Department of the Treasury's Office of Foreign Assets
Control (OFAC) Specially Designated Nationals" list, refreshed daily, and
refuses to settle for a listed address.

### Uptime and outages
- No status page (`status.payai.network` did not answer).
- PayAI's own figures (https://facilitator.payai.network/discovery/stats,
  2026-12-08): **uptime 69.96% over the last 24 hours**, 525 ms average;
  4,672 settlements in the last 24 hours, 631,895 in 30 days.
- 2026-10-13: 503 on Base Sepolia at the same moment as Dexter (issue
  above). No incident history found.

### Limits per caller, account
- "No account or API key is needed to start."
- Rate limits per client IP per second: settle 100, verify and supported
  200, discovery 25 (https://facilitator.payai.network/developers.md).
- **Free credits: 1,000 per receiving address (`payTo`)**, about 800 Base
  settlements. "When they run out, `POST /settle` returns HTTP 403" with
  `free_tier_exhausted`; an account at `merchant.payai.network` is then
  needed. Not stated whether the credits renew. (A search summary cited a
  10,000-a-month free tier; the live pages say 1,000, so that figure looks
  stale.)

### Code and operator
Facilitator code not public. PayAI Network, LLC.

### The other candidates looked at

| Facilitator | Account | Base mainnet | Notes |
|---|---|---|---|
| Mogami (`facilitator.mogami.tech`) | "No setup, no account, no API key, no fees" | Yes, v1 and v2 | The only one found that never needs an account. Open source (AGPL-3.0, github.com/mogami-tech/x402-facilitator, 6 stars, last push 2026-08-02). No terms, nothing on screening; small footprint (27,053 transactions, 0.0031 ETH for gas). |
| x402.org | None | No: test networks only | What Anchor's tests and live scripts use today. |
| x402.rs | Not stated | No | Code open (Apache-2.0); its free test facilitator answered 404 on 2026-12-08. |
| Coinbase (CDP) | CDP API key | Yes | 1,000 settlements a month free, then $0.001 each; runs "OFAC and Know Your Transaction (KYT) checks" (docs.cdp.coinbase.com/x402/network-support.md). |
| Radius | "No API key required" per x402 docs | Per docs | `/supported` behind a Cloudflare 403; not verified. |
| Circle, X Pay, Tempo | API key | Various | Not no-account. |

**What this means for line 2.** No facilitator found is free, account-free,
screening, open and reliable at once. PayAI screens and settles EIP-3009 but
needs an account after about 800 payments per receiving address; Mogami
never needs an account and is open source but is small and states no terms.
Both Dexter and PayAI failed together once, so a fallback that shares their
fate is not much of a fallback; Anchor confirming every settlement on the
chain (decided 8 December) matters more than which one is second.

---

## 3. Facilitator weaknesses: "When HTTP 402 Meets the Blockchain"

**The paper.** Qinying Wang, Yong Yang, Yuan Chen, Shouling Ji, Mathias
Payer, "When HTTP 402 Meets the Blockchain: Risks on Emerging x402
Payments", USENIX Security 2026; arXiv 2607.19545, 21 July 2026
(**checked**: title, authors, date from the arXiv page). Full text read at
https://arxiv.org/html/2607.19545.

**What they did.** Black-box tests (a tool they call x402scope) of 15
facilitators against `/verify` and `/settle` on Base and Solana, mostly on
test networks: Coinbase, PayAI, **Dexter**, Daydreams, Heurist, X402rs,
OpenX402, Anyspend, Codenut, Thirdweb, Corbits, Mogami, Ultravioleta DAO,
xEcho, Treasure. They set eight rules a facilitator must keep (SR1 to SR8)
and two a seller must keep, and measured 119 million x402 transactions on
chain.

**Headline.** "every evaluated facilitator violates at least one rule, and
every rule is violated by at least one platform" (**checked**); 49 rule
violations amounting to "31 previously unknown vulnerabilities"
(**checked**). The per-facilitator table is anonymised, so **which attack
hit Dexter or PayAI cannot be read from the paper**. Disclosed in January
2026; Coinbase, PayAI and Mogami acknowledged; mitigations "including
changes by Coinbase" (**checked**), not described.

**The two rules for sellers** (**checked**):
- Server-SR1: the server must return the protected resource "only after
  settlement succeeds under its acceptance criteria."
- Server-SR2: "If verification succeeds but settlement later fails, the
  server must roll back any business logic effects triggered after
  verification and treat the request as unpaid."

### The attacks, and what a seller must check itself

| Attack | How it works | Who | What a seller must check itself |
|---|---|---|---|
| **Free shopping: one proof, many requests** | `/verify` "is stateless and does not reserve the payment nonce" (**checked**), so many parallel requests with one signed proof all pass verify; only one can settle. A seller that serves after verify serves them all. | Validated end to end against one anonymised facilitator; 14 of 15 broke the related rule SR5 | Reserve the payment (payer, token, nonce, or the payload's digest) in its own record before calling verify or settle, and refuse a second use while one is in flight or done. Serve only after settlement (Server-SR1). |
| **Free shopping: replayed proof** | A proof that already settled is accepted again; "an attacker can replay a previously successful payment proof". | Validated end to end, one anonymised facilitator | As above, and confirm on the chain that *this* settlement moved the money, not an earlier one. |
| **Free shopping: false "paid"** | The facilitator reports verify and settle valid without enforcing the payer's balance, so it says settled when nothing moved (rule SR4, "paid means settled"). | Validated, one anonymised facilitator | Never take the facilitator's `success` as payment. Read the transaction on the chain: right network, succeeded, a transfer of the exact amount of the right token to the seller's own address, at a finalised block. |
| **Free shopping: time window** | A proof passes verify with seconds left before `validBefore`, then expires before settlement; facilitators accepted 3 to 7 seconds of remaining validity. | Several, anonymised | Refuse a payment whose `validBefore` leaves less time than the seller's own verify-to-settle time plus a margin. |
| **Free shopping: contract wallet tricks** | A contract wallet (ERC-1271) whose signature check depends on context passes the off-chain simulation and fails on chain. | 9 facilitators support ERC-1271 and broke SR8 | Do not serve until settlement is confirmed on chain; refuse contract-wallet or ERC-6492 signatures unless deliberately supported. |
| **Release after verify in seller SDKs** | "The official Flask SDK (v0.2.1) even releases the protected resource after verification, regardless of later settlement failure" (**checked**); "All seven official Coinbase reference server SDKs lack rollback for post-verification side effects" (**checked**). | Coinbase's reference seller SDKs | Settle before calling anything with side effects, or call only what can be undone. See item 4: today's Express middleware still calls the handler before settling. |
| **Asset theft** | Through ERC-6492 deployment data the facilitator does not validate, an attacker makes the facilitator's own settling account run a call of the attacker's choosing (e.g. a token approval). The API may even report failure after the transaction was sent. | One "top-volume" facilitator, unnamed | Mostly the facilitator's loss. For a seller: a `/settle` "failure" is not proof nothing was sent, so treat it as unknown and ask the chain; and a seller who ever settles itself must accept only plain transfer shapes. |
| **Gas abuse** | Payments steered into costly settlement (contract deployment, expensive signature checks) that the facilitator pays for. | 3 instances among ERC-6492 supporters | Relevant only if the seller settles itself: cap gas, accept only plain transfers. |
| **Service denial** | Cheap proofs that are costly to check or settle: zero or dust amounts, payments that cannot settle, unbounded signer sets on Solana. | 14 of 15 broke SR5 | Before forwarding anything to a facilitator, refuse a payment whose scheme, network, token, amount or recipient differ in any way from the seller's requirements, and refuse zero amounts; rate-limit per payer and per source. |

The paper's own advice for the ecosystem (§8) includes gating fulfilment on
settlement, binding verify to settle, treating every client-supplied field
"as hostile", bounding sponsored cost, and, as trust-model controls,
"on-chain cross-checking", fallback facilitators or self-hosting.

### Follow-up seen in the x402 repository
(The `coinbase/x402` repository now redirects to `x402-foundation/x402`.)
- **#4038** (open, 2026-10-28): the Express middleware calls the handler,
  then settles; if settlement fails a 402 is returned "but the side effects
  persist" (citing Server-SR2 of this paper). A commenter reports the same
  order in `@x402/express` 2.28.0. A second finding: routes with `:param`
  paths bypass payment.
- **#3465** (open): Flask middleware should settle only on success; partly
  fixed in Python x402 2.15.0.
- **#4021** (merged 2026-10-28): reject empty ERC-6492 factory calldata.
- **#3110** (open): example hooks log whole EIP-3009 payloads, so anyone who
  can read the logs can front-run the nonce. (Anchor's live seller script
  already never prints what is sent: `examples/live/seller.ts`.)

Not read, possibly worth reading before step 4.7: arXiv 2605.11781 ("Five
Attacks on x402 Agentic Payment Protocol"), arXiv 2605.30998, a Cantina
audit of Coinbase's x402, a Cloud Security Alliance note (October 2026).
Seen only as search results.

---

## 4. Proxy or library

**Where the official code lives now.** `coinbase/x402` says "We've moved the
x402 repo under the x402 Foundation repo… Our repo (coinbase/x402) is now a
development fork". The source of truth is `x402-foundation/x402`; the npm
names (`@x402/*`) are unchanged.

### What the official seller packages are today

| Package | Language | Framework | Latest (date) | x402 version |
|---|---|---|---|---|
| `@x402/express` | TypeScript | Express | 2.33.0 (2026-12-01) | 2 |
| `@x402/hono` | TypeScript | Hono | 2.33.0 (2026-12-01) | 2 |
| `@x402/next` | TypeScript | Next.js | 2.33.0 (2026-12-01) | 2 |
| `@x402/fastify` | TypeScript | Fastify | 2.33.0 (2026-12-01) | 2 |
| `@x402/core`, `@x402/extensions`, `@x402/paywall`, `@x402/mcp` | TypeScript | shared | 2.33.0 | 2 |
| `x402` on PyPI | Python | FastAPI, Flask | 2.30.0 (2026-12-02) | 2 |
| `github.com/x402-foundation/x402/go/v2` | Go | Gin, Echo, net/http | v2.33.0 (2026-12-01) | 2 |
| `org.x402:x402` | Java | Servlet filter | not published (build it yourself) | 1 only |
| `x402-express`, `x402-hono`, `x402-next` (legacy) | TypeScript | | 1.2.0 (2026-04-16) | 1 |

Versions are from the npm, PyPI and Go registries. Anchor already depends on
`@x402/core`, `@x402/evm`, `@x402/express` and `@x402/extensions` at 2.33.0
(**checked** in `node_modules`).

### What they do
- **Prices per route** (`"GET /weather"` → scheme, payTo, price, network),
  where payTo and price can be computed per request; descriptions, tags and
  icons for listings; a paywall page for browsers.
- **Facilitator**: a URL setting; the default is
  `https://x402.org/facilitator` (test networks only); 90-second timeout.
- **Order of work** (**checked** in `@x402/express` 2.33.0,
  `dist/esm/index.mjs`, and in `@x402/core`'s payment flows): for EVM
  `exact` the default flow is `authorization`: **verify, then run the
  handler with its response held back, then settle**, and send the response
  only if settlement succeeded. If the handler throws or answers 400 or
  above, nothing is settled. If settlement fails, the held response is
  thrown away and the buyer gets 402 (`settlement_failed`) or 502 (a
  facilitator error). An `upfront` flow (settle before the handler) also
  exists for `exact`. Python and Go do the same; Next's `paymentProxy`
  charges even for failed responses.
- **Idempotency**: the payment-identifier extension is declared and
  validated (16 to 128 characters), but **the package does not
  deduplicate** (**checked**: its types say only that it "Enables clients
  to provide an idempotency key that resource servers can use"). The seller
  must store paid responses, choose how long, fingerprint the request, and
  refuse a different request under the same identifier; production use
  should "Use Redis or similar"
  (https://docs.x402.org/extensions/payment-identifier.md).
- **No record and no chain check.** The resource server keeps state in
  memory, returns the facilitator's receipt to the buyer in a header, and
  takes the facilitator's settle answer as the outcome. A settlement that
  comes back pending with a transaction hash is retried exactly once.
  Refunds are by hand: "To refund, send a transfer back to the payer
  address" (CDP FAQ).

### Proxies that already exist
None from the x402 Foundation or Coinbase. The best known is Cloudflare's
`x402-proxy-template`, "a Cloudflare Worker that sits in front of any HTTP
backend", on the **legacy v1** packages. After one payment it issues a
one-hour cookie, and its own source comment says this runs "after payment
verification but BEFORE settlement": the pattern item 3 calls free
shopping. Smaller projects: `cp0x-org/xgateway` (Go),
`polyjuicelab/Nginx-X402` (an nginx module, AGPL-3.0), `pay-skill/gate`,
`RequestTap-Router`. No Envoy or Kong plugin found.

### What a proxy in front of any API must do that the packages do not

From the sources:
1. **Forward to another process** and return its answer. The packages wrap
   a handler in the same process, in four languages; an API in any other
   language, or one the seller would rather not touch, needs a proxy.
2. **Hold or stream the answer.** The middleware holds the whole body in
   memory until settlement; a proxy must bound that, or use the `upfront`
   flow for large answers.
3. **Decide what happens when settlement fails after the API did the
   work.** The middleware drops the answer; side effects stay (issue #4038,
   item 3).
4. **Keep a durable record.** There is none in the packages.
5. **Deduplicate** under the payment identifier: the store, its lifetime and
   the request fingerprint are the seller's to build.
6. **Confirm on the chain.** The packages trust the facilitator.
7. **Refund** when the API fails after the money moved.

My inference, for the 4.6.1 design (not from a source):
- Record the payment before the facilitator is called, and treat a settle
  that times out as unknown, resolved by reading the chain, never as a
  failure: Anchor's I3 to I5, on the seller's side.
- Reserve the payment (payer, token, nonce) before verifying, so a second
  concurrent request with the same proof waits or is refused (item 3).
- Strip the payment headers before forwarding, put a timeout on the API
  shorter than the payment's validity, and never charge for a 4xx or 5xx
  from the API.
- Use the official packages for the protocol itself, as PLAN-4 says, and
  build only the proxy, the record and the chain check around them.

**What this means for line 1.** A proxy is the only way to serve an API in
any language with one command, and nothing official does it on x402 v2. A
library form is cheap to offer second, because the official middleware
already is one; Anchor's part would be the record, the reservation and the
chain check around it.

---

## 5. The Bazaar's public API

### Endpoints
From CDP's API reference
(https://docs.cdp.coinbase.com/api-reference/v2/rest-api/x402-facilitator/list-x402-resources
and `…/search-x402-resources`):
- List: `GET https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources`
  with `type` (only `http` today), `limit`, `offset`. Items carry the
  resource URL, its `accepts`, description, service name, tags, and a
  `quality` block (30-day calls and unique payers, last call).
- Search: `GET …/discovery/search` with `query`, `network`, `asset`,
  `scheme`, `payTo`, `maxUsdPrice`, `tags` and more; **at most 20 results,
  no paging** (`partialResults` says when there were more).
- By seller: `GET …/discovery/merchant?payTo=…`.
- Also as an MCP server, and through `@coinbase/cdp-sdk`.

### Does search need an account?
**No.** Each operation is marked `unauthenticated`, and the Bazaar page says
"Discovery is public. You do not need a CDP API key to browse." The research
pass called both endpoints without a key and got answers (47,107 resources
listed). I could not repeat that call myself in this session; see below.

### Terms on caching and redisplaying
**Not settled: the terms could not be read from here.** Every
`coinbase.com/legal` page answered HTTP 403 to automated reads. When I tried
once more to read the Developer Platform terms myself, this session's own
permission check refused the request, and I did not look for a way around
it.

Known second-hand only (search summaries, and a quotation in a third
party's public pull request, https://github.com/BrycesonJones/urdais/pull/67):
- The CDP Developer Platform Terms of Service
  (https://www.coinbase.com/legal/developer-platform/terms-of-service)
  define "CDP Tools" to include Coinbase's APIs and "data, or content
  obtained from or through a Coinbase API". The discovery API is one, so
  these terms most likely apply. No x402 page names a terms document.
- A restriction quoted as: "Collect, cache, aggregate, or store data or
  content accessed via the CDP Tools other than for purposes allowed under
  these terms", and that such data may not be shared "with third parties in
  any manner without Coinbase's prior written authorization", with a ban on
  recording it by "screen scraping". One summary placed the caching clause
  among the effects of termination rather than the licence's restrictions;
  which it is changes its meaning.

Taken at face value, that clause would forbid Anchor's search from keeping
a cache of Bazaar results and showing them beside the registry (PLAN-4
4.8.4 asks for cached results). **The owner should read the live terms in a
browser before step 4.8 is designed.** If they do restrict caching, the
choices are: ask the Bazaar live on every search (20 results at most), ask
Coinbase for written permission, or leave the Bazaar out of the merged
index.

### How a seller gets listed
(https://docs.cdp.coinbase.com/x402/seller/get-discovered.md)
- Declare `extensions.bazaar` on the route; answer 402 on a public HTTPS
  address; pass the free `POST …/x402/validate` check; and complete one
  paid call whose verify and settle go **through Coinbase's facilitator**.
  Indexing follows within about 15 minutes.
- A listing is removed after 30 days without a settlement, when it stops
  answering 402, or when its metadata "could instruct an agent".
- A "curated" tier asks for real-funds payments, 99% availability over 30
  days and passing health probes, and is chosen by hand.

So a seller on Dexter or PayAI is not in the Bazaar at all, which the 8
December decision already assumed (Coinbase's facilitator as a switch for
its listing).

### Agentic.Market
Coinbase's directory over the Bazaar index, launched about 2026-04-20: "This
marketplace is operated by Coinbase and is not an official product of the
x402 Foundation" (https://agentic.market). About 5,058 services grouped from
the Bazaar's resources; a public REST API and a read-only MCP server. No
terms or privacy link on its pages. The CDP FAQ: "Treat the Bazaar as a
catalog, not an endorsement."

---

## What a later step must read again

- 4.6.1: whether Dexter accepts EIP-3009 on x402 v2 Base (one Base Sepolia
  payment), and the order of work in whatever `@x402/express` is current.
- 4.7: the paper's §8 again, issue #4038, and the two other papers named in
  item 3.
- 4.8.1: the live CDP terms, read by a person.
