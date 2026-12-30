// The rows of the events. They are kept for a week, so that an app that was off can catch up.

import { randomBytes } from "node:crypto";
import { getConfig, getDb, setConfig } from "../db/index.js";
import type { Whereabouts } from "../shared/apps.js";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MOST_ROWS = 100_000;
/** Names this list of events. With another database it is another one, and old cursors mean nothing. */
const LIST = "events_list";
/** Everything up to this number is gone. */
const PRUNED = "events_pruned";

export interface StoredEvent {
  n: number;
  /** Without a place it is about all of them. */
  where: Whereabouts;
  /** For this app alone. Null: for all whose place it is. */
  app: string | null;
  /** Read by nobody but the app whose place it is, so that is the only one to parse it. */
  json: string;
}

function listId(): string {
  const known = getConfig(LIST);
  if (known) return known;
  const id = randomBytes(4).toString("hex");
  setConfig(LIST, id);
  return id;
}

export const cursorAt = (n: number): string => `${listId()}-${n}`;

/** The number in a cursor. Undefined when it is from another list, or what comes after it is not all there any more. */
export function readCursor(cursor: string): number | undefined {
  const [list, n] = cursor.split("-");
  const after = Number(n);
  if (list !== listId() || !Number.isSafeInteger(after) || after < 0 || after > lastEvent()) return undefined;
  return after < Number(getConfig(PRUNED) ?? 0) ? undefined : after;
}

export function addEvent({ id, parentId, guildId }: Whereabouts, event: object, app: string | null = null): void {
  getDb()
    .prepare("INSERT INTO app_events (place_id, parent_id, guild_id, app, at, event) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, parentId ?? null, guildId ?? null, app, Date.now(), JSON.stringify(event));
}

/** The number of the newest one there ever was. */
export function lastEvent(): number {
  const row = getDb().prepare("SELECT seq FROM sqlite_sequence WHERE name = 'app_events'").get() as { seq: number } | undefined;
  return row?.seq ?? 0;
}

type Row = { n: number; app: string | null; place_id: string; parent_id: string | null; guild_id: string | null; event: string };

/** The next ones after `n`, oldest first, of all places. */
export function eventsAfter(n: number, limit: number): StoredEvent[] {
  const rows = getDb().prepare("SELECT n, app, place_id, parent_id, guild_id, event FROM app_events WHERE n > ? ORDER BY n LIMIT ?").all(n, limit) as Row[];
  return rows.map((row) => ({ n: row.n, app: row.app, where: { id: row.place_id, parentId: row.parent_id, guildId: row.guild_id }, json: row.event }));
}

export function pruneEvents(now = Date.now()): void {
  const old = getDb().prepare("SELECT max(n) AS n FROM app_events WHERE at < ?").get(now - RETENTION_MS) as { n: number | null };
  const upTo = Math.max(old.n ?? 0, lastEvent() - MOST_ROWS);
  if (upTo <= 0) return;
  getDb().prepare("DELETE FROM app_events WHERE n <= ?").run(upTo);
  setConfig(PRUNED, String(Math.max(upTo, Number(getConfig(PRUNED) ?? 0))));
}
