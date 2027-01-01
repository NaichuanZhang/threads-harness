// ---------------------------------------------------------------------------
// Columns added to existing tables after the first release.
//
// `CREATE TABLE IF NOT EXISTS` leaves a table that is already there alone, so an
// existing install gets its new columns here, filled from what it already knows.
// Called by initDb() on every boot; does nothing once the columns exist.
// ---------------------------------------------------------------------------

import type Database from "better-sqlite3";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SDK_SESSIONS_DIR } from "../sdk/session-dirs.js";

const THREAD_KEY = "thread:";

function hasColumn(d: Database.Database, table: string, column: string): boolean {
  return d.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
}

/** Each thread with the channel above it, from the folders sessions work in: `<parent>/threads/<thread>`. */
function threadFolders(): Array<{ thread: string; parent: string }> {
  try {
    if (!existsSync(SDK_SESSIONS_DIR)) return [];
    return readdirSync(SDK_SESSIONS_DIR).flatMap((parent) => {
      const threads = join(SDK_SESSIONS_DIR, parent, "threads");
      return existsSync(threads) ? readdirSync(threads).map((thread) => ({ thread, parent })) : [];
    });
  } catch (err) {
    // The bot must still start. What is missed here is filled in when the thread is next used.
    console.error("[db] could not read the session folders:", err instanceof Error ? err.message : err);
    return [];
  }
}

/** Give every known thread its parent channel, so /clear in the channel reaches it. */
function fillThreadParents(d: Database.Database): void {
  // A row made when the thread was opened holds the parent channel; one made later holds the thread itself.
  const rows = d.prepare(`
    SELECT substr(discord_key, ${THREAD_KEY.length + 1}) AS thread, channel_id AS parent
    FROM (SELECT discord_key, channel_id FROM sessions UNION SELECT discord_key, channel_id FROM message_history)
    WHERE discord_key LIKE '${THREAD_KEY}%' AND channel_id <> substr(discord_key, ${THREAD_KEY.length + 1})
  `).all() as Array<{ thread: string; parent: string }>;

  const fill = d.prepare("UPDATE channel_configs SET parent_id = ? WHERE channel_id = ? AND parent_id IS NULL");
  for (const { thread, parent } of [...rows, ...threadFolders()]) fill.run(parent, thread);
}

/**
 * Give archived messages their server. One that cannot be placed keeps none,
 * which hides it from every server and leaves it to the operator's full search.
 */
function fillArchiveGuilds(d: Database.Database): void {
  const known = d.prepare(`
    SELECT channel_id AS id, guild_id AS guild FROM channel_configs
    UNION SELECT parent_id, guild_id FROM channel_configs
    UNION SELECT channel_id, guild_id FROM sessions
    UNION SELECT substr(discord_key, ${THREAD_KEY.length + 1}), guild_id FROM sessions WHERE discord_key LIKE '${THREAD_KEY}%'
  `).all() as Array<{ id: string | null; guild: string | null }>;
  const guildOf = new Map(known.filter((row) => row.id && row.guild).map((row) => [row.id, row.guild]));
  const parentOf = new Map(
    (d.prepare("SELECT channel_id AS id, parent_id AS parent FROM channel_configs").all() as Array<{ id: string; parent: string | null }>)
      .map((row) => [row.id, row.parent]),
  );

  const places = d.prepare(
    "SELECT DISTINCT discord_key AS key, channel_id AS channel FROM message_history WHERE channel_id IS NOT NULL",
  ).all() as Array<{ key: string | null; channel: string }>;
  // A channel is in one server, so one update per channel is enough, and it has an index.
  const guilds = new Map(
    places.flatMap(({ key, channel }) => {
      const thread = key?.startsWith(THREAD_KEY) ? key.slice(THREAD_KEY.length) : channel;
      const guild = [channel, thread, parentOf.get(thread)].map((id) => guildOf.get(id ?? null)).find(Boolean);
      return guild ? [[channel, guild] as const] : [];
    }),
  );

  const fill = d.prepare("UPDATE message_history SET guild_id = ? WHERE channel_id = ?");
  for (const [channel, guild] of guilds) fill.run(guild, channel);
}

/** What a turn ran on, what it cost and what it belongs to, next to its token counts. Older rows keep NULL. */
const TURN_COLUMNS = [
  ["provider", "TEXT"],
  ["effort", "TEXT"],
  ["cost_usd", "REAL"],
  ["duration_ms", "INTEGER"],
  ["forked_from", "TEXT"],
  ["side_session", "TEXT"],
] as const;
const TURN_TABLES = ["messages", "message_history"] as const;

export function upgradeTables(d: Database.Database): void {
  const missing = (table: string, column: string) => !hasColumn(d, table, column);
  if (
    !missing("channel_configs", "parent_id") &&
    !missing("channel_configs", "cleared_at") &&
    !missing("message_history", "guild_id") &&
    !missing("side_sessions", "profile") &&
    !missing("app_places", "keep_open") &&
    TURN_TABLES.every((table) => TURN_COLUMNS.every(([column]) => !missing(table, column)))
  ) return;

  // All or nothing: a column without its values would never be filled later.
  d.transaction(() => {
    if (missing("channel_configs", "cleared_at")) d.exec("ALTER TABLE channel_configs ADD COLUMN cleared_at INTEGER");
    if (missing("channel_configs", "parent_id")) {
      d.exec("ALTER TABLE channel_configs ADD COLUMN parent_id TEXT");
      fillThreadParents(d);
    }
    if (missing("message_history", "guild_id")) {
      d.exec("ALTER TABLE message_history ADD COLUMN guild_id TEXT");
      fillArchiveGuilds(d);
    }
    // Those from before had none.
    if (missing("side_sessions", "profile")) d.exec("ALTER TABLE side_sessions ADD COLUMN profile TEXT");
    if (missing("app_places", "keep_open")) d.exec("ALTER TABLE app_places ADD COLUMN keep_open TEXT NOT NULL DEFAULT '[]'");
    for (const table of TURN_TABLES) {
      for (const [column, type] of TURN_COLUMNS) {
        if (missing(table, column)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
  }).immediate();
}
