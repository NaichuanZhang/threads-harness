import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { signInProblem } from "../../src/providers/claude/auth.js";
import { claudeEvents } from "../../src/providers/claude/events.js";
import { ConversationSize } from "../../src/providers/claude/size.js";
import { claudeOptions, startClaude } from "../../src/providers/claude/session.js";
import { claude } from "../../src/providers/claude/index.js";
import { ConversationGoneError, type AgentEvent, type StartOptions, type TurnUsage } from "../../src/providers/types.js";
import { initDb } from "../../src/db/index.js";
import { getRecentLogs } from "../../src/logging/queries.js";
import { getModelServer } from "../../src/shared/local-model.js";
import { clearSelectedModel, resolveSessionModel, setSelectedModel, usedWindow } from "../../src/shared/models.js";
import { buildSessionPrompt } from "../../src/sdk/session-prompt.js";
import { SdkSession } from "../../src/sdk/session.js";
import { firstFailure, forgetWorking } from "../../src/sdk/try-model.js";
import { relayTo } from "../helpers/relay.js";


const local = getModelServer("local");

const start = (more: Partial<StartOptions> = {}): StartOptions => ({
  messages: (async function* () {})(),
  cwd: "/tmp/session",
  workspace: "/tmp/workspace",
  abort: new AbortController(),
  model: "claude-opus-5-5",
  instructions: "You are a Discord agent",
  tools: {},
  tuning: {},
  ...more,
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("what Claude's CLI is started with", () => {
  it("runs in the session's folder, on the session's model, with the workspace's settings but not the operator's", () => {
    const options = claudeOptions(start({ fallbackModel: "claude-sonnet-5-5", resume: "abc" }));
    expect(options).toMatchObject({
      cwd: "/tmp/session",
      settingSources: ["project"],
      systemPrompt: { type: "preset", preset: "claude_code", append: "You are a Discord agent", snapshot: false },
      fallbackModel: "claude-sonnet-5-5",
      resume: "abc",
    });
    expect(options.env).toMatchObject({
      ANTHROPIC_MODEL: "claude-opus-5-5",
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "78",
      // It would win over the setting, where each model can have its own.
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "",
    });
    // 78% of it, without the 20,000 for a reply, are the 300,000 tokens of a 1M model.
    expect(options.settings).toMatchObject({ autoCompactWindow: 404_616 });
  });

  it("gives each model the window that has its own limit, at one percentage for all", () => {
    const modelWindows = { big: 1_000_000, medium: 200_000, small: 128_000, tiny: 32_000 };
    const { settings, env } = claudeOptions(start({ modelWindows }));
    expect(env).toMatchObject({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "78" });
    expect(settings).toHaveProperty("modelSettings", {
      medium: { autoCompactWindow: 199_488 },
      small: { autoCompactWindow: 128_000 },
      tiny: { autoCompactWindow: 100_000 }, // the CLI takes no less
    });
  });

  it("raises the percentage only for a limit that the model's window has no room for otherwise", () => {
    const limits = (model: string, compactAt: number) => {
      const { settings, env } = claudeOptions(start({ model, modelWindows: { big: 1_000_000, medium: 200_000 }, tuning: { compactAt } }));
      const { autoCompactWindow: other, modelSettings } = settings as { autoCompactWindow: number; modelSettings: Record<string, { autoCompactWindow: number }> };
      return [Number(env!.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE), other, modelSettings.medium?.autoCompactWindow];
    };
    expect(limits("big", 15)).toEqual([78, 212_308, 135_385]);
    expect(limits("big", 50)).toEqual([78, 661_026, 148_206]);
    const [percent, , window] = limits("medium", 80);
    expect(percent).toBe(88.89); // 160,000 of 180,000
    expect(window).toBe(199_998);
    expect(limits("medium", 95)).toEqual([100, 983_000, 200_000]);
  });

  it("tells the CLI how much each model really takes, where that is less than the operator's window", () => {
    const modelWindows = { big: 1_000_000, medium: 200_000, small: 128_000, tiny: 32_000 };
    const settings = (more: Partial<StartOptions> = {}) =>
      claudeOptions(start({ modelWindows, tuning: { compactAt: "env" }, ...more })).settings;
    const tiny = { autoCompactWindow: 100_000 }; // the CLI takes no less
    expect(settings()).toMatchObject({ autoCompactWindow: 400_000 });
    expect(settings()).toHaveProperty("modelSettings", { medium: { autoCompactWindow: 200_000 }, small: { autoCompactWindow: 128_000 }, tiny });
    expect(settings({ local })).not.toHaveProperty("autoCompactWindow");
    expect(settings({ local })).not.toHaveProperty("modelSettings");
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "150000");
    expect(settings()).toMatchObject({ autoCompactWindow: 150_000 });
    expect(settings()).toHaveProperty("modelSettings", { small: { autoCompactWindow: 128_000 }, tiny });
  });

  it("gives two sizes of one model the window of the one that starts, because the CLI cannot tell them apart", () => {
    const [medium, large] = ["bedrock-claude-opus-5-5", "bedrock-claude-opus-5-5-1m"];
    const sizes = (model: string) =>
      (claudeOptions(start({ model, modelWindows: { [medium]: 200_000, [large]: 1_000_000 }, tuning: { compactAt: "env" } })).settings as { modelSettings: object }).modelSettings;
    expect(sizes(large)).toEqual({});
    expect(sizes(medium)).toEqual({ [medium]: { autoCompactWindow: 200_000 } });
    // With another model at the start: too early is better than too late.
    expect(sizes("claude-sonnet-5-5")).toEqual({ [medium]: { autoCompactWindow: 200_000 } });
  });

  it("has another way for a model below the smallest window the setting takes", () => {
    const env = (model: string) => claudeOptions(start({ model, modelWindows: { tiny: 64_000, small: 128_000 } })).env;
    expect(env("tiny")).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: "64000" });
    expect(env("small")).not.toHaveProperty("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
  });

  it("summarises when it would by itself once both variables are 0", () => {
    const off = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "0", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "0" };
    for (const [name, value] of Object.entries(off)) vi.stubEnv(name, value);
    const options = claudeOptions(start({ tuning: { compactAt: "env" }, modelWindows: { small: 128_000 } }));
    expect(options.env).toMatchObject(off);
    expect(options.settings).not.toHaveProperty("autoCompactWindow");
  });

  it("keeps a lean local model small, and never falls back to the cloud", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "cloud-key");
    const options = claudeOptions(start({ local: { ...local, lean: true }, fallbackModel: "claude-sonnet-5-5" }));
    expect(options).toMatchObject({ settingSources: [], systemPrompt: { type: "custom", prompt: "You are a Discord agent", snapshot: false } });
    expect(options.tools).toContain("Bash");
    expect(options.fallbackModel).toBeUndefined();
    expect(options.env?.ANTHROPIC_API_KEY).toBe("sk-local");

    const full = claudeOptions(start({ local: { ...local, lean: false } }));
    expect(full.settingSources).toEqual(["project"]);
    expect(full.tools).toBeUndefined();
  });
});

