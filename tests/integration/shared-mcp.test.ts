import type { ToolServer } from "../../src/providers/types.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectMcpServers,
  createSharedMcpServer,
  SharedMcpProcess,
  stopSharedMcpServers,
} from "../../src/sdk/shared-mcp.js";

const FIXTURE = fileURLToPath(new URL("../fixtures/mcp-server.mjs", import.meta.url));

let dir: string;
let startsFile: string;
let shared: SharedMcpProcess;

const starts = () => readFileSync(startsFile, "utf8").split("\n").filter(Boolean).map(Number);
const config = () => ({ command: process.execPath, args: [FIXTURE], env: { STARTS: startsFile } });

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** A client on the session's side of the shared server. */
async function session(owner = shared): Promise<Client> {
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await createSharedMcpServer("notes", owner).instance.connect(theirs);
  const client = new Client({ name: "session", version: "1.0.0" });
  await client.connect(ours);
  return client;
}

async function echo(client: Client, text: string, delayMs = 0): Promise<string> {
  const result = await client.callTool({ name: "echo", arguments: { text, delayMs } });
  return (result.content as Array<{ text: string }>)[0].text;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "shared-mcp-"));
  startsFile = path.join(dir, "starts");
  writeFileSync(startsFile, "");
  shared = new SharedMcpProcess("notes", config());
});

afterEach(async () => {
  await shared.stop();
  await stopSharedMcpServers();
  rmSync(dir, { recursive: true, force: true });
});

describe("a shared MCP server", () => {
  it("runs once for sessions that start together, and gives each its own answers", async () => {
    const [a, b] = await Promise.all([session(), session()]);
    const [fromA, fromB] = await Promise.all([echo(a, "a", 50), echo(b, "b")]);
    const [pid] = starts();
    expect(starts()).toHaveLength(1);
    expect([fromA, fromB]).toEqual([`${pid} a`, `${pid} b`]);
  });

  it("passes on the instructions and every page of tools", async () => {
    const client = await session();
    expect(client.getInstructions()).toBe("Be gentle.");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["echo", "crash"]);
  });

  it("stops when idle, not during a call, and starts again only for a call", async () => {
    shared = new SharedMcpProcess("notes", config(), { idleMs: 100 });
    const first = await session();
    await echo(first, "slow", 400);
    const [pid] = starts();
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), 5000);
    expect(starts()).toHaveLength(1);

    const second = await session();
    expect((await second.listTools()).tools).toHaveLength(2);
    expect(starts()).toHaveLength(1);

    await echo(first, "again");
    expect(starts()).toHaveLength(2);
  });

  it("does not repeat the call that killed it, and recovers on the next one", async () => {
    const client = await session();
    await expect(client.callTool({ name: "crash", arguments: {} })).rejects.toThrow();
    expect(starts()).toHaveLength(1);
    expect(await echo(client, "back")).toMatch(/back$/);
    expect(starts()).toHaveLength(2);
  });

  it("fails for the session when the command does not exist", async () => {
    const broken = new SharedMcpProcess("notes", { ...config(), command: "/no/such/command" });
    await expect(session(broken)).rejects.toThrow();
  });
});

describe("connectMcpServers", () => {
  it("only replaces the servers marked as shared", () => {
    const docs = { type: "http" as const, url: "https://example.com/mcp", headers: {} };
    const servers = connectMcpServers({
      docs,
      own: { ...config(), shared: false },
      notes: { ...config(), shared: true },
    });
    expect(servers.docs).toEqual(docs);
    expect(servers.own).toEqual(config());
    expect(servers.notes).toMatchObject({ type: "in-process" });
    expect(starts()).toHaveLength(0);
  });

  it("uses one process for sessions connected separately", async () => {
    for (const text of ["a", "b"]) {
      const { notes } = connectMcpServers({ notes: { ...config(), shared: true } });
      const [ours, theirs] = InMemoryTransport.createLinkedPair();
      await (notes as Extract<ToolServer, { type: "in-process" }>).create().instance.connect(theirs);
      const client = new Client({ name: "session", version: "1.0.0" });
      await client.connect(ours);
      await echo(client, text);
    }
    expect(starts()).toHaveLength(1);
  });
});
