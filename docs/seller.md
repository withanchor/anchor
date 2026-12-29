# The seller: design

PLAN-4 task 4.6.1. Approved by the owner on 14 December 2026, with all
eleven questions in section 9 answered as recommended. Nothing here is
built yet; steps 4.6.2 and 4.6.3 build it.

Anchor, the open-source payments engine, has so far been the buyer's side:
a signed spending rule, a ledger written before anything moves, one
provider call, and recovery that never pays twice. This document designs
the other side: a developer puts a price on an API they already run, or on
one they are allowed to wrap, and is paid over x402 version 2, with the
same care about what is written down and what is believed.

It covers, in order: the proxy's shape, the configuration file, the
seller's ledger, invariants S1 to S5, when the seller delivers, how each
attack in the facilitator study is stopped, every change to
`packages/core`, and the questions for the owner. Section 11, added on
24 December 2026 and approved on 25 December 2026, designs sales over MPP.

Read with it: `DECISIONS-4.md` (lines 1 to 4 and 7 decide much of this),
`docs/plan4/evidence.md` items 3 and 4 (the attack study and the official
packages), and `packages/core/src/state.ts`.

---

## 1. What was read, and when

Read on 14 December 2026.

| Source | What it settled |
|---|---|
| https://docs.x402.org/llms.txt, `getting-started/quickstart-for-sellers.md`, `core-concepts/facilitator.md`, `core-concepts/http-402.md`, `advanced-concepts/lifecycle-hooks.md`, `extensions/payment-identifier.md` | The server pieces (`x402ResourceServer`, `x402HTTPResourceServer`, `HTTPFacilitatorClient`, `ExactEvmScheme`), the hooks and which of them can stop a payment, the route shape, the payment identifier. None of the pages shows a last-updated date. |
| https://docs.cdp.coinbase.com/x402/quickstart-for-sellers.md | Coinbase's facilitator is reached with a CDP API key held in `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET`; the key "does not decide where funds land". |
| npm registry | `@x402/core`, `@x402/express` and `@x402/hono` are at 2.34.0 (registry entry modified 12 December 2026). The repository has 2.33.0 installed. `@coinbase/cdp-sdk` is at 1.64.1 (9 December 2026). `@coinbase/x402` is at 2.1.0 and was last changed in December 2025. |
| The installed `@x402/core` 2.33.0 and `@x402/evm` 2.33.0, read in `node_modules` | What the docs leave out: see the next table. |

What the installed code says that the docs pages do not:

- `x402HTTPResourceServer` takes any request through a small `HTTPAdapter`
  interface (`getHeader`, `getMethod`, `getPath`, `getUrl`,
  `getAcceptHeader`, `getUserAgent`). Its `processHTTPRequest` answers
  `no-payment-required`, `payment-error` (with the 402 to send) or
  `payment-verified`; `processSettlement` settles afterwards. Neither needs
  Express, Hono or any other framework. **So the proxy can be a plain
  `node:http` server that uses the official protocol code as it is.**
- The `exact` scheme on EVM supports two orders of work for EIP-3009
  payments: `authorization` (the default: verify, run the handler with its
  answer held back, settle, then send) and `upfront` (settle first, then run
  the handler). The route chooses with `extra.paymentFlow`.
- `HTTPFacilitatorClient` takes a `url`, a `timeoutMs` (default 90 seconds)
  and a `createAuthHeaders` function. That function is how the Coinbase
  credential reaches the facilitator without being written anywhere else.
- Hook errors are not all treated alike. A throw in `onBeforeVerify` or
  `onBeforeSettle` stops the payment ("fails closed"); a throw in
  `onAfterVerify` or `onAfterSettle` is logged and ignored. **So the proxy
  never writes its ledger from a hook whose errors are ignored.** Every
  ledger line is written in the proxy's own code, between the package's
  calls.
- The payment-identifier extension is declared and validated by the
  package, and nothing is deduplicated: that is the seller's to build.
  The proxy does (§5, "A lost answer, sent again").

Not read: the docs pages on batch settlement, offer and receipt, network
support, and the Bazaar; the papers named at the end of evidence item 3.
The CDP page shows the key going through Coinbase's own wrapper
(`createX402Server` from `@coinbase/cdp-sdk/x402`) and does not show the
facilitator URL or the header format; step 4.6.2 reads CDP's
authentication page before building the Coinbase switch.

---

## 2. The shape

```
 buyer (any x402 client)
        |
        |  HTTPS, terminated by the seller's own front server or host
        v
 +----------------------------- withanchor sell start -----------------+
 |  route match ── free route ─────────────────────────────┐          |
 |      │                                                   │          |
 |   priced route                                           │          |
 |      │  no payment      ─> 402 from the official package │          |
 |      │  payment header  ─> Anchor's own checks (§6)      │          |
 |      │                     reserve, write `received`     │          |
 |      │                  ─> facilitator /verify           │          |
 |      │                     write `verified`              │          |
 |      │                  ─> call the API ─────────────────┼──> API   |
 |      │                     (answer held back)            │   behind |
 |      │                     write `settling`              │          |
 |      │                  ─> facilitator /settle (once)    │          |
 |      │                     write `claimed` or `unknown`  │          |
 |      │                  ─> read the transaction (§5)     │          |
 |      │                     write `delivered`, then send  │          |
 |                                                                     |
 |  confirmer: finalised reads ─> `confirmed`, `failed`, `unconfirmed` |
 |  sales ledger (append-only, one writer)                             |
 +---------------------------------------------------------------------+
```

- **A separate process in front of any HTTP API, in any language.** It
  forwards a paid request to the API's base URL and returns the answer.
  The API needs no change and knows nothing about x402. This is
  `DECISIONS-4.md` line 1: a proxy first, a library second.
- **The protocol is the official packages'.** `@x402/core`'s
  `x402ResourceServer`, `x402HTTPResourceServer` and `HTTPFacilitatorClient`,
  and `@x402/evm`'s `ExactEvmScheme`, used through a `node:http` adapter of
  about forty lines. They build the 402 answer, decode the payment, call
  `/verify` and `/settle`, and write the `PAYMENT-RESPONSE` header. Anchor
  adds only the record, its own checks, the order of work, and the chain
  reads. No Express: the evidence found that Express's route patterns let
  `:param` paths past payment (x402 issue #4038), and the proxy's own
  matcher is simpler to prove.
- **Pinned versions.** `@x402/core` and `@x402/evm` are pinned exactly in
  the seller package, not with `^`, because the order of work and the hook
  rules above are behaviour the invariants rest on. An upgrade is a change
  with its own tests. (2.33.0 is installed today; 2.34.0 is current.)
- **No key.** The proxy holds the receiving address only. It refuses to
  start with `EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET` in its
  environment, as the payment server does. It never settles a payment
  itself, so it pays no gas and needs no wallet. A refund goes through the
  signer, by a person (§5, "A refund").
- **No TLS of its own.** It listens on a local port and expects the
  seller's existing HTTPS front (a host's load balancer, nginx, Caddy) in
  front of it. Wrapping a partner's API on Base Sepolia fits this: the
  partner's API stays where it is, and the proxy runs beside it.
- **New package**: `packages/seller`, `@withanchor/seller`, depending on
  `@withanchor/core`, `@withanchor/x402`, `@x402/core`, `@x402/evm` and
  `viem`. The commands (`withanchor sell init`, `sell start`, later
  `earnings`, `receipt`, `refund`, `publish`, `check`) live in
  `@withanchor/cli` and call it, as does `sell setup` (0.2.0), which asks,
  writes the file, starts the proxy and checks it in one run. Selling is new in
  0.2.0. It has been run on Base
  Sepolia, and with real funds once, in a worked example
  (`docs/evidence/social-sales.json`).

### What the proxy forwards, and what it does not

- Only routes listed in the configuration reach the API. Any other path
  is answered 404 by the proxy (question 4). A partner's admin or internal
  routes are never exposed by accident.
- The payment headers (`PAYMENT-SIGNATURE`, and `X-PAYMENT` from version
  1) are removed before forwarding. The API is sent `Anchor-Sale: <sale id>`
  so its own logs can be joined to the seller's ledger.
