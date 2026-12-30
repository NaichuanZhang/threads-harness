// Who an agent may put a question to. Only the person who was asked can type the answer, so
// somebody the bot does not listen to could never give one, and the agent would wait for nothing.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { findLiveQuestionForMessage, liveQuestionCount, resolveQuestion } from "../../src/agent/questions.js";
import { setDiscordClient } from "../../src/agent/tools.js";
import { initDb } from "../../src/db/index.js";
import { createBridgeMcpServer } from "../../src/sdk/bridge.js";
import { resetAppConfigCache } from "../../src/shared/config.js";
import { DATA_DIR } from "../../src/shared/paths.js";

const OPERATOR = "100000000000000001", ALLOWED = "100000000000000002", GUEST = "100000000000000003", STRANGER = "100000000000000004";
const CHANNEL = "100000000000000050", THREAD = "100000000000000051", DESK = "100000000000000052";

vi.stubEnv("DISCORDCLAW_CONFIG", path.join(DATA_DIR, "config.json"));
vi.stubEnv("ANTHROPIC_API_KEY", "test-key"); // else only the operator may use the bot
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS"]) vi.stubEnv(name, undefined);

let posted: Array<{ content?: string }>;

beforeEach(() => {
  initDb();
  posted = [];
  const desk = { instructions: "desk.md", shell: "none", places: [`discord:${DESK}`], people: [GUEST] };
  writeFileSync(path.join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR, allowedUserIds: [ALLOWED] }, profiles: { desk } }));
  resetAppConfigCache();
  const send = async (message: { content?: string }) => (posted.push(message), { id: "100000000000000900", edit: async () => {} });
  setDiscordClient({ channels: { fetch: async () => ({ send, isThread: () => true, parentId: CHANNEL }) } });
});

type Ask = { _registeredTools: Record<string, { handler: (input: object, extra: object) => Promise<{ content: Array<{ text: string }> }> }> };

/** What the agent hears back from ask_user in a thread where the operator is talking to it. */
async function ask(input: object, channelId = THREAD, getUserId = () => OPERATOR): Promise<Record<string, unknown>> {
  const tools = (createBridgeMcpServer({ channelId, getUserId }).instance as unknown as Ask)._registeredTools;
  const { content } = await tools.ask_user!.handler({ question: "Open it?", wait_seconds: 5, ...input }, {});
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

/** Asks, and lets this person type the answer. */
async function answeredBy(userId: string, input: object, channelId = THREAD): Promise<unknown> {
  const answer = ask(input, channelId);
  const asked = await vi.waitFor(() => {
    const live = findLiveQuestionForMessage(channelId, userId);
    if (!live) throw new Error("not asked yet");
    return live;
  });
  resolveQuestion(asked.id, "Yes", "message");
  return (await answer).answer;
}

it("refuses a person the bot does not listen to, at once and without a card", async () => {
  const { error } = await ask({ user_id: STRANGER });
  expect(error).toMatch(/cannot answer/);
  expect(error).toMatch(/leave out user_id/i);
  expect(posted).toEqual([]);
  expect(liveQuestionCount()).toBe(0);
});

it("refuses what is no id, which nobody could answer either", async () => {
  expect((await ask({ user_id: `<@${OPERATOR}>` })).error).toMatch(/cannot answer/);
});

it("asks whoever is talking to it when nobody is named", async () => {
  expect(await answeredBy(OPERATOR, {})).toBe("Yes");
  expect(posted[0]!.content).toBe(`<@${OPERATOR}>`);
});

it("asks somebody else who may use the bot", async () => {
  expect(await answeredBy(ALLOWED, { user_id: ALLOWED })).toBe("Yes");
});

it("asks a guest only where a profile lets them write", async () => {
  expect(await answeredBy(GUEST, { user_id: GUEST }, DESK)).toBe("Yes");
  expect((await ask({ user_id: GUEST })).error).toMatch(/cannot answer/);
});
