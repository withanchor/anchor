# @withanchor/mpp

Pays an MPP seller on Tempo (the Machine Payments Protocol, `method="tempo"`, `intent="charge"`), as an adapter for Anchor's engine. Tested offline only so far: against a seller and a chain that are fakes, and by a chaos run with kills. One payment by hand on Tempo's test network checked the transaction's layout. Nothing has been paid through this adapter on a real network yet.

What is in it:

- `MppAdapter`: reads a seller's challenge, has one transfer signed, sends it as a credential, and afterwards finds out from the chain alone whether the money moved. The seller says who pays the network fee. When the seller pays it, the price is all that can leave the wallet. When the wallet pays it, the payment is counted at the price and the most the fee can cost (0.000576 OUSD on the test network): that is the amount `quote` returns, the rule is asked about and the ledger records, so the ledger's amount is then the most that could leave the wallet and not the amount transferred. A challenge it does not pay is refused before anything is signed: a split amount, a transaction the buyer broadcasts, an amount of zero;
- the fixed list of networks: Tempo's test network, Moderato, paid in OUSD. No network with real funds is listed;
- the values of a payment that are worked out and never chosen: the nonce, from the payment's reference, and the two times, from when its intent was recorded;
- the one transaction a payment is made with, built from checked values only, and a reader for a signed transfer, which says who signed it and refuses anything that is not one transfer;
- the three headers, read and written by this package's own code: the challenge, the credential and the receipt;
- a chain reader over JSON-RPC, which finds a payment among the wallet's own transfers by the nonce it carries. A log search that names no transaction is not taken as proof that there is none: for that, every block of the payment's window is read whole.

A receipt is the seller's claim and decides nothing. After a credential is sent, any answer but a receipt leaves the payment unknown until the chain shows the transfer, or the chain's own time passes the transaction's deadline and every block the transaction could be in was read and does not hold it.

Part of Anchor, the open-source payments engine: https://withanchor.dev

- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
