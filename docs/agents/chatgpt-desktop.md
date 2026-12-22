# ChatGPT desktop app

Status: **documented**. Written from [the app's documentation on MCP servers](https://developers.openai.com/codex/mcp) as read on 2026-12-07, and not yet seen working in a real session. [README.md](README.md) says what makes a tool verified.

The desktop app runs local (stdio) MCP servers through the same configuration
as OpenAI Codex CLI, `~/.codex/config.toml` (`%USERPROFILE%\.codex\config.toml`
on Windows). So the entry is added the same way:

```bash
npx @withanchor/cli@beta mcp install codex --print   # shows the change, makes none
npx @withanchor/cli@beta mcp install codex           # makes it
```

[codex.md](codex.md) shows the entry and where the file is. The app can also
add it from its settings: MCP servers, Add server, STDIO, with the command
`npx` and the arguments `-y @withanchor/cli@0.2.0-beta.0 mcp --env
/path/to/settings.env`, the whole path of your settings file in place of the
last one. Then restart it.

The ChatGPT website does not start local servers: this is for the desktop
app only.

## Check that it works

- Type `/mcp` in the composer: `anchor` is listed with the tools `quote`,
  `pay` and `read`.
- Then ask for the payment in [codex.md](codex.md), with the local seller
  running.
