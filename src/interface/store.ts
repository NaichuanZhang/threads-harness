// The rows of the open lists. The rules are in open-list.ts.

import { deleteConfig, getConfig, getDb, setConfig } from "../db/index.js";
import type { OpenList } from "./open-list.js";

/** One that is empty for this long is forgotten. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The row in `config` that says that somebody stopped all apps. */
const STOPPED = "apps_stopped";

const read = (row: unknown): OpenList => JSON.parse((row as { list: string }).list) as OpenList;

export function allLists(): OpenList[] {
  return getDb().prepare("SELECT list FROM open_lists ORDER BY app, name").all().map(read);
}

export function getList({ app, name }: Pick<OpenList, "app" | "name">): OpenList | undefined {
  const row = getDb().prepare("SELECT list FROM open_lists WHERE app = ? AND name = ?").get(app, name);
  return row ? read(row) : undefined;
}

export function saveList(list: OpenList): void {
  getDb().prepare("INSERT OR REPLACE INTO open_lists (app, name, list) VALUES (?, ?, ?)").run(list.app, list.name, JSON.stringify(list));
}

export function deleteList({ app, name }: Pick<OpenList, "app" | "name">): void {
  getDb().prepare("DELETE FROM open_lists WHERE app = ? AND name = ?").run(app, name);
}

/** Not one that somebody paused: that lasts until they press Go on. */
export function pruneOpenLists(now = Date.now()): void {
  const old = allLists().filter((list) => list.items.length === 0 && !list.paused && now - list.sentAt > RETENTION_MS);
  const remove = getDb().prepare("DELETE FROM open_lists WHERE app = ? AND name = ?");
  for (const { app, name } of old) remove.run(app, name);
}

export const areAppsStopped = (): boolean => getConfig(STOPPED) !== undefined;

export function setAppsStopped(isStopped: boolean): void {
  if (isStopped) setConfig(STOPPED, String(Date.now()));
  else deleteConfig(STOPPED);
}
