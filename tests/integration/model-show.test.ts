// /model show and /model set through the real command handler; only the Agent
// SDK's query(), the model list and the Discord objects are stand-ins.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");
vi.stubEnv("ANTHROPIC_MODEL", "");
vi.stubEnv("SDK_ANTHROPIC_MODEL", "");
vi.stubEnv("ENABLE_PROMPT_CACHING_1H", "");

/** Every change of a model is tried out first, see model-check.test.ts. Here each of them works. */
vi.mock("../../src/sdk/try-model.js", async (original) => ({ ...(await original<object>()), firstFailure: async () => undefined }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const base = { session_id: "transcript", parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const _ of prompt) {
        yield { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: [] };
        yield { type: "result", subtype: "success", is_error: false, ...base, result: "ok" };
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, close: () => {}, applyFlagSettings: async () => {} });
  },
}));

/** What the endpoint offers right now. */
let offered: string[] = [];
vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: offered.map((id) => ({ id })) }), { status: 200 }));

const { deleteConfig, getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleInteraction } = await import("../../src/bot/commands.js");
const { getSelectedModel, invalidateModelCache, rememberWindow, setSelectedModel } = await import("../../src/shared/models.js");
const { isAutoMode, isModelRouterEnabled } = await import("../../src/shared/model-router.js");
const { setTuning } = await import("../../src/sdk/tuning.js");
const { rememberPlanUsage } = await import("../../src/sdk/plan-usage.js");
const { codex } = await import("../../src/providers/codex/index.js");
const sdk = await import("../../src/sdk/session.js");

let n = 0;
let guildId: string, channelId: string, threadId: string;

async function talk(id: string, parentId: string | null, scheduled = false, modelOverride?: string) {
  sdk.submitToSdkSession(
    { id, parentId, guildId, send: async () => ({ id: "m", edit: async () => {} }), sendTyping: async () => {} } as never,
    { text: "hello", userId: OPERATOR, userName: "someone", scheduled, modelOverride },
  );
  for (let i = 0; !getChannelConfig(id)?.settings.sdkSessionId || sdk.isSdkSessionBusy(id); i++) {
    if (i > 2_000) throw new Error("the session never settled");
    await new Promise((r) => setTimeout(r, 3));
  }
}

type Reply = { content?: string; embeds?: Array<{ toJSON(): any }> };

