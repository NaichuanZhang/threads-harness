// The MCP server that a plugin brings. Each agent has one of its own, which ends with it. It knows
// where it is, so it can have other tools in each place, and say when they change.
//
// Who is asking changes while an agent runs, and a server is started once. So that is not in its
// environment: what depends on it has to be a tool.

import type { ToolServer } from "../providers/types.js";
import { createSharedMcpServer, SharedMcpProcess } from "../sdk/shared-mcp.js";
import { programOf, stayingEnv } from "./programs.js";
import { noteRun, type Ready } from "./service.js";

/** The agent, and whoever wrote to it, waits for it. */
const START_MS = 15_000;
/** The package for MCP adds these by itself. Nothing but what the docs say is to be in there. */
const NOT_PROMISED = { LOGNAME: undefined, USER: undefined, SHELL: undefined, TERM: undefined };

const textOf = (content: readonly { type: string; text?: unknown }[]): string => content.flatMap(({ type, text }) => (type === "text" ? [String(text)] : [])).join("\n");

/** For `npm run plugin:try` as well, so that it is tried as it will run. */
export function serverProcess({ plugin, env }: Pick<Ready, "plugin" | "env">, facts: Record<string, string>): SharedMcpProcess {
  const [command = "", ...args] = programOf(plugin.server!.command);
  return new SharedMcpProcess(plugin.name, { command, args, env: { ...stayingEnv({ ...env, ...facts }), ...NOT_PROMISED } as unknown as Record<string, string> }, { idleMs: "never", startMs: START_MS, cwd: plugin.dir });
}

export function serverOf(one: Ready, { TH_USER_ID: _id, TH_USER_ROLE: _role, ...facts }: Record<string, string>): ToolServer {
  const { name, dir } = one.plugin;
  const note = (tool: string, problem?: string) => noteRun(dir, { at: Date.now(), tool, ok: problem === undefined, text: problem ?? "" });
  return {
    type: "in-process",
    create: () => {
      const process = serverProcess(one, facts);
      const config = createSharedMcpServer(name, {
        catalog: async () => {
          try {
            return await process.catalog();
          } catch (err) {
            note("the server", (err as Error).message);
            throw err;
          }
        },
        callTool: async (tool, args, signal) => {
          try {
            const result = await process.callTool(tool, args, signal);
            note(tool, result.isError ? textOf(result.content) || "It failed" : undefined);
            return result;
          } catch (err) {
            if (!signal.aborted) note(tool, (err as Error).message);
            throw err;
          }
        },
      });
      const { server } = config.instance;
      process.onToolsChanged = () => void server.sendToolListChanged().catch(() => {}); // the agent has gone
      server.onclose = () => void process.stop();
      return config;
    },
  };
}
