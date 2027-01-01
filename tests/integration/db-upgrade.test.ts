// A database from the first release gains what /clear and the history tools
// need, from what the install already knows about its threads.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, expect, it } from "vitest";

const DIR = mkdtempSync(path.join(tmpdir(), "harness-upgrade-"));
process.env.DISCORDCLAW_DATA_DIR = DIR;

/** The tables this upgrade changes, exactly as the first release made them. */
const FIRST_RELEASE = `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, discord_key TEXT NOT NULL UNIQUE, agent_session_id TEXT, guild_id TEXT,
    channel_id TEXT, user_id TEXT, created_at INTEGER NOT NULL, last_active INTEGER NOT NULL
  );
  CREATE TABLE channel_configs (
    channel_id TEXT PRIMARY KEY, guild_id TEXT, enabled INTEGER DEFAULT 1, system_prompt TEXT,
    settings TEXT DEFAULT '{}', updated_at INTEGER NOT NULL
  );
  CREATE TABLE message_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, discord_key TEXT, channel_id TEXT, user_id TEXT,
    role TEXT NOT NULL, content TEXT NOT NULL, discord_message_id TEXT, created_at INTEGER NOT NULL, model TEXT,
    input_tokens INTEGER, output_tokens INTEGER, cache_creation_tokens INTEGER, cache_read_tokens INTEGER,
    archived_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );
`;

let db: typeof import("../../src/db/index.js");
let sdk: typeof import("../../src/sdk/session.js");

const config = (id: string) => db.getDb().prepare("SELECT * FROM channel_configs WHERE channel_id = ?").get(id) as Record<string, unknown>;
const storedSession = (id: string) => db.getChannelConfig(id)?.settings.sdkSessionId;

beforeAll(async () => {
  const old = new Database(path.join(DIR, "discordclaw.db"));
  old.exec(FIRST_RELEASE);
  const now = Date.now();
  const channel = old.prepare("INSERT INTO channel_configs (channel_id, guild_id, settings, updated_at) VALUES (?, ?, ?, ?)");
  channel.run("chan", "guild", "{}", now);
  for (const id of ["by-row", "by-archive", "by-folder"]) channel.run(id, null, JSON.stringify({ sdkSessionId: `s-${id}`, monitor: true }), now);

  // A thread's row carries the channel it was opened from…
  const session = old.prepare("INSERT INTO sessions VALUES (?, ?, NULL, ?, ?, 'u', ?, ?)");
  session.run("s1", "thread:by-row", "guild", "chan", now, now);
  // …or, once that row expired and was made again, only itself.
  session.run("s2", "thread:by-folder", "guild", "by-folder", now, now);
  const archived = old.prepare("INSERT INTO message_history (session_id, discord_key, channel_id, user_id, role, content, created_at) VALUES (?, ?, ?, 'u', 'user', ?, ?)");
  archived.run("a1", "thread:by-archive", "chan", "in the server", now);
  archived.run("a2", "thread:by-folder", "by-folder", "in the server too", now);
  archived.run("a3", "dm:u", "dm-channel", "in a DM", now);
  // Side questions came later, and without the profile of their agent.
  old.exec("CREATE TABLE side_sessions (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, parent_id TEXT, sdk_session_id TEXT, provider TEXT NOT NULL, server TEXT, model TEXT, instructions_hash TEXT, cost_usd REAL NOT NULL DEFAULT 0, used_at INTEGER NOT NULL)");
  old.prepare("INSERT INTO side_sessions (id, channel_id, provider, used_at) VALUES ('side', 'by-row', 'claude', ?)").run(now);
  old.close();
  // The folder a thread's session works in is named after both.
  mkdirSync(path.join(DIR, "sdk", "workspace", "sessions", "chan", "threads", "by-folder"), { recursive: true });

  db = await import("../../src/db/index.js");
  sdk = await import("../../src/sdk/session.js");
  db.initDb();
});

afterAll(() => {
  db.getDb().close();
  rmSync(DIR, { recursive: true, force: true });
});

it("keeps every row and setting, and can run on every boot", () => {
  const before = db.getDb().prepare("SELECT * FROM channel_configs ORDER BY channel_id").all();
  db.initDb();
  expect(db.getDb().prepare("SELECT * FROM channel_configs ORDER BY channel_id").all()).toEqual(before);
  expect(db.getChannelConfig("by-row")).toMatchObject({ enabled: true, settings: { sdkSessionId: "s-by-row", monitor: true } });
});

it("knows which channel each existing thread belongs to", () => {
  for (const id of ["by-row", "by-archive", "by-folder"]) expect(config(id).parent_id, id).toBe("chan");
  expect(config("chan").parent_id).toBeNull();
});

it("knows which server archived messages came from, and leaves DMs without one", () => {
  const rows = db.getDb().prepare("SELECT content, guild_id FROM message_history ORDER BY id").all();
  expect(rows).toEqual([
    { content: "in the server", guild_id: "guild" },
    { content: "in the server too", guild_id: "guild" },
    { content: "in a DM", guild_id: null },
  ]);
});

it("gives logged turns room for what they ran on and cost", () => {
  for (const table of ["messages", "message_history"]) {
    const columns = (db.getDb().prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>).map((c) => c.name);
    expect(columns, table).toEqual(expect.arrayContaining(["provider", "effort", "cost_usd", "duration_ms", "forked_from", "side_session"]));
  }
});

it("knows no profile for the side questions from before there were any", () => {
  const side = db.getDb().prepare("SELECT profile FROM side_sessions").all();
  expect(side).toEqual([{ profile: null }]);
});

it("so /clear in the channel reaches threads that last ran before the upgrade", async () => {
  await sdk.resetSdkSessionScope("chan");
  for (const id of ["by-row", "by-archive", "by-folder"]) expect(storedSession(id), id).toBeUndefined();
});
