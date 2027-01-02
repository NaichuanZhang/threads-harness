import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../shared/paths.js";
import { keepPrivate } from "../shared/private-files.js";
import { upgradeTables } from "./upgrade.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Session {
  id: string;
  discordKey: string;
  agentSessionId?: string;
  guildId?: string;
  channelId?: string;
  userId?: string;
  createdAt: number;
  lastActive: number;
}

export interface Message {
  id: number;
  sessionId: string;
  role: string;
  content: string;
  discordMessageId?: string;
  createdAt: number;
  // Token usage (populated for assistant messages)
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  /** `claude`, `codex`, or `local:<server>` for a model server. */
  provider?: string;
  effort?: string;
  /** What this turn cost, when the provider prices its work. */
  costUsd?: number;
  durationMs?: number;
  /** Set on the turns of a `/fork` copy: the thread the conversation came from. */
  forkedFrom?: string;
  /** Set on a side question and its answers: which one (side-sessions.ts). The thread's own agent has not seen them. */
  sideSession?: string;
}

/** A message with session context for cross-session queries */
export interface MessageWithContext extends Message {
  discordKey?: string;
  channelId?: string;
  userId?: string;
}

export interface TokenUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  provider?: string;
  effort?: string;
  costUsd?: number;
  durationMs?: number;
  forkedFrom?: string;
}

export interface ChannelConfig {
  channelId: string;
  guildId?: string;
  enabled: boolean;
  systemPrompt?: string;
  settings: Record<string, unknown>;
  /** The channel a thread belongs to. A plain channel may carry its category here, which nothing can clear. */
  parentId?: string;
  /** When /clear was last used here (ms). It covers the threads below as well. */
  clearedAt?: number;
  updatedAt: number;
}

/**
 * Which stored conversations a query may read: one server, one channel, thread
 * or DM, the places of one context (shared/contexts.ts), or all of them. Required everywhere, so no caller reads all by accident.
 */
export type ConversationScope = { guildId: string } | { channelId: string } | { within: string[]; except: string[] } | "all";

// ---------------------------------------------------------------------------
// Database path
// ---------------------------------------------------------------------------

const DB_PATH = join(DATA_DIR, "discordclaw.db");

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!db) {
    if (!existsSync(DATA_DIR)) {
      mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    }
    db = new Database(DB_PATH);
    keepPrivate(DB_PATH);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
  }
  return db;
}

// ---------------------------------------------------------------------------
// Schema initialisation
// ---------------------------------------------------------------------------

