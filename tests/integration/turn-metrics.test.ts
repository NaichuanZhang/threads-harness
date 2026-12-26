// What is kept of every turn: tokens, cost, model, duration. The real session and
// database code; only the Agent SDK's query() and the Discord channel are stand-ins.
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "test");
vi.stubEnv("LOCAL_LLM_BASE_URL", "http://127.0.0.1:9");

/** The CLI reports the cost of the whole conversation so far. */
let costSoFar = 0;

/** Says "wait" and "tools only" as asked, and answers everything else. */
vi.mock("@anthropic-ai/claude-agent-sdk", async (orig) => ({
  ...((await orig()) as object),
  query: ({ prompt, options }: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    let stop = () => {};
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const base = { session_id: options.resume ?? "conversation", parent_tool_use_id: null };
    const gen = (async function* () {
      for await (const { message } of prompt) {
        const said = String(message.content);
        yield { type: "system", subtype: "init", ...base, model: "claude-opus-5-5", tools: [], capabilities: [] };
        if (!said.includes("tools only")) {
          yield { type: "assistant", ...base, message: { model: "claude-opus-5-5", content: [{ type: "text", text: `answer to ${said}` }] } };
        }
        if (said.includes("wait")) await stopped;
        costSoFar += 0.25;
        yield {
          type: "result", subtype: "success", is_error: false, ...base, result: "ok", duration_ms: 1200, total_cost_usd: costSoFar,
          usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
        };
      }
    })();
    return Object.assign(gen, { interrupt: async () => void stop(), close: () => {} });
  },
}));

const { addMessage, deleteSession, getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { resolveSession, sessionForTarget } = await import("../../src/agent/sessions.js");
const { handleConversationHistoryTool } = await import("../../src/shared/conversation-history.js");
const sdk = await import("../../src/sdk/session.js");
const { setTuning } = await import("../../src/sdk/tuning.js");

let n = 0;
let thread: string;
let rowId: string;
let sent: string[];
const GUILD = "100000000000000011";
const CHANNEL = "100000000000000010";

beforeAll(() => initDb());
beforeEach(() => {
  thread = `1000000000000002${String(n++).padStart(2, "0")}`;
  sent = [];
  costSoFar = 0;
  rowId = resolveSession({ threadId: thread, channelId: CHANNEL, userId: OPERATOR, guildId: GUILD, isDM: false }).id;
});
afterEach(() => sdk.stopAllSdkSessions());
afterAll(() => vi.unstubAllEnvs());

const turns = (table = "messages") =>
  getDb().prepare(`SELECT * FROM ${table} WHERE session_id = ? AND role = 'assistant' ORDER BY id`).all(rowId) as Array<Record<string, unknown>>;

function submit(text: string) {
  const target = { id: thread, parentId: CHANNEL, guildId: GUILD, send: async (said: unknown) => ({ id: String(sent.push(String(said))), edit: async () => {} }) };
  sdk.submitToSdkSession(target as never, { text, userId: OPERATOR, userName: "sam", logSessionId: rowId });
}
async function say(text: string): Promise<void> {
  const before = turns().length;
  submit(text);
  await vi.waitFor(() => expect(turns().length).toBeGreaterThan(before), { timeout: 5000, interval: 5 });
}

it("keeps what each turn used, and its own share of the running cost", async () => {
  setTuning("effort", "high", { channelId: thread });
  await say("one");
  await say("two");
  expect(turns()).toEqual(
    ["one", "two"].map((text) => expect.objectContaining({
      content: `answer to [sam]: ${text}`, provider: "claude", model: "claude-opus-5-5", effort: "high",
      input_tokens: 10, output_tokens: 20, cache_read_tokens: 300, cache_creation_tokens: 40,
      cost_usd: 0.25, duration_ms: 1200, forked_from: null,
    })),
  );
});

it("does not count the earlier turns again after the session was closed", async () => {
  await say("one");
  await vi.waitFor(() => expect(sent.join()).toContain("📊"));
  await sdk.stopSdkSession(thread);
  await say("two");
  expect(turns().map((turn) => turn.cost_usd)).toEqual([0.25, 0.25]);
});

it("keeps an interrupted turn, once", async () => {
  submit("please wait");
  await vi.waitFor(() => expect(sent.join()).toContain("answer to"));
  await sdk.interruptSdkSession(thread);
  await vi.waitFor(() => expect(turns().some((turn) => turn.output_tokens)).toBe(true));
  expect(turns()).toEqual([expect.objectContaining({ content: "answer to [sam]: please wait", output_tokens: 20, cost_usd: 0.25 })]);
});

it("keeps a turn that said nothing, but does not show it as a message", async () => {
  await say("tools only");
  await say("two");
  expect(turns().map((turn) => turn.content)).toEqual(["", "answer to [sam]: two"]);
  const history = JSON.parse(await handleConversationHistoryTool("get_conversation_history", {}, { guildId: GUILD, channelId: thread }));
  expect(JSON.stringify(history)).toContain("answer to [sam]: two");
  expect(history.messages.every((message: { content: string }) => message.content)).toBe(true);
});

it("claims no cost for a model server, where the CLI would guess with Claude's prices", async () => {
  setChannelConfig(thread, { settings: { localModel: true } });
  await say("one");
  expect(turns()).toEqual([expect.objectContaining({ provider: "local:local", output_tokens: 20, cost_usd: null })]);
});

it("keeps it all when the conversation is archived", async () => {
  await say("one");
  const [{ id: _id, ...turn }] = turns();
  await sdk.stopSdkSession(thread);
  deleteSession(rowId);
  expect(turns("message_history")).toEqual([expect.objectContaining(turn)]);
});

it("a scheduled job is counted in the place it runs in", () => {
  const inThread = { id: thread, parentId: CHANNEL, guildId: GUILD, isThread: () => true };
  expect(sessionForTarget(inThread, OPERATOR).id).toBe(rowId); // the same as for typed messages
  const dm = sessionForTarget({ id: "100000000000000099", recipientId: OPERATOR, isDMBased: () => true }, OPERATOR);
  expect(dm).toMatchObject({ discordKey: `dm:${OPERATOR}`, channelId: "100000000000000099" });
});

it("a job that writes to someone else does not mix their DM with the one of who set it up", async () => {
  const FRIEND = "100000000000000003";
  const friendsDm = { id: "100000000000000098", recipientId: FRIEND, isDMBased: () => true };
  const job = sessionForTarget(friendsDm, "100000000000000004");
  expect(job).toMatchObject({ discordKey: `dm:${FRIEND}`, userId: FRIEND, channelId: friendsDm.id });

  const own = resolveSession({ channelId: "100000000000000097", userId: "100000000000000004", isDM: true });
  addMessage({ sessionId: own.id, role: "user", content: "just between us" });
  const theirs = await handleConversationHistoryTool("get_conversation_history", {}, { channelId: friendsDm.id, dmUserId: FRIEND });
  expect(theirs).not.toContain("just between us");
  // Better no record than one in the wrong place.
  expect(() => sessionForTarget({ id: "100000000000000096", isDMBased: () => true }, OPERATOR)).toThrow(/whose DM/);
});
