// What every provider has to do, whichever agent is behind it. A new provider
// adds a Rig: a stand-in for its agent that follows the script below.

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { startClaude } from "../../src/providers/claude/session.js";
import { CODEX_HOME } from "../../src/providers/codex/install.js";
import { startCodex } from "../../src/providers/codex/session.js";
import { PROVIDERS, providerOf } from "../../src/providers/registry.js";
import {
  ConversationGoneError,
  type AgentEvent,
  type AgentMessage,
  type AgentSession,
  type StartOptions,
} from "../../src/providers/types.js";

// A data folder of its own: a Codex sign-in here must not be seen by other tests.
vi.mock("../../src/shared/paths.js", async (original) => ({
  ...((await original()) as object),
  DATA_DIR: mkdtempSync(path.join(tmpdir(), "harness-providers-")),
}));

/**
 * The script the stand-in follows:
 *   "work"  a failing command, then the text "done", then the turn ends
 *   "fail"  the turn ends with the error "No more plan"
 *   "wait"  the text "waiting", then nothing until the turn is interrupted or a
 *           message comes: "late" finds the turn just over, any other joins it and
 *           ends it
 * Resuming "gone" fails, because there is no such conversation.
 */
interface Rig {
  /** A model it can be switched to. */
  otherModel: string;
  start(options: StartOptions): AgentSession;
}

const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 };

const claudeRig: Rig = {
  otherModel: "m-2",
  start: (options) =>
    startClaude(options, (({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
      let interrupted = () => {};
      let model = "m-1";
      const stopped = new Promise<undefined>((resolve) => (interrupted = () => resolve(undefined)));
      const say = (content: object) => ({ type: "assistant", parent_tool_use_id: null, message: { model, content: [content] } });
      const messages = (async function* () {
        if (options.resume === "gone") {
          yield { type: "result", subtype: "error_during_execution", is_error: true };
          throw new Error("No conversation found with session ID: gone");
        }
        const input = prompt[Symbol.asyncIterator]();
        let next = input.next();
        for (;;) {
          const { value: message, done } = await next;
          if (done) return;
          next = input.next();
          const taken = [message.uuid];
          const end = (more: object = {}) => ({
            type: "result", subtype: "success", is_error: false, usage, duration_ms: 5, total_cost_usd: 0.5, user_message_uuids: taken, ...more,
          });
          yield { type: "system", subtype: "init", session_id: options.resume ?? "new-id", model };
          yield { ...message, isReplay: true };
          if (message.message.content === "wait") {
            yield say({ type: "text", text: "waiting" });
            const more = (await Promise.race([stopped, next]))?.value as SDKUserMessage | undefined;
            if (!more) yield end({ subtype: "error_during_execution", is_error: true });
            else if (more.message.content === "late") yield end();
            else {
              next = input.next();
              taken.push(more.uuid);
              yield { ...more, isReplay: true };
              yield say({ type: "text", text: `also ${more.message.content}` });
              yield end();
            }
          } else if (message.message.content === "fail") {
            yield end({ is_error: true, result: "No more plan" });
          } else {
            yield say({ type: "tool_use", id: "t1", name: "Bash", input: { command: "false" } });
            yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "exit code 1" }] } };
            yield say({ type: "text", text: "done" });
            yield end();
          }
        }
      })() as AsyncGenerator<SDKMessage>;
      return Object.assign(messages, {
        interrupt: async () => interrupted(),
        stopTask: async () => {},
        applyFlagSettings: async () => {},
        setModel: async (name: string) => void (model = name),
      });
    }) as never),
};

/** Follows the script in tests/fixtures/codex-app-server.mjs. */
const codexRig: Rig = { otherModel: "codex/gpt-other", start: startCodex };

const RIGS: Record<string, Rig> = { claude: claudeRig, codex: codexRig };

