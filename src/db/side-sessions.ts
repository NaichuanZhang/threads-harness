// ---------------------------------------------------------------------------
// Side questions (`. btw`), and which Discord messages belong to them
//
// A side question has a conversation of its own, next to the one of its thread. A
// reply to any of its messages goes on with it, also after a restart, so both are
// kept here. A message that is not in here is for the thread's own session.
// ---------------------------------------------------------------------------

import { getDb } from "./index.js";

/** As long as Claude's CLI keeps a conversation. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface SideSession {
  id: string;
  /** The thread, DM or channel it was asked in. */
  channelId: string;
  parentId: string | null;
  /** The agent's own id for the conversation. Null until the question is in it. */
  sdkSessionId: string | null;
  provider: string;
  /** The model server it runs on. Null for the provider's own connection. */
  server: string | null;
  model: string | null;
  /** Fingerprint of the instructions it was given. */
  instructionsHash: string | null;
  /** The profile of its agent. Null: it can do everything. */
  profile: string | null;
  /** The running total its agent reported last. */
  costUsd: number;
}

const COLUMNS = `
  s.id, s.channel_id AS channelId, s.parent_id AS parentId, s.sdk_session_id AS sdkSessionId, s.provider, s.server,
  s.model, s.instructions_hash AS instructionsHash, s.profile, s.cost_usd AS costUsd`;

/** Add one, or keep what has changed about it. */
export function saveSideSession(one: SideSession): void {
  getDb()
    .prepare(
      `INSERT INTO side_sessions (id, channel_id, parent_id, sdk_session_id, provider, server, model, instructions_hash, profile, cost_usd, used_at)
       VALUES (@id, @channelId, @parentId, @sdkSessionId, @provider, @server, @model, @instructionsHash, @profile, @costUsd, @now)
       ON CONFLICT(id) DO UPDATE SET sdk_session_id = excluded.sdk_session_id, model = excluded.model,
         instructions_hash = excluded.instructions_hash, cost_usd = excluded.cost_usd, used_at = excluded.used_at`,
    )
    .run({ ...one, now: Date.now() });
}

/** This message belongs to it. One that a restart brought back may have belonged to another. */
export function addSideMessage(messageId: string, sideId: string): void {
  // Nothing to add to after a /clear, which has just removed it.
  getDb()
    .prepare("INSERT OR REPLACE INTO side_messages (message_id, side_id) SELECT ?, id FROM side_sessions WHERE id = ?")
    .run(messageId, sideId);
}

/** The side question a message belongs to. */
export function sideSessionOf(messageId: string): SideSession | undefined {
  return getDb()
    .prepare(`SELECT ${COLUMNS} FROM side_messages m JOIN side_sessions s ON s.id = m.side_id WHERE m.message_id = ?`)
    .get(messageId) as SideSession | undefined;
}

/** It, as it is now. Undefined after a /clear. */
export function getSideSession(id: string): SideSession | undefined {
  return getDb().prepare(`SELECT ${COLUMNS} FROM side_sessions s WHERE s.id = ?`).get(id) as SideSession | undefined;
}

export function forgetSideSession(id: string): void {
  getDb().prepare("DELETE FROM side_sessions WHERE id = ?").run(id);
}

/** Forget those of a channel, thread or DM, and of the threads below it. */
export function forgetSideSessionsUnder(channelId: string): void {
  getDb().prepare("DELETE FROM side_sessions WHERE channel_id = ? OR parent_id = ?").run(channelId, channelId);
}

export function pruneSideSessions(maxAgeMs = RETENTION_MS): number {
  return getDb().prepare("DELETE FROM side_sessions WHERE used_at < ?").run(Date.now() - maxAgeMs).changes;
}
