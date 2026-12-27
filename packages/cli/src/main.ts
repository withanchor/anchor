#!/usr/bin/env node
/**
 * Command line entry point.
 *
 *   withanchor setup
 *   withanchor init
 *   withanchor policy create --asset USDC --max-per-payment 10000 --max-total 50000 \
 *                            --destination 0x... --expires-in 1h
 *   withanchor policy show --policy .anchor/policy.json --public-key .anchor/public-key.pem --decimals 6
 *   withanchor signer
 *   withanchor fetch http://localhost:4021/report --max 0.01
 *   withanchor approve <payment id>
 *   withanchor ledger check demo.ledger.jsonl
 *   withanchor mcp --env /path/to/project/.env
 *   withanchor mcp install cursor
 *
 * The command is `withanchor`, the one `bin` of `@withanchor/cli`, so that
 * `npx @withanchor/cli <command>` runs it without installing it. Not `anchor`:
 * that name on npm is an unrelated package, and a Solana development tool
 * installs a command of that name. In this repository `npm run withanchor --`
 * is the same.
 *
 * This file checks the Node that runs it and then loads `run.ts`, which is
 * the command. On a Node older than package.json allows it says so in one
 * sentence and stops.
 *
 * Keep it to what an old Node can load: plain JavaScript with no types, no
 * static import, no export, no top-level await and none of the newer syntax
 * (`?.`, `??`). A static import is loaded before the first line here runs,
 * and an old Node fails on what the command imports with an error of its
 * own: Node 18 and 16 on `parseEnv`, which their `node:util` lacks, Node 14
 * on `??=`. `test/old-node.test.ts` holds this file to that.
 *
 * The sentence is given from Node 12.17 on. Older than that, Node does not
 * load a file of a package that is `"type": "module"`, and shows its own error.
 */
const found = String(process.versions.node);
const numbers = /^(\d+)\.(\d+)/.exec(found);
// A version that cannot be read is let through: what runs this may not be Node, and it fails by itself if it cannot go on.
if (numbers && (Number(numbers[1]) < 22 || (Number(numbers[1]) === 22 && Number(numbers[2]) < 18))) {
  console.error(`withanchor: this is Node ${found}, and Anchor needs Node 22.18 or newer; get it from https://nodejs.org and run this again`);
  process.exitCode = 1;
} else {
  // The command waits at its top level. In the entry file Node makes an exit while that still waits a failure, code 13.
  // Loaded from here it would be a quiet success, so this does the same: leaving before the command is done is not a success.
  const unfinished = () => {
    if (process.exitCode === undefined) process.exitCode = 13;
  };
  const finished = () => {
    process.removeListener('exit', unfinished);
  };
  process.on('exit', unfinished);
  import('./run.ts').then(finished, (error) => {
    // Not caught by the command: Node shows it and fails, as it did when the command was this file.
    finished();
    throw error;
  });
}
