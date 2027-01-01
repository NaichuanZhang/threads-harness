// An MCP server as a process of the bot instead of one of the agent. The agent gets a
// small in-process server that passes its calls on.
//
// One process for all sessions, for servers marked `"shared": true` in data/config.json: it
// starts when first needed and stops when idle. And one for each agent, for a plugin's server
// (plugins/server.ts): started by the bot, it gets none of the bot's keys.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  type CallToolResult,
  InitializeRequestSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  ToolListChangedNotificationSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { createLogger } from "../logging/logger.js";
import type { ToolServer } from "../providers/types.js";
import type { McpServers, StdioMcpServer } from "../shared/mcp-servers.js";
import { DATA_DIR } from "../shared/paths.js";
import { treeOf } from "../shared/process-tree.js";
import { stopAll } from "../shared/run-program.js";

const log = createLogger("sdk");

const IDLE_MS = 5 * 60_000;
/** The first start may have to download the server's package. */
const START_TIMEOUT_MS = 60_000;
/** Only a backstop: the session has its own limit, and cancels through the signal. */
const CALL_TIMEOUT_MS = 30 * 60_000;

/** What a session needs to know about a server before it calls it. */
interface Catalog {
  tools: Tool[];
  instructions?: string;
}

export interface McpProcessOptions {
  /** After how long without a call it is stopped. "never": with whoever it is for. */
  idleMs?: number | "never";
  /** How long it may take to start, and to say what tools it has. The agent waits for that. */
  startMs?: number;
  cwd?: string;
}

export class SharedMcpProcess {
  private client: Promise<Client> | null = null;
  private known: Catalog | null = null;
  private inUse = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly idleMs: number | "never";
  private readonly startMs: number;
  private readonly cwd: string;
  private transport: StdioClientTransport | undefined;
  /** Kept here, because the client closes the transport itself when the start fails, and that forgets it. */
  private pid: number | null = null;
  /** How often it was asked for its tools, and which answer is the newest. */
  private asked = 0;
  private newest = 0;
  /** Told when it says that its tools are other ones now. */
  onToolsChanged: (() => void) | undefined;

  constructor(
    private readonly name: string,
    private readonly config: Pick<StdioMcpServer, "command" | "args" | "env">,
    { idleMs = IDLE_MS, startMs = START_TIMEOUT_MS, cwd = DATA_DIR }: McpProcessOptions = {},
  ) {
    this.idleMs = idleMs;
    this.startMs = startMs;
    this.cwd = cwd;
  }

  /** Remembered after the first start, so a new session does not start the process. */
  async catalog(): Promise<Catalog> {
    if (!this.known) await this.use(async () => {});
    return this.known!;
  }

  /**
   * A call that was running when the process died fails, and is not repeated:
   * it may already have changed something. The next call starts a new process.
   */
  callTool(name: string, args: Record<string, unknown> | undefined, signal: AbortSignal): Promise<CallToolResult> {
    return this.use((client) =>
      client.request(
        { method: "tools/call", params: { name, arguments: args } },
        CallToolResultSchema,
        { signal, timeout: CALL_TIMEOUT_MS },
      ),
    );
  }

  async stop(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.client = null;
    await this.endProcess();
  }

  /** With what it started: a server behind a shell script does not hear that its input was closed. Also while it is still starting. */
  private async endProcess(): Promise<void> {
    const { transport } = this;
    this.transport = undefined;
    const { pid } = this;
    this.pid = null;
    const tree = pid ? await treeOf(pid) : [];
    await transport?.close().catch(() => {});
    await stopAll(tree);
  }

  private async use<T>(run: (client: Client) => Promise<T>): Promise<T> {
    clearTimeout(this.idleTimer);
    this.inUse++;
    try {
      this.client ??= this.start();
      return await run(await this.client);
    } finally {
      if (--this.inUse === 0 && this.client && this.idleMs !== "never") {
        this.idleTimer = setTimeout(() => void this.stop(), this.idleMs);
        this.idleTimer.unref();
      }
    }
  }

  /** What it has now. It can say that this has changed while it is still being asked. */
  private async ask(client: Client): Promise<void> {
    const n = ++this.asked;
    const tools = await listTools(client, this.startMs);
    if (n < this.newest) return;
    this.newest = n;
    this.known = { tools, instructions: client.getInstructions() };
  }

  private start(): Promise<Client> {
    const starting = this.connect(() => {
      if (this.client === starting) this.client = null;
    });
    return starting;
  }

  private async connect(onGone: () => void): Promise<Client> {
    const client = new Client({ name: "threads-harness", version: "1.0.0" });
    client.onclose = () => {
      this.pid = null;
      onGone();
    };
    try {
      const { command, args, env } = this.config;
      this.transport = new StdioClientTransport({ command, args, env, cwd: this.cwd });
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        await this.ask(client);
        this.onToolsChanged?.();
      });
      const connecting = client.connect(this.transport, { timeout: this.startMs });
      this.pid = this.transport.pid;
      await connecting;
      await this.ask(client);
      log.info(`MCP server "${this.name}" started`);
      return client;
    } catch (err) {
      onGone();
      await this.endProcess();
      log.warn(`MCP server "${this.name}" did not start: ${err}`);
      throw err;
    }
  }
}

/** None, when it does not say that it has any: the official packages do so while no tool is registered. */
async function listTools(client: Client, timeout: number): Promise<Tool[]> {
  if (!client.getServerCapabilities()?.tools) return [];
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.request(
      { method: "tools/list", params: { cursor } },
      ListToolsResultSchema,
      { timeout },
    );
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

/** One session's end of such a process. */
export function createSharedMcpServer(name: string, process: Pick<SharedMcpProcess, "catalog" | "callTool">) {
  const config = createSdkMcpServer({ name });
  const { server } = config.instance;
  server.registerCapabilities({ tools: { listChanged: true } });
  // Answered here because the instructions are only known once the process has run.
  server.setRequestHandler(InitializeRequestSchema, async ({ params }) => ({
    protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion)
      ? params.protocolVersion
      : LATEST_PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name, version: "1.0.0" },
    instructions: (await process.catalog()).instructions,
  }));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await process.catalog()).tools,
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) =>
    process.callTool(params.name, params.arguments, signal),
  );
  return config;
}

/** By name and settings: after a config change, old sessions keep the old process. */
const processes = new Map<string, SharedMcpProcess>();

/** The configured servers in the form a session takes them, shared ones connected up. */
export function connectMcpServers(servers: McpServers): Record<string, ToolServer> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, config]): [string, ToolServer] => {
      if (!("command" in config)) return [name, config];
      const { shared, ...own } = config;
      if (!shared) return [name, own];
      const key = JSON.stringify([name, own]);
      const process = processes.get(key) ?? new SharedMcpProcess(name, own);
      processes.set(key, process);
      return [name, { type: "in-process", create: () => createSharedMcpServer(name, process) }];
    }),
  );
}

export async function stopSharedMcpServers(): Promise<void> {
  await Promise.all([...processes.values()].map((process) => process.stop()));
}
