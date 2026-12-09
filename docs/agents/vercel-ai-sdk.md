# Vercel AI SDK

Status: **documented**. Written from [the SDK's page on MCP tools](https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools) as read on 2026-12-07 (`ai` 7.1.1 and `@ai-sdk/mcp` 2.0.110 then). This example has not been run: this repository does not depend on the SDK.

The MCP client is in `@ai-sdk/mcp`. Give its stdio transport the same command
every agent tool is given; the settings come from the file, so nothing has to
be passed in `env`.

```bash
npm i ai @ai-sdk/mcp
```

```ts
import { generateText, stepCountIs } from 'ai';
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';

const anchor = await createMCPClient({
  transport: new StdioMCPTransport({
    command: 'npx',
    args: ['-y', '@withanchor/cli@0.1.0', 'mcp', '--env', '/path/to/project/.env'],
  }),
});

try {
  const tools = await anchor.tools();
  console.log(Object.keys(tools)); // [ 'quote', 'pay', 'read' ]
  const { text } = await generateText({
    model: 'your-provider/your-model',
    tools,
    stopWhen: stepCountIs(5),
    prompt: 'Pay for http://localhost:4021/report with max_amount "0.01" and show me the report.',
  });
  console.log(text);
} finally {
  await anchor.close();
}
```

`your-provider/your-model` is whichever model you use with the SDK. Before it
runs: `npx @withanchor/cli init` in the project, a signed rule, the signer
running in a terminal of its own, and the local seller (`npm run seller` in a
copy of this repository).

The SDK's documentation describes its stdio transport as for local
development. Code that does not use MCP can pay with the fetch wrapper
instead: see https://withanchor.dev/docs/from-code/.
