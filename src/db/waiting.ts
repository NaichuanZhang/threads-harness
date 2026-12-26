// ---------------------------------------------------------------------------
// Messages the bot has taken and not answered yet
//
// A restart or a crash ends every session, and with it whatever it was working on.
// These rows are how the next start (bot/recovery.ts) knows what that was. They
// hold ids only: the text is read from Discord again.
//
// Nothing here throws. A row that could not be written costs a message at the next
// restart, which must not cost the answer now.
// ---------------------------------------------------------------------------

import { createLogger } from "../logging/logger.js";
import { getConfig, getDb } from "./index.js";

const log = createLogger("bot");

const LAST_SEEN = "last_message_seen";

export interface WaitingMessage {
  messageId: string;
  /** Where it was written. */
  channelId: string;
  /** The conversation whose agent was given it, and may have acted on it. Null: no agent has. */
  startedIn: string | null;
  /** How many restarts have brought it back already. */
  tries: number;
}

function guarded<T>(what: string, fallback: T, run: () => T): T {
  try {
    return run();
  } catch (err) {
    log.error(`Could not ${what}`, err);
    return fallback;
  }
}

/**
 * A message for the bot has arrived. Before anything slow is done with it. One that is
 * waiting already keeps what is known about its agent.
 */
export function addWaiting(message: { messageId: string; channelId: string; tries?: number }): void {
  guarded("remember a waiting message", undefined, () => {
    getDb()
      .prepare(
        `INSERT INTO waiting_messages (message_id, channel_id, tries) VALUES (?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET tries = excluded.tries`,
      )
      .run(message.messageId, message.channelId, message.tries ?? 0);
  });
}

/**
 * A slash command has started a turn, and `messageId` is what the bot posted for it.
 * That is no message to read the request from again, so it counts as started for
 * good. Does nothing for a message that is waiting already.
 */
export function addWaitingCommand(messageId: string, conversationId: string): void {
  guarded("remember a waiting command", undefined, () => {
    getDb()
      .prepare(
        "INSERT OR IGNORE INTO waiting_messages (message_id, channel_id, started_in, from_command) VALUES (?, ?, ?, 1)",
      )
      .run(messageId, conversationId, conversationId);
  });
}

/** An agent is given the message now. */
export function markStarted(messageId: string, conversationId: string): void {
  guarded("mark a message as started", undefined, () => {
    getDb().prepare("UPDATE waiting_messages SET started_in = ? WHERE message_id = ?").run(conversationId, messageId);
  });
}

/** Its agent has ended without doing anything, so the message can be given to another one. */
export function markNotStarted(messageIds: Iterable<string>): void {
  guarded("mark a message as not started", undefined, () => {
    const update = getDb().prepare("UPDATE waiting_messages SET started_in = NULL WHERE message_id = ? AND from_command = 0");
    for (const id of messageIds) update.run(id);
  });
}

/** Answered, stopped by somebody, or not for the bot after all. */
export function forgetWaiting(messageIds: Iterable<string>): void {
  guarded("forget a waiting message", undefined, () => {
    const remove = getDb().prepare("DELETE FROM waiting_messages WHERE message_id = ?");
    for (const id of messageIds) remove.run(id);
  });
}

export function listWaiting(): WaitingMessage[] {
  return guarded("read the waiting messages", [], () =>
    getDb()
      .prepare("SELECT message_id AS messageId, channel_id AS channelId, started_in AS startedIn, tries FROM waiting_messages")
      .all() as WaitingMessage[],
  );
}

/**
 * The newest message from a person that has reached the bot, in any channel. While it
 * is connected it gets every one, so what is newer was sent while it was not.
 */
export function noteSeen(messageId: string): void {
  guarded("note the last message seen", undefined, () => {
    // Ids are numbers too large for SQLite, so the longer one is the higher one.
    getDb()
      .prepare(
        `INSERT INTO config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE length(excluded.value) > length(value)
            OR (length(excluded.value) = length(value) AND excluded.value > value)`,
      )
      .run(LAST_SEEN, messageId);
  });
}

/** Undefined until the first message. */
export function lastSeen(): string | undefined {
  return guarded("read the last message seen", undefined, () => getConfig(LAST_SEEN));
}
