/** How the signer's commands end early. Not exported from the package: `runSigner` turns each into words and an exit code. */

/** Bad input from whoever ran the command. Exit code 2. The message never quotes a value. */
export class Usage extends Error {}
/** The command cannot go on. Exit code 1. */
export class Stop extends Error {}
