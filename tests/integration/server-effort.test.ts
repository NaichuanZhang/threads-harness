// How hard the model of a server thinks: what data/config.json can say about it, which
// level applies in a place, and what people are told. What the CLI makes of it:
// server-effort-cli.test.ts.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ZodError } from "zod";

const OPERATOR = "100000000000000001";
const dir = mkdtempSync(join(tmpdir(), "server-effort-"));
vi.stubEnv("DISCORDCLAW_CONFIG", join(dir, "config.json"));
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");

const host = {
  baseUrl: "https://models.example.com", model: "org/Flash", contextTokens: 200_000, maxOutputTokens: 32_000,
  efforts: ["low", "high", "max"],
  models: {
    thinks: { model: "org/Thinks", thinkingTokens: 16_000 },
    none: { model: "org/None", efforts: [] },
  },
};
const plain = { baseUrl: "https://plain.example.com", model: "org/Plain" };
const lists = { ...plain, contextTokens: 200_000, maxOutputTokens: 32_000, thinkingTokens: 16_000, modelList: true };
writeFileSync(join(dir, "config.json"), JSON.stringify({ modelServers: { host, plain, lists } }));

const { initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { buildConversationView, buildDefaultsView } = await import("../../src/bot/model-show.js");
const { plannedAgent } = await import("../../src/sdk/index.js");
const { wantedTuning } = await import("../../src/sdk/agent-setup.js");
const { claudeEvents } = await import("../../src/providers/claude/events.js");
const { getAppConfig, parseAppConfig } = await import("../../src/shared/config.js");
const { getModelServer } = await import("../../src/shared/local-model.js");
const { keepList } = await import("../../src/shared/server-lists.js");
const { effortTaken } = await import("../../src/shared/server-effort.js");

let n = 0;
let channelId: string;
beforeAll(() => initDb());
beforeEach(() => void (channelId = `server-effort-${++n}`));
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const on = (localModel: string, effort?: string) => setChannelConfig(channelId, { settings: { localModel, ...(effort ? { effort } : {}) } });

async function slash(commandName: string, options: Record<string, string> = {}): Promise<string> {
  const replies: string[] = [];
  const say = async (r: { content: string }) => void replies.push(r.content);
  await handleInteraction({
    commandName, guildId: "guild", channelId,
    user: { id: OPERATOR, tag: "someone" },
    channel: { id: channelId, parentId: null, isThread: () => false },
    options: { getString: (name: string) => options[name] ?? null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true,
    reply: say, editReply: say, deferReply: async () => {},
  } as never);
  return replies.join("\n");
}

it("takes the nearest level below, or else the lowest one", () => {
  const some = { efforts: ["max", "low", "high"] as const };
  const asked = ["low", "medium", "high", "xhigh", "max"] as const;
  expect(asked.map((level) => effortTaken(some, level))).toEqual(["low", "low", "high", "high", "max"]);
  expect(effortTaken({ efforts: ["high"] }, "low")).toBe("high");
  expect(effortTaken({ efforts: [] }, "low")).toBeUndefined();
  expect(effortTaken({}, "low")).toBeUndefined();
});

describe("the config", () => {
  const refused = (server: object) => {
    try {
      parseAppConfig({ modelServers: { host: { ...plain, ...server } } });
      return "";
    } catch (err) {
      return (err as ZodError).issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("\n");
    }
  };

  it("has it for a server, and for each of its models", () => {
    expect(getModelServer("host")).toMatchObject({ efforts: ["low", "high", "max"] });
    expect(getModelServer("host").thinkingTokens).toBeUndefined();
    expect(getModelServer("host/thinks")).toMatchObject({ efforts: ["low", "high", "max"], thinkingTokens: 16_000 });
    expect(getModelServer("host/none").efforts).toEqual([]);
  });

  it("refuses a level that does not exist, and thinking that leaves nothing for the reply", () => {
    expect(refused({ efforts: ["low", "high"], thinkingTokens: 4_000 })).toBe("");
    expect(refused({ efforts: ["hard"] })).toContain("modelServers.host.efforts");
    expect(refused({ thinkingTokens: 8_192 })).toContain("less than maxOutputTokens, which is 8192");
    expect(refused({ thinkingTokens: 100 })).toContain("modelServers.host.thinkingTokens");
    const small = { small: { model: "org/Small", maxOutputTokens: 4_096 } };
    expect(refused({ maxOutputTokens: 32_000, thinkingTokens: 16_000, models: small })).toContain("modelServers.host.models.small.thinkingTokens");
  });

  it("has neither for Codex, which was never tried with them", () => {
    const codex = { protocol: "openai-responses" };
    expect(refused({ ...codex, efforts: ["low"] })).toContain("only works with the protocol anthropic");
    expect(refused({ ...codex, thinkingTokens: 4_000 })).toContain("only works with the protocol anthropic");
  });
});

it("gives an agent a level that its model takes, and none where nobody said which", () => {
  const given = (localModel: string, effort?: string) => {
    on(localModel, effort);
    const { provider } = plannedAgent(channelId);
    return wantedTuning({ channelId, parentId: null, provider, local: getModelServer(localModel) }).effort;
  };
  expect(given("host", "xhigh")).toBe("high");
  expect(given("host", "max")).toBe("max");
  expect(given("host/none", "max")).toBeUndefined();
  expect(given("plain", "max")).toBeUndefined();
});

describe("what people see", () => {
  const view = () => Object.fromEntries(buildConversationView(channelId).toJSON().fields!.map((f) => [f.name, f.value]));

  it("is the level that applies, and why", async () => {
    on("host");
    expect(view()).toMatchObject({ Effort: "**high**\nnothing set", "Cache time": "not used by host models" });
    expect(await slash("effort", { level: "low" })).toBe("🧠 Thinking effort is **low** here (set here).");
    expect(await slash("effort", { level: "xhigh" })).toContain("is **high** here (set here: xhigh, which this model does not take)");
    expect(view().Effort).toBe("**high**\nset here: xhigh, which this model does not take");
    const defaults = buildDefaultsView(channelId, { models: [], source: "fallback" } as never).toJSON().fields!;
    expect(defaults.find(({ name }) => name === "Effort")!.value).toBe(view().Effort);
  });

  it("is that it does nothing, and how to change that", async () => {
    on("plain", "max");
    expect(view().Effort).toBe("not used by plain models");
    expect(await slash("effort")).toMatch(/no effect here: the model server `plain` answers\. .*`efforts`/);
    expect(await slash("cache")).toBe("🧊 Cache time has no effect here: the model server `plain` answers.");
  });

  it("is whether the model thinks", () => {
    on("host/thinks");
    expect(view().Effort).toBe("**high**\nnothing set\nthinks, with up to 16,000 tokens");
  });

  it("is what to do when a server refuses the level", () => {
    const refusal = "API Error: 400 reasoning_effort 'high' is not supported for org/Plain. Supported values: none, low.";
    const result = { type: "result", subtype: "success", is_error: true, result: refusal, session_id: "x" };
    const said = (server?: string) => JSON.stringify(claudeEvents(result as never, { server: server ? getModelServer(server) : undefined }));
    expect(said("plain")).toContain(`${refusal} · Write the levels that this model takes under \`efforts\` of \`plain\``);
    expect(said()).not.toContain("efforts");
  });
});

it("never lets thinking take the whole reply of a model from the server's own list", () => {
  keepList("lists", getAppConfig().modelServers.lists!, [
    { id: "org/large", contextTokens: 200_000, maxOutputTokens: 64_000 },
    { id: "org/short", contextTokens: 200_000, maxOutputTokens: 8_000 },
    { id: "org/tiny", contextTokens: 200_000, maxOutputTokens: 1_500 },
  ]);
  const thinks = (id: string) => getModelServer(`lists/${id}`).thinkingTokens;
  expect([thinks("org/large"), thinks("org/short"), thinks("org/tiny")]).toEqual([16_000, 4_000, undefined]);
});
