// ---------------------------------------------------------------------------
// Session tuning — `/cache` and `/effort`
//
// Two knobs that trade money for speed or depth. Each can be set for a thread,
// for a channel (its threads inherit it) or for everything; the closest one
// wins. With nothing set the CLI decides, which includes `.env` and a session
// folder's own .claude/settings.json.
// ---------------------------------------------------------------------------

import { deleteConfig, getChannelConfig, getConfig, setChannelConfig, setConfig } from "../db/index.js";

export const TUNING = {
  /** How long the API keeps a conversation cached between two messages. */
  cache: { setting: "cacheTtl", config: "session_cache_ttl", values: ["5m", "1h"] },
  /** How hard the model thinks. */
  effort: { setting: "effort", config: "session_effort", values: ["low", "medium", "high", "xhigh", "max"] },
} as const;

export type TuningKind = keyof typeof TUNING;
export type CacheTtl = (typeof TUNING.cache.values)[number];
export type Effort = (typeof TUNING.effort.values)[number];
export type TuningSource = "here" | "channel" | "everywhere" | "default";

export interface TuningValue {
  /** Undefined = nothing set at any level. */
  value?: string;
  source: TuningSource;
}

export interface SessionTuning {
  cache?: CacheTtl;
  effort?: Effort;
}

function valid(kind: TuningKind, raw: unknown): string | undefined {
  return typeof raw === "string" && (TUNING[kind].values as readonly string[]).includes(raw) ? raw : undefined;
}

export function resolveTuning(kind: TuningKind, channelId: string, parentId?: string | null): TuningValue {
  const { setting, config } = TUNING[kind];
  const own = valid(kind, getChannelConfig(channelId)?.settings?.[setting]);
  if (own) return { value: own, source: "here" };
  const channel = parentId ? valid(kind, getChannelConfig(parentId)?.settings?.[setting]) : undefined;
  if (channel) return { value: channel, source: "channel" };
  const all = valid(kind, getConfig(config));
  return all ? { value: all, source: "everywhere" } : { source: "default" };
}

export function sessionTuning(channelId: string, parentId?: string | null): SessionTuning {
  return {
    cache: resolveTuning("cache", channelId, parentId).value as CacheTtl | undefined,
    effort: resolveTuning("effort", channelId, parentId).value as Effort | undefined,
  };
}

/** Store a value for one channel or thread, or for everything. No value clears that level. */
export function setTuning(kind: TuningKind, value: string | undefined, target: { channelId: string; guildId?: string | null } | "everywhere"): void {
  const { setting, config } = TUNING[kind];
  if (value !== undefined && !valid(kind, value)) throw new Error(`Unknown ${kind} value: ${value}`);
  if (target === "everywhere") {
    if (value) setConfig(config, value);
    else deleteConfig(config);
    return;
  }
  const settings = { ...(getChannelConfig(target.channelId)?.settings ?? {}) };
  if (value) settings[setting] = value;
  else delete settings[setting];
  setChannelConfig(target.channelId, { guildId: target.guildId ?? undefined, settings });
}

/** The cache time the CLI falls back to when nothing is set here. */
export function defaultCacheTtl(env: NodeJS.ProcessEnv = process.env): CacheTtl {
  return /^(1|true|yes|on)$/i.test(env.ENABLE_PROMPT_CACHING_1H?.trim() ?? "") ? "1h" : "5m";
}
