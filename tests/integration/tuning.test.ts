// /cache, /effort and /autocompact through the real command handler; only the Agent SDK's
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
/** Tokens the conversation has after a turn. */
let filled = 0;

/** Every change of a model is tried out first, see model-check.test.ts. Here each of them works. */
vi.mock("../../src/sdk/try-model.js", async (original) => ({ ...(await original<object>()), firstFailure: async () => undefined }));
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
        if (filled) yield { type: "assistant", ...base, message: { id: "reply", model: "claude-opus-5-5", content: [], usage: { input_tokens: filled } } };
        yield { type: "result", subtype: "success", is_error: false, ...base, result: "ok", ...(filled ? { usage: { input_tokens: filled, output_tokens: 1 } } : {}) };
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

const { deleteConfig, getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { handleInteraction, slashCommands } = await import("../../src/bot/commands.js");
const sdk = await import("../../src/sdk/session.js");
const { compactAtFor, compactAtNow, readShare, resolveTuning, sessionTuning, setTuning } = await import("../../src/sdk/tuning.js");
const { answeringHere, buildConversationView, buildDefaultsView } = await import("../../src/bot/model-show.js");
const { rememberWindow } = await import("../../src/shared/models.js");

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

/** What Discord offers while somebody types. */
async function offered(typed: string, where?: string): Promise<{ name: string; value: string }[]> {
  let choices: { name: string; value: string }[] = [];
  await handleInteraction({
    commandName: "autocompact", guildId, channelId: threadId,
    user: { id: OPERATOR, tag: "someone" },
    channel: { id: threadId, parentId: channelId, isThread: () => true },
    options: { getFocused: () => ({ name: "percent", value: typed }), getString: () => where ?? null },
    isAutocomplete: () => true, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => false,
    respond: async (list: typeof choices) => void (choices = list),
  } as never);
  return choices;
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
  filled = 0;
  await sdk.stopAllSdkSessions();
  deleteConfig("session_cache_ttl");
  deleteConfig("session_effort");
  deleteConfig("session_compact_at");
  vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "");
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
    expect(sessionTuning(threadId, channelId)).toEqual({ cache: undefined, effort: "low", compactAt: "usual" });
    setTuning("cache", "1h", { channelId: threadId });
    expect(getChannelConfig(threadId)?.settings).toMatchObject({ effort: "low", cacheTtl: "1h" });
    expect(() => setTuning("cache", "2h", "everywhere")).toThrow();
  });
});

describe("sessions", () => {
  it("are cached for an hour, at the model's own effort, when nothing is set", async () => {
    const { options } = await talk();
    expect(options.settings.promptCacheTtl).toBe("1h");
    expect(options).not.toHaveProperty("effort");
  });

  it("start with what is set", async () => {
    setTuning("cache", "5m", { channelId });
    setTuning("effort", "medium", "everywhere");
    const { options } = await talk();
    expect(options.settings.promptCacheTtl).toBe("5m");
    expect(options.effort).toBe("medium");
  });

  it("switch while they run, busy or not, and only where it applies", async () => {
    const other = await talk(`${threadId}-other`, `${channelId}-other`);
    let free = () => {};
    hold = new Promise((r) => { free = r; });
    const busy = await talk();
    expect(await command("cache", { time: "5m" })).toContain("5 minutes");
    await command("effort", { level: "low" });
    expect(busy.applied).toEqual([{ promptCacheTtl: "5m" }, { promptCacheTtl: "5m", effortLevel: "low" }]);
    expect(other.applied).toEqual([]);
    free();
  });

  it("go back to the default while they run", async () => {
    setTuning("effort", "low", { channelId: threadId });
    const { applied } = await talk();
    expect(await command("effort", { level: "default" })).toContain("1 open session");
    expect(sdk.hasLiveSdkSession(threadId)).toBe(true);
    expect(applied).toEqual([{ promptCacheTtl: "1h", effortLevel: null }]);
  });

  it("are reopened, context kept, when the agent refuses", async () => {
    setTuning("effort", "low", { channelId: threadId });
    await talk();
    refuse = true;
    expect(await command("effort", { level: "high" })).toContain("1 open session");
    expect(sdk.hasLiveSdkSession(threadId)).toBe(false);
    const next = await talk();
    expect(next.options.resume).toBeTruthy();
    expect(next.options.effort).toBe("high");
  });

  it("are never cut off mid-turn", async () => {
    let free = () => {};
    hold = new Promise((r) => { free = r; });
    await talk();
    refuse = true;
    expect(await command("cache", { time: "5m" })).toContain("1 busy session");
    expect(sdk.hasLiveSdkSession(threadId)).toBe(true);
    free();
  });
});

