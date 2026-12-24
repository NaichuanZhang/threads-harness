import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { onLine } from "../../src/providers/codex/lines.js";
import { serveTools } from "../../src/providers/codex/tool-socket.js";

describe("the bot's tools for Codex", () => {
  it("answers through the relay Codex starts, on a private socket that goes away", async () => {
    const tools = await serveTools(() => {
      const server = new McpServer({ name: "test", version: "1" });
      server.registerTool("ping", { description: "p" }, async () => ({ content: [{ type: "text", text: "pong\u2028pong" }] }));
      return server;
    });
    const address = tools.args.at(-1)!;
    expect(statSync(path.dirname(address)).mode & 0o777).toBe(0o700);

    const relay = spawn(tools.command, tools.args, { stdio: ["pipe", "pipe", "inherit"] });
    const lines: string[] = [];
    onLine(relay.stdout, (line) => void lines.push(line));
    const ask = async (id: number, method: string, params: object) => {
      relay.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      await vi.waitFor(() => expect(lines).toHaveLength(id));
      return JSON.parse(lines[id - 1]);
    };
    await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect((await ask(2, "tools/call", { name: "ping", arguments: {} })).result.content[0].text).toBe("pong\u2028pong");

    const ended = new Promise((resolve) => relay.once("exit", resolve));
    tools.close();
    await ended;
    expect(existsSync(path.dirname(address))).toBe(false);
  });
});