describe("/cache and /effort on Claude", () => {
  it("go to the CLI, which gets an hour for a chat while /cache is not set", () => {
    expect(claudeOptions(start())).not.toHaveProperty("effort");
    expect(claudeOptions(start()).settings).toMatchObject({ promptCacheTtl: "1h" });
    expect(claudeOptions(start({ scheduled: true })).settings).toMatchObject({ promptCacheTtl: "5m" });
    expect(claudeOptions(start({ scheduled: true, tuning: { cache: "1h" } })).settings).toMatchObject({ promptCacheTtl: "1h" });
    const options = claudeOptions(start({ tuning: { cache: "1h", effort: "low" } }));
    expect(options).toMatchObject({ effort: "low", settings: { promptCacheTtl: "1h" } });
  });

  it("can be replaced and taken back while it runs", async () => {
    const applied: unknown[] = [];
    const query = Object.assign((async function* () {})(), { applyFlagSettings: async (s: unknown) => void applied.push(s) });
    const conversation = startClaude(start({ tuning: { effort: "low" } }), (() => query) as never);
    await conversation.retune({ effort: "high", cache: "5m" });
    await conversation.retune({ effort: "high" });
    await conversation.retune({});
    await conversation.retune({ cache: "5m" });
    expect(applied).toEqual([
      { effortLevel: "high", promptCacheTtl: "5m" },
      { effortLevel: "high", promptCacheTtl: "1h" },
      { effortLevel: null, promptCacheTtl: "1h" },
      { promptCacheTtl: "5m" },
    ]);
  });
});

