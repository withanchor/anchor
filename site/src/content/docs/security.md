---
title: "Security, licence and contributing"
description: "How to report a security problem, the licence, and how to contribute."
---

- **A security problem**: privately, with GitHub's ["Report a vulnerability" form](https://github.com/withanchor/anchor/security/advisories/new) or to security@withanchor.dev, as
  [SECURITY.md](https://github.com/withanchor/anchor/blob/main/SECURITY.md) says. Never in a public issue. A bug report
  asks for the output of `ledger check`, and no issue should ever hold the
  ledger, a key or a passphrase.
- **Licence**: Apache License 2.0 ([LICENSE](https://github.com/withanchor/anchor/blob/main/LICENSE), [NOTICE](https://github.com/withanchor/anchor/blob/main/NOTICE)).
- **Contributing**: [CONTRIBUTING.md](https://github.com/withanchor/anchor/blob/main/CONTRIBUTING.md). The invariants are
  not relaxed, and every change keeps the tests and the typecheck clean.
  [Contribute](/docs/contribute/) has where help is wanted.
- **Changes**: [CHANGELOG.md](https://github.com/withanchor/anchor/blob/main/CHANGELOG.md), and the release notes in
  [`docs/releases/`](https://github.com/withanchor/anchor/tree/main/docs/releases).