- A credential the API itself needs (a partner's API key) is added by the
  proxy from an environment variable the configuration names. Its value is
  never in the configuration file, the ledger or a log.
- Request bodies are limited in size (default 1 MB) and the API in time
  (default 15 seconds). An answer held back while settling is limited to 5
  MB by default; a larger one is not settled and the buyer pays nothing.
  Rate limits per source and per buyer address, and a block list of buyer
  addresses, are on by default too: section 6, "Limits".
- What the API returns is passed back as bytes. The proxy does not read
  it, and it is never written to the ledger: only its size and SHA-256.
- Nothing that carries a signed authorisation is ever logged (x402 issue
  #3110: a logged payload lets anyone who reads the log race the nonce).

---

## 3. The configuration file

One JSON file. JSON because the rule files already are, and because core
has no dependencies to parse anything else. `sell init` writes it by asking
plain questions; a person may edit it.

**In one run, from 0.2.0.** `sell setup` (`packages/cli/src/sell-setup.ts`)
asks for the API and a URL of it, one price, an address and the refund terms,
writes this file, runs `sell start` with it and `sell check` against it, and
goes on selling. It is for test networks only. It writes `GET` and `POST`
routes at one price, and `mpp` beside x402 with `mpp.payTo` written out, once
the person has said that the address is their own wallet's or has given another
for Tempo. It never sends the API a POST. On the default order of work an API
that answers 400 or more ends the sale `cancelled` before `/settle`, or before
an MPP transaction is sent, so a method the API refuses costs the buyer
nothing. A file that is there is started and never replaced. `sell init` is as
it was.

**On a server, from 0.2.0.** `sell setup --deploy <domain>`
(`packages/cli/src/sell-deploy.ts`) writes a folder to copy to a Linux server
with Docker, and starts nothing. It holds this file as it is, the examples it
names, and what runs the proxy with Caddy in front of it. Both containers use
the server's own network, so the proxy keeps listening on `127.0.0.1` and the
default `limits.forwardedFrom` is right; a file with another `listen.host`, or
without `127.0.0.1` in `forwardedFrom`, is refused. The proxy also uses the
server's process ids: a sales ledger's lock names its writer by one, and in a
container's own numbering the proxy has the same id at each start, so that a
lock left by a power cut would look like a running writer for ever. The
ledgers and the MPP secret are made on the server, in the folder `data`, and
are never copied there. It is for test networks only, and nobody has run it on
a server yet: https://withanchor.dev/docs/sell-deploy/. With real funds it is
written only by the command below, and then the state folder is inside `data`
too, because the sales with real funds are kept there.

**For real funds, from 0.2.0.** `sell setup --real-funds`
(`packages/cli/src/sell-real.ts`) makes a second file, for `base-mainnet`, from
a test seller's, in a folder beside it (`<name>-real-funds`). A person at a
terminal types the receiving address, keeps or changes each price and the
refund terms, and types the network's name; no option does any of it. `mpp` is
left out, and `x402org` becomes `payai`. Every other field is carried over, and
the new file is held against the test one before it is written: a field it does
not know how to carry stops it. The test file is only read, and a file for real
funds is never replaced. It pays nothing. Nobody has sold for real funds with
it yet: https://withanchor.dev/docs/sell-real-funds/.

**Where it lives.** By `DECISIONS-4.md` line 7, settings live in the
per-user folder. A seller gets its own folder beside `payments/`:

```
<per-user folder>/
  payments/          the buyer side, unchanged
  funds/             real-funds ledgers, unchanged; a real-funds sales
                     ledger goes here too, at a fixed name
  selling/
    default/         the default seller
      seller.json    this file
      sales.ledger.jsonl
      sales.ledger.jsonl.lock
    <another name>/
```

`--seller <name>` picks another; `--config <file>` names a file directly,
for a seller who keeps the file with the API's own deployment. A file
named directly still keeps its test-network ledger beside it, and a
real-funds ledger always goes to `funds/` (the rule the buyer side follows).

**An example**, for an API on Base Sepolia:

```json
{
  "version": 1,
  "upstream": {
    "url": "http://127.0.0.1:8080",
    "headersFromEnv": { "Authorization": "UPSTREAM_AUTHORIZATION" },
    "timeoutSeconds": 15,
    "maxRequestBytes": 1000000,
    "maxResponseBytes": 5000000
  },
  "listen": { "host": "127.0.0.1", "port": 4021 },
  "network": "base-sepolia",
  "token": "USDC",
  "payTo": "0x1111111111111111111111111111111111111111",
  "facilitator": { "use": "x402org" },
  "delivery": "included",
  "routes": [
    {
      "method": "GET",
      "path": "/v1/posts/search",
      "price": "0.01",
      "description": "Search recent public posts by keyword",
      "mimeType": "application/json",
      "inputSchema": "schemas/search-in.json",
      "outputSchema": "schemas/search-out.json"
    },
    { "method": "GET", "path": "/v1/reports/*", "price": "0.05", "description": "One daily report" },
    { "method": "GET", "path": "/health", "free": true }
  ],
  "refunds": {
    "terms": "Refunded in full if the API fails after payment. Ask within 7 days.",
    "contact": "mailto:payments@example.com",
    "windowDays": 7
  },
  "listing": {
    "name": "Example data API",
    "description": "Public posts, searchable, paid per call.",
    "domain": "api.example.com",
    "type": 1,
    "category": "data",
    "tags": ["search", "social"]
  },
  "limits": {
    "perSource": { "requests": 120, "seconds": 60 },
    "perBuyer": { "requests": 60, "seconds": 60 },
    "blockedBuyers": [],
    "forwardedFrom": ["127.0.0.1", "::1"]
  }
}
```

**Each field.**

| Field | What it is | Rules |
|---|---|---|
| `upstream.url` | The API behind the proxy | http or https. Paths are joined to it exactly as matched. |
| `upstream.headersFromEnv` | Headers the API needs, each naming the environment variable that holds its value | The value is read at start and never written anywhere. A missing variable stops the start, naming the variable and not a value. |
| `upstream` limits | Time and size limits | The defaults above, written out by `sell init`. The time limit must leave room in the payment's validity (§5). What each is for: §6, "Limits". |
| `listen` | Where the proxy listens | `127.0.0.1` by default. |
| `network`, `token` | Anchor's network name and the token's label, from `packages/x402/src/networks.ts` | Only networks listed there. Base Sepolia by default. A network with real funds also needs `"realFunds": true` written in the file, and only a `proven` network is accepted. |
| `payTo` | The receiving address | An address only, checked for form and checksum. `sell init` takes one the person gives, or tells them how to make a wallet with the signer; it never makes or stores a key. |
| `facilitator.use` | `x402org`, `payai` or `coinbase` | The three named choices. Left out, the network's default: `x402org` on Base Sepolia, `payai` where funds are real (`DECISIONS-4.md` line 2, as changed on 14 December 2026). `x402org` is refused on a network with real funds. |
| `facilitator.url` | Only for a facilitator other than the three | Allowed, marked in the start output as not one of the three Anchor tests against. |
| `delivery` | When the answer is sent: `facilitator` or `included` | §5. `included` by default. `finalised` is refused: it is not built yet. |
| `routes[].method`, `.path` | What is priced | Exact paths, and `*` for one whole trailing segment or more. No patterns beyond that. Two routes that could match one request are refused at start. |
| `routes[].price` | The price in the token's units, as decimal text | Converted once to an integer string in the smallest unit (`unitsFromDecimal`). Never a float. Zero is refused: a free route says `"free": true`. |
| `routes[].flow` | `authorization` (default) or `upfront` | §5. |
| `routes[].description`, `mimeType` | What the 402 answer describes, and what step 4.8 lists | Plain text. Never treated as an instruction by Anchor (PLAN-4 rule 8). |
| `routes[].inputSchema`, `outputSchema` | The shape of the request and of the answer, declared in every 402 answer in x402's `bazaar` extension beside the route's method (`packages/seller/src/bazaar.ts`) | Each is the path of a JSON Schema file inside the configuration's folder, at most 1,024 bytes without its spacing. A file that cannot be used stops the start. A schema is declared with the first of its own `examples`; one that requires fields and gives no example with them is left out, and the start says so. Never treated as an instruction by Anchor. |
| `refunds` | The seller's refund terms | Required: `sell init` asks and there is no default text. They appear in every 402 answer (in the route's description, and in an `anchor` extension an Anchor buyer reads, shaped as x402 version 2 extensions are: the terms, the delivery setting and the order of work under `info`, with a JSON Schema beside it in `schema`; PayAI refuses a payment whose extension has no `info`, found in step 4.6.8) and in every receipt. Anchor records refunds and never decides disputes (`DECISIONS-4.md` line 4). |
| `limits` | Rate limits per source and per buyer address, the block list, and the front servers whose `X-Forwarded-For` and `X-Forwarded-Proto` are believed | On by default, at the values above; `sell init` writes them out. A rate limit is turned off only by writing `false`. Blocked addresses are checked like `payTo`. §6, "Limits". |
| `redelivery` | The paid answers the proxy keeps, to send again to a buyer that lost one: `keepHours` and `maxTotalBytes` | On by default: 24 hours and 1 GB (1000000000 bytes). `keepHours` is 1 to 168, or 0 to keep none. `maxTotalBytes` is never less than `upstream.maxResponseBytes`. The answers are on the proxy's disk, not encrypted. §5, "A lost answer, sent again". |
| `saleWebhookFromEnv` | The name of the environment variable that holds the URL of a webhook. It is sent one message for each sale, over x402 or MPP, once the sale's `confirmed` line is in the ledger | None by default. The URL is `https:`, or `http:` on the same machine, and is never in the file, in the log or in an error. Each message is tried once, for 4 seconds, and nothing waits for it. That it was sent is not recorded, so a crash loses it and never repeats it. It holds the route as this file has it, the amount, both addresses and the transaction, and nothing of the request (`packages/seller/src/sale-webhook.ts`). |
| `listing` | Name, description, domain, type, category and tags, for step 4.8 | Unused until 4.8. The type and category lists are fixed there; an excluded category is refused from the first version of this file (PLAN-4 rule 10). |

**The facilitator setting.** Choosing one, for a seller, step by step:
the site's page "Choosing a facilitator" (`site/src/content/docs/facilitators.mdx`).

```json
"facilitator": { "use": "x402org" }
"facilitator": { "use": "payai" }
"facilitator": { "use": "coinbase" }
```

- **The default is the network's**, and nothing else changes it: with
  `facilitator` left out, or `{}`, it is `x402org` on Base Sepolia and
  `payai` on every network with real funds (`defaultFacilitatorFor` in
  `packages/x402/src/transfer.ts`, which `send` uses too). A file that names
  one keeps it: a file written when PayAI was the default everywhere, and
  says `"use": "payai"`, still means PayAI on Base Sepolia. Why each
  default: x402.org's facilitator needs nothing and is the one x402's own
  quickstart gives for testing, and PayAI's Base Sepolia sender has settled
  nothing since 11 December 2026 (step 4.6.8); on Base, x402.org's does not
  serve it, and PayAI settled a real transfer through Anchor on 12 December
  2026 (owner's decision of 14 December 2026, `DECISIONS-4.md` line 2).
- `x402org`: `https://x402.org/facilitator`, run by Coinbase for test
  networks, no account and no key. Refused on a network with real funds.
- `payai`: `https://facilitator.payai.network`, no account for the first
  1,000 credits per receiving address; after them $1 buys 1,000 credits,
  and testnets are free (PayAI's pricing page, read 14 December 2026).
  `sell start` does not ask PayAI how many free credits are left: a seller
  can ask `GET https://facilitator.payai.network/free-credits?payTo=<address>`
  themselves. When they run out, PayAI stops settling for that address, and
  the proxy answers as for any settlement that failed.
- `coinbase`: `https://api.cdp.coinbase.com/platform/v2/x402`. **The
  credential is never in this file.** It comes from the environment,
  `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET`, the names Coinbase's own
  quickstart uses. The proxy turns them into the facilitator's
  authorisation header on each call through `HTTPFacilitatorClient`'s
  `createAuthHeaders`, and holds them nowhere else. With `coinbase` chosen
  and either variable missing, `sell start` refuses and names the missing
  variable. Before it takes any request, it then asks the facilitator's
  `GET /supported` with the key, a read that needs the key and pays
  nothing: a 401 or 403, no answer, or an answer that does not list `exact`
  on the network stops the start, with what to fix (`checkCoinbaseKey` in
  `packages/seller/src/cdp.ts`). A configuration file with any field named
  like a credential (`key`, `secret`, `token` other than the token label,
  `password`) is refused at start. No credential appears in a log, an
  error, the configuration or the ledger; the tests check this with a key
  made up for the test.
- **One facilitator at a time, never an automatic second.** When the
  facilitator is down, a priced route answers 503 "payment unavailable",
  nothing reaches the API, and no money moves. A person switches by editing
  one line (`DECISIONS-4.md` line 2). A sale that a facilitator was asked to
  settle is never handed to another facilitator (S3).

---

## 4. The seller's ledger

### What it is

- **Its own file**, one per seller and network: `sales.ledger.jsonl`. It is
  never a buyer's ledger, and neither kind of ledger opens the other: the
  binding line names the kind, the network and the receiving address
  (`{"ledger":{"kind":"sales","network":"eip155:84532","payTo":"0x…"}}`).
- **The same file rules as the buyer's ledger**, from the same code: one
  JSON object per line, every append flushed before it returns, an
  unfinished last line moved aside to `.torn` by the writer, any other bad
  line refusing the open, one writer by a lock file, a lock never taken over
  where funds are real. Nothing is written twice, edited or removed.
- **Written before acting.** Each step in §2 writes its line before the
  call it guards.
- **What is never in it**: the request body, the answer, the buyer's IP
  address, any header, any credential, any person's name or postal address
  (block G keeps that rule for orders). The buyer's wallet address is in
  it: it is on the chain already.

### One sale per authorisation

A sale is one signed authorisation offered for one priced request. Its key
is `network | token | payer | nonce`: an EIP-3009 nonce can be used once
per payer on the token contract, so the key names one possible transfer for
ever. The sale's id is derived from the key (`sale_` and the first 32 hex
digits of its SHA-256), so the same authorisation always lands on the same
sale, across restarts. This is I6 on the seller's side.

### States (about the money)

The plan's starting point was `offered → paid → delivered`. Two changes,
and why:

- **No `offered` line.** An unpaid request costs the seller nothing and
  is answered by the official package; writing a line for every 402 would
  let anyone fill the seller's disk for free. A sale starts when a payment
  arrives.
- **Delivery is a fact, not a state**, as on the buyer's side
  (`Payment.delivered`). The money and the goods are tracked apart: a sale
  can be confirmed and not delivered, or delivered and later found
  unconfirmed. Mixing them in one chain of states would hide exactly the
  cases that matter.

| State | Meaning | Written by | Final |
|---|---|---|---|
| `received` | A payment passed the proxy's own checks (§6) and is reserved. Written before `/verify`. | proxy | |
| `refused` | The facilitator's `/verify` said invalid. Settle was never asked. | facilitator | yes |
| `verified` | `/verify` said valid. Written before the API is called. | facilitator | |
| `cancelled` | Settle was never asked: `/verify` did not answer, the API failed or timed out, the answer was too large, or the proxy stopped before settling. | proxy | yes |
| `settling` | The proxy is about to ask `/settle`. Written before the call. | proxy | |
| `claimed` | `/settle` answered success, with a transaction hash. A claim (S4). | facilitator | |
| `unknown` | `/settle` timed out, threw, or answered failure. Nobody can say yet whether money moved. | proxy | |
| `confirmed` | A finalised read shows the transfer. The only state counted in earnings. | chain | yes |
| `failed` | A finalised read shows no transfer can ever happen: the authorisation expired unused. Settle had not been claimed. | chain | yes |
| `unconfirmed` | The facilitator claimed a settlement and a finalised read shows none: no such transaction, a failed one, or one without this exact transfer. The plan's `settlement_unconfirmed`. | chain | yes |

```
received ──> refused
    │   └──> cancelled
    v
verified ──> cancelled
    │
    v
settling ──> claimed ──> confirmed
    │   │       └──────> unconfirmed
    │   └──> unknown ──> confirmed
    │               └──> failed
    └──────────────────> confirmed | failed     (on restart, by the chain)
```

Listed transitions, as `SALE_TRANSITIONS`:

```
received:  verified, refused, cancelled
verified:  settling, cancelled
settling:  claimed, unknown, confirmed, failed
claimed:   confirmed, unconfirmed
unknown:   confirmed, failed
refused, cancelled, confirmed, failed, unconfirmed: none
```

`received → cancelled` was added when the ledger was built: a restart
finds sales left `received` and cancels them (the table under "After a
crash"), and so does a `/verify` that never answers. Settle was never
asked in either case.

`confirmed`, `failed` and `unconfirmed` are entered only from a `chain`
line read at a finalised block. `claimed` is entered only from a
`facilitator` line.

### Sources

The buyer's ledger has two (`reported`, `verified`). A seller needs three,
because PLAN-4 rule 7 makes the facilitator's word a claim that is not the
chain's:

- `proxy`: what the proxy did or saw itself;
- `facilitator`: what the facilitator answered;
- `chain`: what a read of the chain showed, with the block number and
  whether it was the finalised block.

### Facts (do not move the state)

| Fact | When | Source |
|---|---|---|
| `seen` | The proxy read the transaction's receipt at the latest block and it shows the exact transfer (§5). Not a confirmation. | chain (latest) |
| `delivered` | The answer is about to be sent. Written before the first byte, with status, size and SHA-256 (`DeliveryRecord`, reused from core). | proxy |
| `delivery_failed` | The answer could not be sent, or money moved and there was no answer to send (the API failed after an `upfront` settle, or a restart found a confirmed sale with no `delivered`). Listed for redelivery or refund. | proxy |
| `redelivered` | Step 4.7: the same content sent again for the same sale, with its SHA-256, which must match the `delivered` one. | proxy |
| `refund_sent`, `refunded` | A person made a refund (`sell refund`, §5), and a finalised read showed its transfer: the exact amount, to the buyer, after the sale. Both are written then, by the proxy, with the transaction. Also on a `refused` or `cancelled` sale with a `late_payment`, up to what was paid. | proxy, then chain |
| `late_payment` | A `refused` or `cancelled` sale whose authorisation was used on the chain anyway (a facilitator settled what it was not asked to). Money arrived and nothing was delivered: listed for refund. | chain |
| `expired_unused` | The closing check of a `refused` or `cancelled` sale: after its expiry the authorisation is unused at a finalised block. | chain |

### Amounts: authorised, settled, refunded

Block G and the orders template (4.12) need a ledger that says three
amounts apart. Every sale carries them, all integer strings in the token's
smallest unit:

- `authorised`: the value in the signed authorisation, on the `received`
  line. For `exact` it equals the route's price.
- `settled`: the value of the `Transfer` log found by the finalised read,
  on the `confirmed` line. For `exact` it must equal `authorised`, or the
  sale is `unconfirmed`. A later scheme that settles less than it
  authorises (x402's `upto`) fits without a format change.
- `refunded`: the sum of `refunded` facts. PLAN-4 allows one full refund
  per payment for now; the fact carries its own amount so that a partial
  refund, a later decision, needs no new format.

The ledger refuses a line that would make `settled` exceed `authorised`, or
`refunded` exceed `settled`.

### What a line looks like

```json
{"seq":2,"at":"2026-12-19T10:00:01.120Z","saleId":"sale_3f…","from":null,"to":"received","source":"proxy","request":{"key":"eip155:84532|0x036c…|0xbuyer…|0x9a…","route":"GET /v1/posts/search","fingerprint":"sha256:…","payer":"0xbuyer…","payTo":"0x1111…","asset":"0x036C…","authorised":"10000","validBefore":1797674461,"facilitator":"payai","delivery":"included","flow":"authorization"}}
{"seq":3,"at":"…","saleId":"sale_3f…","from":"received","to":"verified","source":"facilitator"}
{"seq":4,"at":"…","saleId":"sale_3f…","from":"verified","to":"settling","source":"proxy"}
{"seq":5,"at":"…","saleId":"sale_3f…","from":"settling","to":"claimed","source":"facilitator","transaction":"0xabc…"}
{"seq":6,"at":"…","saleId":"sale_3f…","from":"claimed","to":"claimed","source":"chain","kind":"seen","transaction":"0xabc…","block":12345678,"finalised":false}
{"seq":7,"at":"…","saleId":"sale_3f…","from":"claimed","to":"claimed","source":"proxy","kind":"delivered","delivery":{"bytes":2048,"sha256":"…","complete":true},"status":200}
{"seq":8,"at":"…","saleId":"sale_3f…","from":"claimed","to":"confirmed","source":"chain","transaction":"0xabc…","logIndex":4,"block":12345678,"finalised":true,"settled":"10000"}
```

The request fingerprint (method, path, query and the SHA-256 of the body)
is recorded so that a different request under the same payment identifier
can be refused. When the buyer sends a payment identifier, its SHA-256 is
recorded on the `received` line as `paymentIdentifier`, and never the
identifier itself: whoever holds the identifier can fetch that sale's
answer (§5, "A lost answer, sent again").

### After a crash

The proxy never sends anything twice. On start it reads the ledger:

| Found | What the proxy does |
|---|---|
| `received` or `verified` | Writes `cancelled`. Settle was never asked, so the proxy moved nothing. The closing check later records `expired_unused` or `late_payment`. |
| `settling`, `claimed` or `unknown` | Hands the sale to the confirmer, which reads the chain. Settle is never asked again. |
| `confirmed` with no `delivered` | Writes `delivery_failed`: money arrived and the buyer got nothing. Listed by `sell earnings`. A buyer that sent a payment identifier can still fetch the answer, if one was kept. |

The confirmer finds a sale's transfer the way the buyer's recovery does:
by the transaction the facilitator named when there is one (one receipt),
and otherwise by searching for `AuthorizationUsed(payer, nonce)` between
the sale's `received` time and its expiry. It decides only at a finalised
block. Until then, or while the chain cannot be read, the sale stays where
it is.

---

## 5. When the seller delivers

### The trade

Delivering on the facilitator's word is fast and trusts the facilitator.
Delivering only after a finalised read is safe and slow: on Base the
finalised block trails by 13 to 20 minutes (handover 1.7), far longer than
any buyer's HTTP request waits. There is a middle point: the proxy reads
the transaction's receipt itself at the latest block. That costs one
request to the chain, well under a second on Base, and catches a
facilitator that says "settled" when nothing moved, which is the attack
the study validated end to end.

### Three settings, one default

| `delivery` | The answer is sent when | Trusts | Available |
|---|---|---|---|
| `facilitator` | `/settle` answers success | the facilitator | 4.6.2 |
| **`included`** (default) | `/settle` answers success **and** the proxy's own read of that transaction's receipt, at the latest block, shows it succeeded, with `AuthorizationUsed(payer, nonce)` and `Transfer(payer, payTo, exact amount)` from the configured token contract, and the transaction is not already counted for another sale | that the block is not reorganised away | 4.6.2 |
| `finalised` | a finalised read shows the transfer. The buyer's request is answered 202 with the sale id, and the answer is collected later under the payment identifier | nothing | not built: left for a later step. The file refuses it |

**Recommended default: `included`.** It closes the false-"settled" case at
the moment of delivery for the cost of one read. A facilitator that
claims a settlement with no transfer gets no delivery, which is what step
2.3's test asks. The remaining risk, a block reorganised out of Base after
the read, is small and is caught by the finalised read.

A facilitator can answer `/settle` with the transaction's hash a moment
before the transaction is in a block (on Base mainnet on 16 December 2026,
PayAI answered half a second early). While the chain has no receipt for
it, the proxy asks again, every half second, within the same time limit.
A receipt that does not show the transfer is an answer: the proxy does not
ask again, and nothing is delivered.

If the receipt cannot be read within its time limit (10 seconds by
default), or the chain still has none for the transaction, the answer is
not sent. The buyer gets 402 with
`settlement_unconfirmed`, and the sale waits for the confirmer. Money may
have moved, so this is one place a buyer can pay and get nothing at
first; the confirmer then writes `delivery_failed`. A buyer that sent a
payment identifier asks again and is sent the kept answer once the chain
confirms the sale; any other is listed for refund.

### When the chain later disagrees

A sale that was delivered and whose finalised read shows no transfer ends
`unconfirmed`. Then:

1. It is never counted in earnings. `sell earnings` lists it apart, with the
   facilitator that claimed it and the transaction it named.
2. Nothing is taken back: the answer was sent. Under `included` this needs
   a reorganisation after a successful receipt read; under `facilitator` it
   needs only a facilitator that lies or errs.
3. **The proxy stops taking payments** (priced routes answer 503 "payment
   unavailable", free routes keep working) and prints why, naming the sale.
   A person looks, and starts it again. A facilitator that has claimed one
   settlement that did not happen is not trusted with the next one by a
   machine. The proxy does not switch facilitator by itself
   (`DECISIONS-4.md` line 2).

A sale that was not delivered and ends `unconfirmed` stops the proxy the
same way: it shows the facilitator's claims cannot be taken as they are.

### The order of work: the API before settle, or after

This is a separate question from delivery, and each route chooses.

- **`authorization`** (default, and the official packages' default): verify,
  call the API with its answer held back, settle, read, send. The buyer is
  never charged for an API that failed: a 4xx or 5xx, a timeout or an
  answer too large means settle is never asked and the sale is `cancelled`.
  The cost: the API does work for a verified payment that may then fail to
  settle (an empty wallet, a facilitator down). The reservation (§6) bounds
  this to one call per authorisation.
- **`upfront`**: verify, settle, read, then call the API and send. For a
  route whose call cannot be undone: an order, a booking, anything with an
  effect outside the answer (Server-SR2 in the study). The API is never
  called for a payment that did not settle. The cost: if the API then
  fails, money moved and nothing was delivered: `delivery_failed`, refunded
  under the seller's terms. The orders template (4.12) uses this.

What the API returns on a failed call is passed back with its status and
body, uncharged, as the official middleware does (question 9).

### Time

An authorisation is valid only until its `validBefore`. Anchor's buyer signs
for 60 seconds at most, counted from when it recorded its intent. Before
anything is written, the proxy refuses a payment whose remaining validity is
less than the time it may need: the API's limit (15 s), settle's limit (20
s), the receipt read (10 s) and a margin (5 s), so 50 seconds by default.
The 402 answer states `maxTimeoutSeconds: 60`. A seller who raises the API's
limit raises the minimum with it, and `sell start` refuses a configuration
that no buyer signing for 60 seconds could pay.

### A buyer that stops waiting

A buyer may stop waiting before the proxy is done: another client with a
shorter wait, a cancelled call, a lost connection. Once settle is asked the
money may move whatever the buyer does, so the proxy looks before it asks:

1. **Before `settling` is written**, in both orders of work: if the buyer's
   connection has closed, the sale is `cancelled` and settle is never
   asked. Nothing is charged.
2. **At the same point, on an `authorization` route:** if less of the
   authorisation's validity is left than settle (20 s), the receipt read
   (10 s) and the margin (5 s) need, 35 seconds, the sale is `cancelled`
   the same way and the buyer gets 402 with
   `authorization_expires_too_soon`. A slow `/verify` can cause this: it
   comes before the API and is in no other sum. So an answer is sent at
   least 5 seconds before the authorisation expires, or the buyer is not
   charged.
3. **When the answer is ready and the connection has closed:** the sale
   records `delivery_failed`, never `delivered`. It is listed for
   redelivery or refund, as an `upfront` sale whose API failed is.

A buyer that leaves while settle is in flight is charged, and part 3 makes
the ledger say so. Behind a front server the proxy sees the front's
connection, not the buyer's: it sees a buyer leave only if the front closes
its own connection to the proxy when the buyer does.

Anchor's own buyer waits for a paid answer until the authorisation it sent
has expired, unless its caller gave it a shorter limit. With part 2 the two
sides agree: the seller sends its answer at least 5 seconds before the
authorisation expires or does not charge, and the buyer is still there,
up to 5 seconds of difference between their clocks. A buyer released before
that waited 30 seconds, and other buyers wait as long as they choose; parts
1 and 3 are for them.

### A lost answer, sent again

A buyer can pay and lose the answer: its connection drops, it stops
waiting while the payment settles, or the proxy is restarted between
settling and sending. The design is `docs/redelivery.md`. What the proxy
does:

**The identifier.** While there is room to keep an answer, every 402
declares x402's own `payment-identifier` extension, and the `anchor`
extension says how long answers are kept and how often one is sent again
(`redelivery: { keptHours, limit }`). A buyer may then send an identifier
with its payment: 16 to 128 letters, digits, hyphens and underscores.
Anything else under that name is refused with 400. The proxy records only
the identifier's SHA-256 in the sales ledger, logs nothing of it, and
takes it out of the payment before a facilitator sees it. **Whoever holds
the identifier can fetch that one answer**, and it can never be used to
pay.

**What is kept.** For a sale whose buyer sent an identifier: the answer's
status, the headers the proxy passes on, and the body. Never the request.
It is written to a folder beside the sales ledger (`sales.answers` beside
`sales.ledger.jsonl`), one file for each sale, **before** the facilitator
is asked to settle, so a crash after the money moves cannot lose it; on an
`upfront` route, as soon as the API has answered. A file is written under
a temporary name, flushed and then renamed, so it is whole or not there,
and its SHA-256 is checked before it is sent.

**The kept answers are not encrypted, and they may hold your buyers'
data.** The folder holds a `.gitignore`, so it is never committed. On
Linux and macOS only the user that runs the proxy can read it; on Windows
it has the permissions of the folder it is in. Keep it off shared disks
and out of backups you would not put the data itself in.

| Setting | Default | |
|---|---|---|
| `redelivery.keepHours` | 24 | From the sale. 1 to 168, or 0 to keep none and declare nothing. |
| `redelivery.maxTotalBytes` | 1000000000 | All kept answers together. One answer is at most `upstream.maxResponseBytes`. |

An answer is removed when its time is up, when the sale is refunded, or
when the sale ended without settling and its authorisation can no longer
be used. That is checked at start and after each pass of the confirmer.
**Upgrading turns this on** for a file that does not mention it, and the
proxy says so in its first lines.

**When the folder is full**, the 402 stops declaring the extension, and
sales go on without it. A buyer that was promised earlier and pays when
there is no room: on an `authorization` route the sale is cancelled before
settling and nothing is charged (402, `answer_cannot_be_kept`); on an
`upfront` route the money has moved, so the answer is sent and not kept.

**Asking again.** A request whose identifier belongs to a sale is a
re-ask. It is looked up before any payment check, and is **never verified
or settled**, whatever signature it carries. Anchor's buyer sends it with
an empty payment: no authorisation and no signature.

| The re-ask | Answer |
|---|---|
| The same request, the sale settled by its delivery rule, the answer kept | The kept answer. Free |
| Another method, path, query or body | 409, `payment_identifier_conflict`. Nothing is sent |
| The sale is still being settled or confirmed | 503, `sale_in_progress`, with `Retry-After` |
| The keep time is over | 410, `answer_expired` |
| A refund was started or made | 410, `refunded`, with the refund's transaction once there is one |
| The seller has no answer: its API failed after settling, there was no room to keep it, or the file is not what was written | 410, `answer_unavailable`, with the refund terms |
| It has been sent again 5 times | 410, `redelivery_limit` |
| No money moved for the sale | 402, `payment_identifier_not_paid` |
| The identifier is unknown | As any request: 402 without a good payment, and a sale with one |

- An answer is sent again only when the sale has settled by its own
  delivery rule: the same bar as the first time (S1).
- If nothing was sent the first time, the ledger records `delivered`.
  After that every sending records `redelivered`, with the same SHA-256
  (S2). **One sale is sent again at most 5 times in all**, so one payment
  does not buy unlimited downloads. The count is in the ledger and a
  restart does not reset it.
- Of two payments that arrive together under one identifier, the first is
  the sale. The second is answered from the table and never settled.
- An identifier whose sale moved no money stays known: a new payment
  needs a new identifier. Anchor's buyer makes one for every payment.
- While the proxy has stopped taking payments (§5, "When the chain later
  disagrees"), priced routes answer 503, re-asks included.
- A buyer may ask what became of a sale without asking for its answer:
  the same re-ask, marked `ask: "status"` under the `anchor` extension
  (`docs/redelivery.md`, "Asking for the sale's status only"). A refund is
  answered as in the table. Any other sale the identifier names is answered
  204 with no content: nothing is sent, nothing is written, and it does not
  count among the 5.

`sell earnings` and `sell receipt` show a sale that was marked
`delivery_failed` and delivered later as delivered.

Not proven until a live run: that x402.org's and PayAI's facilitators
accept a payment from which the proxy has removed the identifier, and one
that carries a buyer's identifier at all (`docs/redelivery.md` section 9).

### A refund

A payment on the chain cannot be reversed, so a refund is a new transfer,
made by a person. Anchor never decides who is owed one. The design is
`docs/refunds.md`.

```bash
npx @withanchor/cli sell refund <sale>
```

`<sale>` is the sale's id or its transaction, as `sell earnings` and `sell
receipt` show them. The command shows the amount, the buyer's address, the
network, what was bought, whether it was delivered, and whether the refund
window you state has passed. It goes on only when you type `refund`. **It
needs a person at a terminal, as `approve` does, and no option, variable or
input says yes for them**: run by a program, an agent or a pipe, it does
nothing.

A refund is everything the sale received, in the token that was paid, to
the address that paid. **Partial refunds are a later decision.**

| The sale | |
|---|---|
| Confirmed by the chain | Can be refunded, delivered or not |
| Refused or cancelled, and paid anyway (`late_payment`) | Can be refunded |
| Still being settled or confirmed | Refused for now: ask again later |
| No money arrived, not in the ledger, or already refunded | Refused, with the reason |

**What it does, in order.** It writes a refund file for the sale in a
folder beside the sales ledger (`sales.refunds` beside
`sales.ledger.jsonl`), whole and flushed, before anything is sent. A second
run cannot make a second file. Then it sends the amount with `send`, under
the name `refund-<sale id>`, with every check `send` has, and notes the
transaction in the file. From the moment the file is there, the proxy
answers a re-ask for that sale with 410 `refunded` and does not send its
kept answer.

**It is never sent twice.** One name is one transfer (I6, I7). Run again
after a crash, the command asks the chain what became of the first: it
sends nothing while that transfer is open or once it is done. The file
names the wallet and the ledger that were used, and the command refuses to
go on from another wallet or another ledger, which could not know of the
first transfer. `send` gives one name three attempts. Once the chain has
shown all three failed, the command goes on as `refund-<sale id>-2`, and
writes that name in the file first.

**The proxy records it.** The command only reads the sales ledger; the
running proxy is its one writer. On its next pass, and when it starts, the
proxy reads each refund file and does not trust it. It reads the chain at
its finalised block and must find a transfer of exactly that amount, in
that token, to that buyer, made after the sale's payment, in a transaction
not used for another refund or for a sale, and, for a refund made with
`send`, from the wallet the file names. Only then does it write
`refund_sent` and `refunded` (S4). A file the chain does not bear out
writes nothing, and the proxy says why in its log. Until then `sell
earnings` and `sell receipt` show the refund as started and not confirmed,
and take nothing off for it.

**The rule must name the buyer.** Money leaves a wallet only for an address
on a rule its owner signed, and a buyer's address is not on yours. When no
rule allows the refund, the command stops before anything is recorded and
prints the exact line to run: this address, this amount, one hour.

```bash
npx @withanchor/cli policy create --asset USDC --max-per-payment 10000 --max-total 10000 --destination <the buyer's address> --expires-in 1h --id refund-<sale id>
```

Signing it replaces the rule those settings have. To leave your everyday
rule as it is, give refunds a profile of their own (`npx
@withanchor/cli init --profile refunds`) and run both commands with
`--profile refunds`. There is no rule that means "any buyer": the signer
cannot see your sales, so it could not check that.

**The rule is the limit.** Where funds are real, a refund needs a rule that
lists the buyer's address and allows the whole amount in one payment, and it
counts towards that rule's total as any transfer does. No limit in the
code stands beside it.

**Stop a payment server on the same ledger first**, as for any `send`: a
ledger has one writer. Where funds are real, every profile on a network
shares that network's one ledger, so a seller who also buys there stops
their payment server to refund.

**A refund made with another wallet.** The wallet may not be where the
proxy is, the receiving address may be a wallet Anchor does not hold, or
you may not want to sign a rule for the amount. Then pay the buyer back yourself, and
record it:

```bash
npx @withanchor/cli sell refund <sale> --sent <transaction>
```

It sends nothing. It writes the refund file only when the chain, at its
finalised block, shows that transaction paying the whole amount to the
buyer after the sale, and the proxy makes the same check again before it
writes anything. The chain shows the transfer; that it was meant as this
refund is your word, which is why this too asks you to type `refund`.

**Giving up a refund that was started.**

```bash
npx @withanchor/cli sell refund <sale> --cancel
```

It removes the refund file, so that a refund that was started and not made
does not hold the buyer's answer back for good. It is refused once anything
was or may have been sent: it works only when the ledger named in the file
shows no transfer for the refund, or only transfers the chain showed were
never made; for a refund recorded with `--sent`, only when the chain shows
that transaction is not the refund. It asks you to type `cancel`.

**Upgrade before the first refund.** A ledger that holds a refund has lines
an older Anchor does not know: `refund_sent` or `refunded` on a refused or
cancelled sale in a sales ledger, and `refund` in a buyer's ledger. **An
older version stops with an error on such a ledger; it does not misread
it.** An older payment server will not start on a ledger in which a
newer command has recorded a refund. Upgrade every program that opens a
ledger (the proxy, the payment server, the command line) before the first
refund is recorded.

**What the buyer sees.** Nothing is sent to the buyer but the money. A buyer
on Anchor finds out in one of three ways, and in each it reads the chain
itself before it records anything: its payment server, when it asks again
for an answer that did not arrive and is told `refunded`; `npx
@withanchor/cli receipt <payment> --ask-seller`, which asks your proxy
for the sale's status only; and `npx @withanchor/cli receipt <payment>
--refund <transaction>`, for a transaction you tell them. Its receipt then
says who sent the refund: the address that was paid, or another. A refund
made by `sell refund` comes from the signer's wallet, which is usually not
the address you are paid at, and the buyer's receipt says so.

Not proven until a live run: a refund through a real signer and a real
facilitator, and the proxy's read of it on a real chain
(`docs/refunds.md`).

---

## 6. The attacks in the facilitator study, and what stops each

The proxy runs its own checks before any facilitator sees the payment,
because 14 of 15 facilitators in the study accepted something they should
not have (evidence item 3). In this order, each refusing with a 402 and
writing nothing:

1. The payment is x402 version 2, scheme `exact`, on the configured network.
2. The asset is the configured token's contract.
3. `payTo` and the authorisation's `to` are both the configured address.
4. The authorisation's `value` equals the route's price exactly, for the
   route this request matched, not another.
5. `validAfter` has passed, and the remaining validity covers §5's minimum
   and is no more than an hour (`authorization_valid_too_long` otherwise:
   the confirmer closes an unknown sale only once `validBefore` has passed,
   so a far-off one would stay open). Each number is written one way, with
   no zero in front, so that what the ledger keeps is what was signed.
6. The signature is 65 bytes and recovers to the authorisation's `from` over
   the token's EIP-712 domain, checked locally with `viem`. Contract-wallet
   signatures (ERC-1271) and ERC-6492 wrapped signatures are refused
   (question 6).
7. The authorisation is not held: not in flight in this process, and its key
   is not in the ledger. Then it is reserved in memory and written as
   `received`.

| Attack (evidence item 3) | What stops it |
|---|---|
| **Forged** payment: a signature that is not the payer's | Check 6, before the facilitator. Then `/verify`. Then the receipt read: no `AuthorizationUsed` from the token contract, no delivery (S1). |
| **Underpriced**, or paid for a cheaper route | Check 4, against the matched route's own price. The finalised read checks the `Transfer` amount again: `settled` must equal `authorised`. |
| **Expired**, or the time-window attack (passes verify, expires before settle) | Check 5, with the full time budget, not a few seconds. An authorisation that expires anyway cannot execute on the chain after `validBefore`: the confirmer records `failed` at a finalised block once chain time passes it. |
| **Misdirected**: paid to another address | Check 3. The receipt read and the finalised read require `Transfer` to the configured address. |
| **Replayed**: a proof that already settled, or one proof sent in many requests at once | Check 7. The key is the authorisation itself, so a replay across restarts is refused by the ledger, and parallel copies by the in-memory reservation, taken before the first `/verify`. A settled nonce cannot execute again on the token contract. The transaction a facilitator names must not already be counted for another sale. |
| **False "settled"**: a facilitator says settled and nothing moved | Under `included`, the receipt read before delivery: no delivery. In every mode, S4: only a finalised read confirms, and the sale ends `unconfirmed`, is never counted, and stops the proxy. |
| **Same nonce, different authorisation**: the buyer signs a second authorisation with the same nonce to another address and gets it executed first | `AuthorizationUsed(payer, nonce)` alone would look paid. The proxy requires the `Transfer(payer, payTo, amount)` log in the same transaction as the `AuthorizationUsed` log. (Not in the study's list; found while writing this.) |
| **A facilitator that answers "verified" to all of these** | Checks 1 to 7 run before it is asked, and the receipt read and the finalised read after. Nothing the facilitator says is enough to deliver under the default (S1). |
| **Release after verify** in the official seller SDKs | The proxy never sends the answer before settle and the receipt read. Under `authorization` the API is called after verify; routes with effects that cannot be undone use `upfront`. |
| **Contract-wallet tricks** (ERC-1271 checks that pass off the chain and fail on it) | Check 6 refuses them. |
| **Asset theft, gas abuse** (ERC-6492 deployment data, costly settlement) | The proxy never settles itself and holds no key: nothing of the seller's can be spent. ERC-6492 signatures are refused at check 6. |
| **Service denial**: cheap proofs that are costly to check | Checks 1 to 6 are local and cheap, and run before any facilitator call. Zero prices are refused. Rate limits per source and per buyer address, a block list, and limits on a request's size and time, each refusing before the facilitator is asked or the ledger written: "Limits", below. |
| **`/settle` "failure" after a transaction was sent** | A settle failure is `unknown`, never `failed`: only the chain resolves it, as I5 does for the buyer. |

### Limits

Step 4.6.5. Every limit is on by default. `sell init` writes them all out,
so a seller sees what there is to change, and a file without them gets the
same defaults. They are held in memory by the running proxy.

**The order of every refusal.** Cheapest first. Everything above the line
is refused before the facilitator is asked anything and before a line is
written to the sales ledger, so a flood can neither fill the seller's disk
nor spend its facilitator allowance. A payment refused there is not used:
the buyer may send the same one again while it is valid.

| | Check | Answer |
|---|---|---|
| 1 | Rate limit per source, on every request: priced, free or not listed | 429, with `Retry-After` |
| 2 | The path is safe and is a listed route | 400, 404 |
| 3 | The request's body is within `upstream.maxRequestBytes`, by its `Content-Length` before anything is read and then as it arrives; the request arrives within 30 seconds, its headers within 10 | 413; 408 or closed |
| 4 | A free route is passed to the API here | |
| 5 | Priced routes are open: not stopped (§5), the facilitator answering | 503 |
| 6 | A payment is attached | 402 |
| 7 | The buyer address the payment names is not on the block list | 403 |
| 8 | The ledger does not already hold this authorisation | 402 |
| 9 | Checks 1 to 6 above | 402 |
| 10 | Check 7 again, then the rate limit per buyer address | 402, 429 |
| | *`received` is written; then `/verify`* | |

Step 8 makes a replay cost a lookup, not a signature recovery: replaying
one payment a thousand times at once buys one delivery, one `/verify` and
one `/settle`, with one sale in the ledger, and the copies write nothing.
Step 10 is the reservation of check 7, taken in the same turn as the
`received` line, which is what makes that hold however the copies race.

**Each limit, its default, and why.**

| Setting | Default | What it counts, and why this default |
|---|---|---|
| `limits.perSource` | 120 requests in 60 s | Every request from one source, counted on arrival, in a bucket that holds 120 and refills at two a second. A buyer pays in two requests (the 402, then the payment), so this is 60 purchases a minute from one source, in bursts of up to 60: more than an agent working through a task needs, and it bounds what one source can make the seller do to about 60 `/verify` calls and 120 ledger lines a minute. It also guards the API behind free routes, which is the seller's own. |
| the source | the connection's address | An IPv6 source is its /64, the block one machine is usually given, so one machine is not a million sources. Behind a front server (nginx, Caddy, a load balancer) every connection comes from the front, so its `X-Forwarded-For` is read, but only on a connection from an address in `limits.forwardedFrom` (default `127.0.0.1` and `::1`, a front on the same machine), and only the last address in it that is not itself a front: the one the front saw, not anything the buyer wrote before it. A front that does not set the header makes all buyers one source: Caddy sets it; nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. A front on another machine is listed by its address. From the same fronts, and only from them, `X-Forwarded-Proto: https` makes the resource URL in a 402 `https://`, the address the buyer used; otherwise it is `http://`, what the proxy itself serves. |
| `limits.perBuyer` | 60 payments in 60 s | Payments from one buyer address that pass checks 1 to 6 and are new to the ledger. Counted only there: a forged payment naming someone's address fails check 6, and a replay of their real one is refused at step 8, so nobody can use up another buyer's allowance. Each counted payment is one `/verify` and, when valid, one `/settle`, and PayAI gives 1,000 free credits per receiving address: 60 a minute is one paid call a second for an honest buyer, and keeps one address from spending them all in a few minutes. |
| `limits.blockedBuyers` | none | Buyer addresses whose payments are refused, 403, before the signature is checked: naming a blocked address hurts nobody but whoever sent it. Edited in the file; the proxy reads it when it starts. |
| `upstream.maxRequestBytes` | 1,000,000 | The body is held in memory to forward it and to hash it for the sale's fingerprint. 1 MB is ample for a query to a data API; a seller taking uploads raises it. |
| request time | 30 s, headers 10 s | Not a setting. A buyer that sends a request a byte at a time holds a connection; these close it. 30 seconds carries 1 MB at about 33 KB a second. |
| `upstream.timeoutSeconds` | 15 | How long the API may take, from the call to the last byte of its answer. At the limit the connection to the API is closed, and anything still arriving is never read or sent. 15 seconds is room for most APIs, and with settle (20 s), the receipt read (10 s) and a margin (5 s) it fits the 60 seconds a buyer signs for (§5); it can be at most 24. On a free route the answer is streamed, so there the limit is on silence: the connection is closed after that long with no byte. |
| `upstream.maxResponseBytes` | 5,000,000 | The answer of a priced route is held in memory: until the payment is shown to have settled, or, on an `upfront` route, until it is recorded as delivered. A larger one is not sent; on an `authorization` route it is not settled either. |

**What a limit does to a payment.**

- Refused by a rate limit, the block list, or the request's size or time:
  nothing is charged, nothing is recorded, and the payment is not used.
- An API too slow, or an answer too large, on an `authorization` route
  (the default): the sale is `cancelled` before settle is asked; nothing is
  charged. The API may have done the work, unpaid: one call per
  authorisation, as §5 says.
- The same on an `upfront` route: settle came first, so the money has moved.
  The sale records `delivery_failed` and is listed for refund, as §5 says
  of any failure of the API after an upfront settle: there is no answer to
  send again. This is the one place a limit leaves a buyer charged without a
  delivery, and it is the cost of `upfront`, which is for calls that cannot
  be undone. A seller whose upfront API is slow raises `timeoutSeconds`.

**What the limits do not do.**

- They live in the running proxy: a restart starts them afresh, and two
  proxies in front of one API count apart.
- Each keeps at most 100,000 sources or buyers, forgetting idle ones first
  and then the oldest.
- A flood from many sources, each with fresh addresses whose payments are
  well signed and unfunded, still reaches `/verify`, at up to 60 payments a
  minute per source, and writes `received` and `refused` for each. The
  bound is per source; many sources at once need limits in front of the
  proxy (a host's firewall, a CDN).
- There is no limit per route, and none over all sources together.

---

## 7. Invariants S1 to S5

To stand beside I1 to I7 in `packages/core/src/state.ts`, each enforced in code and covered
by a test.

- **S1** Nothing is delivered for a sale that has not settled by its
  route's delivery rule. A facilitator's `/verify` is never enough. Under
  the default, `included`, the proxy's own read of the transaction must
  show the exact transfer to the seller before the first byte is sent.
- **S2** One authorisation is one sale, and one sale buys one delivery.
  The sale is named by the network, token, payer and nonce, so the same
  authorisation is never a second sale. Any later sending is a recorded
  `redelivered` fact of the same content.
- **S3** A sale is on disk before the facilitator is asked to verify it,
  its `verified` line before the API is called, and its `settling` line
  before the facilitator is asked to settle. A sale is settled at most
  once, by one facilitator, and never handed to another.
- **S4** A facilitator's "settled" is a claim. A sale is `confirmed`, and
  counted in earnings, only from a read at a finalised block showing, in
  one successful transaction not counted for another sale, the use of its
  authorisation and a transfer of exactly its amount, of the configured
  token, from the payer to the configured address. A sale whose settle
  outcome is unknown is resolved only by such a read.
- **S5** The sales ledger is append-only and moves a sale only along a
  listed transition. A line that cannot be read stops the proxy from
  opening it. It has one writer, and it belongs to one network and one
  receiving address for ever.

Each maps to tests in 4.6.2 and 4.6.3, and into the seller kit the
December plan asks for with step 2.2.

---

## 8. Changes to `packages/core`, listed and not made

PLAN-4 rule 6: proposed here, not made. Question 1 asks where the sale
types should live; this list assumes the recommended answer, in core.

### New exports

| Export | File | What it is |
|---|---|---|
| `SaleState` | `sale.ts` | The ten states of §4. |
| `SALE_TRANSITIONS` | `sale.ts` | The listed transitions. |
| `SALE_TERMINAL` | `sale.ts` | `refused`, `cancelled`, `confirmed`, `failed`, `unconfirmed`. |
| `SaleSource` | `sale.ts` | `'proxy' \| 'facilitator' \| 'chain'`. |
| `SaleFactKind` | `sale.ts` | `seen`, `delivered`, `delivery_failed`, `redelivered`, `refund_sent`, `refunded`, `late_payment`, `expired_unused`. |
| `InvalidSaleTransition` | `sale.ts` | Thrown for an unlisted move, a move out of a final state, a chain-only state from another source, or amounts out of order. |
| `assertSaleTransition(saleId, from, to, source, finalised)` | `sale.ts` | Enforces S5's listed moves and S4's source rule. |
| `saleIdFor(key)` | `sale.ts` | `sale_` and 32 hex digits of SHA-256 of the key. The key is built by the protocol package; core does not look inside it. |
| `SaleRequest` | `saleledger.ts` | The first line's fields: key, route, fingerprint, payer, payTo, asset, authorised, validBefore, facilitator, delivery, flow, optional payment identifier. |
| `SaleEvent` | `saleledger.ts` | One line about a sale. |
| `SaleAmounts` | `saleledger.ts` | `{ authorised, settled?, refunded }`. |
| `Sale` | `saleledger.ts` | A sale as replayed: state, amounts, transaction, delivery facts, history. |
| `SaleLedger` | `saleledger.ts` | Open (write or read), `receive`, `move`, `record` (a fact), `sale`, `byKey`, `sales`, `close`. Same file rules as `Ledger`. |
| `checkSaleLedger(path, options)` | `check.ts` | What `checkLedger` is for the buyer: reads the whole file, reports every problem with line numbers, and lists open sales. |
| `LedgerKindMismatch` | `network.ts` | Thrown when a buyer ledger is opened on a sales file, or the reverse. |

`Network`, `DeliveryRecord`, `LedgerLocked`, `TORN_SUFFIX`, `LOCK_SUFFIX`,
`unitsFromDecimal` and `decimalFromUnits` are reused unchanged.

### Changes to what exists

| Change | Why | Risk |
|---|---|---|
| `LedgerBinding.ledger` gains optional `kind` (`'sales'`) and `payTo` | A sales file says what it is | Additive. A buyer binding is written exactly as today. |
| `Ledger`'s constructor refuses a file bound with `kind: 'sales'` (`LedgerKindMismatch`) | A buyer ledger must never open, or bind itself onto, a sales file | New refusal only. Published 0.1.0 refuses a sales file that holds a sale, whose lines are not buyer events, but would open one that holds only its binding line. Nothing points a buyer at `selling/`, so this is named, not fixed. |
| `checkLedger` reports a sales file as `network`-kind finding "this is a sales ledger; use checkSaleLedger" | So `ledger check` on the wrong kind says so | Message only. The CLI's `ledger check` then calls the right function by the binding. |
| The file layer inside `ledger.ts` (append with flush, torn line, lock, binding) moves to an internal module both ledgers use | The crash-safety code exists once | No export changes. Guarded by the buyer ledger's existing tests, all unchanged. |

### Outside core (no rule-6 stop, listed for completeness)

- `packages/x402`: a read of one receipt for the transfer check, as a new
  optional method on `ChainReader` (`transferIn(token, from, to, value,
  nonce, transaction)`) so existing fakes keep compiling, and a
  `saleKey(network, token, payer, nonce)` helper.
- `packages/seller` (new): `SellerConfig`, `loadSellerConfig`,
  `startSeller`, the `node:http` adapter, the checks of §6, the confirmer.
- `packages/cli`: `withanchor sell init` and `sell start`, then the later
  commands.
- The project rules: S1 to S5 beside I1 to I7, and the seller's secrets rules
  (no wallet key; the Coinbase and upstream credentials from the
  environment only). Changed with the code, not now.

---

## 9. Questions, each with a recommendation

All eleven answered as recommended by the owner on 14 December 2026.

1. **Where do the sale types live?** (a) In core, as listed in §8, beside
   I1 to I7, so `ledger check`, block G's bridge and a later Solana seller
   read one format. (b) In `packages/seller`, with only the file layer
   exported from core. **Recommended: (a).** The states know nothing about
   x402; the key is built outside core.
2. **The default delivery point.** **Recommended: `included`.**
   `facilitator` stays a setting; `finalised` is left for a later step.
3. **The default order of work.** **Recommended: `authorization`** (API
   before settle, answer held back, never charged for a failed call), with
   `upfront` per route for calls that cannot be undone.
4. **Paths not in the configuration.** **Recommended: answered 404 by the
   proxy**, never passed through. A seller who wants a pass-through lists a
   free route.
5. **One unconfirmed settlement stops the proxy.** **Recommended: yes, on
   every network,** until a person starts it again. On a test network this
   may stop a seller for a facilitator's glitch; it is also how the case
   gets seen.
6. **Contract-wallet signatures** (ERC-1271, ERC-6492). **Recommended:
   refused.** Anchor's own buyer signs from a plain address; supporting
   them is a later, separate decision.
7. **The Coinbase credential.** **Recommended: the environment only**
   (`CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`), and the header made with
   `@coinbase/cdp-sdk`'s own authentication helper, loaded only when
   `coinbase` is chosen, rather than signing Coinbase's tokens in Anchor's
   code. It adds a dependency to the seller package only.
8. **Confirmation at the finalised block on test networks too.** Base
   Sepolia is read at `latest` on the buyer's side today.
   **Recommended: the seller confirms at `finalized` everywhere**, so test
   runs prove the same rule real funds use; it means a Base Sepolia sale
   takes some minutes to count in earnings. Step 2.3 checks the public
   endpoint answers the `finalized` tag.
9. **What an API's failed answer looks like to the buyer.**
   **Recommended: passed through with its status and body, uncharged**, as
   the official middleware does. The alternative, a plain 502, hides the
   API's own errors from paying clients.
10. **Recording before `/verify`.** **Recommended: yes**, as §4 has it. It
    makes the reservation survive a restart, at the cost of a line for each
    locally valid payment that the facilitator then refuses; the rate
    limits of 4.6.5 bound that.
11. **Pinning the x402 packages exactly.** **Recommended: yes**, starting
    at 2.34.0 in step 4.6.2 after its tests pass on it.

---

## 10. Not in this design

- `"delivery": "finalised"` (answer 202 now, collect later): kept answers
  make it possible, and it is left for a later step.
- Encrypting kept answers, and a store shared by several proxies
  (`docs/redelivery.md` section 10).
- Partial refunds, and refunds nobody typed a word for
  (`docs/refunds.md`).
- Listings, verification files and the readiness check: step 4.8; §3 holds
  the fields.
- Onboarding many sellers through a platform: step 4.6.6, only if
  `DECISIONS-4.md` line 6 calls for it, and a library on top of this shape.
- Schemes other than `exact`, networks other than those in
  `networks.ts`, Solana (step 4.14), version 1 of x402.
- Prices that change per request.

---

## 11. MPP sales: OUSD on Tempo

PLAN-4 task 4.11.3, piece 6 of the path in `docs/plan4/mpp.md`. Written on
24 December 2026 after reading `packages/seller/src/proxy.ts`, `config.ts`,
`checks.ts` and `forward.ts`, the sales ledger in `packages/core/src/sale.ts`,
`salebook.ts` and `saleledger.ts`, and the seller's tests, line by line; the
MPP core specification and the Tempo charge specification at
`tempoxyz/mpp-specs` commit `7904052`; and the source of `mppx` 0.24.1.
**Approved by the owner on 25 December 2026.** The owner approved the size
and shape in `docs/plan4/mpp.md` on 24 December 2026 (questions 3, 10, 11
and 12). On 25 December 2026, after the build, the owner approved this
section's twelve open points as recommended. Every recommendation was to
keep what is built, so no code changed for it. The points and their
decisions are at the end.

This section covers one way of being paid over MPP: `method="tempo"`,
`intent="charge"`, in pull mode. The buyer signs one Tempo transaction that
pays its own network fee, and the proxy sends it. Sections 1 to 10 describe
x402 sales and stay as they are.

### What changes for the proxy, in one table

| | An x402 sale (sections 2 to 6) | An MPP sale |
|---|---|---|
| The 402 says | `PAYMENT-REQUIRED`, built by the official x402 package | The same, and beside it `WWW-Authenticate: Payment`, built by the proxy's own code |
| The payment arrives as | `PAYMENT-SIGNATURE`: an EIP-3009 authorisation | `Authorization: Payment`: a credential that holds a whole signed Tempo transaction |
| Who is asked before the API | The facilitator's `/verify` | The Tempo RPC endpoint: is the transaction on the chain already, and would its transfer succeed |
| Who puts it on the chain | The facilitator's `/settle` | The proxy, with `eth_sendRawTransaction`. It builds nothing and signs nothing |
| The proxy's own read before delivery | The receipt of the transaction the facilitator named | The receipt of the transaction the buyer signed, by its hash, which the proxy works out itself |
| The sale is named by | network, token, payer, nonce | network, token, payer, the hash the payer signed, the transaction's hash |
| Its ledger | `sales.ledger.jsonl`, bound to the x402 network | A second file, bound to the Tempo network |
| A lost answer, a refund | Sections 5 and `docs/redelivery.md`, `docs/refunds.md` | Not in this release |

### The configuration: one file, both protocols

One new field, `mpp`. Left out, the proxy sells over x402 only, exactly as
before.

```json
"mpp": {
  "network": "tempo-moderato",
  "payTo": "0x1111111111111111111111111111111111111111"
}
```

- **`network`** is a name on the list in `@withanchor/mpp`. The rule for
  real funds is the one `network` already has: a network with real funds
  must be `proven`, and no Tempo network is until a real payment through the
  signer is on record. So tonight it can only be `tempo-moderato`.
- **Both networks are the same kind.** A file whose x402 network has real
  funds and whose `mpp.network` is a test network is refused, and so is the
  reverse. Otherwise a route priced in real USDC could be bought with test
  OUSD that costs nothing.
- **`payTo` is required, and is never taken from the top-level `payTo`.** A
  plain address is the same on Base and on Tempo, but an exchange's deposit
  address or a contract wallet on Base is not the seller's on Tempo. The
  seller writes the address it holds on Tempo, even when it is the same.
- **One price.** A route's `price` is decimal text in dollars. Its amount
  on each network comes from that network's token: USDC and OUSD both have
  6 decimals, so `"0.01"` is `10000` on both.
- **Every priced route is offered over both.** There is no setting per
  route. A file with `mpp` and no x402 network is not possible: `network`
  still defaults to Base Sepolia.
- **No credential in the file**, as before. The secret below is never a
  field.

The proxy still holds no wallet key and still refuses to start beside
`EVM_PRIVATE_KEY` or `EVM_PRIVATE_KEY_MAINNET`.

### The one secret, and what it is worth

The MPP specification says a seller must bind a challenge's `id` to its
terms, and recommends an HMAC with a secret only the seller holds.

- **What it is.** 32 random bytes. It is not a wallet key: it signs nothing
  a chain would accept and can move no money.
- **Where it lives.** One file beside the configuration file,
  `mpp-challenge.secret`. Named sellers keep their configuration in the
  person's own state folder, so the secret is there too. A `--config` file
  in a project folder puts it in that folder: the repository's `.gitignore`
  lists the name, and the seller's page will say to do the same.
- **How it is made.** By the proxy, the first time it starts with `mpp` in
  the file: `randomBytes(32)`, written as hex with the "create, never
  replace" flag and owner-only permissions. No command makes it, no person
  types it, and it is never an argument, an environment variable or a line
  of output. The proxy logs that it made the file, by its path, and nothing
  of its content. A file that is there and is not 64 hex digits stops the
  start; it is never replaced.
- **What it protects.** A buyer cannot change the terms it echoes back: the
  expiry, the realm or the `id`. The proxy never trusts the echoed terms
  for money. It works out the route's amount, token and receiving address
  from its own configuration and checks the signed transaction against
  those. So a leaked secret lets someone forge a challenge that lasts
  longer; it does not let anyone pay less, pay someone else or get an
  answer unpaid.
- **Losing it.** Delete the file and the next start makes a new one. Every
  challenge handed out before then is refused as unknown, before anything
  is sent, so nothing is charged. A buyer that had already signed for one
  waits out its own deadline.

### From challenge to delivery

**The challenge.** An unpaid request on a priced route is answered `402`
with the x402 answer as today and, beside it:

```
WWW-Authenticate: Payment id="…", realm="api.example.com", method="tempo",
    intent="charge", request="…", expires="2026-12-24T22:05:00Z", opaque="…"
Cache-Control: no-store
```

- `request` is the JCS form of `{ amount, currency, recipient,
  methodDetails: { chainId, supportedModes: ["pull"] } }`, in base64url.
  There is no `feePayer`, so the buyer pays the network fee. There is no
  `memo` and there are no `splits`.
- `realm` is the host the request named, as the x402 answer's resource URL
  is.
- `expires` is five minutes ahead.
- `digest` is added for a request with a body, as the SHA-256 of that body
  (RFC 9530), and is bound into the `id`.
- `opaque` holds 16 random bytes, made for each challenge, and the route
  the challenge was handed out for, as its method and its path. Without
  the random bytes two challenges for one route in the same second would
  be the same challenge, and one buyer's payment would use up another's.
  Without the route a challenge from one route would be good on any other
  at the same price: the specification's own terms name no route. A
  credential echoes `opaque` as it is.
- `id` is the specification's HMAC-SHA256 over
  `realm|method|intent|request|expires|digest|opaque`, in base64url: 43
  characters.
- Nothing is written for an unpaid request, as today.

The body of the 402 stays the JSON it is today, with the Problem Details
fields the MPP specification asks for added to it (`type`, `title`,
`status`, `detail`). Its content type stays `application/json`, as x402
clients get it today. Only when the route is on offer over MPP alone, with
the facilitator not answering, is the 402 `application/problem+json`.

**The credential.** A request with `Authorization: Payment …` on a priced
route is an MPP payment. A request that carries both that and
`PAYMENT-SIGNATURE` is refused with 400: one request, one payment. The
limits of section 6 come first, unchanged. Then, in this order, with
nothing written and nothing asked of anyone:

1. The credential is base64url JSON with a `challenge` and a `payload`.
2. The challenge is this proxy's: `method` and `intent` are the two above,
   and the `id` is the HMAC of the echoed terms. The two are compared as
   text, in constant time, and never as decoded bytes: base64url read
   loosely takes more than one spelling for the same bytes, and each
   spelling would be a new challenge to the count of used ones in check 8.
3. It has not expired.
4. Its `request` is, byte for byte, the one this route hands out now, its
   `digest` is this request's body's, and the route its `opaque` names is
   this request's, method and path. A challenge issued for another price,
   another route or another method is refused here.
5. The payload is `type: "transaction"`. `hash` and `proof` are refused.
6. The transaction decodes as a Tempo transaction (type `0x76`) for the
   configured chain, and is exactly this, as local policy that the
   specification allows:
   - one call, to the configured token, with no value sent;
   - the call is `transferWithMemo(to, amount, memo)`, with nothing after
     its arguments;
   - `to` is `mpp.payTo` and `amount` is the route's price, exactly;
   - the memo is MPP's attribution memo for this challenge's `realm` and
     `id`. A plain `transfer`, a memo that is not in that format and an
     attribution memo for another challenge are all refused. The
     specification makes the memo optional for a transaction the seller
     sends, and tells a seller to accept a transfer without one; this
     proxy does not, as `mppx` does not for a payment whose fee the buyer
     pays. A transaction that names no challenge could be offered to every
     proxy paid at the same address for the same price. Two that sent it
     in the same moment would each see the one transfer in a receipt and
     each count it as a sale of its own, and each would deliver for it if
     its endpoint took the send: decided point 11;
   - an expiring nonce (`nonce_key` is `2^256 - 1`);
   - `valid_after` has passed; `valid_before` is no later than the
     challenge's `expires`, as the specification says, and leaves the
     time the proxy may need (see "Time" below);
   - no access list, no key authorisation and no authorisation list;
   - it pays its own fee: a fee token is set and there is no fee payer
     signature and no placeholder for one.
7. The signature is a plain secp256k1 signature in its one form: `s` in
   the lower half, and the last byte 27 or 28. It recovers an address over
   the bytes Tempo says the sender signs. That address is the payer. A
   last byte of 0 or 1 recovers the same payer from other bytes, and
   the sale is kept under the hash of the bytes as they came: if the chain
   knew the transaction under the hash of the usual form, the sale would
   never find its receipt and would end `failed` though the buyer paid. Passkey, P-256 and access-key signatures are
   refused, as contract-wallet signatures are for x402 (question 6 of
   section 9). When the credential names a `source`, it must be that
   address on that chain.
8. The payer is not on the block list, the signed hash is not one the
   ledger holds (S2), no sale was already made under this challenge's `id`
   in this run, and the payer is within its rate limit.

A refusal in steps 1 to 8 is answered `402` with a fresh challenge and the
specification's problem type: `malformed-credential`, `invalid-challenge`,
`payment-expired` or `verification-failed`. Nothing was sent anywhere, so a
fresh challenge is safe to hand out.

**The sale.** Then, each line on disk before the call it guards:

| Line | Source | When, for an MPP sale |
|---|---|---|
| `received` | proxy | After check 8, before the chain is asked anything. The reservation: the signed hash is refused from now on, across restarts. |
| `refused` | facilitator | The RPC endpoint says the transaction is on the chain already, or ran its transfer and it reverted. Nothing is sent. |
| `verified` | facilitator | The endpoint says it is not on the chain and its transfer would succeed. Before the API is called. |
| `cancelled` | proxy | The endpoint did not answer that question, or answered it with an error that is not a revert (a rate limit, a fault of its own): that says nothing of the transfer, so the buyer gets a 503 and may offer the same transaction again. Or the API failed; or the buyer had gone, or too little time was left, when it was time to send. The proxy sent nothing. |
| `settling` | proxy | Before `eth_sendRawTransaction`. This is what the specification calls the broadcast-pending record. |
| `claimed` | facilitator | The endpoint's receipt for the transaction, at its latest block, shows it succeeded with the exact transfer. A claim. |
| `seen` (fact) | chain | The same read, recorded as the proxy's own look, as for x402. |
| `unknown` | proxy | Anything else after `settling`: the send failed, timed out or was refused, no receipt came in time, or the receipt does not show the transfer. Nothing is delivered. |
| `delivered` (fact) | proxy | Before the first byte, after `seen`. |
| `confirmed`, `failed`, `unconfirmed` | chain | The confirmer, from a read at the finalised block. Below. |

"Facilitator" in the ledger's `source` reads, for an MPP sale, as "the RPC
endpoint the proxy asked". The sale's `facilitator` field names that
endpoint's host. That is how `docs/plan4/mpp.md` sized it, and it needs no
change to `packages/core`: the ten states, their listed moves and who may
write each stay as they are.

**Why `claimed` waits for the receipt.** For x402, `claimed` is the
facilitator saying "settled". The nearest thing on Tempo would be the node
returning a hash, and that says only "taken into the pool". A buyer can
make a transaction that is taken in and then fails, by emptying its wallet
in between. If that were `claimed`, the finalised read would then find no
transfer, the sale would end `unconfirmed`, and one unconfirmed sale stops
every priced route (question 5 of section 9). Any buyer could stop any
seller. So a returned hash moves nothing. `claimed` is written only when
the endpoint has shown a receipt with the transfer. A sale then ends
`unconfirmed` only if the endpoint showed a transfer that the finalised
block does not have, which is an endpoint that cannot be trusted, and that
is what the stop is for.

**The order of work** is the route's, as for x402. Under `authorization`
the API is called after `verified` and its answer held; an API that fails
means `cancelled`, and the transaction is never sent. Under `upfront` the
transaction is sent first. In both, the answer leaves with a
`Payment-Receipt` header (`method`, `reference` as the transaction hash,
`status: "success"`, `timestamp`) and `Cache-Control: private`.

**Delivery is always by the proxy's own read.** `"delivery": "facilitator"`
means "on the facilitator's word", and an MPP sale has no facilitator. An
MPP sale is delivered only after the receipt shows the transfer, whatever
the file says, and its `received` line records `included`.

**Time.** A Tempo block takes about half a second, so an MPP sale allows 5
seconds to send, 5 to read the receipt and 2 to spare: 12 seconds, where
x402 allows 35. On an `upfront` route, where the transaction is sent
before the API is called, its `valid_before` must leave those 12 seconds
on arrival.

On an `authorization` route the rule differs from x402's, and has to. An
x402 payment must leave the API's whole time limit plus the time to
settle. The `mppx` client signs a transaction good for 25 seconds, and the
API's default limit is 15, so that rule would refuse every `mppx` buyer on
every route with the defaults. So for an MPP sale the transaction must
leave 12 seconds plus at least 3 for the API, and the API is then given
the smaller of its own limit and what the transaction leaves beyond the 12
seconds. An API that has not answered by then is cut off, and the sale is
`cancelled`: nothing sent, nothing charged. When it is time to send, less
than 12 seconds left means `cancelled` as well, as today. Decided point 6.

**What the buyer is told after the transaction was sent.** Once `settling`
is written the money may move whatever the answer says. So an answer after
that point never carries a fresh challenge: a buyer that paid a fresh
challenge there would pay twice. The `mppx` client does exactly that: on
any refusal that comes with a challenge it can pay, other than
`invalid-challenge`, it signs a new transaction and tries again, up to
three in one request. So the proxy answers `402` with the problem
`payment-outcome-unknown` and no `WWW-Authenticate`, as the `mppx` server
does. This departs from the specification, which wants a challenge on
every 402. Decided point 5.

**The same credential, sent again.** On `payment-outcome-unknown` the
`mppx` client sends the same credential again. Its signed hash is held, so
check 8 refuses it, and nothing is written. While that sale is `settling`
or `unknown` the answer is the same one: `payment-outcome-unknown`, no
challenge. The answer is the same while another request is still working
on that sale, whatever its state: two requests with one credential at the
same moment make one sale, one send and one delivery, and the other
request is told to wait, because the first may yet send the transaction.
In any other state the answer is `invalid-challenge` with a fresh
challenge, and the `mppx` client stops there. When the sale was paid and
nothing was delivered, the answer says so, and that the seller owes it
back. Nothing is delivered for a credential sent again, whatever the
sale's state: see "What is out".

A failure inside the proxy after `settling` is on disk, such as a ledger
that can no longer be written, is answered `payment-outcome-unknown` too,
never with the proxy's usual "nothing was charged".

### What never reaches the API, and what never leaves it

`forward.ts` passes a buyer's `Authorization` header to the API today. An
MPP credential is in that header, and it holds a signed transaction that
is good until its deadline. So a header `Authorization` whose scheme is
`Payment`, and any `Payment-Authorization` header, is never passed to the
API, on any route. Any other `Authorization` goes through as before. From
the API, `WWW-Authenticate: Payment` and `Payment-Receipt` are dropped on
priced routes: the proxy alone speaks for payment.

The credential is taken from `Authorization` only. An API whose own
callers must send `Authorization` cannot be paid for over MPP in the same
request; selecting `Payment-Authorization` in the challenge is left out.

### The confirmer, for an MPP sale

The same loop, a second ledger, a second reader. It reads Tempo at the
`finalized` tag: a receipt counts only when its block is no later than
the block the endpoint calls `finalized`. Tempo's public test endpoint
answers that tag, and there it is the newest block (asked on 24 December
2026), so a sale is confirmed on the confirmer's next pass. Every decision
is from the receipt of the sale's own transaction hash, which is in the
sale's key from its first line. Nothing is searched for. The time of the
finalised block is read before the receipt, so a transaction is called
never included only by a read made after its deadline.

A `transferWithMemo` writes a plain `Transfer` log as well as its
`TransferWithMemo` one (read from a transaction on Moderato on the same
day), so the confirmer and the proxy's own read look for the `Transfer`.

| The sale is | The finalised read shows | Then |
|---|---|---|
| `settling` or `unknown` | The transaction, successful, with a `Transfer` of the exact amount of the token from the payer to `mpp.payTo`, in a transaction counted for no other sale | `confirmed`; and `delivery_failed` if nothing was delivered |
| `settling` or `unknown` | The transaction without that transfer: it failed, or the transfer went to a guard address because the recipient's policy held it | `failed`. Tempo includes one signed expiring transaction at most once, so it can never pay later |
| `settling` or `unknown` | No such transaction, and the block's time is past `valid_before` plus a margin | `failed` |
| `settling` or `unknown` | No such transaction, before that | Left as it is |
| `claimed` | The transfer, as in the first row | `confirmed` |
| `claimed` | The transaction without the transfer, or none after the deadline | `unconfirmed`, and every priced route stops |
| `refused` or `cancelled`, past its deadline | The transfer | `late_payment`: someone else sent the buyer's transaction. Listed, and owed back |
| `refused` or `cancelled`, past its deadline | Anything else | `expired_unused` |

A sale `unconfirmed` on either ledger stops priced routes on both
protocols, and so does a ledger that cannot be written.

### S1 to S5, for an MPP sale

- **S1** holds more strictly than for x402. There is one delivery rule,
  the proxy's own read of the receipt of the transaction the buyer signed,
  and no setting loosens it. A node's "accepted" and a simulation's "would
  succeed" deliver nothing. The ledger refuses a `delivered` line for a
  sale that is not `claimed` or `confirmed`, as it does today.
- **S2.** One signed transaction is one sale. The key is `network | token
  | payer | signed hash | transaction hash`. The signed hash is the one
  Tempo's own replay protection uses, so it names the one transfer the
  payer authorised; a second signature over the same transaction is the
  same sale and is refused. The transaction hash is in the key because a
  restart must know which transaction to look for, and the ledger's first
  line has no other place for it. The ledger refuses a key it holds. The
  proxy refuses a signed hash it holds, from an index it rebuilds from the
  ledger's keys at every start. This second refusal is the proxy's and not
  the ledger's: decided point 1. One sale is delivered once; nothing is ever
  sent again for an MPP sale in this release.
- **S3.** `received` is on disk before the chain is asked anything,
  `verified` before the API is called, `settling` before the transaction
  is sent. A sale's transaction is sent at most once, to one endpoint, and
  never again after a restart or by the confirmer.
- **S4.** A node's answer is a claim, and so is the receipt it shows at its
  latest block. A sale is `confirmed`, and counted in earnings, only from a
  read at the finalised block showing, in one successful transaction
  counted for no other sale, the buyer's transaction and a transfer of
  exactly its amount, of the configured token, from the payer to the
  configured address. A sale whose send is unknown is resolved only by
  such a read, and is `failed` only when that read shows the transaction
  without the transfer, or shows the chain's time past its deadline.
- **S5.** Kept as it is. A sales ledger belongs to one network and one
  receiving address for ever, so there are two files: the one there is
  today, and one for Tempo. On a test network both are beside the
  configuration, `sales.ledger.jsonl` and `sales-tempo-moderato.ledger.jsonl`;
  where funds are real each is in the `funds` folder under its own
  network and address. Each has its own lock and one writer. `sell
  earnings` and `sell receipt` read both and never add USDC to OUSD.

### What a restart does at each point

| The proxy stopped | On disk | The next start |
|---|---|---|
| Before `received` | Nothing | Nothing. The buyer's transaction was never sent; it expires. |
| After `received`, before the endpoint answered | `received` | `cancelled`. Nothing was sent. The closing check later records `expired_unused`, or `late_payment` if the buyer's transaction reached the chain some other way. |
| After `verified`, during the API call | `verified` | The same. |
| After `settling`, before, during or after the send | `settling` | The confirmer decides, by the transaction's hash: `confirmed` with `delivery_failed`, or `failed`. The transaction is not sent again, even if it never left. |
| After `claimed` and `seen`, before `delivered` | `claimed`, `seen` | `confirmed`, with `delivery_failed`: paid, and nothing was delivered. Listed by `sell earnings`. |
| After `delivered` | `claimed`, `seen`, `delivered` | `confirmed`. |
| After `unknown` | `unknown` | The confirmer decides, as for `settling`. |

A restart also empties what is only in memory: the rate limits, as today,
and the list of challenges already used in this run. A challenge lives
five minutes, so for that long after a restart one challenge could carry a
second signed transaction. That is a second payment and a second sale,
never a second delivery for one payment.

A buyer whose sale ends `confirmed` and undelivered has paid and holds
nothing, and this release gives it no way to ask again. See "Out".

### `sell check`, for a seller with `mpp`

`sell check` sends each priced route one unpaid request and hands the
answer to the official x402 client. For a configuration with `mpp` it reads
the same answer's MPP challenge too and holds it against the file: a charge
on Tempo, for the route's price in OUSD, to `mpp.payTo`, on the network's
chain, with the buyer paying its own fee, and not expired. It says, for
each route, `offered`, `differs` with the term that differs, `not offered`
(the seller offers none while its Tempo endpoint is not answering for the
right chain, and a front server may remove `WWW-Authenticate`), or that the
challenge cannot be read. The check passes only when every priced route
can be paid over both.

It signs nothing for MPP and asks Tempo nothing. It does not show the
reference client paying: `mppx` is not a dependency of Anchor. The seller's
tests do that, in both directions and offline, against `mppx` 0.24.1, a
development dependency pinned to that one version.

### What is out

- **A lost answer, sent again.** The `payment-identifier` extension is
  x402's. Nothing is kept for an MPP sale, and asking again is a new
  payment. It needs `Idempotency-Key` and its own design.
- **Refunds through `sell refund`.** It refunds x402 sales only, and says
  so for an MPP sale. A seller refunds an MPP sale by hand; the ledger
  does not record it.
- **Paying the buyer's fee.** The proxy would need a wallet key and funds.
- **`hash` credentials (push mode), `proof` credentials, splits, a memo
  the seller sets.**
- **`Payment-Authorization`** as the credential's header, and
  `Accept-Payment`.
- **MPP without x402**, and a price per protocol.
- **Tempo's main network**, until it is `proven`.

### Changes to `packages/core`

None. No export is changed or added. The line-by-line read found three
places where the sales ledger was written with a facilitator in mind, and
each is met without a change:

- `verified`, `refused` and `claimed` must come from the source
  `facilitator`. An MPP sale writes them with that source for the RPC
  endpoint's answers.
- `SaleRequest.facilitator` is required text. It names the endpoint's host.
- The line that makes a sale has no field for a transaction hash. The hash
  is in the key.

### The points the owner decided

These were the section's open points. The owner decided all twelve as
recommended on 25 December 2026, after the build. Every recommendation was
to keep what is built, so no code changed. Each point stands as it was
put, and its decision follows it.

1. **S2 is enforced in two places.** The ledger refuses a key it holds;
   the proxy refuses a signed hash it holds. A buyer can sign the same
   transaction twice and get two transaction hashes, so the ledger's rule
   alone would allow two sales for one payable transaction. Only one could
   ever be paid and delivered, but the API would be called for each on an
   `authorization` route. `ledger check` does not see this rule. Making
   the ledger see it means a field for the transaction hash on the line
   that makes a sale, which is a change to an export of `packages/core`. I
   did not propose it. Is the proxy's own refusal enough for 0.2.0?
   **Decided:** yes, the proxy's own refusal is enough for 0.2.0. The
   field on the ledger's line is a later proposal for `packages/core`,
   which could come with the proposal for a cap in OUSD. It is not
   proposed now.
2. **"Facilitator" means the RPC endpoint** in an MPP sale's lines. A
   reader of the ledger has to know that. The other way is a fourth
   source in `packages/core`.
   **Decided:** accepted. A fourth source in `packages/core` can wait.
3. **`mpp.payTo` is always written out**, never taken from `payTo`.
   **Decided:** accepted.
4. **A test network and a real one are never mixed** in one file.
   **Decided:** accepted.
5. **After the transaction is sent, a failure is answered without a fresh
   challenge**, against the letter of the specification and with `mppx`.
   **Decided:** accepted, knowing that it is against the letter of the
   specification and with `mppx`.
6. **The time rule on an `authorization` route differs from x402's.** An
   `mppx` client signs for 25 seconds, read in its source. x402's rule,
   the API's whole time limit plus the time to settle, would ask 27 with
   the defaults and refuse every `mppx` buyer. So an MPP sale asks 15 and
   gives the API what the transaction leaves, up to its limit. The cost: a
   buyer that signs a short transaction gets the API called and then cut
   off, for nothing. It pays nothing and is delivered nothing, and an
   `authorization` route already lets a buyer have the API called for a
   payment that then fails; `upfront` is the answer to both. The other way
   is x402's rule, and a seller that wants `mppx` buyers sets
   `upstream.timeoutSeconds` to 10 or less.
   **Decided:** accepted as built: an MPP sale asks 15 seconds.
7. **The secret's place**: beside the configuration file, made by the
   proxy, never printed.
   **Decided:** accepted.
8. **Used challenges are remembered in memory only**, so a restart forgets
   them for five minutes.
   **Decided:** accepted.
9. **Passkey and access-key signatures are refused.** Tempo wallets that
   sign with a passkey cannot pay this seller.
   **Decided:** accepted for 0.2.0. The docs page for the MPP seller is to
   state it as a limit.
10. **When the x402 facilitator is not answering**, priced routes answer
    503 today. With `mpp` set, a 402 offers whichever protocol can be
    settled at that moment, and 503 only when neither can. Only a request
    that carries an MPP credential waits for the Tempo endpoint. An unpaid
    request and an x402 payment are answered as things stand, and an
    endpoint that has not answered is tried again behind them, at most
    every two seconds counted from the end of the try that failed. So the
    first 402 after the endpoint comes back may still offer x402 alone.
    **Decided:** accepted. MPP alone is offered when the x402 facilitator
    is not answering.
11. **A transfer must name the challenge it answers** (check 6), against
    the letter of the specification, which says a seller MUST accept a
    plain `transfer` in a transaction it sends itself, and with `mppx`
    0.24.1, which requires the bound memo of a pull payment whose fee the
    buyer pays. The specification's own answer to a transaction offered
    twice is to refuse one that is on the chain already, which the proxy
    also does; that leaves two proxies paid at one address, asking one
    price, that send the same transaction in the same moment. A buyer whose
    client sends a plain transfer is refused before anything is sent and
    told why. `mppx` clients and Anchor's own buyer set the memo.
    **Decided:** accepted, knowing that it is against the specification's
    MUST and with `mppx`.
12. **A challenge is bound to its route** through `opaque`, which grows
    by the route's method and path. The route's name is the seller's own
    configuration text and is readable by anyone who asks for a challenge,
    as it already is in the x402 answer.
    **Decided:** accepted.

The docs page for the MPP seller, a later piece, is to say that points 5
and 11 depart from the letter of the specification.
