# Claude Code

Status: **verified**. Written from [the tool's documentation](https://code.claude.com/docs/en/mcp) as read on 2026-12-07, and seen working in a real session on 2026-12-07: Claude Code 2.1.337 on Windows 11 listed the tools `quote`, `pay` and `read` and paid 0.01 test USDC on Base Sepolia, confirmed on chain (entry in [`docs/evidence/agents.json`](../evidence/agents.json)). The entry was the one `mcp install claude-code --local` writes, since the packages were not yet published. [README.md](README.md) says what makes a tool verified.

## Add the server

First, in any folder: `npx @withanchor/cli@beta init`, a signed rule, and the signer left running in a terminal of its own (the main README's Quickstart). Then, in the project:

```bash
npx @withanchor/cli@beta mcp install claude-code --print   # shows the change, makes none
npx @withanchor/cli@beta mcp install claude-code           # makes it
```

It writes this entry, with the whole path of your settings file in place of `/path/to/settings.env`. That is the file `init` made in your own state folder, unless the folder has a `.env` with `POLICY_FILE` or `--env` names another; `--print` says which it found:

```json
{
  "mcpServers": {
    "anchor": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "@withanchor/cli@0.2.0-beta.0",
        "mcp",
        "--env",
        "/path/to/settings.env"
      ]
    }
  }
}
```

The entry holds a command and a path, and no setting: no key, passphrase or token goes into the tool's configuration. An `anchor` entry that is already there and differs is replaced only if you type `replace` when asked.

## Where the file is

| For | File |
|---|---|
| This project (what `mcp install` writes) | `.mcp.json` in the project |
| Only you, in this project, or every project | `~/.claude.json`, written by `claude mcp add` (see the notes) |

## Check that it works

- Run `claude mcp list`: `anchor` is listed and connected.
- In a session, `/mcp` shows `anchor` with the tools `quote`, `pay` and `read`.

Then, with the local seller running (`npm run seller` in a copy of this repository) and a rule that allows its address, ask:

```text
Use the anchor tools. Ask the price of http://localhost:4021/report with
quote, then pay for it with pay and max_amount "0.01", and show me what it
returned.
```

The answer names a payment `reference` and the state `submitted` or `completed`, and the report is in its content. Asking again for the same URL at the same price sends nothing while that payment is open.

## Notes

- A server in the project's `.mcp.json` is used only after you approve it, the first time Claude Code starts in the project.
- The entry holds the whole path of your settings file, which is this machine's. If the project is shared, keep `.mcp.json` out of git, or use the command below instead.
- Claude Code can add the entry itself, for you alone and outside the project: `claude mcp add --scope local anchor -- npx -y @withanchor/cli@0.2.0-beta.0 mcp --env /path/to/settings.env` (`--scope user` for every project). `mcp install` does not write `~/.claude.json`, because Claude Code rewrites that file while it runs.
