// ---------------------------------------------------------------------------
// The bot's own tools for Codex
//
// Claude's SDK calls them inside this process. Codex starts MCP servers itself,
// so it gets a tiny relay that connects back here over a unix socket. The socket
// sits in a private folder (0700) that lives as long as the session; nothing
// listens on the network.
// ---------------------------------------------------------------------------

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { onLine } from "./lines.js";

/** Joins stdio to the socket named in its argument. */
const RELAY =
  "const s=require('node:net').connect(process.argv[1]);" +
  "process.stdin.pipe(s);s.pipe(process.stdout);s.on('error',()=>process.exit(1));s.on('close',()=>process.exit(0))";

export interface ToolSocket {
  /** What Codex runs to reach the tools. */
  command: string;
  args: string[];
  close(): void;
}

function socketTransport(socket: Socket): Transport {
  const transport: Transport = {
    async start() {
      onLine(socket, (line) => {
        try {
          transport.onmessage?.(JSON.parse(line) as JSONRPCMessage);
        } catch (err) {
          transport.onerror?.(err instanceof Error ? err : new Error(String(err)));
        }
      });
      socket.on("error", (err) => transport.onerror?.(err));
      socket.on("close", () => transport.onclose?.());
    },
    async send(message) {
      socket.write(`${JSON.stringify(message)}\n`);
    },
    async close() {
      socket.destroy();
    },
  };
  return transport;
}

/** Serve one tool server per connection, since Codex may connect more than once. */
export async function serveTools(createTools: () => McpServer): Promise<ToolSocket> {
  const dir = mkdtempSync(path.join(tmpdir(), "harness-"));
  const address = path.join(dir, "tools.sock");
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
    createTools()
      .connect(socketTransport(socket))
      .catch((err: unknown) => {
        console.error("[codex] tool connection failed:", err);
        socket.destroy();
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
  return {
    command: process.execPath,
    args: ["-e", RELAY, address],
    close() {
      server.close();
      for (const socket of open) socket.destroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
