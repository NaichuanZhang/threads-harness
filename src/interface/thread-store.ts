// The rows of the threads that apps have opened.

import { getDb } from "../db/index.js";

/**
 * making   asked of Discord, and nobody knows yet whether it is there
 * there    it is
 * failed   it is not
 * deleted  it was, and somebody has deleted it
 */
export type ThreadState = "making" | "there" | "failed" | "deleted";

export interface AppThread {
  readonly app: string;
  /** The app's own id for it. */
  readonly id: string;
  /** The channel it is in. */
  readonly channelId: string;
  readonly name: string;
  readonly state: ThreadState;
  readonly threadId: string | null;
  /** When Discord was asked for it. */
  readonly at: number;
}

type Row = { app: string; id: string; place_id: string; name: string; state: ThreadState; thread_id: string | null; at: number };

export function getThread(app: string, id: string): AppThread | undefined {
  const row = getDb().prepare("SELECT * FROM app_threads WHERE app = ? AND id = ?").get(app, id) as Row | undefined;
  if (!row) return undefined;
  const { place_id: channelId, thread_id: threadId, ...rest } = row;
  return { ...rest, channelId, threadId };
}

export function saveThread(thread: AppThread): AppThread {
  const { app, id, channelId, name, state, threadId, at } = thread;
  getDb()
    .prepare("INSERT OR REPLACE INTO app_threads (app, id, place_id, name, state, thread_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(app, id, channelId, name, state, threadId, at);
  return thread;
}

/** Is this one on record already, also as the thread of a message? Then it is not the one whose receipt got lost. */
export const isOnRecord = (threadId: string): boolean =>
  getDb().prepare("SELECT 1 FROM app_threads WHERE thread_id = @id UNION ALL SELECT 1 FROM app_messages WHERE thread_id = @id").get({ id: threadId }) !== undefined;

export const noteThreadDeleted = (threadId: string): void =>
  void getDb().prepare("UPDATE app_threads SET state = 'deleted' WHERE state = 'there' AND thread_id = ?").run(threadId);