export function initDb(): void {
  const d = getDb();

  d.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      discord_key TEXT NOT NULL UNIQUE,
      agent_session_id TEXT,
      guild_id TEXT,
      channel_id TEXT,
      user_id TEXT,
      created_at INTEGER NOT NULL,
      last_active INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      discord_message_id TEXT,
      created_at INTEGER NOT NULL,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_creation_tokens INTEGER,
      cache_read_tokens INTEGER,
      provider TEXT,
      effort TEXT,
      cost_usd REAL,
      duration_ms INTEGER,
      forked_from TEXT,
      side_session TEXT
    );

    CREATE TABLE IF NOT EXISTS channel_configs (
      channel_id TEXT PRIMARY KEY,
      guild_id TEXT,
      enabled INTEGER DEFAULT 1,
      system_prompt TEXT,
      settings TEXT DEFAULT '{}',
      updated_at INTEGER NOT NULL,
      parent_id TEXT,
      cleared_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Filled from the memory files at every boot. words is the text in the form
    -- that is searched, see memory/query.ts.
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_index USING fts5(
      path UNINDEXED,
      chunk_text UNINDEXED,
      start_line UNINDEXED,
      end_line UNINDEXED,
      words,
      tokenize = 'porter unicode61 remove_diacritics 2'
    );
    -- The one before it.
    DROP TABLE IF EXISTS memory_fts;

    CREATE TABLE IF NOT EXISTS agent_questions (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      user_id TEXT,
      question TEXT NOT NULL,
      options_json TEXT,
      answer TEXT,
      answer_source TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      answered_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_agent_questions_status ON agent_questions(status);
    CREATE INDEX IF NOT EXISTS idx_agent_questions_channel ON agent_questions(channel_id);

    -- See waiting.ts
    CREATE TABLE IF NOT EXISTS waiting_messages (
      message_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      started_in TEXT,
      from_command INTEGER NOT NULL DEFAULT 0,
      tries INTEGER NOT NULL DEFAULT 0
    );

    -- The words of the messages, without their text. See threads.ts
    CREATE VIRTUAL TABLE IF NOT EXISTS message_index USING fts5(
      words,
      content = '',
      contentless_delete = 1,
      tokenize = 'porter unicode61 remove_diacritics 2'
    );

    -- See file-edits.ts
    CREATE TABLE IF NOT EXISTS file_edits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id TEXT NOT NULL,
      parent_id TEXT,
      guild_id TEXT,
      path TEXT NOT NULL,
      tool_id TEXT,
      edited_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_file_edits_path ON file_edits(path);
    CREATE INDEX IF NOT EXISTS idx_file_edits_tool ON file_edits(channel_id, tool_id);

    -- See side-sessions.ts
    CREATE TABLE IF NOT EXISTS side_sessions (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      parent_id TEXT,
      sdk_session_id TEXT,
      provider TEXT NOT NULL,
      server TEXT,
      model TEXT,
      instructions_hash TEXT,
      profile TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      used_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS side_messages (
      message_id TEXT PRIMARY KEY,
      side_id TEXT NOT NULL REFERENCES side_sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_side_messages_side ON side_messages(side_id);

    -- The bot's messages that were answers to members of a guest server, see guest-answers.ts
    CREATE TABLE IF NOT EXISTS guest_answers (
      message_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    );

    -- What apps say is open. list is an OpenList as JSON, see interface/open-list.ts
    CREATE TABLE IF NOT EXISTS open_lists (
      app TEXT NOT NULL,
      name TEXT NOT NULL,
      list TEXT NOT NULL,
      PRIMARY KEY (app, name)
    );

    -- Where an app works, which it keeps itself. kept is a Kept as JSON, see shared/app-places.ts.
    -- upgrade.ts adds keep_open.
    CREATE TABLE IF NOT EXISTS app_places (
      app TEXT PRIMARY KEY,
      kept TEXT NOT NULL,
      at INTEGER NOT NULL
    );

    -- Threads that apps have opened, each under an id of the app's own, see interface/thread-maker.ts.
    -- state: 'making' while nobody knows whether Discord has made it, 'there', 'failed', 'deleted'.
    CREATE TABLE IF NOT EXISTS app_threads (
      app TEXT NOT NULL,
      id TEXT NOT NULL,
      place_id TEXT NOT NULL,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      thread_id TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (app, id)
    );

    -- What happened in the places of apps, see interface/events.ts. A number is never used twice.
    CREATE TABLE IF NOT EXISTS app_events (
      n INTEGER PRIMARY KEY AUTOINCREMENT,
      place_id TEXT NOT NULL,
      parent_id TEXT,
      guild_id TEXT,
      app TEXT,
      at INTEGER NOT NULL,
      event TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_app_events_at ON app_events(at);

    -- What apps have posted, see interface/outbox.ts. The buttons of a message carry its number.
    -- in_doubt: Discord may show something else than what the row says.
    CREATE TABLE IF NOT EXISTS app_messages (
      n INTEGER PRIMARY KEY AUTOINCREMENT,
      app TEXT NOT NULL,
      id TEXT NOT NULL,
      spec TEXT NOT NULL,
      state TEXT NOT NULL,
      nonce TEXT NOT NULL UNIQUE,
      message_id TEXT UNIQUE,
      channel_id TEXT,
      thread_id TEXT,
      used TEXT,
      in_doubt INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      at INTEGER NOT NULL,
      UNIQUE (app, id)
    );
  `);

  // ---------------------------------------------------------------------------
  // Migrations — add message_history table for archived messages
  // ---------------------------------------------------------------------------

  // Check if message_history table exists
  const hasMessageHistory = d.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='message_history'"
  ).get();

  if (!hasMessageHistory) {
    d.exec(`
      CREATE TABLE message_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        discord_key TEXT,
        channel_id TEXT,
        user_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        discord_message_id TEXT,
        created_at INTEGER NOT NULL,
        model TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_creation_tokens INTEGER,
        cache_read_tokens INTEGER,
        archived_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
        guild_id TEXT,
        provider TEXT,
        effort TEXT,
        cost_usd REAL,
        duration_ms INTEGER,
        forked_from TEXT,
        side_session TEXT
      );

      CREATE INDEX idx_message_history_created_at ON message_history(created_at);
      CREATE INDEX idx_message_history_user_id ON message_history(user_id);
      CREATE INDEX idx_message_history_channel_id ON message_history(channel_id);
    `);
  }

  // Columns that tables from an earlier version do not have yet
  upgradeTables(d);

  // Create indexes (idempotent — CREATE INDEX IF NOT EXISTS)
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
  `);

  // ---------------------------------------------------------------------------
  // Structured logging tables
  // ---------------------------------------------------------------------------

  d.exec(`
    CREATE TABLE IF NOT EXISTS application_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      metadata TEXT,
      session_id TEXT,
      user_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );

    CREATE TABLE IF NOT EXISTS error_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      stack TEXT,
      metadata TEXT,
      session_id TEXT,
      user_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );

    CREATE INDEX IF NOT EXISTS idx_application_log_created_at ON application_log(created_at);
    CREATE INDEX IF NOT EXISTS idx_application_log_level ON application_log(level);
    CREATE INDEX IF NOT EXISTS idx_application_log_category ON application_log(category);

    CREATE INDEX IF NOT EXISTS idx_error_log_created_at ON error_log(created_at);
    CREATE INDEX IF NOT EXISTS idx_error_log_category ON error_log(category);

  `);
}

// ---------------------------------------------------------------------------
// Row <-> interface mapping helpers
// ---------------------------------------------------------------------------

function rowToSession(row: Record<string, unknown>): Session {
  return {
    id: row.id as string,
    discordKey: row.discord_key as string,
    agentSessionId: (row.agent_session_id as string) ?? undefined,
    guildId: (row.guild_id as string) ?? undefined,
    channelId: (row.channel_id as string) ?? undefined,
    userId: (row.user_id as string) ?? undefined,
    createdAt: row.created_at as number,
    lastActive: row.last_active as number,
  };
}

function rowToMessage(row: Record<string, unknown>): Message {
  return {
    id: row.id as number,
    sessionId: row.session_id as string,
    role: row.role as string,
    content: row.content as string,
    discordMessageId: (row.discord_message_id as string) ?? undefined,
    createdAt: row.created_at as number,
    model: (row.model as string) ?? undefined,
    inputTokens: (row.input_tokens as number) ?? undefined,
    outputTokens: (row.output_tokens as number) ?? undefined,
    cacheCreationTokens: (row.cache_creation_tokens as number) ?? undefined,
    cacheReadTokens: (row.cache_read_tokens as number) ?? undefined,
    provider: (row.provider as string) ?? undefined,
    effort: (row.effort as string) ?? undefined,
    costUsd: (row.cost_usd as number) ?? undefined,
    durationMs: (row.duration_ms as number) ?? undefined,
    forkedFrom: (row.forked_from as string) ?? undefined,
    sideSession: (row.side_session as string) ?? undefined,
  };
}

function rowToMessageWithContext(row: Record<string, unknown>): MessageWithContext {
  return {
    ...rowToMessage(row),
    discordKey: (row.discord_key as string) ?? undefined,
    channelId: (row.channel_id as string) ?? undefined,
    userId: (row.user_id as string) ?? undefined,
  };
}

function rowToChannelConfig(row: Record<string, unknown>): ChannelConfig {
  return {
    channelId: row.channel_id as string,
    guildId: (row.guild_id as string) ?? undefined,
    enabled: (row.enabled as number) === 1,
    systemPrompt: (row.system_prompt as string) ?? undefined,
    settings: JSON.parse((row.settings as string) || "{}") as Record<string, unknown>,
    parentId: (row.parent_id as string) ?? undefined,
    clearedAt: (row.cleared_at as number) ?? undefined,
    updatedAt: row.updated_at as number,
  };
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

export function getSession(discordKey: string): Session | undefined {
  const row = getDb()
    .prepare("SELECT * FROM sessions WHERE discord_key = ?")
    .get(discordKey) as Record<string, unknown> | undefined;
  return row ? rowToSession(row) : undefined;
}

export function createSession(opts: {
  id: string;
  discordKey: string;
  guildId?: string;
  channelId?: string;
  userId?: string;
}): Session {
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO sessions (id, discord_key, guild_id, channel_id, user_id, created_at, last_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(opts.id, opts.discordKey, opts.guildId ?? null, opts.channelId ?? null, opts.userId ?? null, now, now);

  return {
    id: opts.id,
    discordKey: opts.discordKey,
    guildId: opts.guildId,
    channelId: opts.channelId,
    userId: opts.userId,
    createdAt: now,
    lastActive: now,
  };
}

export function updateSessionActivity(id: string): void {
  getDb()
    .prepare("UPDATE sessions SET last_active = ? WHERE id = ?")
    .run(Date.now(), id);
}

/**
 * Delete a session but archive its messages to message_history first.
 */
export function deleteSession(id: string): void {
  const d = getDb();
  const del = d.transaction(() => {
    // Archive messages before deleting
    d.prepare(`
      INSERT INTO message_history (session_id, discord_key, guild_id, channel_id, user_id, role, content, discord_message_id, created_at, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, provider, effort, cost_usd, duration_ms, forked_from, side_session, archived_at)
      SELECT m.session_id, s.discord_key, s.guild_id, s.channel_id, s.user_id, m.role, m.content, m.discord_message_id, m.created_at, m.model, m.input_tokens, m.output_tokens, m.cache_creation_tokens, m.cache_read_tokens, m.provider, m.effort, m.cost_usd, m.duration_ms, m.forked_from, m.side_session, ?
      FROM messages m
      JOIN sessions s ON m.session_id = s.id
      WHERE m.session_id = ?
    `).run(Date.now(), id);

    d.prepare("DELETE FROM messages WHERE session_id = ?").run(id);
    d.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  });
  del();
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

/** Returns the time (ms) it is logged with. */
export function addMessage(opts: {
  sessionId: string;
  role: string;
  content: string;
  discordMessageId?: string;
  usage?: TokenUsage;
  sideSession?: string;
}): number {
  const now = Date.now();
  getDb()
    .prepare(
      `INSERT INTO messages (session_id, role, content, discord_message_id, created_at, model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens, provider, effort, cost_usd, duration_ms, forked_from, side_session)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      opts.sessionId,
      opts.role,
      opts.content,
      opts.discordMessageId ?? null,
      now,
      opts.usage?.model ?? null,
      opts.usage?.inputTokens ?? null,
      opts.usage?.outputTokens ?? null,
      opts.usage?.cacheCreationTokens ?? null,
      opts.usage?.cacheReadTokens ?? null,
      opts.usage?.provider ?? null,
      opts.usage?.effort ?? null,
      opts.usage?.costUsd ?? null,
      opts.usage?.durationMs ?? null,
      opts.usage?.forkedFrom ?? null,
      opts.sideSession ?? null,
    );
  return now;
}

/** When (ms) a Discord message was logged in this session. Undefined when it was not. */
export function messageLoggedAt(sessionId: string, discordMessageId: string): number | undefined {
  const row = getDb()
    .prepare("SELECT created_at FROM messages WHERE session_id = ? AND discord_message_id = ?")
    .get(sessionId, discordMessageId) as { created_at: number } | undefined;
  return row?.created_at;
}

// ---------------------------------------------------------------------------
// Cross-session message queries (for the history tools)
// ---------------------------------------------------------------------------

/** SQL for `isInContext()`, over the places in `scopeParams()`: the first of the three that is in a context decides. */
export function inContext(place: string, parent: string, guild: string): string {
  const isIn = (id: string, list: "within" | "except") => `${id} IN (SELECT value FROM json_each(@${list}))`;
  return `CASE ${[place, parent, guild].map((id) => `WHEN ${isIn(id, "within")} THEN 1 WHEN ${isIn(id, "except")} THEN 0`).join(" ")} ELSE 0 END`;
}

/**
 * `readable`: every logged message, live or archived, that is newer than @since,
 * inside the scope, and not hidden by a /clear in its channel, thread or DM or in
 * the channel above its thread. Needs `scopeParams()`.
 */
export const READABLE_MESSAGES = `
  WITH logged AS (
    SELECT m.id, m.session_id, m.role, m.content, m.discord_message_id, m.created_at, m.provider, m.side_session,
           m.model, m.input_tokens, m.output_tokens, m.cache_creation_tokens, m.cache_read_tokens,
           s.discord_key, s.guild_id, s.channel_id, s.user_id, 1 AS live
    FROM messages m
    JOIN sessions s ON m.session_id = s.id
    WHERE m.created_at > @since

    UNION ALL

    SELECT id, session_id, role, content, discord_message_id, created_at, provider, side_session,
           model, input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
           discord_key, guild_id, channel_id, user_id, 0 AS live
    FROM message_history
    WHERE created_at > @since
  ),
  placed AS (
    -- A thread's row may hold its parent in channel_id; the key always names the thread.
    SELECT *, CASE WHEN discord_key LIKE 'thread:%' THEN substr(discord_key, 8) ELSE channel_id END AS place_id
    FROM logged
  ),
  readable AS (
    SELECT placed.*, COALESCE(own.parent_id, NULLIF(placed.channel_id, placed.place_id)) AS thread_parent
    FROM placed
    LEFT JOIN channel_configs own ON own.channel_id = placed.place_id
    LEFT JOIN channel_configs parent ON parent.channel_id = COALESCE(own.parent_id, placed.channel_id)
    WHERE (@all = 1 OR placed.guild_id = @guildId OR placed.place_id = @channelId
           OR ${inContext("placed.place_id", "COALESCE(own.parent_id, NULLIF(placed.channel_id, placed.place_id))", "placed.guild_id")})
      AND placed.created_at > MAX(COALESCE(own.cleared_at, 0), COALESCE(parent.cleared_at, 0))
      -- A turn that only used tools is logged for its usage, with nothing to read.
      AND placed.content <> ''
  )
`;

export function scopeParams(scope: ConversationScope): { all: number; guildId: string | null; channelId: string | null; within: string; except: string } {
  if (scope === "all") return { all: 1, guildId: null, channelId: null, within: "[]", except: "[]" };
  return {
    all: 0,
    within: JSON.stringify("within" in scope ? scope.within : []),
    except: JSON.stringify("within" in scope ? scope.except : []),
    guildId: "guildId" in scope ? scope.guildId : null,
    channelId: "channelId" in scope ? scope.channelId : null,
  };
}

/** Recent messages in a scope, from live and archived sessions, newest first. */
export function getRecentMessages(opts: {
  scope: ConversationScope;
  /** How far back to look in milliseconds (default: 24 hours) */
  sinceMs?: number;
  /** Max messages to return (default: 100) */
  limit?: number;
  /** Filter by role (user/assistant) */
  role?: string;
}): MessageWithContext[] {
  const rows = getDb()
    .prepare(
      `${READABLE_MESSAGES}
       SELECT * FROM readable
       WHERE (@role IS NULL OR role = @role)
       ORDER BY created_at DESC
       LIMIT @limit`,
    )
    .all({
      ...scopeParams(opts.scope),
      since: Date.now() - (opts.sinceMs ?? 24 * 60 * 60 * 1000),
      role: opts.role ?? null,
      limit: opts.limit ?? 100,
    }) as Record<string, unknown>[];
  return rows.map(rowToMessageWithContext);
}

export interface ConversationStats {
  totalSessions: number;
  activeSessions: number;
  totalMessages: number;
  totalUserMessages: number;
  totalAssistantMessages: number;
  uniqueUsers: number;
}

/** Counts over the messages `getRecentMessages` would return for the same scope and period. */
export function getConversationStats(scope: ConversationScope, sinceMs?: number): ConversationStats {
  return getDb()
    .prepare(
      `${READABLE_MESSAGES}
       SELECT COUNT(DISTINCT session_id) AS totalSessions,
              COUNT(DISTINCT CASE WHEN live = 1 THEN session_id END) AS activeSessions,
              COUNT(*) AS totalMessages,
              COUNT(CASE WHEN role = 'user' THEN 1 END) AS totalUserMessages,
              COUNT(CASE WHEN role <> 'user' THEN 1 END) AS totalAssistantMessages,
              COUNT(DISTINCT user_id) AS uniqueUsers
       FROM readable`,
    )
    .get({
      ...scopeParams(scope),
      since: Date.now() - (sinceMs ?? 24 * 60 * 60 * 1000),
    }) as ConversationStats;
}

/** Prune archived messages older than a retention period. */
export function pruneMessageHistory(retentionMs: number): number {
  const cutoff = Date.now() - retentionMs;
  const result = getDb()
    .prepare("DELETE FROM message_history WHERE created_at < ?")
    .run(cutoff);
  return result.changes;
}

// ---------------------------------------------------------------------------
// Channel config helpers
// ---------------------------------------------------------------------------

export function getChannelConfig(channelId: string): ChannelConfig | undefined {
  const row = getDb()
    .prepare("SELECT * FROM channel_configs WHERE channel_id = ?")
    .get(channelId) as Record<string, unknown> | undefined;
  return row ? rowToChannelConfig(row) : undefined;
}

export function setChannelConfig(channelId: string, config: Partial<ChannelConfig>): void {
  const now = Date.now();
  const existing = getChannelConfig(channelId);

  if (existing) {
    const guildId = config.guildId ?? existing.guildId ?? null;
    const enabled = config.enabled !== undefined ? (config.enabled ? 1 : 0) : (existing.enabled ? 1 : 0);
    const systemPrompt = config.systemPrompt ?? existing.systemPrompt ?? null;
    const settings = config.settings
      ? JSON.stringify(config.settings)
      : JSON.stringify(existing.settings);
    const parentId = config.parentId ?? existing.parentId ?? null;
    const clearedAt = config.clearedAt ?? existing.clearedAt ?? null;

    getDb()
      .prepare(
        `UPDATE channel_configs
         SET guild_id = ?, enabled = ?, system_prompt = ?, settings = ?, parent_id = ?, cleared_at = ?, updated_at = ?
         WHERE channel_id = ?`
      )
      .run(guildId, enabled, systemPrompt, settings, parentId, clearedAt, now, channelId);
  } else {
    const guildId = config.guildId ?? null;
    const enabled = config.enabled !== undefined ? (config.enabled ? 1 : 0) : 1;
    const systemPrompt = config.systemPrompt ?? null;
    const settings = config.settings ? JSON.stringify(config.settings) : "{}";

    getDb()
      .prepare(
        `INSERT INTO channel_configs (channel_id, guild_id, enabled, system_prompt, settings, parent_id, cleared_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(channelId, guildId, enabled, systemPrompt, settings, config.parentId ?? null, config.clearedAt ?? null, now);
  }
}

/** Every thread we have a row for under a channel, whether or not its session is running. */
export function getThreadIds(parentId: string): string[] {
  const rows = getDb()
    .prepare("SELECT channel_id FROM channel_configs WHERE parent_id = ?")
    .all(parentId) as { channel_id: string }[];
  return rows.map((row) => row.channel_id);
}

/**
 * When a channel, thread or DM was last cleared with /clear, or null. A clear in
 * a channel counts for its threads too. Tools that read Discord directly use it
 * so they do not bring back what the user cleared.
 */
export function getClearCutoff(channelId: string, parentId?: string | null): number | null {
  const own = getChannelConfig(channelId);
  const parent = parentId ?? own?.parentId;
  const cleared = [own?.clearedAt, parent ? getChannelConfig(parent)?.clearedAt : undefined];
  return Math.max(...cleared.map((at) => at ?? 0)) || null;
}

// ---------------------------------------------------------------------------
// Global config helpers
// ---------------------------------------------------------------------------

export function getConfig(key: string): string | undefined {
  const row = getDb()
    .prepare("SELECT value FROM config WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setConfig(key: string, value: string): void {
  getDb()
    .prepare("INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)")
    .run(key, value);
}

export function deleteConfig(key: string): void {
  getDb().prepare("DELETE FROM config WHERE key = ?").run(key);
}
