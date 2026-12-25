// /cache and /effort through the real command handler; only the Agent SDK's
// query() and the Discord objects are stand-ins.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");

/** Every child that was started, with the settings switched on it while it ran. */
const children: Array<{ options: Record<string, any>; applied: unknown[] }> = [];
let refuse = false;
let hold: Promise<void> | undefined;

vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, any> }) => {
    const child = { options, applied: [] as unknown[] };
    children.push(child);
    const base = { session_id: options.resume ?? `transcript-${children.length}`, parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const _ of prompt) {
        yield { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: [] };
        await hold;
        yield { type: "result", subtype: "success", is_error: false, ...base, result: "ok" };
      }
    })();
    return Object.assign(gen, {
      interrupt: async () => undefined,
      close: () => {},
      applyFlagSettings: async (s: unknown) => {
        if (refuse) throw new Error("not now");
        child.applied.push(s);
      },
    });
  },
}));

const { deleteConfig, getChannelConfig, initDb } = await import("../../src/db/index.js");
const { handleInteraction, slashCommands } = await import("../../src/bot/commands.js");
const sdk = await import("../../src/sdk/session.js");
const { defaultCacheTtl, resolveTuning, sessionTuning, setTuning } = await import("../../src/sdk/tuning.js");

const until = async (ready: () => unknown) => {
  for (let i = 0; !ready(); i++) {
    if (i > 2_000) throw new Error(`never happened: ${ready}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

let n = 0;
let guildId: string, channelId: string, threadId: string;

/** Start a session in a thread and leave it open; idle unless `hold` is set. */
async function talk(id = threadId, parentId: string | null = channelId) {
  const before = children.length;
  sdk.submitToSdkSession(
    { id, parentId, guildId, send: async () => ({ id: "m", edit: async () => {} }), sendTyping: async () => {} } as never,
    { text: "hello", userId: OPERATOR, userName: "someone" },
  );
  await until(() => children.length > before && getChannelConfig(id)?.settings.sdkSessionId);
  if (!hold) await until(() => !sdk.isSdkSessionBusy(id));
  return children[before]!;
}

async function command(commandName: string, options: Record<string, string> = {}, where = { id: threadId, parentId: channelId as string | undefined }) {
  const replies: string[] = [];
  const say = async (r: { content: string }) => void replies.push(r.content);
  await handleInteraction({
    commandName, guildId, channelId: where.id,
    user: { id: OPERATOR, tag: "someone" },
    channel: { id: where.id, parentId: where.parentId ?? null, isThread: () => Boolean(where.parentId) },
    options: { getString: (name: string) => options[name] ?? null },
    isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    isChatInputCommand: () => true,
    reply: say, editReply: say, deferReply: async () => {},
  } as never);
  return replies.join("\n");
}

beforeAll(() => initDb());
beforeEach(() => {
  const base = `tuning-${++n}`;
  guildId = `${base}-guild`;
  channelId = `${base}-channel`;
  threadId = `${base}-thread`;
});
afterEach(async () => {
  refuse = false;
  hold = undefined;
  await sdk.stopAllSdkSessions();
  deleteConfig("session_cache_ttl");
  deleteConfig("session_effort");
});

describe("which value wins", () => {
  it("is the closest one: thread, channel, everywhere", () => {
    expect(resolveTuning("cache", threadId, channelId)).toEqual({ source: "default" });
    setTuning("cache", "1h", "everywhere");
    expect(resolveTuning("cache", threadId, channelId)).toEqual({ value: "1h", source: "everywhere" });
    setTuning("cache", "5m", { channelId });
    expect(resolveTuning("cache", threadId, channelId)).toEqual({ value: "5m", source: "channel" });
    setTuning("cache", "1h", { channelId: threadId });
    expect(resolveTuning("cache", threadId, channelId)).toEqual({ value: "1h", source: "here" });
    setTuning("cache", undefined, { channelId: threadId });
    expect(resolveTuning("cache", threadId, channelId).source).toBe("channel");
  });

  it("keeps the two apart, and other settings untouched", () => {
    setTuning("effort", "low", { channelId: threadId });
    expect(sessionTuning(threadId, channelId)).toEqual({ cache: undefined, effort: "low" });
    setTuning("cache", "1h", { channelId: threadId });
    expect(getChannelConfig(threadId)?.settings).toMatchObject({ effort: "low", cacheTtl: "1h" });
    expect(() => setTuning("cache", "2h", "everywhere")).toThrow();
  });

  it("falls back to the environment for the cache", () => {
    expect(defaultCacheTtl({})).toBe("5m");
    expect(defaultCacheTtl({ ENABLE_PROMPT_CACHING_1H: "1" })).toBe("1h");
    expect(defaultCacheTtl({ ENABLE_PROMPT_CACHING_1H: "0" })).toBe("5m");
  });
});

describe("sessions", () => {
  it("get nothing extra when nothing is set", async () => {
    const { options } = await talk();
    expect(options.settings).not.toHaveProperty("promptCacheTtl");
    expect(options).not.toHaveProperty("effort");
  });

  it("start with what is set", async () => {
    setTuning("cache", "1h", { channelId });
    setTuning("effort", "medium", "everywhere");
    const { options } = await talk();
    expect(options.settings.promptCacheTtl).toBe("1h");
    expect(options.effort).toBe("medium");
  });

  it("switch while they run, busy or not, and only where it applies", async () => {
    const other = await talk(`${threadId}-other`, `${channelId}-other`);
    let free = () => {};
    hold = new Promise((r) => { free = r; });
    const busy = await talk();
    expect(await command("cache", { time: "1h" })).toContain("1 hour");
    await command("effort", { level: "low" });
    expect(busy.applied).toEqual([{ promptCacheTtl: "1h" }, { promptCacheTtl: "1h", effortLevel: "low" }]);
    expect(other.applied).toEqual([]);
    free();
  });

  it("are reopened, context kept, when a value is taken back", async () => {
    setTuning("effort", "low", { channelId: threadId });
    await talk();
    expect(await command("effort", { level: "default" })).toContain("1 open session");
    expect(sdk.hasLiveSdkSession(threadId)).toBe(false);
    const next = await talk();
    expect(next.options.resume).toBeTruthy();
    expect(next.options).not.toHaveProperty("effort");
  });

  it("are never cut off mid-turn", async () => {
    setTuning("effort", "low", { channelId: threadId });
    let free = () => {};
    hold = new Promise((r) => { free = r; });
    await talk();
    expect(await command("effort", { level: "default" })).toContain("1 busy session");
    expect(sdk.hasLiveSdkSession(threadId)).toBe(true);
    refuse = true;
    expect(await command("cache", { time: "1h" })).toContain("busy session");
    free();
  });
});

describe("the commands", () => {
  it("show the current value and where it comes from", async () => {
    expect(await command("cache")).toContain("5 minutes");
    expect(await command("effort")).toContain("nothing set");
    await command("cache", { time: "1h", where: "everywhere" });
    expect(await command("cache")).toMatch(/1 hour.*set everywhere/);
    await command("cache", { time: "5m" }, { id: channelId, parentId: undefined });
    expect(await command("cache")).toMatch(/5 minutes.*parent channel/);
  });

  it("say so when a closer setting hides the one just changed", async () => {
    await command("effort", { level: "high" });
    expect(await command("effort", { level: "low", where: "everywhere" })).toContain("its own setting");
    expect(resolveTuning("effort", threadId, channelId).value).toBe("high");
  });

  it("refuse unknown values, and are registered", async () => {
    expect(await command("effort", { level: "extreme" })).toContain("Unknown value");
    expect(slashCommands.map((c) => c.name)).toEqual(expect.arrayContaining(["cache", "effort"]));
  });
});
