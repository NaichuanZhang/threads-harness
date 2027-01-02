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
import { getAppConfig, unreadConfig } from "../shared/config.js";
import { pruneQuestions } from "./questions.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TTL_HOURS = 24;

const DAY_MS = 24 * 60 * 60 * 1000;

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

/** The parts of a Discord channel, thread or DM that say what it is. */
interface Place {
  id: string;
  parentId?: string | null;
  guildId?: string | null;
  isThread?: () => boolean;
  isDMBased?: () => boolean;
  /** Of a DM: who it is with. */
  recipientId?: string | null;
}

/**
 * The session of a channel, thread or DM, for work that no message started. A DM
 * belongs to who is in it, also when the work is for someone else: what is said
 * there must not end up among that person's own messages, or the other way round.
 */
export function sessionForTarget(place: Place, startedFor: string): Session {
  const isThread = place.isThread?.() === true;
  const isDM = place.isDMBased?.() === true;
  const userId = isDM ? place.recipientId : startedFor;
  if (!userId) throw new Error("Discord did not say whose DM this is");
  return resolveSession({
    ...(isThread ? { threadId: place.id } : {}),
    channelId: (isThread && place.parentId) || place.id,
    userId,
    guildId: place.guildId ?? undefined,
    isDM,
  });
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
 * Also prunes archived messages, and questions with their answers, older than `keepMessagesDays`.
 * Returns the number of sessions deleted.
 */
export function cleanExpiredSessions(): number {
  const cutoff = Date.now() - getSessionTtlMs();
  const db = getDb();

  const expired = db
    .prepare("SELECT id FROM sessions WHERE last_active < ?")
    .all(cutoff) as { id: string }[];

  if (expired.length === 0) {
    pruneArchive();
    return 0;
  }

  // deleteSession archives messages before deleting
  for (const { id } of expired) {
    deleteSession(id);
  }

  console.log(`[sessions] Cleaned ${expired.length} expired session(s) (messages archived)`);

  pruneArchive();
  return expired.length;
}

/** Not while the config cannot be read: nobody knows then how long the operator wants to keep them. */
function pruneArchive(): void {
  if (unreadConfig()) return;
  const keep = getAppConfig().keepMessagesDays * DAY_MS;
  pruneQuestions(keep);
  const pruned = pruneMessageHistory(keep);
  if (pruned > 0) {
    console.log(`[sessions] Pruned ${pruned} old archived message(s)`);
  }
}
