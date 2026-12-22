# Antigravity

Status: **documented**. Written from [the tool's documentation](https://antigravity.google/docs/mcp) as read on 2026-12-07, and not yet seen working in a real session. [README.md](README.md) says what makes a tool verified.

## Add the server

First, in any folder: `npx @withanchor/cli@beta init`, a signed rule, and the signer left running in a terminal of its own (the main README's Quickstart). Then, in the project:

```bash
npx @withanchor/cli@beta mcp install antigravity --print   # shows the change, makes none
npx @withanchor/cli@beta mcp install antigravity           # makes it
```

It writes this entry, with the whole path of your settings file in place of `/path/to/settings.env`. That is the file `init` made in your own state folder, unless the folder has a `.env` with `POLICY_FILE` or `--env` names another; `--print` says which it found:

```json
{
  "mcpServers": {
    "anchor": {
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
| Every workspace | `~/.gemini/config/mcp_config.json`. The documentation gives no Windows path; `mcp install` uses the same place under `%USERPROFILE%` |
| One workspace | `.agents/mcp_config.json` in the workspace (give it with `--file`) |

## Check that it works

- Run `agy mcp list`, or `/mcp` in a session: `anchor` is listed with the tools `quote`, `pay` and `read`.

Then, with the local seller running (`npm run seller` in a copy of this repository) and a rule that allows its address, ask:

```text
Use the anchor tools. Ask the price of http://localhost:4021/report with
quote, then pay for it with pay and max_amount "0.01", and show me what it
returned.
```

The answer names a payment `reference` and the state `submitted` or `completed`, and the report is in its content. Asking again for the same URL at the same price sends nothing while that payment is open.
