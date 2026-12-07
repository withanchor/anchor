# @withanchor/signer

The separate signer: holds the wallet key sealed under a passphrase, and signs only what a rule the developer signed allows, counting every signature in a journal of its own. A person starts it at a terminal; nothing else gives it a passphrase.

```
npx @withanchor/cli signer
```

Part of Anchor, the open-source payments engine: signed spending rules, a
durable payment record, one provider call, and recovery that never pays
twice. Read the main README, and its "Risks" section before paying with real
funds: https://github.com/withanchor/anchor#readme

Early software, not audited. Node 22.18 or newer. Apache-2.0.
