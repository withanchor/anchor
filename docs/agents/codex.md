# OpenAI Codex CLI

Status: **documented**. Written from [the tool's documentation](https://developers.openai.com/codex/mcp) as read on 2026-12-07, and not yet seen working in a real session. [README.md](README.md) says what makes a tool verified.

## Add the server

First, in any folder: `npx @withanchor/cli@beta init`, a signed rule, and the signer left running in a terminal of its own (the main README's Quickstart). Then, in the project:

```bash
npx @withanchor/cli@beta mcp install codex --print   # shows the change, makes none
npx @withanchor/cli@beta mcp install codex           # makes it
```

It writes this entry, with the whole path of your settings file in place of `/path/to/settings.env`. That is the file `init` made in your own state folder, unless the folder has a `.env` with `POLICY_FILE` or `--env` names another; `--print` says which it found:

```toml
[mcp_servers.anchor]
command = "npx"
args = ["-y", "@withanchor/cli@0.2.0-beta.0", "mcp", "--env", "/path/to/settings.env"]
startup_timeout_sec = 60
```

The entry holds a command and a path, and no setting: no key, passphrase or token goes into the tool's configuration. An `anchor` entry that is already there and differs is replaced only if you type `replace` when asked.

## Where the file is

| For | File |
|---|---|
| Windows | `%USERPROFILE%\.codex\config.toml` |
| macOS, Linux | `~/.codex/config.toml` |
| Any | `$CODEX_HOME/config.toml` when `CODEX_HOME` is set |

## Check that it works

- Run `codex mcp list`: `anchor` is listed.
- In a session, `/mcp` shows `anchor` with the tools `quote`, `pay` and `read`.

Then, with the local seller running (`npm run seller` in a copy of this repository) and a rule that allows its address, ask:

```text
Use the anchor tools. Ask the price of http://localhost:4021/report with
quote, then pay for it with pay and max_amount "0.01", and show me what it
returned.
```

The answer names a payment `reference` and the state `submitted` or `completed`, and the report is in its content. Asking again for the same URL at the same price sends nothing while that payment is open.

## Notes

- The ChatGPT desktop app reads the same file: see [chatgpt-desktop.md](chatgpt-desktop.md).
- A project can have its own `.codex/config.toml`, read only in a project Codex trusts. `mcp install` writes the file for every project; give `--file .codex/config.toml` for the project one.
- `startup_timeout_sec = 60` is there because the first `npx` download can take longer than Codex waits by default.
- Codex can add the entry itself, with the same command: `codex mcp add anchor -- npx -y @withanchor/cli@0.2.0-beta.0 mcp --env /path/to/settings.env`.
