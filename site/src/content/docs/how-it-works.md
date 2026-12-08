---
title: "How it works"
description: "One payment, from the agent to the chain, and what happens when no answer comes."
---

```text
 agent ──quote / pay──▶ payment server ──"sign this?"──▶ signer
                         │    ▲                           (wallet key, checks the rule)
            intent first │    │ recovery: asks the chain,
                         ▼    │ sends nothing
                       ledger─┘
                         │
                         └──signed payment, once──▶ seller ──▶ facilitator ──▶ chain
```

An agent asks the payment server to pay for a URL, with the most it will pay.
The server reads the price, checks it against the rule the developer signed,
and writes the payment's intent to its ledger before anything leaves. It then
asks the separate signer, which holds the wallet key and checks the same rule
again, for one signature, and sends the signed payment to the seller once;
the seller's facilitator puts the transfer on the chain. If no answer comes,
the payment is `unknown`, and only the chain settles it: on start and on a
timer the server asks whether that authorisation was used, and sends
nothing. Code that does not use MCP gets the same through the fetch wrapper.
