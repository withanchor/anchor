# LangChain and LangGraph

Status: **documented**. Written from [LangChain's page on MCP](https://docs.langchain.com/oss/javascript/langchain/mcp) as read on 2026-12-07 (`@langchain/mcp-adapters` 2.0.3 then). This example has not been run: this repository does not depend on LangChain.

The MCP adapter starts the server and turns its tools into LangChain tools,
which a LangChain or LangGraph agent takes like any other. Give it the same
command every agent tool is given; the settings come from the file, so
nothing has to be passed in `env`.

```bash
npm i @langchain/mcp-adapters @langchain/core @langchain/langgraph
```

```ts
import { MCPAdapter } from '@langchain/mcp-adapters';

const adapter = new MCPAdapter({
  servers: {
    anchor: {
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@withanchor/cli@0.1.0', 'mcp', '--env', '/path/to/project/.env'],
    },
  },
});

try {
  const tools = await adapter.listTools();
  console.log(tools.map((tool) => tool.name)); // [ 'quote', 'pay', 'read' ]
  // Hand `tools` to your agent: createAgent({ model, tools }) from 'langchain',
  // or LangGraph's prebuilt agent.
} finally {
  await adapter.close();
}
```

The adapter was called `MultiServerMCPClient` before, with an `mcpServers`
key; the page, as read, keeps that name as an alias.

Before it runs: `npx @withanchor/cli init` in the project, a signed rule, the
signer running in a terminal of its own, and the local seller
(`npm run seller` in a copy of this repository). Code that does not use MCP
can pay with the fetch wrapper instead: see https://withanchor.dev/docs/from-code/.
