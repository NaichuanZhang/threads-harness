// Reads and prunes the two log tables. Writing is in logger.ts.

import { getDb } from "../db/index.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LogRow {
  level: string;
  category: string;
  message: string;
  /** Errors only: the stack, or the text that was logged with it. */
  stack: string | null;
  createdAt: number;
}

/** Newest first. Errors only, unless `all` adds the application log. */
export function getRecentLogs(opts: { sinceMs: number; limit: number; all?: boolean }): LogRow[] {
  const errors = "SELECT level, category, message, stack, created_at FROM error_log WHERE created_at > @since";
  const app = "SELECT level, category, message, NULL AS stack, created_at FROM application_log WHERE created_at > @since";
  const rows = getDb()
    .prepare(`${opts.all ? `${errors} UNION ALL ${app}` : errors} ORDER BY created_at DESC LIMIT @limit`)
    .all({ since: Date.now() - opts.sinceMs, limit: opts.limit }) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    level: String(row.level),
    category: String(row.category),
    message: String(row.message),
    stack: row.stack === null ? null : String(row.stack),
    createdAt: Number(row.created_at),
  }));
}

/** Drop old rows: 7 days for the application log, 30 days for errors. */
export function pruneLogs(): { appPruned: number; errorPruned: number } {
  const drop = (table: "application_log" | "error_log", keepMs: number) =>
    getDb().prepare(`DELETE FROM ${table} WHERE created_at < ?`).run(Date.now() - keepMs).changes;
  return { appPruned: drop("application_log", 7 * DAY_MS), errorPruned: drop("error_log", 30 * DAY_MS) };
}