describe("the commands", () => {
  it("show the current value and where it comes from", async () => {
    expect(await command("cache")).toMatch(/1 hour.*nothing set/);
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
    expect(slashCommands.map((c) => c.name)).toEqual(expect.arrayContaining(["cache", "effort", "autocompact"]));
  });
});

describe("/autocompact", () => {
  const LARGE = 1_000_000;
  const SMALL = "claude-haiku-4-5";
  const percentOf = ({ options }: Awaited<ReturnType<typeof talk>>) => Number(options.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  const summarisedAt = (view: { data: { fields?: { name: string; value: string }[] } }) => view.data.fields!.find(({ name }) => name === "Summarised at")!.value;

  beforeEach(() => {
    rememberWindow(answeringHere("").model!, LARGE);
    rememberWindow("claude-opus-5-5", LARGE);
    rememberWindow(SMALL, 200_000);
  });

  it("reads a share as people write it", () => {
    expect(["30", " 30 % ", "5%", "95"].map(readShare)).toEqual([30, 30, 5, 95]);
    expect(["4", "96", "100", "0.3", "-30", "30k", "", "default"].map(readShare)).toEqual(Array(8).fill(undefined));
  });

  it("goes by the closest setting, then by .env, then by the size of the model", () => {
    expect(compactAtFor(threadId, channelId)).toEqual({ at: "usual", source: "default" });
    vi.stubEnv("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "60");
    expect(compactAtFor(threadId, channelId)).toEqual({ at: "env", source: "env" });
    setTuning("compactAt", "50", "everywhere");
    expect([compactAtNow(), compactAtFor(threadId, channelId)]).toEqual([50, { at: 50, source: "everywhere" }]);
    setTuning("compactAt", "40", { channelId });
    expect(compactAtFor(threadId, channelId)).toEqual({ at: 40, source: "channel" });
    setTuning("compactAt", "20", { channelId: threadId });
    expect(compactAtFor(threadId, channelId)).toEqual({ at: 20, source: "here" });
    expect(compactAtNow()).toBe(50);
    expect(() => setTuning("compactAt", "100", "everywhere")).toThrow();
  });

  it("shows what applies, in tokens for the model there, and why", async () => {
    expect(await command("autocompact")).toBe("🗜️ A conversation here is summarised at **30% of 1M (300k tokens)** (nothing set).");
    expect(await command("autocompact", { percent: "50%", where: "everywhere" })).toBe("🗜️ A conversation here is summarised at **50% of 1M (500k tokens)** (set everywhere).");
    expect(await command("autocompact", { percent: "20" }, { id: channelId, parentId: undefined })).toContain("(200k tokens)** (set here)");
    expect(await command("autocompact")).toContain("(200k tokens)** (from the parent channel)");
    expect(await command("autocompact", { percent: "60", where: "everywhere" })).toMatch(/200k tokens[\s\S]*its own setting, which wins/);
    expect(await command("autocompact", { percent: "Default" }, { id: channelId, parentId: undefined })).toContain("(600k tokens)** (set everywhere)");
  });

  it("refuses what is no share, and changes nothing", async () => {
    for (const percent of ["100", "3", "300k", "`x`"]) expect(await command("autocompact", { percent })).toMatch(/is no share\. Use 5 to 95/);
    expect(compactAtFor(threadId, channelId).source).toBe("default");
  });

  it("takes the nearest share that works, and says so", async () => {
    setChannelConfig(threadId, { settings: { threadModel: SMALL, localModel: false } });
    expect(await command("autocompact", { percent: "30" })).toMatch(/45% of 200k \(90k tokens\)[\s\S]*30% would be 60k tokens, too few to work with after a summary, so this is the nearest that works/);
    expect(await command("autocompact", { percent: "95" })).toMatch(/84% of 200k \(167k tokens\)[\s\S]*95% would leave too little room for a reply/);
    expect((await offered("")).map(({ value }) => value)).toEqual(["50", "60", "70", "80", "default"]);
  });

  it("offers shares with their tokens, and the one that was typed", async () => {
    setTuning("compactAt", "40", { channelId: threadId });
    const names = (await offered("")).map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(["10% · 100k tokens", "● 40% · 400k tokens", "default · remove this setting"]));
    expect(await offered("35%")).toEqual([{ name: "35% · 350k tokens", value: "35" }]);
    expect(await offered("3")).toEqual([{ name: "30% · 300k tokens", value: "30" }]);
    expect(await offered("d")).toEqual([{ name: "default · remove this setting", value: "default" }]);
    expect((await offered("4", "everywhere")).map(({ name }) => name)).toEqual(["40% · 400k tokens"]);
    expect(await offered("nonsense")).toEqual([]);
  });

  it("changes an open session while it runs, busy or not, within what the CLI can take then", async () => {
    let free = () => {};
    hold = new Promise((r) => { free = r; });
    const child = await talk();
    expect(percentOf(child)).toBe(78);
    expect(await command("autocompact", { percent: "25" })).toMatch(/250k tokens[\s\S]*Applied to 1 open session\./);
    // All of the block, because the CLI replaces what it had.
    expect(child.applied).toEqual([{ promptCacheTtl: "1h", env: { ...child.options.settings.env, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "65" } }]);
    expect(sdk.activeSdkSessions()[0].compactAt).toBe(25);
    free();
  });

  it("reopens an idle session for the rest, with its conversation", async () => {
    const child = await talk();
    expect(await command("autocompact", { percent: "60" })).toContain("Applied to 1 open session.");
    expect(child.applied).toEqual([]);
    expect(sdk.hasLiveSdkSession(threadId)).toBe(false);
    const next = await talk();
    expect(next.options.resume).toBe(`transcript-${children.indexOf(child) + 1}`);
    expect(next.options.settings.autoCompactWindow).toBeGreaterThan(child.options.settings.autoCompactWindow);
  });

  it("does not cut off a busy one for that: it has the old limit until it is closed, which is what is shown", async () => {
    let free = () => {};
    hold = new Promise((r) => { free = r; });
    await talk();
    expect(await command("autocompact", { percent: "60" })).toMatch(/600k tokens[\s\S]*1 busy session keeps its old limit until closed/);
    expect(sdk.hasLiveSdkSession(threadId)).toBe(true);
    expect(summarisedAt(buildConversationView(threadId, channelId))).toBe("**30% of 1M (300k tokens)**\nnext start: 60% of 1M (600k tokens) (set here)\nnot measured yet");
    free();
  });

  it("says when the conversation is over the new limit already", async () => {
    filled = 260_000;
    await talk();
    await until(() => getChannelConfig(threadId)?.settings.contextTokens);
    expect(await command("autocompact", { percent: "29" })).not.toContain("before the next reply");
    expect(await command("autocompact", { percent: "25" })).toContain("This one has 260k tokens, so it is summarised before the next reply.");
    expect(summarisedAt(buildConversationView(threadId, channelId))).toBe("**25% of 1M (250k tokens)**\nset here\n260k in use");
  });

  it("shows a channel's own next to what applies elsewhere", async () => {
    await command("autocompact", { percent: "20" }, { id: channelId, parentId: undefined });
    const view = buildDefaultsView(channelId, { models: [], source: "fallback" } as never);
    expect(summarisedAt(view)).toBe("**20% of 1M (200k tokens)**\nset here (elsewhere: 30% of 1M (300k tokens))");
  });
});
