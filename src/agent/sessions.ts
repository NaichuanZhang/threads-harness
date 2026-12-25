import { nanoid } from "nanoid";
import {
  getDb,
  getSession,
  createSession,
  updateSessionActivity,
  deleteSession,
  pruneMessageHistory,
  type Session,
} from "../db/index.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TTL_HOURS = 24;

/** Archived messages are kept for 30 days by default */
const MESSAGE_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function getSessionTtlMs(): number {
  const hours = Number(process.env.SESSION_TTL_HOURS) || DEFAULT_TTL_HOURS;
  return hours * 60 * 60 * 1000;
}

// ---------------------------------------------------------------------------
// Discord key builders
// ---------------------------------------------------------------------------

function buildDiscordKey(opts: {
  threadId?: string;
  channelId: string;
  userId: string;
  isDM: boolean;
}): string {
  if (opts.threadId) return `thread:${opts.threadId}`;
  if (opts.isDM) return `dm:${opts.userId}`;
  return `channel:${opts.channelId}`;
}

// ---------------------------------------------------------------------------
// Expiry check
// ---------------------------------------------------------------------------

function isExpired(session: Session): boolean {
  return Date.now() - session.lastActive > getSessionTtlMs();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve or create a session for the given Discord context.
 *
 * Key priority: thread > DM > channel.
 */
export function resolveSession(opts: {
  threadId?: string;
  channelId: string;
  userId: string;
  guildId?: string;
  isDM: boolean;
}): Session {
  const discordKey = buildDiscordKey(opts);
  const existing = getSession(discordKey);

  if (existing) {
    if (isExpired(existing)) {
      console.log(`[sessions] Session ${existing.id} expired (key=${discordKey}), replacing`);
      // deleteSession now archives messages to message_history before removing
      deleteSession(existing.id);
    } else {
      updateSessionActivity(existing.id);
      return { ...existing, lastActive: Date.now() };
    }
  }

  const id = nanoid();
  const session = createSession({
    id,
    discordKey,
    guildId: opts.guildId,
    channelId: opts.channelId,
    userId: opts.userId,
  });
  console.log(`[sessions] Created session ${id} (key=${discordKey})`);
  return session;
}

/**
 * Delete a session and archive its messages.
 */
export function clearSession(sessionId: string): void {
  console.log(`[sessions] Clearing session ${sessionId}`);
  deleteSession(sessionId);
}

/**
 * Delete all sessions that have been inactive longer than the TTL.
 * Messages are archived to message_history before deletion.
 * Also prunes very old archived messages (30 days).
 * Returns the number of sessions deleted.
 */
export function cleanExpiredSessions(): number {
  const cutoff = Date.now() - getSessionTtlMs();
  const db = getDb();

  const expired = db
    .prepare("SELECT id FROM sessions WHERE last_active < ?")
    .all(cutoff) as { id: string }[];

  if (expired.length === 0) {
    // Still prune old archived messages periodically
    const pruned = pruneMessageHistory(MESSAGE_HISTORY_RETENTION_MS);
    if (pruned > 0) {
      console.log(`[sessions] Pruned ${pruned} old archived message(s)`);
    }
    return 0;
  }

  // deleteSession archives messages before deleting
  for (const { id } of expired) {
    deleteSession(id);
  }

  console.log(`[sessions] Cleaned ${expired.length} expired session(s) (messages archived)`);

  // Also prune very old archived messages
  const pruned = pruneMessageHistory(MESSAGE_HISTORY_RETENTION_MS);
  if (pruned > 0) {
    console.log(`[sessions] Pruned ${pruned} old archived message(s)`);
  }

  return expired.length;
}
