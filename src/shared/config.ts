// ---------------------------------------------------------------------------
// Deployment config — the one place that knows WHO runs this bot and WHERE.
//
// Code holds behaviour. Anything that identifies a person, server, channel
// or host lives in `data/config.json` (gitignored; template:
// `config.example.json`). Secrets and runtime tuning stay in `.env`.
//
// Environment variables override the file, so an existing `.env` keeps working.
// The file is re-read when it changes. It never throws: with no usable config
// the bot starts, says so loudly, and answers nobody (fail closed). A bad edit
// while running keeps the last good config.
//
// Apps with the need `places` keep some of it themselves (app-places.ts). That comes from
// the database, is handed in with `setKept`, and lies over the file for everybody who asks.
//
// No db, no Discord, no network. `parseAppConfig` is pure.
// ---------------------------------------------------------------------------

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { layOver, type KeptBy } from "./app-places.js";
import { appsSchema } from "./apps.js";
import { commandToolSchema } from "./command-spec.js";
import { contextProblems, contextsSchema, findContext, type Context, type Spot } from "./contexts.js";
import { mcpServersSchema } from "./mcp-servers.js";
import { EFFORT_LEVELS } from "./server-effort.js";
import { modelServersSchema } from "./model-servers.js";
import { DATA_DIR } from "./paths.js";
import { findProfile, profileProblems, profilesSchema, type Profile } from "./profiles.js";

type Env = Record<string, string | undefined>;

const snowflake = z.string().regex(/^\d{15,22}$/, "must be a Discord id (15-22 digits, as a string)");
const optionalSnowflake = z.union([snowflake, z.literal("")]).default("");

/** As the `server` of an entry for guests: the bot's own connection to Claude. No model server can have this name. */
export const OWN_CONNECTION = "claude";

/** How hard the model thinks. Not set: the API's own default, because `/effort` is for agents. */
const guestEffort = z.enum(EFFORT_LEVELS).optional();

const guestThread = z.strictObject({
  /** The one thread (or channel) this applies to. */
  threadId: snowflake,
  /** People who may talk to the bot there, and nowhere else. */
  userIds: z.array(snowflake).default([]),
  /** Instructions for the model. A path relative to data/. */
  promptFile: z.string().min(1),
  /** Empty = the bot's normal model. */
  model: z.string().default(""),
  effort: guestEffort,
  /** A model server from `modelServers` (or `local`) that answers here instead. It reads the conversation. */
  server: z.string().default(""),
  dailyLimit: z.number().int().positive().default(30),
  /** Fixed replies, so they can be in the guests' language. */
  notices: z
    .strictObject({
      limit: z.string().min(1).default("I've reached today's message limit here. Please try again tomorrow."),
      error: z.string().min(1).default("Sorry, something went wrong. Please try again later."),
      noAnswer: z.string().min(1).default("Sorry, I can't help with that here."),
      notYours: z.string().min(1).default("These buttons are for someone else."),
      /** Discord allows 45 characters on a text box label. */
      inputLabel: z.string().min(1).max(45).default("Your message"),
    })
    .prefault({}),
  tools: z.array(commandToolSchema).default([]),
  /** Program to run when a guest clicks a `guest:<value>` button or picks from a `guest-select:<value>` menu. */
  buttonCommand: z.array(z.string().min(1)).min(1).optional(),
}).refine((t) => !(t.server && t.model), {
  message: "A guest thread takes a `model` or a `server`, not both. Another model of a server is `<server>/<model>`.",
  path: ["model"],
});

