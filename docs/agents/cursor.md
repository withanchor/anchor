# Cursor

Status: **documented**. Written from [the tool's documentation](https://cursor.com/docs/context/mcp) as read on 2026-12-07, and not yet seen working in a real session. [README.md](README.md) says what makes a tool verified.

## Add the server

First, in any folder: `npx @withanchor/cli@beta init`, a signed rule, and the signer left running in a terminal of its own (the main README's Quickstart). Then, in the project:

```bash
npx @withanchor/cli@beta mcp install cursor --print   # shows the change, makes none
npx @withanchor/cli@beta mcp install cursor           # makes it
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
| This project (what `mcp install` writes) | `.cursor/mcp.json` in the project |
| Every project, Windows | `%USERPROFILE%\.cursor\mcp.json` |
| Every project, macOS, Linux | `~/.cursor/mcp.json` |

## Check that it works

- Open Cursor's settings, then MCP: `anchor` is listed and enabled, with the tools `quote`, `pay` and `read` among its available tools.
- If it is not, the Output panel has "MCP Logs".

Then, with the local seller running (`npm run seller` in a copy of this repository) and a rule that allows its address, ask:

```text
Use the anchor tools. Ask the price of http://localhost:4021/report with
quote, then pay for it with pay and max_amount "0.01", and show me what it
returned.
```

The answer names a payment `reference` and the state `submitted` or `completed`, and the report is in its content. Asking again for the same URL at the same price sends nothing while that payment is open.

## Notes

- Cursor's documentation address redirected to another site when it was read. The file names above are the ones that page gave.
- For every project, give `--file` the whole path of `~/.cursor/mcp.json`.
