# Agent tools

The payment server is one MCP server for any agent tool that can start a
local (stdio) server. Every tool is given the same entry: a command that
starts the server with your settings file, and nothing else.

```bash
npx @withanchor/cli@beta mcp install <tool> --print   # shows the change, makes none
npx @withanchor/cli@beta mcp install <tool>           # makes it
```

These pages are written for 0.2.0-beta.1, which npm has under its `beta`
tag. Plain `npx @withanchor/cli` runs 0.1.0: its `mcp install` writes an
entry for 0.1.0, and looks for the settings only in a `.env` in the folder it
is run in.

`mcp install` writes one entry, named `anchor`, into the tool's own
configuration file. It never replaces an `anchor` entry that differs unless
the person at the terminal types `replace`, and it writes no setting, key,
passphrase or token: the entry runs `npx -y @withanchor/cli@<version> mcp --env <settings file>`,
and the settings stay in their file. The settings are found as every
command finds them: `--env`, `--profile`, a `.env` with `POLICY_FILE` in the
folder the command is run in, then the profile `test` in your own state
folder, where `withanchor init` writes them. `--print` says which file it
found and why. A tool that is not listed, or a file in
another place, takes the same entry: `--print` shows it, and `--file` names
the file.

## Support

<!-- support table: kept the same as the one on the docs site, site/src/content/docs/agents.mdx -->
| Tool | Page | `mcp install` | Status |
|---|---|---|---|
| OpenAI Codex CLI | [codex.md](codex.md) | `codex` | documented |
| ChatGPT desktop app | [chatgpt-desktop.md](chatgpt-desktop.md) | `codex` | documented |
| Claude Code | [claude-code.md](claude-code.md) | `claude-code` | verified |
| Claude Desktop | [claude-desktop.md](claude-desktop.md) | `claude-desktop` | documented |
| Cursor | [cursor.md](cursor.md) | `cursor` | documented |
| VS Code with GitHub Copilot agent mode | [vscode.md](vscode.md) | `vscode` | documented |
| Windsurf | [windsurf.md](windsurf.md) | `windsurf` | documented |
| Cline | [cline.md](cline.md) | `cline` | documented |
| Gemini CLI | [gemini-cli.md](gemini-cli.md) | `gemini-cli` | documented |
| Antigravity | [antigravity.md](antigravity.md) | `antigravity` | documented |
| OpenCode | [opencode.md](opencode.md) | `opencode` | documented |
| OpenAI Agents SDK | [openai-agents.md](openai-agents.md) | in code | documented |
| Vercel AI SDK | [vercel-ai-sdk.md](vercel-ai-sdk.md) | in code | documented |
| LangChain and LangGraph | [langchain.md](langchain.md) | in code | documented |

| Status | Meaning |
|---|---|
| verified | A real session in that tool listed the tools and made a test-network payment. Recorded in [`docs/evidence/agents.json`](../evidence/agents.json) with the tool, its version, the date and the operating system |
| documented | The configuration is written from the tool's documentation, as read on the date its page gives, and has not been run |

Claude Code is the one tool verified so far. A test fails if a tool is called verified here or on
the docs site without an entry in `docs/evidence/agents.json`, and if an
entry there is for a tool not called verified. What does not change with the
tool: a generic MCP client, with nothing of any one tool, is started from the
documented configuration and pays in the tests (`docs/mcp-clients.md`).

These formats change, and some had moved when they were read: Cursor's,
Windsurf's and VS Code's documentation pointed to new places, and Gemini
CLI's page named a successor. Each page says what was read and when.

## Verifying a tool

A tool is verified by a person who has it, at a terminal, on a test network:

1. With `npx @withanchor/cli@beta init` done, a signed rule that allows the
   local seller's address, and `npx @withanchor/cli@beta signer` running:
   `npx @withanchor/cli@beta mcp install <tool>`, in a project.
2. Start the local seller: `npm run seller` in a copy of this repository.
3. In the tool, check that `anchor` lists the tools `quote`, `pay` and
   `read` (each page says where), then ask for the payment its page gives.
4. Record it in `docs/evidence/agents.json`, and change the tool's status to
   verified in both tables:

```json
[
  {
    "tool": "Cursor",
    "version": "the version the tool reports",
    "date": "2026-12-08",
    "os": "Windows 11",
    "tools": ["quote", "pay", "read"],
    "network": "base-sepolia",
    "reference": "the payment reference the pay answer gave"
  }
]
```

`tool` is the name in the first column of the table.