/** Members of a server who may chat with the bot, wherever it answers there. No tools: they are not one thread's. */
const guestServer = z.strictObject({
  /** The one server this applies to. */
  guildId: snowflake,
  /** Members who may talk to the bot there, and nowhere else. */
  userIds: z.array(snowflake).default([]),
  /** Instructions for the model. A path relative to data/. */
  promptFile: z.string().min(1),
  /** Empty = the bot's normal model. */
  model: z.string().default(""),
  effort: guestEffort,
  /**
   * Who answers the members, wherever they write: a model server, or `claude` for the bot's own
   * connection. Empty = that one, and only where no other model reads the conversation anyway.
   */
  server: z.string().default(""),
  /** Answers per person and day, in the whole server. */
  dailyLimit: z.number().int().positive().default(30),
  /** Fixed replies, so they can be in the members' language. */
  notices: z
    .strictObject({
      limit: z.string().min(1).default("You've reached today's message limit. Please try again tomorrow."),
      error: z.string().min(1).default("Sorry, something went wrong. Please try again later."),
      noAnswer: z.string().min(1).default("Sorry, I can't help with that here."),
    })
    .prefault({}),
}).refine((t) => !t.model || !t.server || t.server === OWN_CONNECTION, {
  message: "A guest server takes a `model` or a model server as its `server`, not both. Another model of a server is `<server>/<model>`.",
  path: ["model"],
});

export type GuestThread = z.infer<typeof guestThread>;
export type GuestServer = z.infer<typeof guestServer>;

const schema = z.strictObject({
  discord: z
    .strictObject({
      /** Always allowed to drive the bot; receives cron DM fallbacks. */
      operatorUserId: optionalSnowflake,
      /** Everyone else who may drive the bot. Each gets full shell access. */
      allowedUserIds: z.array(snowflake).default([]),
      /** Servers where only a direct @mention gets an answer. */
      mentionOnlyGuildIds: z.array(snowflake).default([]),
      /** Threads where people who are not on the allowlist get a limited assistant. Off when empty. */
      guestThreads: z.array(guestThread).default([]),
      /** Servers where listed members who are not on the allowlist can chat, and nothing more. Off when empty. */
      guestServers: z.array(guestServer).default([]),
    })
    .prefault({}),
  localLlm: z
    .strictObject({
      baseUrl: z.string().default(""),
      model: z.string().default(""),
    })
    .prefault({}),
  /** More servers a conversation can run on, by name. `${NAME}` in a value is read from the environment. */
  modelServers: modelServersSchema,
  /** Threads on one model server may be found from those on another, and from a voice call, without anybody asking. */
  shareThreadsAcrossModels: z.boolean().default(false),
  /** How many tokens a model takes, by id, where the provider's list is wrong about it. */
  modelWindows: z.record(z.string().min(1), z.number().int().positive()).default({}),
  /** For how many days after it was said a message is kept, once its session has ended. */
  keepMessagesDays: z.number().int().positive().default(30),
  /** Extra tools for every session. `${NAME}` in a value is read from the environment. */
  mcpServers: mcpServersSchema,
  /** Programs that may use the bot over its local socket, by name. Nobody when empty. */
  apps: appsSchema,
  /** What an agent is and may do in a place, by name. Without one it may do everything. */
  profiles: profilesSchema,
  /** Places that share memory, notes and other threads with each other only, by name. */
  contexts: contextsSchema.default({}),
});

export type AppConfig = z.infer<typeof schema>;

/** Split a comma/space separated env list; anything that is not an id is dropped. */
function idList(raw: string): string[] {
  return raw.split(/[\s,]+/).filter((id) => snowflake.safeParse(id).success);
}

/**
 * Drop the settings of removed features. Unknown keys are an error (they are
 * usually typos), and a config that fails to load locks everybody out, so a
 * file written for an older version must still pass.
 */
function withoutRetiredSettings(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const { github: _github, discord, ...rest } = raw as Record<string, unknown>;
  if (discord === undefined) return rest;
  if (typeof discord !== "object" || discord === null) return { ...rest, discord };
  const { channels: _channels, ...currentDiscord } = discord as Record<string, unknown>;
  return { ...rest, discord: currentDiscord };
}

/** Validate a parsed config file and lay the env overrides on top. Throws on an invalid file. */
export function parseAppConfig(raw: unknown, env: Env = {}): AppConfig {
  const cfg = schema.parse(withoutRetiredSettings(raw ?? {}));
  const problems = [...profileProblems(cfg), ...contextProblems(cfg)];
  if (problems.length > 0) throw new z.ZodError(problems.map((problem) => ({ code: "custom", input: undefined, ...problem })));
  const id = (name: string, current: string) => idList(env[name] ?? "")[0] ?? current;
  const ids = (name: string, current: string[]) => (env[name]?.trim() ? idList(env[name]!) : current);
  const { discord } = cfg;
  discord.operatorUserId = id("OPERATOR_USER_ID", discord.operatorUserId);
  discord.allowedUserIds = ids("ALLOWED_USER_IDS", discord.allowedUserIds);
  discord.mentionOnlyGuildIds = ids("MENTION_ONLY_GUILD_IDS", discord.mentionOnlyGuildIds);
  return cfg;
}

