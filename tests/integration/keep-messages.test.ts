// How long the archive keeps messages: `keepMessagesDays` in data/config.json.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanExpiredSessions } from "../../src/agent/sessions.js";
import { getDb, initDb } from "../../src/db/index.js";
import { parseAppConfig, resetAppConfigCache } from "../../src/shared/config.js";

const DAY = 24 * 60 * 60 * 1000;
let folder: string;

const config = (text: string): void => {
  writeFileSync(path.join(folder, "config.json"), text);
  resetAppConfigCache();
};
/** The ages, in days, of what is still in the archive after a cleanup. */
function keptOf(...ages: number[]): number[] {
  const now = Date.now();
  const add = getDb().prepare("INSERT INTO message_history (session_id, role, content, created_at, archived_at) VALUES ('s', 'user', ?, ?, ?)");
  for (const age of ages) add.run(String(age), now - age * DAY, now);
  cleanExpiredSessions();
  return (getDb().prepare("SELECT content FROM message_history ORDER BY created_at DESC").all() as Array<{ content: string }>).map((row) => Number(row.content));
}

beforeEach(() => {
  initDb();
  getDb().exec("DELETE FROM message_history");
  folder = mkdtempSync(path.join(tmpdir(), "harness-keep-"));
  vi.stubEnv("DISCORDCLAW_CONFIG", path.join(folder, "config.json"));
  resetAppConfigCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetAppConfigCache();
  rmSync(folder, { recursive: true, force: true });
});

describe("keepMessagesDays", () => {
  it("is 30 days when nobody has set it, with and without a config file", () => {
    expect(keptOf(1, 29, 31, 400)).toEqual([1, 29]);
    config("{}");
    expect(keptOf(31)).toEqual([1, 29]);
  });

  it("counts for questions and their answers too, but not for one that waits", () => {
    const db = getDb();
    db.exec("DELETE FROM agent_questions");
    const add = db.prepare("INSERT INTO agent_questions (id, channel_id, question, answer, status, created_at) VALUES (?, 'c', 'Which one?', 'this', ?, ?)");
    for (const [id, status, age] of [["new", "answered", 1], ["old", "answered", 31], ["waits", "pending", 31]] as const) add.run(id, status, Date.now() - age * DAY);
    cleanExpiredSessions();
    expect(db.prepare("SELECT id FROM agent_questions ORDER BY id").pluck().all()).toEqual(["new", "waits"]);
  });

  it("keeps messages for as long as it says, and a change counts from the next cleanup on", () => {
    config('{"keepMessagesDays": 3650}');
    expect(keptOf(1, 31, 400)).toEqual([1, 31, 400]);
    config('{"keepMessagesDays": 100}');
    expect(keptOf()).toEqual([1, 31]);
  });

  it("deletes nothing while the config cannot be read since the start", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    config('{"keepMessagesDays": 3650,}');
    expect(keptOf(1, 400)).toEqual([1, 400]);
  });

  it.each([0, -1, 1.5, "30"])("refuses %j", (value) => {
    expect(() => parseAppConfig({ keepMessagesDays: value })).toThrow();
  });
});
