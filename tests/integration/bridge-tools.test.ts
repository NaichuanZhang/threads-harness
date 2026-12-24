// The tools a session is given, read from the MCP server the SDK gets.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBridgeMcpServer } from "../../src/sdk/bridge.js";

type Registered = { _registeredTools: Record<string, { description?: string }> };

export function bridgeTools(options: { onlyTools?: readonly string[] } = {}) {
  const server = createBridgeMcpServer({ channelId: "100000000000000001", ...options });
  return (server.instance as unknown as Registered)._registeredTools;
}

const CORE = [
  "send_message", "send_file", "add_reaction", "ask_user", "schedule_followup",
  "memory_search", "memory_get", "read_skill", "list_skill_files",
  "get_channel_history", "create_thread", "get_conversation_history", "get_conversation_stats",
];

describe("bridged tools", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("always include the core set, each with a description", () => {
    vi.stubEnv("BROWSER_ENABLED", "0");
    const tools = bridgeTools();
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(CORE));
    for (const [name, tool] of Object.entries(tools)) expect(tool.description, name).toBeTruthy();
    expect(Object.keys(tools).filter((name) => name.startsWith("browser_"))).toEqual([]);
  });

  it("can be narrowed for a small context window", () => {
    expect(Object.keys(bridgeTools({ onlyTools: ["send_message"] }))).toEqual(["send_message"]);
  });
});
