# VS Code with GitHub Copilot agent mode

Status: **documented**. Written from [the tool's documentation](https://code.visualstudio.com/docs/copilot/customization/mcp-servers) as read on 2026-12-07, and not yet seen working in a real session. [README.md](README.md) says what makes a tool verified.

## Add the server

First, in any folder: `npx @withanchor/cli@beta init`, a signed rule, and the signer left running in a terminal of its own (the main README's Quickstart). Then, in the project:

```bash
npx @withanchor/cli@beta mcp install vscode --print   # shows the change, makes none
npx @withanchor/cli@beta mcp install vscode           # makes it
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
        "@withanchor/cli@0.2.0-beta.1",
        "mcp",
        "--env",
        "/path/to/settings.env"
      ],
      "tools": [
        "*"
      ]
    }
  }
}
```

The entry holds a command and a path, and no setting: no key, passphrase or token goes into the tool's configuration. An `anchor` entry that is already there and differs is replaced only if you type `replace` when asked.

## Where the file is

| For | File |
|---|---|
| Windows | `%USERPROFILE%\.copilot\mcp-config.json` |
| macOS, Linux | `~/.copilot/mcp-config.json` |
| Any | `$COPILOT_HOME/mcp-config.json` when `COPILOT_HOME` is set |

## Check that it works

- Run the command "MCP: List Servers": `anchor` is listed and running.
- In agent mode, ask for the payment below and expand the tool calls: they are `quote`, then `pay`.

Then, with the local seller running (`npm run seller` in a copy of this repository) and a rule that allows its address, ask:

```text
Use the anchor tools. Ask the price of http://localhost:4021/report with
quote, then pay for it with pay and max_amount "0.01", and show me what it
returned.
```

The answer names a payment `reference` and the state `submitted` or `completed`, and the report is in its content. Asking again for the same URL at the same price sends nothing while that payment is open.

## Notes

- The documentation, as read, calls this the file for new setups, shared with the Copilot command line tool. The older form, `.vscode/mcp.json` with a top-level `servers` key, is described there as deprecated. `mcp install` does not write it.
