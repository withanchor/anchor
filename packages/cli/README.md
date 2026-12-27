# @withanchor/cli

The `withanchor` command: set up a test wallet, sign a spending rule, start the signer, pay for a URL, send tokens to an address the rule lists, approve a payment, and check a ledger file.

```
npx @withanchor/cli init
```

From 0.2.0, `withanchor setup` does all of that for two test networks, Base Sepolia and Tempo Moderato, up to a first payment with test money. `--network <name>` sets up one, or adds the second to a setup for one.

Part of Anchor, the open-source payments engine: https://withanchor.dev

- Commands: https://withanchor.dev/docs/reference/
- Risks and limits, before using real funds: https://withanchor.dev/docs/limits/
- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
