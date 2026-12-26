// ---------------------------------------------------------------------------
// Finding threads by when they were used, and by what was said in them
//
// Reads through READABLE_MESSAGES, so the limits of the history tools and every
// /clear count here too.
//
// The search index holds words and no text. It is brought up to date by each
// search: the messages are written in several places, and one that a version
// without the index has logged is found all the same. A live message is entered
// under its id, an archived one under its id with a minus.
// ---------------------------------------------------------------------------

import { setImmediate as nextTick } from "node:timers/promises";
import { matchQuery, searchableText } from "../memory/query.js";
import { getDb, READABLE_MESSAGES, scopeParams, type ConversationScope } from "./index.js";

export interface ThreadFilter {
  scope: ConversationScope;
  /** Only the threads of this channel. */
  parentId?: string;
  /** The thread that asks. It knows about itself. */
  self: string;
}

export interface FoundThread {
  id: string;
  parentId: string | null;
  /** When (ms) something was last said. */
  lastMessage: number;
}

export interface FoundMessage extends Omit<FoundThread, "lastMessage"> {
  role: string;
  content: string;
  createdAt: number;
}

/** Few enough that the bot answers Discord in between. */
const INDEX_BATCH = 200;

const IN_THREADS = "discord_key LIKE 'thread:%' AND place_id <> @self AND (@parentId IS NULL OR thread_parent = @parentId)";

const params = ({ scope, parentId, self }: ThreadFilter) => ({ ...scopeParams(scope), parentId: parentId ?? null, self, since: 0 });

/** The threads something was said in, the newest first. */
export function findThreads(filter: ThreadFilter, limit: number): FoundThread[] {
  return getDb()
    .prepare(
      `${READABLE_MESSAGES}
       SELECT place_id AS id, thread_parent AS parentId, MAX(created_at) AS lastMessage
       FROM readable WHERE ${IN_THREADS}
       GROUP BY place_id ORDER BY lastMessage DESC LIMIT @limit`,
    )
    .all({ ...params(filter), limit }) as FoundThread[];
}

/**
 * What was said in threads about this: the `perThread` best matches of each of the
 * `limit` best threads, the best match first. Counted by thread, or a long one that
 * may not be shown would push the others out.
 */
export async function searchThreads(filter: ThreadFilter, question: string, perThread: number, limit: number): Promise<FoundMessage[]> {
  const query = matchQuery(question);
  if (!query) return [];
  await updateMessageIndex();
  return getDb()
    .prepare(
      `${READABLE_MESSAGES},
       hits AS MATERIALIZED (SELECT rowid AS entry, rank AS score FROM message_index WHERE message_index MATCH @query),
       matches AS (
         SELECT place_id AS id, thread_parent AS parentId, role, content, created_at AS createdAt, score,
                ROW_NUMBER() OVER (PARTITION BY place_id ORDER BY score, created_at DESC) AS nth
         FROM hits JOIN readable ON hits.entry = CASE live WHEN 1 THEN readable.id ELSE -readable.id END
         WHERE ${IN_THREADS}
       )
       SELECT id, parentId, role, content, createdAt FROM matches
       WHERE nth <= @perThread AND id IN (SELECT id FROM matches WHERE nth = 1 ORDER BY score, createdAt DESC LIMIT @limit)
       ORDER BY score, createdAt DESC`,
    )
    .all({ ...params(filter), query, perThread, limit }) as FoundMessage[];
}

/** What answered in each of these threads, as far as it can still be read: `claude`, `codex` or `local:<server>`. */
export function providersIn(threadIds: string[]): Map<string, string[]> {
  const rows = getDb()
    .prepare(
      `${READABLE_MESSAGES}
       SELECT place_id AS id, json_group_array(DISTINCT provider) AS providers FROM readable
       WHERE provider IS NOT NULL AND place_id IN (SELECT value FROM json_each(@threadIds))
       GROUP BY place_id`,
    )
    .all({ ...scopeParams("all"), since: 0, threadIds: JSON.stringify(threadIds) }) as Array<{ id: string; providers: string }>;
  return new Map(rows.map(({ id, providers }) => [id, JSON.parse(providers) as string[]]));
}

/** Enter up to one batch of messages that are not in the index yet. False when there are none. */
function indexBatch(): boolean {
  const d = getDb();
  return d.transaction(() => {
    const edge = (order: "ASC" | "DESC") =>
      (d.prepare(`SELECT rowid AS entry FROM message_index ORDER BY rowid ${order} LIMIT 1`).get() as { entry: number } | undefined)?.entry ?? 0;
    const missing = (table: "messages" | "message_history", after: number) =>
      d.prepare(`SELECT id, content FROM ${table} WHERE id > ? AND content <> '' ORDER BY id LIMIT ${INDEX_BATCH}`).all(after) as Array<{ id: number; content: string }>;

    // Ids only grow, so what is missing comes after the last one entered.
    const live = missing("messages", Math.max(0, edge("DESC")));
    const archived = missing("message_history", Math.max(0, -edge("ASC")));
    const enter = d.prepare("INSERT INTO message_index (rowid, words) VALUES (?, ?)");
    for (const { id, content } of live) enter.run(id, searchableText(content));
    for (const { id, content } of archived) enter.run(-id, searchableText(content));
    return live.length + archived.length > 0;
  })();
}

async function updateMessageIndex(): Promise<void> {
  while (indexBatch()) await nextTick();
}

/** Drop the words of messages that are gone. They are never found, but should not stay either. */
export function pruneMessageIndex(): number {
  return getDb()
    .prepare(
      `DELETE FROM message_index
       WHERE (rowid > 0 AND rowid NOT IN (SELECT id FROM messages))
          OR (rowid < 0 AND -rowid NOT IN (SELECT id FROM message_history))`,
    )
    .run().changes;
}