describe("/autocompact on Claude while it runs", () => {
  function running(more: Partial<StartOptions> = {}) {
    const applied: Record<string, any>[] = [];
    const query = Object.assign((async function* () {})(), {
      applyFlagSettings: async (s: Record<string, any>) => void applied.push(s),
      setModel: async () => {},
    });
    const options = start({ modelWindows: { "claude-opus-5-5": 1_000_000, medium: 400_000 }, tuning: { compactAt: "usual" }, ...more });
    return { conversation: startClaude(options, (() => query) as never), applied, percents: () => applied.map(({ env }) => env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) };
  }

  it("changes the percentage, along with what else is in that block", async () => {
    const { conversation, applied, percents } = running();
    await conversation.retune({ compactAt: 25 });
    await conversation.retune({ compactAt: 25, effort: "low" });
    await conversation.retune({ compactAt: "usual", effort: "low" });
    expect(percents()).toEqual(["65", undefined, "78"]);
    expect(applied[0].env).toMatchObject({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISCORDCLAW_WORKSPACE: expect.any(String) });
  });

  it("refuses what its windows have no room for, and a percentage that would starve a subagent's model", async () => {
    const { conversation, applied } = running();
    for (const compactAt of [60, 40, 10]) await expect(conversation.retune({ compactAt, effort: "low" })).rejects.toThrow("only when it starts");
    expect(applied).toEqual([]);
    // It still counts with what it had.
    await conversation.retune({ compactAt: "usual", effort: "low" });
    expect(applied).toEqual([{ promptCacheTtl: "1h", effortLevel: "low" }]);
  });

  it("goes by the model it has now", async () => {
    const { conversation, percents } = running({ tuning: { compactAt: 30 } });
    await conversation.switchModel("medium"); // its window is given for 120,000 tokens
    await conversation.retune({ compactAt: 25 });
    expect(percents()).toEqual(["65"]);
  });

  it("can have any percentage on a server, which has one model", async () => {
    const { conversation, percents } = running({ local: { ...local, contextTokens: 131_072, lean: true } });
    for (const compactAt of [90, 20]) await conversation.retune({ compactAt });
    expect(percents()).toEqual(["100", expect.stringMatching(/^2\d(\.\d+)?$/)]);
  });
});

