# @withanchor/cli

The `withanchor` command, part of Anchor, the open-source payments engine. It pays for APIs and services that charge per use, from your own machine, inside a spending rule you sign.

```
npm install -g @withanchor/cli
withanchor setup
```

`withanchor setup` asks a few questions and sets up two test networks, Base Sepolia and Tempo Moderato: a test wallet, a rule for each, the signer, and an entry in your agent tool if you want one. It uses test money, and ends with one payment to Anchor's own test seller.

Then see a price, and pay it inside the rule:

```
withanchor quote https://test.withanchor.dev/hello
withanchor fetch https://test.withanchor.dev/hello --max 0.01
```

`setup` gets test money on Tempo's test network by itself. For sellers paid in test USDC on Base Sepolia, it shows the wallet's address and where to get some.

To sell: `withanchor sell setup` puts a price on an API you run, on test networks.

- Quickstart: https://withanchor.dev/docs/quickstart/
- Commands: https://withanchor.dev/docs/reference/
- Risks and limits, before using real funds: https://withanchor.dev/docs/limits/
- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