/** A conversation driven from the test: say something, read what is reported. */
function open(rig: Rig, resume?: string) {
  const waiting: AgentMessage[] = [];
  let wake = () => {};
  const abort = new AbortController();
  abort.signal.addEventListener("abort", () => wake());
  async function* messages() {
    while (!abort.signal.aborted) {
      while (waiting.length > 0) yield waiting.shift()!;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const session = rig.start({
    messages: messages(),
    cwd: realpathSync(mkdtempSync(path.join(tmpdir(), "harness-provider-"))),
    workspace: tmpdir(),
    abort,
    model: "codex/default",
    resume,
    instructions: "be kind",
    tools: {},
    compactAtPercent: 80,
    tuning: {},
  });
  const events = session[Symbol.asyncIterator]();
  return {
    session,
    /** Returns the message's id. */
    say(text: string): string {
      const id = randomUUID();
      waiting.push({ id, text });
      wake();
      return id;
    },
    /** Everything reported up to and including the next event of this type. */
    async until(type: AgentEvent["type"]): Promise<AgentEvent[]> {
      const seen: AgentEvent[] = [];
      for (;;) {
        const { value, done } = await events.next();
        if (done) throw new Error(`ended before "${type}"`);
        seen.push(value);
        if (value.type === type) return seen;
      }
    },
    next: async () => (await events.next()).value as AgentEvent,
    stop: () => abort.abort(),
  };
}

beforeAll(() => {
  vi.stubEnv("CODEX_BIN", path.resolve("tests/fixtures/codex-app-server.mjs"));
  mkdirSync(CODEX_HOME, { recursive: true });
  writeFileSync(path.join(CODEX_HOME, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fake" }));
});
afterAll(() => vi.unstubAllEnvs());

it("has a rig for every provider", () => {
  expect(PROVIDERS.map(({ id }) => id).sort()).toEqual(Object.keys(RIGS).sort());
});

const SHOWN = new Set<AgentEvent["type"]>(["tool", "tool-failed", "text", "turn-end"]);

describe.each(PROVIDERS.map((provider) => [provider.id, provider] as const))("%s", (id, provider) => {
  const rig = RIGS[id];

  it("can name a default model without asking anyone", () => {
    expect(provider.label).not.toBe("");
    expect(provider.builtinModels().length).toBeGreaterThan(0);
    for (const model of provider.builtinModels()) expect(providerOf(model)).toBe(provider);
  });

  it("says how it is signed in", () => {
    expect(["api", "cloud", "plan", "none"]).toContain(provider.auth());
    expect(provider.status()).toMatchObject({ summary: expect.any(String), warnings: expect.any(Array) });
  });

  it("is ready first, with the conversation's id and the model that runs", async () => {
    const chat = open(rig);
    chat.say("work");
    const [ready] = await chat.until("turn-end");
    expect(ready).toMatchObject({ type: "ready", sessionId: expect.any(String), model: expect.any(String) });
    chat.stop();
  });

  it("reports a turn: the tool, its failure, the text, and what it used", async () => {
    const chat = open(rig);
    chat.say("work");
    const events = (await chat.until("turn-end")).filter(({ type }) => SHOWN.has(type));
    expect(events).toMatchObject([
      { type: "tool", name: "Bash", input: { command: "false" } },
      { type: "tool-failed", detail: "exit code 1" },
      { type: "text", text: "done" },
      { type: "turn-end", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 20, durationMs: 5 } },
    ]);
    const [tool, failure, , end] = events as [{ id: string }, { id: string }, unknown, { error?: string }];
    expect(failure.id).toBe(tool.id);
    expect(end.error).toBeUndefined();
    chat.stop();
  });

  it("goes on after a failed turn and after an interrupted one", async () => {
    const chat = open(rig);
    chat.say("fail");
    expect((await chat.until("turn-end")).at(-1)).toMatchObject({ error: "No more plan" });

    chat.say("wait");
    await chat.until("text");
    const [ended, result] = await Promise.all([chat.until("turn-end"), chat.session.interrupt()]);
    expect(result).toEqual({ stillQueued: [] });
    expect((ended.at(-1) as { error?: string }).error).toBeUndefined();

    chat.say("work");
    expect((await chat.until("turn-end")).some((event) => event.type === "text" && event.text === "done")).toBe(true);
    chat.stop();
  });

  it("says which messages the agent has seen, and which are answered, after the turn that did", async () => {
    const chat = open(rig);
    const work = chat.say("work");
    const events = await chat.until("answered");
    expect(events.at(-1)).toEqual({ type: "answered", messages: [work] });
    const at = (type: AgentEvent["type"]) => events.findIndex((event) => event.type === type);
    expect(events[at("taken")]).toEqual({ type: "taken", messages: [work] });
    expect(at("taken")).toBeLessThan(at("tool"));
    expect(at("turn-end")).toBeLessThan(at("answered"));
    chat.stop();
  });

  it("answers a message that joins the running turn together with it", async () => {
    const chat = open(rig);
    const first = chat.say("wait");
    await chat.until("text");
    const second = chat.say("more");
    const events: AgentEvent[] = [];
    const about = (type: "taken" | "answered") => events.flatMap((event) => (event.type === type ? event.messages : []));
    // Codex can confirm the second message after the turn's end.
    while (about("answered").length < 2) events.push(...(await chat.until("answered")));
    expect(about("answered")).toEqual([first, second]);
    expect(events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    chat.stop();
  });

  it("does not call a message answered that came when the turn was just over", async () => {
    const chat = open(rig);
    const first = chat.say("wait");
    await chat.until("text");
    const late = chat.say("late");
    const events = await chat.until("answered");
    expect(events.at(-1)).toEqual({ type: "answered", messages: [first] });
    expect(events.some((event) => event.type === "taken" && event.messages.includes(late))).toBe(false);
    expect((await chat.until("answered")).at(-1)).toEqual({ type: "answered", messages: [late] });
    chat.stop();
  });

  it("takes another effort without losing the conversation", async () => {
    const chat = open(rig);
    chat.say("work");
    await chat.until("turn-end");
    await chat.session.retune({ effort: "high" });
    chat.say("work");
    await chat.until("turn-end");
    await chat.session.retune({});
    chat.say("work");
    await chat.until("turn-end");
    chat.stop();
  });

  it("goes on with another model in the same conversation, and says so first", async () => {
    const chat = open(rig);
    chat.say("work");
    const [{ sessionId }] = (await chat.until("turn-end")).filter((event) => event.type === "ready");
    await chat.session.switchModel(rig.otherModel);
    chat.say("work");
    const events = await chat.until("turn-end");
    const ready = events.findIndex((event) => event.type === "ready");
    expect(events[ready]).toMatchObject({ sessionId, model: rig.otherModel });
    expect(events.slice(0, ready).filter(({ type }) => type === "text" || type === "tool")).toEqual([]);
    chat.stop();
  });

  it("keeps a running turn when the model changes", async () => {
    const chat = open(rig);
    const first = chat.say("wait");
    await chat.until("text");
    await chat.session.switchModel(rig.otherModel);
    const second = chat.say("more");
    const events: AgentEvent[] = [];
    const answered = () => events.flatMap((event) => (event.type === "answered" ? event.messages : []));
    while (answered().length < 2) events.push(...(await chat.until("answered")));
    expect(answered()).toEqual([first, second]);
    expect(events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    chat.stop();
  });

  it("resumes, and says when the conversation is gone", async () => {
    const chat = open(rig, "earlier");
    chat.say("work");
    expect(await chat.until("ready")).toContainEqual(expect.objectContaining({ type: "ready", sessionId: "earlier" }));
    chat.stop();

    const lost = open(rig, "gone");
    lost.say("work");
    await expect(lost.next()).rejects.toBeInstanceOf(ConversationGoneError);
  });
});

// Modules that need the list are needed by the providers themselves. When they import
// each other in a circle, the list has a hole that depends on what was loaded first.
describe("the list of providers", () => {
  it.each([
    ["the list itself", () => import("../../src/providers/registry.js")],
    ["Claude", () => import("../../src/providers/claude/index.js")],
    ["Codex", () => import("../../src/providers/codex/index.js")],
    ["the model servers", () => import("../../src/shared/local-model.js")],
    ["access control", () => import("../../src/shared/access.js")],
    ["sessions", () => import("../../src/sdk/session.js")],
  ])("is complete when %s is loaded first", async (_, load) => {
    vi.resetModules();
    await load();
    const { PROVIDERS: loaded } = await import("../../src/providers/registry.js");
    expect(loaded.map((provider) => provider?.id)).toEqual(["claude", "codex"]);
  });
});
