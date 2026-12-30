# @withanchor/x402

The x402 adapter: pays an x402 seller with a signed USDC authorisation (EIP-3009), and reads the chain to find out what happened to a payment. Also a transfer adapter, which hands the same kind of authorisation to a facilitator with no seller, and the fixed list of networks both pay on.

```
npm install @withanchor/x402
```

Part of Anchor, the open-source payments engine: https://withanchor.dev

- The x402 adapter: https://withanchor.dev/docs/x402/
- Risks and limits, before using real funds: https://withanchor.dev/docs/limits/
- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.

## Delivery records (optional)

`find` can also read a **delivery record**: a JSON file that says when each paid
URL last delivered. Anybody can publish one, under terms stated in the file.
There is no default. The caller gives the address:

```ts
const found = await find({
  network: 'eip155:84532',
  asset,
  deliveryRecord: { url: 'https://records.example/deliveries.json', maxAgeDays: 7 },
});
```

The file has this shape:

```json
{
  "window_days": 30,
  "rows": [
    {
      "url": "https://example.com/api",
      "method": "GET",
      "network": "eip155:84532",
      "last_delivered_at": "2026-12-01T12:00:00.000Z"
    }
  ]
}
```

- `window_days` is a whole number, 1 or more: how many days back the file looks.
- `last_delivered_at` is an ISO 8601 date and time in UTC, ending in `Z` or
  `+00:00`, or `null`. Anything else counts as no date, and so does a date later
  than the moment of reading.
- `next_cursor` is optional. When it is a non-empty string, the file is only
  part of the record.

**How it is read.** One GET to the address exactly as given, under the same
timeout and size limit as the directory. No parameter is added, no cursor is
followed, and no listed URL is sent. The address must be http or https with no
credentials in it.

**How it is matched.** The row's `network` is the one `find` was asked for, the
URLs are equal after `new URL(...).href`, and the methods are equal. A listing
that declares no method matches a `GET` row only. When two rows match, the later
date wins.

**What comes back.** Each service gets `lastDelivery: { date, source }`, where
`source` is the host of the record. It is that host's claim, and Anchor does not
check it. `date` is `null` when the record has no matching row or no usable
date, which is not a bad mark. Nothing in `quote`, the rules, the signer or the
ledger reads any of this.

**Filtering.** `maxAgeDays` keeps only the services delivered in the last N
days, before `limit` is applied. It runs from 1 to the file's `window_days`.
When N is more than that, or the file has no `window_days` or is only part of
the record, nothing is dropped, `deliveryRecord.filtered` is `false` and
`deliveryRecord.reason` says why. When the file cannot be read,
`deliveryRecord.status` is `unavailable` with the reason, and the services come
back as if no record had been asked for.
