// Work that no Discord message brings, on its way to the session (src/sdk/unasked-turn.ts).
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const { submitted } = vi.hoisted(() => ({ submitted: [] as Array<Record<string, any>> }));
vi.mock("../../src/sdk/session.js", () => ({ submitToSdkSession: (_target: unknown, message: object) => submitted.push(message) }));

const { getDb, initDb, setChannelConfig } = await import("../../src/db/index.js");
const { submitUnasked } = await import("../../src/sdk/unasked-turn.js");

const OPERATOR = "100000000000000001";
const PARENT = "100000000000000030";
const thread = { id: "100000000000000031", parentId: PARENT, guildId: "100000000000000020", isThread: () => true, isDMBased: () => false, send: async () => {} };
const job = { text: "report", userId: OPERATOR, userName: "cron", scheduled: true };
const rows = () => getDb().prepare("SELECT m.role, m.content, s.discord_key AS key FROM messages m JOIN sessions s ON s.id = m.session_id").all();

beforeAll(() => initDb());
beforeEach(() => {
  submitted.length = 0;
  for (const table of ["messages", "sessions", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
});

it("a job's answers are kept in the row of its thread, its own text is not", () => {
  submitUnasked(thread, job);
  expect(submitted[0]).toMatchObject({ ...job, logSessionId: expect.any(String) });
  expect(rows()).toEqual([]);
});

it("what an app says is kept too, with who said it", () => {
  submitUnasked(thread, { text: "Builds are red.", userId: OPERATOR, userName: "app ci", isFromApp: true });
  expect(submitted[0]).toMatchObject({ isFromApp: true, loggedAt: expect.any(Number) });
  expect(rows()).toEqual([{ role: "user", content: "[app ci]: Builds are red.", key: `thread:${thread.id}` }]);
});

it("is kept without an operator in the config, when there is no user to name", () => {
  submitUnasked(thread, { text: "Builds are red.", userId: "", userName: "app ci", isFromApp: true });
  expect(submitted[0]).toMatchObject({ userId: "", logSessionId: expect.any(String) });
  expect(rows()).toHaveLength(1);
});

it("runs on its own model, else on the one pinned to the thread or its channel", () => {
  submitUnasked(thread, job);
  setChannelConfig(PARENT, { settings: { threadModel: "claude-sonnet-5-5" } });
  submitUnasked(thread, job);
  submitUnasked(thread, { ...job, model: "claude-haiku-5-5" });
  expect(submitted.map(({ modelOverride }) => modelOverride)).toEqual([undefined, "claude-sonnet-5-5", "claude-haiku-5-5"]);
  expect(submitted[2]).not.toHaveProperty("model");
});

it("is done even when the row cannot be had", () => {
  submitUnasked({ ...thread, isThread: () => false, isDMBased: () => true }, job); // Discord does not say whose DM it is
  expect(submitted[0]).toMatchObject({ text: "report" });
  expect(submitted[0].logSessionId).toBeUndefined();
});
