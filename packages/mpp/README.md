# @withanchor/mpp

Pays an MPP seller on Tempo (the Machine Payments Protocol, `method="tempo"`, `intent="charge"`), as an adapter for Anchor's engine. For Tempo's test network only: no network with real funds is listed. Tested offline, against a seller and a chain that are fakes, and by a chaos run with kills. Payments on Tempo's test network have been made through it and the separate signer, on 25 December 2026. `withanchor fetch` paid Anchor's own seller, with the wallet paying the network fee, and a seller made with the reference SDK, `mppx`, which paid the fee. The payment server paid Anchor's seller in four cases, run once each: plainly, with the answer lost, killed with the transaction then sent, and killed with it never sent, which ended `failed`. None was paid twice. The records are `docs/evidence/mpp-sale.json`, `docs/evidence/mpp-mppx-seller.json` and `docs/evidence/mpp-payment-server.json` in the repository.

What is in it:

- `MppAdapter`: reads a seller's challenge, has one transfer signed, sends it as a credential, and afterwards finds out from the chain alone whether the money moved. The seller says who pays the network fee. When the seller pays it, the price is all that can leave the wallet. When the wallet pays it, the payment is counted at the price and the most the fee can cost (0.000576 OUSD on the test network): that is the amount `quote` returns, the rule is asked about and the ledger records, so the ledger's amount is then the most that could leave the wallet and not the amount transferred. A challenge it does not pay is refused before anything is signed: a split amount, a transaction the buyer broadcasts, an amount of zero;
- the fixed list of networks: Tempo's test network, Moderato, paid in OUSD. No network with real funds is listed;
- the values of a payment that are worked out and never chosen: the nonce, from the payment's reference, and the two times, from when its intent was recorded;
- the one transaction a payment is made with, built from checked values only, and a reader for a signed transfer, which says who signed it and refuses anything that is not one transfer;
- the three headers, read and written by this package's own code: the challenge, the credential and the receipt;
- a chain reader over JSON-RPC, which finds a payment among the wallet's own transfers by the nonce it carries. A log search that names no transaction is not taken as proof that there is none: for that, every block of the payment's window is read whole.

A receipt is the seller's claim and decides nothing. After a credential is sent, any answer but a receipt leaves the payment unknown until the chain shows the transfer, or the chain's own time passes the transaction's deadline and every block the transaction could be in was read and does not hold it.

## A known limit: the memo is the seller's

A transfer on Tempo carries a memo of 32 bytes, and a recipient can use it to tell which order or which customer a payment is for.

- **A seller's challenge may name the memo, and the buyer signs it.** When a challenge carries `methodDetails.memo`, that memo goes into the transfer. The challenge reader and the signer check only that it is 32 bytes. When a challenge names none, the memo is the one the charge specification works out from the challenge's `realm` and `id`, and the URL chooses both.
- **Nothing shows it.** No rule, approval, quote or ledger line holds the memo, and the signer's journal does not either. A rule binds who is paid and how much, not which order or customer is credited.
- **So a shared address that credits by memo must not be in a rule.** If a rule lists an address shared among customers, such as an exchange's deposit address, any URL the agent is given can ask the wallet to pay that address with a memo of its own choosing. The rule is kept, the recipient and the amount are the ones allowed, and another person's account is credited. List only recipients that sell to whoever pays.
- **A passed-on challenge is not stopped by any setting.** A URL can hand the wallet a real challenge that a listed seller gave to someone else, and the wallet then pays for that person's order, with the memo of that order. Refusing memos a seller sets would not stop this, and nothing else here does.

This is a known limit, accepted for version 0.2.0: the adapter signs the memo a challenge names, and nothing in the adapter, the signer or the rule checks what a memo means.

Part of Anchor, the open-source payments engine: https://withanchor.dev

- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
