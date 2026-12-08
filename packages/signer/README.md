# @withanchor/signer

The separate signer: holds the wallet key sealed under a passphrase, and signs only what a rule the developer signed allows, counting every signature in a journal of its own. A person starts it at a terminal; nothing else gives it a passphrase.

```
npx @withanchor/cli signer
```

Part of Anchor, the open-source payments engine: https://withanchor.dev

- The signer: https://withanchor.dev/docs/signer/
- Risks and limits, before using real funds: https://withanchor.dev/docs/limits/
- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