describe("interrupting Claude", () => {
  it("reports messages that still run, only when the CLI says it knows", async () => {
    for (const [capabilities, expected] of [[[], []], [["interrupt_receipt_v1"], ["b"]]] as const) {
      const messages = (async function* () {
        yield { id: "a", text: "one" };
        yield { id: "b", text: "two" };
      })();
      const conversation = startClaude({ ...start(), messages }, (({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        const events = (async function* () {
          yield { type: "system", subtype: "init", session_id: "s", model: "m", capabilities };
          for await (const _ of prompt);
        })();
        // The CLI can also list messages of its own.
        return Object.assign(events, { interrupt: async () => ({ still_queued: ["b", "its own"] }), stopTask: async () => {} });
      }) as never);
      const events = conversation[Symbol.asyncIterator]();
      await events.next();
      await events.next();
      expect(await conversation.interrupt()).toEqual({ stillQueued: expected });
    }
  });
});

describe("interrupting Claude while it starts", () => {
  it("reports what it was given: that still runs", async () => {
    const messages = (async function* () {
      yield { id: "a", text: "one" };
    })();
    let given = () => {};
    const reading = new Promise<void>((resolve) => (given = resolve));
    const conversation = startClaude({ ...start(), messages }, (({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const events = (async function* () {
        for await (const _ of prompt) given();
        yield* [] as unknown[];
      })();
      return Object.assign(events, { interrupt: async () => given(), stopTask: async () => {} });
    }) as never);
    void conversation[Symbol.asyncIterator]().next();
    await reading;
    // The turn does not end here, so give up waiting for that.
    vi.useFakeTimers();
    const result = conversation.interrupt();
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    expect(await result).toEqual({ stillQueued: ["a"] });
  });
});

describe("Claude failing to start", () => {
  it("does not call the conversation gone unless the CLI refused it", async () => {
    const failing = (async function* (): AsyncGenerator<never> {
      throw new Error("spawn ENOENT");
    })();
    const conversation = startClaude(start({ resume: "abc" }), (() => failing) as never);
    const error = await conversation[Symbol.asyncIterator]().next().catch((err: unknown) => err);
    expect(error).toMatchObject({ message: "spawn ENOENT" });
    expect(error).not.toBeInstanceOf(ConversationGoneError);
  });
});

describe("Claude summarising a conversation", () => {
  const reply = (input: number) => ({ type: "assistant", parent_tool_use_id: null, message: { model: "m", content: [{ type: "text", text: "x" }], usage: { input_tokens: input, output_tokens: 0 } } });
  const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 64_800, post_tokens: 9_000 } };
  const result = { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };

  async function reported(...messages: object[]) {
    const all = (async function* () {
      yield { type: "system", subtype: "init", session_id: "a", model: "m" };
      yield* messages;
    })();
    const seen = [];
    for await (const event of startClaude(start(), (() => all) as never)) seen.push(event);
    return seen.filter(({ type }) => type === "compacted" || type === "turn-end").map((event) => (event.type === "compacted" ? event : event.type));
  }

  it("is reported with what the next reply really carries, not with the CLI's own figure", async () => {
    const summary = { type: "compacted", before: 64_800, after: 54_700 };
    expect(await reported(reply(60_000), boundary, reply(54_700), reply(60_000), result)).toEqual([summary, "turn-end"]);
  });

  it("is reported before the turn ends when no reply came after it", async () => {
    expect(await reported(reply(60_000), boundary, result)).toEqual([{ type: "compacted", before: 64_800 }, "turn-end"]);
  });
});

describe("a session whose own side breaks", () => {
  it("lets go of the agent", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const session = new SdkSession({ id: "100000000000000022", send: async () => {} });
    let signal: AbortSignal | undefined;
    vi.spyOn(claude, "start").mockImplementation((options) => {
      signal = options.abort.signal;
      const events = (async function* () {
        yield { type: "text", text: "hi" } as const;
      })();
      return Object.assign(events, { interrupt: async () => ({ stillQueued: [] }), stopSubagent: async () => {}, retune: async () => true });
    });
    Object.assign(session, { handle: () => { throw new Error("database is locked"); } });
    session.submit({ text: "hello", userId: "100000000000000001", userName: "op" });
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });
});

