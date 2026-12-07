# Security

Anchor, the open-source payments engine, is a prototype. It has not been
audited or reviewed by anyone outside the project. Do not put it in charge
of money you are not prepared to lose. Where funds are real it pays at most
0.10 USDC a payment and 2.00 USDC in all, and those caps are constants in
`packages/core/src/caps.ts`, not settings.

Nothing is published. There is no released version, so there is no
supported version: a fix goes into the main branch.

## What we want to hear about

Anything that makes one of these false:

- A payment is sent at most once. No timeout, crash, restart or answer from
  a seller makes the engine send it again.
- A payment whose outcome is not known is settled only by what the chain
  shows. Nothing a seller or facilitator says marks it failed.
- Nothing is signed outside a rule the developer signed: the recipient, the
  amount, the total, the dates, the version.
- Nothing is signed beyond the hard caps where funds are real, across every
  such network together.
- The wallet key and the rule key exist only sealed under a passphrase, and
  a passphrase is taken only from a person at a terminal. No command, log,
  error or file shows a key or a passphrase.
- An agent that can read and write the project folder and call the tools
  cannot write a rule, widen one, have another key accepted, or make room
  in a total. `packages/signer/test/attack.test.ts` is where this is tried;
  a way round that the test does not try is exactly what we want.
- A ledger file a crash left is read back as what was written, or the
  ledger refuses to open. It is never read as something else.

Also: a way to make recovery decide wrongly, a way to have a paid response
written outside its folder or under a name the seller chose, and anything in
the six invariants in `packages/core/src/state.ts` that does not hold.

## What is already known

The README has a section called "Limits", and `docs/signer.md` says what the
signer was not built to stop. Those are written down because they are true,
and a report that repeats one is not needed. The ones that matter most:

- The signer and the agent run under one operating-system account unless you
  arrange otherwise. An agent with a shell there can change the code the
  next signer runs, or watch a passphrase being typed.
- Anyone who can edit the code or the ledger on the machine can go round
  the rules. The design guards against the agent, not against the host.
- Outcomes are read from one RPC endpoint, and it is believed.
- The `pay` tool makes a new payment every time it is called.
- What a seller sends back is untrusted text, kept on disk as it came.

The facilitators, sellers and RPC endpoints the examples talk to belong to
other people. A fault in one of them is theirs to hear about, though how
Anchor behaves when one of them misbehaves is ours.

## How to report

Privately, please, and not in a public issue.

**The reporting channel is not set up yet.** The repository is not public,
and no address has been chosen. Before it is made public this section will
name one: GitHub's private "Report a vulnerability" form on the repository,
or an address. If you are reading this in a public repository and this
paragraph is still here, that is a mistake of ours: open an issue that says
only "security contact needed", with no details, and wait for an answer
before sending anything.

When you report:

- Say what you did, what happened and what should have happened. A failing
  test is the best report there is.
- Use a test network and a test wallet. Do not show a problem by moving
  anyone's real funds, including your own.
- **Never send a private key, a passphrase, a keystore, an env file or a
  ledger from a wallet that holds real funds.** We will not ask for one. If
  a report needs a ledger, make one with test funds.

There is no bug bounty.

## What happens then

This is a small project and promises no response time. A fix is written
with a test that fails without it, and the notebook (`NOTES.md`) says what
was wrong and what was changed, with your name if you want it there.
