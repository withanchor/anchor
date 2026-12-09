# OpenAI Agents SDK

Status: **documented**. Written from [the SDK's guide to MCP](https://openai.github.io/openai-agents-js/guides/mcp/) as read on 2026-12-07 (`@openai/agents` 0.23.1 then). This example has not been run: this repository does not depend on the SDK.

The SDK starts a local MCP server itself. Give it the same command every
agent tool is given; the settings come from the file, so nothing has to be
passed in `env`. (The SDK hands a server only a few variables of its own
environment, so a setting passed any other way would be lost.)

```bash
npm i @openai/agents
```

```ts
import { Agent, MCPServerStdio, run } from '@openai/agents';

const anchor = new MCPServerStdio({
  name: 'anchor',
  command: 'npx',
  args: ['-y', '@withanchor/cli@0.1.0', 'mcp', '--env', '/path/to/project/.env'],
});

await anchor.connect();
try {
  console.log((await anchor.listTools()).map((tool) => tool.name)); // [ 'quote', 'pay', 'read' ]
  const agent = new Agent({
    name: 'buyer',
    instructions: 'Pay for a URL only with the anchor tools, and never above the amount you are given.',
    mcpServers: [anchor],
  });
  const result = await run(agent, 'Pay for http://localhost:4021/report with max_amount "0.01" and show me the report.');
  console.log(result.finalOutput);
} finally {
  await anchor.close();
}
```

Before it runs: `npx @withanchor/cli init` in the project, a signed rule,
the signer running in a terminal of its own, and the local seller
(`npm run seller` in a copy of this repository). The agent needs a model
key of its own, in the SDK's usual setting; Anchor needs none.

Code that does not use MCP can pay with the fetch wrapper instead: see
https://withanchor.dev/docs/from-code/.
