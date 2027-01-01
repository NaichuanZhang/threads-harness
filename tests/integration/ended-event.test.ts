// The events that say a session began to work, for whom, and that it stopped, and how:
// once each time, however it ends. Of Claude only the Agent SDK's query() is a stand-in.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { HowItEnded, StartedBy } from "../../src/shared/thread-events.js";

const { claude } = vi.hoisted(() => ({ claude: { finish: () => {} } }));

vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...((await original()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: string }; uuid: string }>; options: any }) => {
    const base = { session_id: options.resume ?? "new", parent_tool_use_id: null };
    const { signal } = options.abortController;
    const result = (over: object) => ({ type: "result", subtype: "success", is_error: false, ...base, result: "ok", ...over });
    const gen = (async function* () {
      for await (const { message, uuid } of prompt) {
        if (signal.aborted) return;
        if (options.resume === "gone") {
          yield result({ subtype: "error_during_execution", is_error: true, errors: ["No conversation found"] });
          throw new Error("No conversation found");
        }
        yield { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: [] };
        yield { type: "user", ...base, message, uuid, isReplay: true };
        if (message.content.endsWith("wait")) {
          await new Promise<void>((resolve) => {
            claude.finish = resolve;
            signal.addEventListener("abort", () => resolve());
          });
          if (signal.aborted) return;
        }
        if (message.content.endsWith("crash")) throw new Error("Claude crashed");
        const isRefused = message.content.endsWith("overload");
        const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        yield result({ ...(message.content.endsWith("cost") ? { usage, total_cost_usd: 0.25, duration_ms: 5 } : {}), is_error: isRefused, result: isRefused ? "API Error: 529 Overloaded" : "ok", user_message_uuids: [uuid] });
      }
    })();
    return Object.assign(gen, { interrupt: async () => void claude.finish(), close: () => {}, applyFlagSettings: async () => {} });
  },
}));

const OPERATOR = "100000000000000001";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
vi.stubEnv("ANTHROPIC_BASE_URL", "");
vi.stubEnv("THREAD_AUTO_TITLE", "0");
vi.stubEnv("SDK_TURN_TIMEOUT_MS", "700");

const { threadEvents } = await import("../../src/shared/thread-events.js");
const { getChannelConfig, initDb, setChannelConfig } = await import("../../src/db/index.js");
const sdk = await import("../../src/sdk/index.js");
const restart = await import("../../src/restart.js");
const { getRecentLogs } = await import("../../src/logging/queries.js");

let id = 0;
let channelId = "";
let ended: HowItEnded[] = [];
let events: string[] = [];
let said: string[] = [];
const by = (from: StartedBy | undefined) => (from?.id ? `${from.kind} ${from.id}` : from?.kind);
const listen = (event: { channelId: string; how: HowItEnded; by?: StartedBy }) => {
  if (event.channelId !== channelId) return;
  ended.push(event.how);
  events.push(`ended for ${by(event.by)}: ${event.how}`);
};
const listenToStarts = (event: { channelId: string; by: StartedBy }) => void (event.channelId === channelId && events.push(`started for ${by(event.by)}`));
const listenToUse = (event: { channelId: string; figures: { costUsd: number | null } }) => void (event.channelId === channelId && events.push(`used $${event.figures.costUsd}`));

beforeAll(() => {
  initDb();
  threadEvents.on("started", listenToStarts);
  threadEvents.on("used", listenToUse);
  threadEvents.on("ended", listen);
});
beforeEach(() => {
  channelId = `thread-${++id}`;
  ended = [];
  events = [];
  said = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await sdk.stopAllSdkSessions();
});
afterAll(() => {
  threadEvents.off("started", listenToStarts);
  threadEvents.off("used", listenToUse);
  threadEvents.off("ended", listen);
});

const ask = (text: string, over: object = {}) =>
  sdk.submitToSdkSession(
    { id: channelId, send: async (text) => void said.push(String(text)) },
    { text, userId: OPERATOR, userName: "someone", ...over },
  );
