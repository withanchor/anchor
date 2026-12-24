# @withanchor/mpp

For paying an MPP seller on Tempo (the Machine Payments Protocol, `method="tempo"`, `intent="charge"`). So far it holds what every part of a payment shares:

- the fixed list of networks: Tempo's test network, Moderato, paid in OUSD;
- the values of a payment that are worked out and never chosen: the nonce, from the payment's reference, and the two times, from when its intent was recorded;
- the attribution memo of a challenge, as the Tempo charge specification lays it out;
- the one transaction a payment is made with: one `transferWithMemo` of the listed token, in a form the seller pays the fee of and a form the wallet pays the fee of, built from checked values only;
- a reader for a signed transfer, which says who signed it and refuses anything that is not one transfer.

It pays nothing yet: the adapter that asks a seller, and the signer's part, are not in this package's first version. No network with real funds is listed.

Part of Anchor, the open-source payments engine: https://withanchor.dev

- Source: https://github.com/withanchor/anchor

Early software, not audited. Node 22.18 or newer. Apache-2.0.
