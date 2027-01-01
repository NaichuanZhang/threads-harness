import { describe, expect, it } from "vitest";
import { CodexEvents, codexPlanUsage, describeItem, plainCommand } from "../../src/providers/codex/events.js";
import type { AgentEvent } from "../../src/providers/types.js";
import { formatPlanUsage } from "../../src/sdk/plan-usage.js";

const THREAD = "thread-1";
const make = () => new CodexEvents(THREAD);
const QUIET: AgentEvent[] = [{ type: "activity" }];
const note = (method: string, params: Record<string, unknown> = {}) => ({ method, params: { threadId: THREAD, ...params } });
const startTurn = (events: CodexEvents) => events.translate(note("turn/started", { turn: { id: "t1" } }));

describe("Codex items as tools", () => {
  it("shows the command itself, not the shell around it", () => {
    expect(plainCommand("/bin/zsh -lc 'npm test'")).toBe("npm test");
    expect(plainCommand('/bin/bash -c "ls -la"')).toBe("ls -la");
    expect(plainCommand("git status")).toBe("git status");
  });

  it("names tools the way the rest of the bot does", () => {
    const command = (commandActions: object[]) => describeItem({ type: "commandExecution", command: "/bin/sh -c 'x `y`'", commandActions });
    expect(command([{ type: "unknown" }])).toEqual({ name: "Bash", input: { command: "x `y`", description: "Running `x 'y'`" } });
    expect(command([{ type: "read", path: "/a/b.ts" }])).toEqual({ name: "Read", input: { file_path: "/a/b.ts" } });
    expect(command([{ type: "search", query: "foo" }])?.name).toBe("Grep");
    expect(describeItem({ type: "fileChange", changes: [{ path: "/a.ts" }] })).toEqual({ name: "Edit", input: { file_path: "/a.ts" } });
    const moved = { path: "/b.ts", kind: { type: "update", move_path: "/c.ts" } };
    expect(describeItem({ type: "fileChange", changes: [{ path: "/a.ts" }, moved, {}] })).toEqual({
      name: "Edit",
      input: { file_path: "/a.ts", file_paths: ["/a.ts", "/b.ts", "/c.ts"] },
    });
    expect(describeItem({ type: "mcpToolCall", server: "discordclaw", tool: "ask_user", arguments: { q: 1 } })).toEqual({
      name: "mcp__discordclaw__ask_user",
      input: { q: 1 },
    });
    expect(describeItem({ type: "reasoning" })).toBeUndefined();
  });

  it("reports a tool only when it failed", () => {
    const events = make();
    const done = (item: object) => events.translate(note("item/completed", { item }));
    expect(done({ type: "commandExecution", id: "c", status: "completed", command: "ls" })).toEqual(QUIET);
    expect(done({ type: "commandExecution", id: "c", status: "failed", command: "ls", exitCode: 2 })).toEqual([
      { type: "tool-failed", id: "c", detail: "exit code 2" },
    ]);
  });
});

describe("a Codex turn", () => {
  const usage = (total: number, input: number) =>
    note("thread/tokenUsage/updated", {
      tokenUsage: { total: { totalTokens: total }, last: { totalTokens: input + 5, inputTokens: input, cachedInputTokens: 40, outputTokens: 5 }, modelContextWindow: 1000 },
    });

  it("adds up its requests, and leaves out history and repeats", () => {
    const events = make();
    events.translate(usage(500, 500)); // sent when a conversation is resumed
    startTurn(events);
    events.translate(usage(600, 100));
    events.translate(usage(600, 100));
    events.translate(usage(720, 120));
    const [result] = events.translate(note("turn/completed", { turn: { id: "t1", status: "completed", durationMs: 9 } }));
    expect(result).toMatchObject({
      type: "turn-end",
      error: undefined,
      usage: { inputTokens: 140, cacheReadTokens: 80, outputTokens: 10, durationMs: 9 },
    });
    expect(events.activeTurn).toBeUndefined();
    expect(events.context).toEqual({ used: 125, window: 1000 });
  });

  it("reports that the conversation was summarised, with how full it was before", () => {
    const events = make();
    startTurn(events);
    events.translate(usage(600, 795));
    const item = { type: "contextCompaction", id: "c1" };
    expect(events.translate(note("item/started", { item }))).toEqual(QUIET);
    // Codex counts the summary's own request and the new size before it says that it is done.
    events.translate(usage(900, 295));
    events.translate(usage(900, 95));
    expect(events.translate(note("item/completed", { item }))).toEqual([{ type: "compacted", before: 800, after: 100 }]);
  });

  it("says how to sign in again when the login is gone", () => {
    const events = make();
    startTurn(events);
    const turn = { id: "t1", status: "failed", error: { message: "Expired.", codexErrorInfo: "unauthorized" } };
    const [result] = events.translate(note("turn/completed", { turn }));
    expect(result).toMatchObject({ type: "turn-end", error: expect.stringContaining("codex:setup") });
  });

  it("does not say so on a model server, where there is no login", () => {
    const events = new CodexEvents(THREAD, { hasSignIn: false });
    startTurn(events);
    const turn = { id: "t1", status: "failed", error: { message: "Bad key.", codexErrorInfo: "unauthorized" } };
    expect(events.translate(note("turn/completed", { turn }))).toMatchObject([{ type: "turn-end", error: "Bad key." }]);
  });

  it("takes plan limits only from the account it is signed in with, not from a model server", () => {
    const limits = { method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 7, windowDurationMins: 300 } } } };
    expect(make().translate(limits)).toMatchObject([{ type: "plan-usage" }]);
    expect(new CodexEvents(THREAD, { hasSignIn: false }).translate(limits)).toEqual(QUIET);
  });

  it("says why it tries a request again, and whether there was a connection at all", () => {
    const events = make();
    const failed = (codexErrorInfo: unknown, more: object = {}) => events.translate(note("error", { willRetry: true, error: { message: "stream error", codexErrorInfo }, ...more }));
    expect(failed("serverOverloaded")).toEqual([{ type: "retrying", problem: "stream error" }]);
    expect(failed({ responseStreamConnectionFailed: { httpStatusCode: 503 } })).toEqual([{ type: "retrying", problem: "stream error" }]);
    expect(failed({ httpConnectionFailed: { httpStatusCode: null } })).toEqual([{ type: "retrying", problem: "stream error", isUnreachable: true }]);
    const offline = { message: "Reconnecting... waiting for network", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } }, additionalDetails: "Connection failed: error sending request" };
    expect(failed(null, { error: offline })).toEqual([{ type: "retrying", problem: "Connection failed: error sending request", isUnreachable: true }]);
    expect(failed("other", { willRetry: false })).toEqual(QUIET); // the turn ends with it
  });

  it("ignores threads that are not its own", () => {
    const events = make();
    startTurn(events);
    expect(events.translate({ method: "turn/completed", params: { threadId: "other", turn: { id: "x", status: "completed" } } })).toEqual(QUIET);
    expect(events.activeTurn).toBe("t1");
  });
});

