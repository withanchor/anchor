# @withanchor/cli

The `withanchor` command, part of Anchor, the open-source payments engine. It pays for APIs and services that charge per use, from your own machine, inside a spending rule you sign.

```
npm install -g @withanchor/cli@beta
withanchor setup
```

`withanchor setup` asks a few questions and sets up two test networks, Base Sepolia and Tempo Moderato: a test wallet, a rule for each, the signer, and an entry in your agent tool if you want one. It uses test money. `setup` is new in 0.2.0: until that version is out, `@beta` installs 0.2.0-beta.1, which does not have it.

Then see a price, and pay it inside the rule:

```
withanchor quote https://x402.org/protected
withanchor fetch https://x402.org/protected --max 0.01
```

This seller is paid in test USDC on Base Sepolia. `setup` shows the wallet's address and where to get some.

To sell: `withanchor sell setup` puts a price on an API you run, on test networks.

- Quickstart: https://withanchor.dev/docs/quickstart/
- Commands: https://withanchor.dev/docs/reference/
- Risks and limits, before using real funds: https://withanchor.dev/docs/limits/
- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