describe("how full a conversation is", () => {
  const usage = (input: number, cached?: number | null) => ({ input_tokens: input, output_tokens: 1, cache_read_input_tokens: cached });
  const reply = (id: string, used: object, parent: string | null = null) => ({ type: "assistant", parent_tool_use_id: parent, message: { id, usage: used, content: [] } });
  const streamed = (event: object, parent: string | null = null) => ({ type: "stream_event", parent_tool_use_id: parent, event });
  const start = (id: string, used: object) => ({ type: "message_start", message: { id, usage: used } });
  const reading = () => {
    const size = new ConversationSize();
    return { size, read: (message: object) => size.read(message as SDKMessage) };
  };

  it("is what the end of a streamed reply says, not what the CLI passes on before that", () => {
    const { size, read } = reading();
    expect(read(streamed(start("a", usage(2))))).toBe(false);
    expect(read(reply("a", usage(2)))).toBe(false);
    expect(size.tokens).toBeUndefined();
    expect(read(streamed({ type: "message_delta", usage: usage(2, 38_000) }))).toBe(true);
    expect(size.tokens).toBe(38_003);
  });

  it("keeps what only the start said, as with Anthropic's own API", () => {
    const { size, read } = reading();
    read(streamed(start("a", usage(2, 38_000))));
    read(streamed({ type: "message_delta", usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 100 } }));
    expect(size.tokens).toBe(38_102);
  });

  it("is in the reply itself when that was not streamed, and leaves out subagents and errors", () => {
    const { size, read } = reading();
    read(streamed(start("a", usage(2))));
    expect(read(reply("b", usage(500, 500)))).toBe(true);
    expect(size.tokens).toBe(1_001);
    expect(read(reply("c", usage(9_000), "task"))).toBe(false);
    expect(read(streamed({ type: "message_delta", usage: usage(9_000) }, "task"))).toBe(false);
    expect(read(reply("d", { input_tokens: 0, output_tokens: 0 }))).toBe(false);
    expect(size.tokens).toBe(1_001);
  });
});

describe("Claude's messages as events", () => {
  const events = (message: object) => claudeEvents(message as SDKMessage);

  it("shows a subagent waiting for an answer", () => {
    const ask = { type: "assistant", parent_tool_use_id: "p", message: { model: "m", content: [{ type: "tool_use", id: "q", name: "mcp__discordclaw__ask_user", input: {} }] } };
    expect(events(ask)).toMatchObject([{ type: "subagent", event: { kind: "ask_started", parentToolUseId: "p", askToolUseId: "q" } }, { type: "tool" }]);
    expect(events({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q" }] } })).toEqual([
      { type: "subagent", event: { kind: "ask_answered", askToolUseId: "q" } },
    ]);
  });

  const THRASHING = "Autocompact is thrashing: the context refilled to the limit within 3 turns. Try /clear to start fresh.";

  it("words the end of a conversation that fills up again and again itself, both times the CLI says it", () => {
    vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "100000");
    const on = { compactAt: "env" as const };
    const reply = { type: "assistant", error: "invalid_request", parent_tool_use_id: null, message: { content: [{ type: "text", text: THRASHING }] } };
    const [said] = claudeEvents(reply as unknown as SDKMessage, on);
    const result = { type: "result", is_error: true, subtype: "success", terminal_reason: "rapid_refill_breaker", result: THRASHING };
    const [end] = claudeEvents(result as unknown as SDKMessage, on);
    expect(end).toMatchObject({ type: "turn-end", error: expect.stringContaining("Raise `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (now 100000) in .env") });
    // The same words, so the session shows them once.
    expect(said).toEqual({ type: "text", isError: true, text: (end as { error: string }).error });
    expect((end as { error: string }).error.length).toBeLessThan(500);
    expect((end as { error: string }).error).not.toContain("/clear to start fresh");
  });

  it("names the server's own settings there", () => {
    const gateway = { ...local, name: "gateway", lean: false };
    const result = { type: "result", is_error: true, terminal_reason: "rapid_refill_breaker", result: THRASHING };
    const [end] = claudeEvents(result as unknown as SDKMessage, { server: gateway });
    expect(end).toMatchObject({ error: expect.stringMatching(/`contextTokens` of `gateway`.*`lean: true`/) });
    expect(end).not.toMatchObject({ error: expect.stringContaining("COMPACT_WINDOW") });
  });

  it("says that the key was refused at the first try, because the CLI goes on trying for minutes", () => {
    const retry = { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, error_status: 401, error: "authentication_failed" };
    const server = { ...local, name: "gateway" };
    expect(claudeEvents(retry as unknown as SDKMessage, { server })).toEqual([
      { type: "key-refused", problem: "Model server `gateway` refused the key. Check its `apiKey` in data/config.json and .env." },
    ]);
    expect(events(retry)).toEqual([{ type: "key-refused", problem: signInProblem() }]);
  });

  it("says why it tries again, for whoever does not wait as long as the CLI does", () => {
    const retry = { type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, error_status: 401, error: "authentication_failed" };
    expect(events(retry)).toEqual([{ type: "retrying", problem: "401 authentication failed" }]);
    expect(events({ ...retry, attempt: 1, error_status: 529, error: "overloaded" })).toEqual([{ type: "retrying", problem: "529 overloaded" }]);
    expect(events({ ...retry, error_status: null, error: "unknown" })).toEqual([{ type: "retrying", problem: "no connection", isUnreachable: true }]);
  });

  it("turns anything else into a sign of life, so a quiet session is not taken for idle", () => {
    expect(events({ type: "tool_progress" })).toEqual([{ type: "activity" }]);
  });
});