async function model(sub: "show" | "set", name?: string, where: { id: string; parentId?: string; dm?: boolean } = { id: threadId, parentId: channelId }) {
  const replies: Reply[] = [];
  const say = async (r: Reply) => void replies.push(r);
  await handleInteraction({
    commandName: "model", guildId: where.dm ? null : guildId, channelId: where.id,
    user: { id: OPERATOR, tag: "someone" },
    channel: { id: where.id, parentId: where.parentId ?? null, isThread: () => Boolean(where.parentId) },
    options: { getSubcommand: () => sub, getString: (option: string) => ({ name, where: "everywhere" })[option] ?? null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true,
    reply: say, editReply: say, deferReply: async () => {},
  } as never);
  expect(replies).toHaveLength(1);
  return replies[0]!;
}

async function show(where?: Parameters<typeof model>[2]) {
  const embed = (await model("show", undefined, where)).embeds![0]!.toJSON();
  const fields = Object.fromEntries(embed.fields.map((f: { name: string; value: string }) => [f.name, f.value]));
  return { title: embed.title as string, description: embed.description as string | undefined, fields: fields as Record<string, string> };
}

const set = async (name: string) => (await model("set", name)).content!;

beforeAll(() => initDb());
beforeEach(() => {
  const base = `model-show-${++n}`;
  guildId = `${base}-guild`;
  channelId = `${base}-channel`;
  threadId = `${base}-thread`;
  offered = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
  invalidateModelCache();
});
afterEach(async () => {
  await sdk.stopAllSdkSessions();
  for (const key of ["selected_model", "model_router", "model_auto", "session_cache_ttl", "session_effort"]) deleteConfig(key);
});

describe("/model show in a thread", () => {
  it("shows the running model, effort, cache time and cost", async () => {
    setTuning("effort", "low", { channelId: threadId });
    setTuning("cache", "1h", "everywhere");
    await talk(threadId, channelId);
    setChannelConfig(threadId, { settings: { ...getChannelConfig(threadId)!.settings, sdkCostUsd: 1.234 } });

    const { title, fields } = await show();
    expect(title).toContain("This conversation");
    expect(Object.keys(fields)).toEqual(["Model", "Effort", "Cache time", "Cost", "Summarised at"]);
    expect(fields.Model).toContain("`opus-5-5 · Claude (proxy)`\nrunning now");
    expect(fields.Effort).toBe("**low**\nset here");
    expect(fields["Cache time"]).toBe("**1 hour**\nset everywhere");
    expect(fields.Cost).toContain("$1.23");
  });

  it("says when the running model's conversation is summarised, not that of the next start", async () => {
    await talk(threadId, channelId, false, "claude-haiku-5-5");
    rememberWindow("claude-haiku-5-5", 200_000);
    expect((await show()).fields["Summarised at"]).toMatch(/^\*\*70% of 200k \(140k tokens\)\*\*/);
    await sdk.stopSdkSession(threadId);
    expect((await show()).fields["Summarised at"]).toMatch(/^\*\*300k tokens\*\*/);
  });

  it("names the env variable when that is what sets the cache time", async () => {
    vi.stubEnv("ENABLE_PROMPT_CACHING_1H", "1");
    expect((await show()).fields["Cache time"]).toBe("**1 hour**\n`ENABLE_PROMPT_CACHING_1H` env");
    vi.stubEnv("ENABLE_PROMPT_CACHING_1H", "");
  });

  it("shows the shorter cache time of a scheduled job, until a chat resumes it", async () => {
    await talk(threadId, channelId, true);
    expect((await show()).fields["Cache time"]).toBe("**5 minutes**\nstarted by a scheduled job");
    await sdk.stopSdkSession(threadId);
    expect((await show()).fields["Cache time"]).toBe("**1 hour**\nnothing set");
    // A job in a conversation that is already there goes on with it.
    await talk(threadId, channelId, true);
    expect((await show()).fields["Cache time"]).toBe("**1 hour**\nnothing set");
  });

  it("reports the running model, not the one picked since, and says what comes next", async () => {
    await talk(threadId, channelId);
    setSelectedModel("claude-sonnet-5-5");
    const { fields } = await show();
    expect(fields.Model).toContain("`opus-5-5 · Claude (proxy)`\nrunning now");
    expect(fields.Model).toContain("next start: `sonnet-5-5 · Claude (proxy)` (set everywhere with `/model set`)");
  });

  it("says when nothing is running, and what a start would use", async () => {
    setChannelConfig(threadId, { settings: { threadModel: "claude-haiku-5-5" } });
    const { fields } = await show();
    expect(fields.Model).toBe("`haiku-5-5 · Claude (proxy)`\nnot running · set here");
    expect(fields.Cost).toContain("nothing yet");
  });

  it("shows a local conversation as local", async () => {
    setChannelConfig(threadId, { settings: { localModel: true } });
    const { fields } = await show();
    expect(fields.Model).toContain("on the local model");
    expect(fields.Effort).toBe("not used by local models");
    expect(fields.Cost).toBe("local, $0");
  });

  it("shows what is used of a plan instead of a price, for a provider that runs on one", async () => {
    setChannelConfig(threadId, { settings: { sdkCostUsd: 1.234 } });
    expect((await show()).fields.Cost).toContain("$1.23");
    setChannelConfig(threadId, { settings: { sdkSessionId: "a", provider: "codex" } });
    const auth = vi.spyOn(codex, "auth").mockReturnValue("plan");
    try {
      expect((await show()).fields.Cost).toBe("**on your plan**\nusage shows after the next reply");
      rememberPlanUsage("codex", { windows: [{ label: "5h", percent: 42 }], extra: false });
      expect((await show()).fields.Cost).toBe("**plan 5h 42%**\nused by the whole account");
    } finally {
      auth.mockRestore();
    }
  });

  it("treats a DM as a conversation too", async () => {
    expect((await show({ id: `${threadId}-dm`, dm: true })).title).toContain("This conversation");
  });
});

describe("/model show in a channel", () => {
  const here = () => ({ id: channelId });

  it("lists the defaults a new thread gets", async () => {
    offered = offered.map((id) => `anthropic.${id}`); // as a proxy lists them
    setTuning("effort", "high", { channelId });
    const { title, description, fields } = await show(here());
    expect(title).toContain("Defaults");
    expect(description).toBeUndefined();
    expect(fields.Model).toContain("Built-in default");
    expect(fields.Effort).toContain("**high**\nset here (elsewhere: the model's own default)");
    expect(fields["Cache time"]).toBe("**1 hour**\nnothing set");
    expect(fields["Local model"]).toBe("**off**");
    expect(fields.Router).toContain("**off**");
    expect(fields.Available).toBe("3 models");
    expect(fields).not.toHaveProperty("Cost");
  });

  it("shows both router models when the router is in charge", async () => {
    await set("auto");
    const { fields } = await show(here());
    expect(fields.Model).toContain("**auto**: `opus-5-5` for coding, `sonnet-5-5` for everything else");
    expect(fields.Router).toContain("**on**");
  });

  it("warns when the model list cannot be read", async () => {
    offered = [];
    expect((await show(here())).description).toContain("could not be read");
  });
});

describe("/model set where:everywhere", () => {
  it("pins a model, and stands the router down", async () => {
    await set("auto");
    const text = await set("claude-sonnet-5-5");
    expect(getSelectedModel()).toBe("claude-sonnet-5-5");
    expect(isAutoMode()).toBe(false);
    expect(text).toContain("`/model set name:auto where:everywhere`");
  });

  it("auto hands over to the router", async () => {
    await set("claude-sonnet-5-5");
    expect(await set("auto")).toContain("**Auto**");
    expect(isAutoMode()).toBe(true);
  });

  it("default clears the pin and switches the router off", async () => {
    await set("auto");
    await set("claude-sonnet-5-5");
    expect(await set("default")).toContain("router off");
    expect(getSelectedModel()).toBeFalsy();
    expect(isModelRouterEnabled()).toBe(false);
  });

  it("finds a model that was added after the list was cached", async () => {
    expect(await set("claude-opus-9")).toContain("not");
    expect(getSelectedModel()).toBeFalsy();
    offered.push("claude-opus-9");
    await set("claude-opus-9");
    expect(getSelectedModel()).toBe("claude-opus-9");
  });
});
