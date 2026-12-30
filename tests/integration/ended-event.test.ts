// The event that says a session stopped working, and how: once each time, however it
// ends. Of Claude only the Agent SDK's query() is a stand-in.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { HowItEnded } from "../../src/shared/thread-events.js";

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
        yield result({ is_error: isRefused, result: isRefused ? "API Error: 529 Overloaded" : "ok", user_message_uuids: [uuid] });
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

let id = 0;
let channelId = "";
let ended: HowItEnded[] = [];
let said: string[] = [];
const listen = (event: { channelId: string; how: HowItEnded }) => void (event.channelId === channelId && ended.push(event.how));

beforeAll(() => {
  initDb();
  threadEvents.on("ended", listen);
});
beforeEach(() => {
  channelId = `thread-${++id}`;
  ended = [];
  said = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await sdk.stopAllSdkSessions();
});
afterAll(() => threadEvents.off("ended", listen));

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
