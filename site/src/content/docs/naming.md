---
title: "Names and publishing"
description: "The name, the npm scope, and how the packages are released."
---

Anchor, the open-source payments engine, is the product name. The npm scope `@withanchor` and the GitHub
organisation `withanchor` are registered ([`DECISIONS.md`](https://github.com/withanchor/anchor/blob/main/DECISIONS.md)), and the name has
not been cleared by a trademark search. The command is `withanchor`, shipped
in `@withanchor/cli`: run it with `npx @withanchor/cli <command>`, or
installed, as `withanchor <command>`. It is not `anchor`, which is an
unrelated package on npm and another project's command.

The six packages are published on npm at 0.1.0, together, in this order:
`@withanchor/core`, `x402`, `signer`, `mcp`, `fetch` and `cli`. The command
needs `@withanchor/cli` and everything it imports.

Selling is in beta. Version 0.2.0-beta.0 added a seventh package,
`@withanchor/seller`, and version 0.2.0-beta.1 an eighth,
`@withanchor/mpp`. The beta is published under npm's `beta` tag, all eight
together, in this order: `core`, `x402`, `mpp`, `signer`, `mcp`, `fetch`,
`seller` and `cli`. `npx @withanchor/cli@beta <command>` runs it;
`npx @withanchor/cli` still installs 0.1.0, which has no `sell`.

In this repository every package stays marked `private`, so nothing can be
published from `packages/` by accident, and the packages there are
TypeScript source, which Node does not run from inside `node_modules`. A
release is built instead: `npm run build`
([`scripts/build.ts`](https://github.com/withanchor/anchor/blob/main/scripts/build.ts))
compiles each package to JavaScript and lays it out under
`release/<name>/`, without the `private` flag, and a person publishes from
there. The licence is Apache 2.0
([`LICENSE`](https://github.com/withanchor/anchor/blob/main/LICENSE)), and
security reports go to security@withanchor.dev
([`SECURITY.md`](https://github.com/withanchor/anchor/blob/main/SECURITY.md)).

Each [`package.json`](https://github.com/withanchor/anchor/blob/main/package.json) lists what its package ships from source (`files`): the `src`
folder, and for `@withanchor/x402` the test fakes it exports. A test asks
npm what it would pack from each package and from the root, and fails if
anything else is in it ([`packages/cli/test/release.test.ts`](https://github.com/withanchor/anchor/blob/main/packages/cli/test/release.test.ts)).
