// Programs of an app or a plugin as tools of an agent, in one MCP server of its name.

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { ToolServer } from "../providers/types.js";
import type { CommandTool } from "../shared/command-spec.js";
import { inputShape, type ToolLimits, type ToolResult } from "../shared/command-tool.js";
import type { Seat, ToolHooks } from "./agent-setup.js";
import { sdkSessionDir } from "./session-dirs.js";

export const COMMAND_LIMITS: ToolLimits = { timeoutMs: 60_000, outputChars: 20_000 };

/** What a tool's program can rely on: where it is asked, and by whom. The model cannot set or change it. */
export function factsAbout({ channelId, parentId }: Pick<Seat, "channelId" | "parentId">, { getSpeaker }: Pick<ToolHooks, "getSpeaker">): Record<string, string> {
  const speaker = getSpeaker?.();
  return {
    TH_PLACE: `discord:${channelId}`,
    TH_PARENT: parentId ? `discord:${parentId}` : "",
    TH_FOLDER: sdkSessionDir(channelId, parentId),
    TH_USER_ID: speaker?.id ?? "",
    TH_USER_ROLE: speaker?.role ?? "",
  };
}

/** `run`: with the environment of this moment, because who is asking changes. */
export function commandServer(name: string, tools: readonly CommandTool[], run: (tool: CommandTool, input: unknown) => Promise<ToolResult>): ToolServer {
  return {
    type: "in-process",
    create: () =>
      createSdkMcpServer({
        name,
        version: "1.0.0",
        alwaysLoad: true,
        tools: tools.map((one) =>
          tool(one.name, one.description, inputShape(one), async (input) => {
            const { ok, text } = await run(one, input);
            return { content: [{ type: "text" as const, text: text || (ok ? "Done." : "It failed.") }], ...(ok ? {} : { isError: true }) };
          })),
      }),
  };
}
