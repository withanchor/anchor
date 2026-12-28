# Security

Anchor, the open-source payments engine, is early software, version 0.1.0.
It has not been audited or reviewed by anyone outside the project. Do not put
it in charge of money you are not prepared to lose. From 0.2.0 the only limit
on an amount is the rule the developer signs, where funds are real too: there
is none in the code. Version 0.1.0 and the 0.2.0 betas also stop at 0.10 USDC
a payment and 2.00 USDC in all.

## Supported versions

Only the latest release gets fixes. A fix is released as a new patch
version; older versions are not patched.

The seller is in beta, as 0.2.0-beta.1 under npm's `beta` tag. A problem
in it is reported the same way, and its fix is released as the next beta.

## How to report

**Use GitHub's private "Report a vulnerability" form** on the repository
(https://github.com/withanchor/anchor/security/advisories/new),
or email security@withanchor.dev. Please do not open a public issue, pull
request or discussion for a security problem.

When you report:

- Say what you did, what happened and what should have happened, and which
  version or commit. A failing test is the best report there is.
- Use a test network and a test wallet. Do not show a problem by moving
  anyone's real funds, including your own.
- **Never send a private key, a passphrase, a keystore, an env file or a
  ledger from a wallet that holds real funds.** We will not ask for one. If
  a report needs a ledger, make one with test funds, or send the output of
  `npx @withanchor/cli ledger check <file>`.

There is no bug bounty yet.

## What counts as a security problem

Any way to:

- **pay twice**: make the engine send a payment again after a timeout, a
  crash, a restart or any answer from a seller, or make a second payment for
  one intent while the first could still have moved money;
- **exceed a rule**: pay to a recipient, an amount, a total or at a time the
  developer's signed rule does not allow. Where funds are real, a rule's
  total is counted across every such network together;
- **sign outside a rule**: have the signer sign anything the rule it was
  given does not allow, accept a rule signed by another key, or accept an
  approval twice;
- **lose or forge a ledger record**: have a ledger a crash left read back as
  something other than what was written, have a payment settled by anything
  but what the chain shows, or have recovery decide wrongly;
- **leak a key**: have a command, a log line, an error message or a file
  show a wallet key, a rule key or a passphrase.

Also: a way for an agent that can read and write the project folder and call
the tools to write or widen a rule, have another key accepted, or make room
in a total (`packages/signer/test/attack.test.ts` is where this is tried); a
way to have a paid response written outside its folder or under a name the
seller chose; and anything in the invariants in
`packages/core/src/state.ts` that does not hold.

## What is already known

The [risks and limits](https://withanchor.dev/docs/limits/) pages of the docs
list what Anchor does not protect against, and
[the signer, the rule and the machine](https://withanchor.dev/docs/signer-limits/)
says what the signer was not built to stop. A report that repeats one is not needed. The ones that matter most:

- The signer and the agent run under one operating-system account unless you
  arrange otherwise. An agent with a shell there can change the code the
  next signer runs, or watch a passphrase being typed.
- Anyone who can edit the code or the ledger on the machine can go round
  the rules. The design guards against the agent, not against the host.
- Outcomes are read from one RPC endpoint, and it is believed.
- What a seller sends back is untrusted text, kept on disk as it came.
- A seller can take a payment and deliver nothing. Anchor records it and
  does not pay again; it cannot get the money back.

The facilitators, sellers and RPC endpoints the examples talk to belong to
other people. A fault in one of them is theirs to hear about, though how
Anchor behaves when one of them misbehaves is ours.

## What happens then

This is a small project and promises no response time. We will say that the
report arrived, and tell you what we decide. A fix is written with a test
that fails without it, released as a patch version, and named in
`CHANGELOG.md`, with your name if you want it there.