describe("Codex subagents", () => {
  it("shows the files one edits, and when that failed", () => {
    const events = make();
    const item = { type: "fileChange", id: "f1", changes: [{ path: "/a.ts" }] };
    const from = (method: string, more: object = {}) => events.translate({ method, params: { threadId: "agent-1", item: { ...item, ...more } } });
    expect(from("item/started")).toEqual(QUIET); // nobody this conversation knows
    events.translate(note("item/completed", { item: { type: "subAgentActivity", kind: "started", agentThreadId: "agent-1", agentPath: "/root/fix" } }));
    expect(from("item/started")).toEqual([{ type: "tool", id: "f1", name: "Edit", input: { file_path: "/a.ts" } }]);
    expect(from("item/completed", { status: "completed" })).toEqual(QUIET);
    expect(from("item/completed", { status: "failed" })).toEqual([{ type: "tool-failed", id: "f1", detail: "" }]);
    expect(events.translate({ method: "item/started", params: { threadId: "agent-1", item: { type: "commandExecution", id: "c", command: "ls" } } })).toEqual(QUIET);
  });

  const activity = (kind: string, threadId = THREAD, agent = "agent-1", path = "/root/check_tests") =>
    ({ method: "item/completed", params: { threadId, item: { type: "subAgentActivity", kind, agentThreadId: agent, agentPath: path } } });

  it("puts each one on the board once, nested ones too, and takes it off when done", () => {
    const events = make();
    const [started] = events.translate(activity("started"));
    expect(started).toMatchObject({ type: "subagent", event: { kind: "started", taskId: "agent-1", description: "check tests", spawnDepth: 1 } });
    expect(events.translate(activity("started"))).toEqual(QUIET);

    const [nested] = events.translate(activity("started", "agent-1", "agent-2", "/root/check_tests/lint"));
    expect(nested).toMatchObject({ event: { taskId: "agent-2", spawnDepth: 2 } });

    events.translate({ method: "turn/started", params: { threadId: "agent-1", turn: { id: "a1" } } });
    expect(events.agentTurn("agent-1")).toBe("a1");
    const [done] = events.translate({ method: "turn/completed", params: { threadId: "agent-1", turn: { id: "a1", status: "completed" } } });
    expect(done).toMatchObject({ event: { kind: "notification", taskId: "agent-1", status: "completed" } });
    expect(events.translate(activity("completed"))).toEqual(QUIET);
  });

  it("reads the tool-call form older models use", () => {
    const events = make();
    const call = (item: object) => events.translate(note("item/completed", { item: { type: "collabAgentToolCall", id: "c", ...item } }));
    const [started] = call({ tool: "spawnAgent", status: "completed", receiverThreadIds: ["agent-9"], prompt: "Check it\nand more" });
    expect(started).toMatchObject({ event: { taskId: "agent-9", description: "Check it" } });
    const [done] = call({ tool: "wait", status: "completed", agentsStates: { "agent-9": { status: "errored", message: "no" } } });
    expect(done).toMatchObject({ event: { taskId: "agent-9", status: "failed", summary: "no" } });
  });
});

describe("ChatGPT plan limits", () => {
  it("names the windows by their length", () => {
    const limits = { primary: { usedPercent: 41.6, windowDurationMins: 300 }, secondary: { usedPercent: 18, windowDurationMins: 10080 } };
    expect(formatPlanUsage(codexPlanUsage(limits))).toBe("plan 5h 42%, week 18%");
    expect(formatPlanUsage(codexPlanUsage({ primary: null, secondary: null }))).toBe("plan");
  });
});