/** `DISCORDCLAW_CONFIG` points somewhere else (tests, a second instance). */
export function getConfigPath(env: Env = process.env): string {
  return env.DISCORDCLAW_CONFIG?.trim() || join(DATA_DIR, "config.json");
}

let cached: { key: string; config: AppConfig } | null = null;
let unread: "with limits" | "without limits" | undefined;

/**
 * Set while the file cannot be read, with no earlier version to go by. When it has
 * profiles or contexts, nobody knows which places they are for, so no place may get an agent.
 */
export function unreadConfig(): typeof unread {
  getAppConfig();
  return unread;
}

/** A file that cannot even be opened may have some. */
function mentionsLimits(path: string): boolean {
  try {
    return /"(?:profiles|contexts)"\s*:\s*\{\s*"/.test(readFileSync(path, "utf8")); // not the empty one of the example
  } catch {
    return true;
  }
}

function fileKey(path: string): string {
  try {
    const s = statSync(path);
    return `${path}:${s.mtimeMs}:${s.size}`;
  } catch {
    return `${path}:missing`;
  }
}

/** What apps keep, and the names of those of which it could not all be read. */
let kept: { all: readonly KeptBy[]; unread: readonly string[] } = { all: [], unread: [] };
let laid: { file: AppConfig; kept: typeof kept; config: AppConfig } | null = null;

export function setKept(all: readonly KeptBy[], unread: readonly string[] = []): void {
  kept = { all, unread };
}

export const keptByApps = (): typeof kept => kept;

/** The app that keeps this context, by itself or together with the config. */
export function appOfContext(name: string): string | undefined {
  const [whole] = name.split("."); // what comes after it is the thread, where each is on its own
  return kept.all.find(({ contexts }) => Object.hasOwn(contexts, whole!))?.app;
}

/** What counts now: the file, and over it what apps keep. Costs one stat() when nothing changed. Never throws. */
export function getAppConfig(): AppConfig {
  const file = getFileConfig();
  if (laid?.file !== file || laid.kept !== kept) laid = { file, kept, config: layOver(file, kept.all) };
  return laid.config;
}

/** The file alone, for whoever has to know what the operator wrote. */
export function getFileConfig(): AppConfig {
  const path = getConfigPath();
  const key = fileKey(path);
  if (cached?.key === key) return cached.config;

  let config: AppConfig;
  try {
    const missing = key.endsWith(":missing");
    if (missing && cached) throw new Error("file disappeared");
    config = parseAppConfig(missing ? {} : JSON.parse(readFileSync(path, "utf8")), process.env);
    unread = undefined;
    if (!config.discord.operatorUserId) {
      console.error(
        `[config] No operator configured — only discord.allowedUserIds (possibly nobody) can use the bot. ` +
          `Run npm run setup, or set discord.operatorUserId in ${path}.`,
      );
    }
  } catch (err) {
    const detail = err instanceof z.ZodError ? z.prettifyError(err) : String(err);
    console.error(
      `[config] Cannot use ${path}: ${detail}\n[config] ` +
        (cached ? "Keeping the previous config." : "Starting with an empty config; only env overrides apply."),
    );
    if (!cached || unread) unread = mentionsLimits(path) ? "with limits" : "without limits";
    config = cached?.config ?? parseAppConfig({}, process.env);
  }
  cached = { key, config };
  return config;
}

/** The profile of a place. For a thread always with its channel, see `findProfile`. */
export const profileAt = (channelId: string, parentId?: string | null): Profile | undefined => findProfile(getAppConfig(), channelId, parentId);

/** The context of a place by the config alone, see sdk/context.ts. For a thread always with its channel. */
export const contextAt = (spot: Spot): Context | undefined => findContext(getAppConfig(), spot);

/** Test hook: forget the cached file. */
export function resetAppConfigCache(): void {
  cached = null;
  unread = undefined;
}
