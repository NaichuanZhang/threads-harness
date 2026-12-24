// A small stdio MCP server. Adds a line to the file in STARTS each time it starts.
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

appendFileSync(process.env.STARTS, `${process.pid}\n`);

const server = new Server(
  { name: "fixture", version: "1.0.0" },
  { capabilities: { tools: {} }, instructions: "Be gentle." },
);
const tool = (name) => ({ name, description: name, inputSchema: { type: "object" } });

server.setRequestHandler(ListToolsRequestSchema, ({ params }) =>
  params?.cursor ? { tools: [tool("crash")] } : { tools: [tool("echo")], nextCursor: "2" },
);
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name === "crash") process.exit(1);
  if (params.name !== "echo") throw new Error("no such tool");
  await new Promise((done) => setTimeout(done, params.arguments.delayMs ?? 0));
  return { content: [{ type: "text", text: `${process.pid} ${params.arguments.text}` }] };
});
await server.connect(new StdioServerTransport());
