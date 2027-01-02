// The tools a session is given, read from the MCP server the SDK gets.
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { browserFeatureEnabled, browserRequested } from "../../src/browser/launch.js";
import { createBridgeMcpServer } from "../../src/sdk/bridge.js";

const mem9 = vi.hoisted(() => ({ enabled: false }));
vi.mock("../../src/memory/mem9.js", async (original) => ({
  ...((await original()) as object),
  isMem9Enabled: () => mem9.enabled,
}));

type Registered = { _registeredTools: Record<string, { description?: string; inputSchema: z.ZodType }> };

function bridgeTools(options: { onlyTools?: readonly string[] } = {}) {
  const server = createBridgeMcpServer({ channelId: "100000000000000001", ...options });
  return (server.instance as unknown as Registered)._registeredTools;
}

const CORE = [
  "send_message", "send_file", "add_reaction", "ask_user", "ask_form", "request_key", "schedule_followup",
  "send_card", "create_poll", "poll_results", "pin_message", "create_event",
  "memory_search", "memory_get", "read_skill", "list_skill_files",
  "get_channel_history", "create_thread", "get_conversation_history", "get_conversation_stats",
  "list_threads", "search_threads", "who_edited",
];

describe("bridged tools", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mem9.enabled = false;
  });

  it("are the core set and nothing else on a default install", () => {
    vi.stubEnv("BROWSER_ENABLED", undefined);
    const tools = bridgeTools();
    expect(Object.keys(tools).sort()).toEqual([...CORE].sort());
    for (const [name, tool] of Object.entries(tools)) expect(tool.description, name).toBeTruthy();
  });

  it("include mem9 only when it is configured", () => {
    mem9.enabled = true;
    expect(Object.keys(bridgeTools())).toEqual(expect.arrayContaining(["mem9_store", "mem9_update", "mem9_delete"]));
  });

  it("include the browser only when it is switched on", () => {
    for (const value of [undefined, "", "0", "false"]) {
      vi.stubEnv("BROWSER_ENABLED", value);
      expect(browserRequested(), String(value)).toBe(false);
      expect(browserFeatureEnabled()).toBe(false);
    }
    vi.stubEnv("BROWSER_ENABLED", "1");
    expect(browserRequested()).toBe(true);
  });

  // An agent often asks without reading the skill about it, and the first button is the blue one.
  it("say in ask_user itself that the safe choice comes first", () => {
    const { properties } = z.toJSONSchema(bridgeTools().ask_user.inputSchema);
    expect((properties?.options as { description: string }).description).toMatch(/first one is highlighted.*put the safe choice first/);
  });

  it("can be narrowed for a small context window", () => {
    expect(Object.keys(bridgeTools({ onlyTools: ["send_message"] }))).toEqual(["send_message"]);
  });
});
