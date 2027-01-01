// Which messages of the bot were answers to members of a guest server. Agents, jobs and apps
// write under the same name, also to members, and what they say is not for everybody.

import { getDb } from "./index.js";

/** A conversation with a member that is older has more than enough new messages. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function noteGuestAnswer(messageId: string, now = Date.now()): void {
  const db = getDb();
  db.prepare("DELETE FROM guest_answers WHERE at < ?").run(now - RETENTION_MS);
  db.prepare("INSERT OR IGNORE INTO guest_answers (message_id, at) VALUES (?, ?)").run(messageId, now);
}

export const isGuestAnswer = (messageId: string): boolean =>
  getDb().prepare("SELECT 1 FROM guest_answers WHERE message_id = ?").get(messageId) !== undefined;