describe("the session's side", () => {
  beforeAll(() => initDb());
  beforeEach(() => clearSelectedModel());

  it("puts /model and a thread's own model before the operator's default for sessions", () => {
    vi.stubEnv("SDK_ANTHROPIC_MODEL", "pinned");
    expect(resolveSessionModel()).toBe("pinned");
    expect(resolveSessionModel("own")).toBe("own");
    setSelectedModel("selected");
    expect(resolveSessionModel()).toBe("selected");
    clearSelectedModel();
  });

  it("tells the agent where it is, what the channel wants and how to remember", () => {
    const context = { agent: "Claude Agent SDK", channelId: "42", dir: "/tmp/session", channelPrompt: " Answer in French. " };
    const full = buildSessionPrompt(context);
    expect(full).toContain("running as a Claude Agent SDK session");
    for (const part of ["channel 42", "/tmp/session", "## Channel Instructions\n\nAnswer in French.", "memory_search"]) expect(full).toContain(part);
    const lean = buildSessionPrompt({ ...context, local: { ...local, lean: true } });
    expect(lean.length).toBeLessThan(full.length);
    expect(lean).toContain("Answer in French.");
  });

  it("has its model tried out again after a turn with an error, and not after a good one", async () => {
    const start = vi.spyOn(claude, "start").mockImplementation(
      () =>
        (async function* () {
          yield { type: "text", text: "OK" };
          yield { type: "turn-end" };
        })() as never,
    );
    try {
      const session = new SdkSession({ id: "100000000000000036", send: async () => undefined });
      const { handle } = session as unknown as { handle(event: AgentEvent): void };
      Object.assign(session, { at: { provider: claude, model: "claude-opus-5-5" } });
      const usage = { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 0 };
      const ask = () => firstFailure([{ provider: claude, model: "claude-opus-5-5" }]);
      forgetWorking();
      handle.call(session, { type: "turn-end", usage });
      await ask();
      expect(start).toHaveBeenCalledTimes(1); // that a conversation goes well is no proof
      handle.call(session, { type: "turn-end", usage });
      await ask();
      expect(start).toHaveBeenCalledTimes(1);
      handle.call(session, { type: "turn-end", usage, error: "API Error: 503" });
      await ask();
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      start.mockRestore();
    }
  });

  describe("when a conversation is summarised", () => {
    /** One turn with these summaries, on a limit of 64,000 tokens. */
    async function turnWith(id: string, ...summaries: { before: number; after?: number }[]) {
      vi.stubEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "100000");
      const sent: string[] = [];
      const session = new SdkSession({ id, send: async (text) => void sent.push(text) });
      Object.assign(session, { at: { provider: claude, model: "claude-opus-5-5" } });
      const { handle } = session as unknown as { handle(event: AgentEvent): void };
      for (const summary of summaries) handle.call(session, { type: "compacted", ...summary });
      const usage = { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 0 };
      handle.call(session, { type: "turn-end", usage });
      await vi.waitFor(() => expect(sent.join("\n")).toContain("📊"));
      return { sent, end: (more: Partial<TurnUsage> = {}) => handle.call(session, { type: "turn-end", usage: { ...usage, ...more } }) };
    }
    const LITTLE_ROOM = /⚠️ .*55k of the 64k tokens.*Raise `CLAUDE_CODE_AUTO_COMPACT_WINDOW`/;

    it("counts it in the footer of that turn only", async () => {
      const { sent, end } = await turnWith("100000000000000031", { before: 64_500, after: 20_000 }, { before: 64_900, after: 21_000 });
      expect(sent.join("\n")).toContain("· summarised 2×");
      expect(sent.join("\n")).not.toContain("⚠️");
      sent.length = 0;
      end();
      await vi.waitFor(() => expect(sent.join("\n")).toContain("📊"));
      expect(sent.join("\n")).not.toContain("summarised");
    });

    it("says in the footer how full the conversation is, once that is known", async () => {
      const { sent, end } = await turnWith("100000000000000035");
      expect(sent.join("\n")).not.toContain("context");
      sent.length = 0;
      end({ contextTokens: 39_000, window: 1_000_000 });
      await vi.waitFor(() => expect(sent.join("\n")).toMatch(/📊 .* · context 39k of 1M \(4%\) · summarises at 6%$/m));
    });

    it("warns at the first one that leaves too little room, and once", async () => {
      const { sent } = await turnWith("100000000000000032", { before: 80_000, after: 54_700 }, { before: 80_000, after: 54_700 });
      expect(sent.filter((line) => LITTLE_ROOM.test(line))).toHaveLength(1);
    });

    it("keeps the window an agent reports, but not for a model that took over in that turn", () => {
      const session = new SdkSession({ id: "100000000000000034", send: async () => undefined });
      const { handle } = session as unknown as { handle(event: AgentEvent): void };
      const usage = { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 0, window: 200_000 };
      Object.assign(session, { at: { provider: claude, model: "some-model" }, earlierModels: ["another-model"] });
      handle.call(session, { type: "turn-end", usage });
      expect(usedWindow("some-model")).toBeUndefined();
      handle.call(session, { type: "turn-end", usage });
      expect(usedWindow("some-model")).toBe(200_000);
    });

    it("logs every one, with the limit", async () => {
      await turnWith("100000000000000033", { before: 64_500, after: 20_000 });
      const said = getRecentLogs({ sinceMs: 60_000, limit: 5, all: true }).map(({ level, message }) => `${level}: ${message}`);
      expect(said).toContain("info: Conversation summarised: at 65k tokens, limit 64k, 20k left");
    });
  });

  it("names the way to a new key when Claude's own was refused", async () => {
    const sent: string[] = [];
    const session = new SdkSession({ id: "100000000000000036", send: async (text) => void sent.push(text) });
    await relayTo(session)({ type: "system", subtype: "api_retry", attempt: 1, error_status: 401, error: "authentication_failed" });
    await vi.waitFor(() => expect(sent).toEqual([`-# ⚠️ ${signInProblem()} Then \`/restart\`, because the bot reads it at the start.`]), 5_000);
  });

  /** The footer of one turn that started on `started` and was answered by `answered`. */
  async function footerOf(id: string, started: string, answered: string): Promise<string> {
    const sent: string[] = [];
    const session = new SdkSession({ id, send: async (text) => void sent.push(text) });
    const relay = relayTo(session);
    await relay({ type: "system", subtype: "init", model: started });
    await relay({ type: "assistant", parent_tool_use_id: null, message: { model: answered, content: [{ type: "text", text: "hi" }] } });
    await relay({ type: "result", usage: { input_tokens: 5, output_tokens: 5 }, total_cost_usd: 0.01 });
    await vi.waitFor(() => expect(sent.join("\n")).toContain("📊"));
    return sent.join("\n");
  }

  it("says in the footer when another model had to answer", async () => {
    const footer = await footerOf("100000000000000021", "claude-opus-5-5", "claude-sonnet-5-5");
    expect(footer).toContain("claude-sonnet-5-5 (failover from opus-5-5)");
  });

  it("does not call another spelling of the same model a failover", async () => {
    const footer = await footerOf("100000000000000022", "claude-opus-5-5", "global.anthropic.claude-opus-5-5-20250929-v1:0");
    expect(footer).toContain("📊 claude-opus-5-5 ·");
    expect(footer).not.toContain("failover");
  });
});
