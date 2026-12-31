// ---------------------------------------------------------------------------
// Which thread edited which file
//
// One row per edit and file, written when a session's agent calls an edit tool
// (sdk/file-edits.ts). Only paths are kept, not what changed. An edit before a
// /clear is hidden like the messages before it.
// ---------------------------------------------------------------------------

import { getDb, inContext, scopeParams, type ConversationScope } from "./index.js";

const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const KEPT_ROWS = 10_000;

export interface FileEditor {
  id: string;
  parentId: string | null;
  edits: number;
  /** When (ms) the last one was. */
  lastEdit: number;
}

export function recordFileEdit(edit: {
  channelId: string;
  parentId?: string | null;
  guildId?: string | null;
  paths: string[];
  /** The tool call, to take the edit back when it fails. */
  toolId?: string;
  at?: number;
}): void {
  const d = getDb();
  const add = d.prepare("INSERT INTO file_edits (channel_id, parent_id, guild_id, path, tool_id, edited_at) VALUES (?, ?, ?, ?, ?, ?)");
  const at = edit.at ?? Date.now();
  d.transaction(() => {
    for (const path of edit.paths) add.run(edit.channelId, edit.parentId ?? null, edit.guildId ?? null, path, edit.toolId ?? null, at);
  })();
}

/** The edit did not happen after all. */
export function forgetFileEdit(channelId: string, toolId: string): void {
  getDb().prepare("DELETE FROM file_edits WHERE channel_id = ? AND tool_id = ?").run(channelId, toolId);
}

/** Who edited a file, the last one first. The thread that asks counts, wherever it is. */
export function findFileEditors(opts: { path: string; scope: ConversationScope; parentId?: string; self: string }): FileEditor[] {
  return getDb()
    .prepare(
      `SELECT e.channel_id AS id, COALESCE(own.parent_id, e.parent_id) AS parentId, COUNT(*) AS edits, MAX(e.edited_at) AS lastEdit
       FROM file_edits e
       LEFT JOIN channel_configs own ON own.channel_id = e.channel_id
       LEFT JOIN channel_configs parent ON parent.channel_id = COALESCE(own.parent_id, e.parent_id)
       WHERE e.path = @path
         AND (e.channel_id = @self OR (
           (@all = 1 OR e.guild_id = @guildId OR e.channel_id = @channelId
            OR ${inContext("e.channel_id", "COALESCE(own.parent_id, e.parent_id)", "e.guild_id")})
           AND (@parentId IS NULL OR COALESCE(own.parent_id, e.parent_id) = @parentId)))
         AND e.edited_at > MAX(COALESCE(own.cleared_at, 0), COALESCE(parent.cleared_at, 0))
       GROUP BY e.channel_id ORDER BY lastEdit DESC, MAX(e.id) DESC`,
    )
    .all({ ...scopeParams(opts.scope), path: opts.path, parentId: opts.parentId ?? null, self: opts.self }) as FileEditor[];
}

/** Drop what is older than 30 days, and all but the newest rows. */
export function pruneFileEdits(now = Date.now(), keep = KEPT_ROWS): number {
  return getDb()
    .prepare("DELETE FROM file_edits WHERE edited_at < ? OR id NOT IN (SELECT id FROM file_edits ORDER BY edited_at DESC, id DESC LIMIT ?)")
    .run(now - KEPT_MS, keep).changes;
}