const working = () => vi.waitFor(() => expect(said.join("\n")).toContain("running on"));
/** Long enough for a second one to come. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

it.each([
  ["that went well", "hello", ["done"]],
  ["whose every request was refused", "overload", ["error"]],
  ["whose agent crashed", "crash", ["error"]],
  ["that ran too long", "wait", ["limit"]],
])("a turn %s", async (_what, text, how) => {
  ask(text);
  await vi.waitFor(() => expect(ended).toEqual(how), 5_000);
  await settled();
  expect(ended).toEqual(how);
});

it("a turn that ran too long says so to people who do not see the bot's own lines", async () => {
  const data = process.env.DISCORDCLAW_DATA_DIR!;
  writeFileSync(path.join(data, "helper.md"), "You lend books.");
  writeFileSync(path.join(data, "config.json"), JSON.stringify({ profiles: { helper: { instructions: "helper.md", shell: "none", places: ["discord:100000000000000050"], people: ["100000000000000002"] } } }));
  vi.stubEnv("DISCORDCLAW_CONFIG", path.join(data, "config.json"));
  channelId = "100000000000000050";
  ask("wait");
  await vi.waitFor(() => expect(ended).toEqual(["limit"]), 5_000);
  await vi.waitFor(() => expect(said).toEqual(["Sorry, I can't answer right now. Please try again later."]));
  expect(JSON.stringify(getRecentLogs({ sinceMs: 60_000, limit: 1 }))).toContain("ran past");
  vi.stubEnv("DISCORDCLAW_CONFIG", "");
});

it("a turn that somebody interrupted, once, and the next one", async () => {
  ask("wait");
  await working();
  await sdk.interruptSdkSession(channelId);
  await settled();
  expect(ended).toEqual(["person"]);
  await sdk.interruptSdkSession(channelId); // nothing is running
  await settled();
  expect(ended).toEqual(["person"]);
  ask("hello");
  await vi.waitFor(() => expect(ended).toEqual(["person", "done"]));
});

it("a turn that ended with its session, and nothing for one that was idle", async () => {
  ask("wait");
  await working();
  await sdk.stopSdkSession(channelId);
  expect(ended).toEqual(["person"]);

  ask("hello");
  await vi.waitFor(() => expect(ended).toEqual(["person", "done"]));
  await sdk.stopSdkSession(channelId);
  expect(ended).toEqual(["person", "done"]);
});

it("a model server that is not there", async () => {
  setChannelConfig(channelId, { settings: { localModel: "missing" } });
  ask("hello");
  await vi.waitFor(() => expect(ended).toEqual(["error"]));
});

it("not for a conversation that is gone, because the work goes on in a new one", async () => {
  setChannelConfig(channelId, { settings: { sdkSessionId: "gone", provider: "claude", server: false } });
  ask("hello");
  await vi.waitFor(() => expect(said.join("\n")).toContain("couldn't resume"));
  await vi.waitFor(() => expect(ended).toEqual(["done"]));
  expect(events).toEqual([`started for person ${OPERATOR}`, `ended for person ${OPERATOR}: done`]);
  expect(getChannelConfig(channelId)?.settings.sdkSessionId).toBe("new");
});

it("not when the bot goes down: nobody knows how far it got", async () => {
  ask("wait");
  await working();
  vi.spyOn(restart, "isRestarting").mockReturnValue(true);
  await sdk.stopAllSdkSessions();
  await settled();
  expect(ended).toEqual([]);
});

it("an app with something new every moment does not keep a turn alive that hangs", async () => {
  ask("wait");
  const more = setInterval(() => ask("wake up", { isFromApp: true }), 200);
  await vi.waitFor(() => expect(ended).toContain("limit"), 2_000).finally(() => clearInterval(more));
});

it("an app does not change who the agent talks to, and a person does", async () => {
  const session = ask("hello") as unknown as { currentUserId: () => string | undefined };
  const friend = "100000000000000002";
  ask("hello", { userId: friend });
  ask("wake up", { isFromApp: true });
  expect(session.currentUserId()).toBe(friend);
  ask("hello");
  expect(session.currentUserId()).toBe(OPERATOR);
});

it("for whom: a person, an app or a schedule, and the first of them when more join in", async () => {
  const OTHER = "100000000000000002";
  vi.stubEnv("ALLOWED_USER_IDS", OTHER);
  ask("wait", { userName: "app builds", isFromApp: true });
  await working();
  ask("hello", { userId: OTHER });
  claude.finish();
  const ends = () => events.filter((event) => event.startsWith("ended"));
  await vi.waitFor(() => expect(ends()).toHaveLength(2));
  ask("hello", { scheduled: true });
  await vi.waitFor(() => expect(ends()).toHaveLength(3));
  expect(events).toEqual([
    "started for app builds", "ended for app builds: done",
    // The stand-in takes the second one only after the first turn.
    `started for person ${OTHER}`, `ended for person ${OTHER}: done`,
    "started for schedule", "ended for schedule: done",
  ]);
});

it("and what it used, before it ends", async () => {
  ask("cost");
  await vi.waitFor(() => expect(ended).toEqual(["done"]));
  expect(events).toEqual([`started for person ${OPERATOR}`, "used $0.25", `ended for person ${OPERATOR}: done`]);
});
