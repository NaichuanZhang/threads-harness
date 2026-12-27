import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeEvents } from "../../src/providers/claude/events.js";
import { claudeOptions, startClaude } from "../../src/providers/claude/session.js";
import { claude } from "../../src/providers/claude/index.js";
import { ConversationGoneError, type StartOptions } from "../../src/providers/types.js";
import { initDb } from "../../src/db/index.js";
import { getModelServer } from "../../src/shared/local-model.js";
import { clearSelectedModel, resolveSessionModel, setSelectedModel } from "../../src/shared/models.js";
import { compactAtPercent } from "../../src/sdk/env.js";
import { buildSessionPrompt } from "../../src/sdk/session-prompt.js";
import { SdkSession } from "../../src/sdk/session.js";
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
  compactAtPercent: 80,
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
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80",
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
    });
  });

  it("summarises when it would by itself once both variables are 0", () => {
    const off = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "0", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "0" };
    for (const [name, value] of Object.entries(off)) vi.stubEnv(name, value);
    expect(claudeOptions(start({ compactAtPercent: compactAtPercent() })).env).toMatchObject(off);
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

describe("Claude's messages as events", () => {
  const events = (message: object) => claudeEvents(message as SDKMessage);

  it("shows a subagent waiting for an answer", () => {
    const ask = { type: "assistant", parent_tool_use_id: "p", message: { model: "m", content: [{ type: "tool_use", id: "q", name: "mcp__discordclaw__ask_user", input: {} }] } };
    expect(events(ask)).toMatchObject([{ type: "subagent", event: { kind: "ask_started", parentToolUseId: "p", askToolUseId: "q" } }, { type: "tool" }]);
    expect(events({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q" }] } })).toEqual([
      { type: "subagent", event: { kind: "ask_answered", askToolUseId: "q" } },
    ]);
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
