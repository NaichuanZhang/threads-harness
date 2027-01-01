// ---------------------------------------------------------------------------
// Session tuning — `/cache`, `/effort` and `/autocompact`
//
// Three knobs that trade money for speed, depth or memory. Each can be set for a
// thread, for a channel (its threads inherit it) or for everything; the closest one
// wins. With nothing set the agent's provider decides (`tuningDefault()`), and for
// `/autocompact` the operator's variables in .env, or else the size of the model.
// ---------------------------------------------------------------------------

import type { CompactAt } from "../providers/compact-at.js";
import { deleteConfig, getChannelConfig, getConfig, setChannelConfig, setConfig } from "../db/index.js";
import { profileAt } from "../shared/config.js";
import { EFFORT_LEVELS } from "../shared/server-effort.js";
import { setsCompaction } from "./env.js";

export const TUNING = {
  /** How long the API keeps a conversation cached between two messages. */
  cache: { setting: "cacheTtl", config: "session_cache_ttl", values: ["5m", "1h"] },
  /** How hard the model thinks. */
  effort: { setting: "effort", config: "session_effort", values: EFFORT_LEVELS },
} as const;

/** `/autocompact`: a share of the model's window, in percent. Below, a summary comes all the time; above, too late. */
export const LEAST_SHARE = 5;
export const MOST_SHARE = 95;

const SETTINGS = { ...TUNING, compactAt: { setting: "compactAt", config: "session_compact_at" } } as const;

export type TuningKind = keyof typeof TUNING;
type SettingKind = keyof typeof SETTINGS;
export type CacheTtl = (typeof TUNING.cache.values)[number];
export type Effort = (typeof TUNING.effort.values)[number];
export type TuningSource = "profile" | "here" | "channel" | "everywhere" | "default";

export interface TuningValue {
  /** Undefined = nothing set at any level. */
  value?: string;
  source: TuningSource;
}

export interface SessionTuning {
  cache?: CacheTtl;
  effort?: Effort;
  /** Absent: the usual for the size of the model. */
  compactAt?: CompactAt;
}

/** The share somebody typed, `30` or `30%`. */
export function readShare(text: string): number | undefined {
  const share = Number(/^\s*(\d{1,2})\s*%?\s*$/.exec(text)?.[1]);
  return share >= LEAST_SHARE && share <= MOST_SHARE ? share : undefined;
}

function valid(kind: SettingKind, raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const isValid = kind === "compactAt" ? readShare(raw) !== undefined : (TUNING[kind].values as readonly string[]).includes(raw);
  return isValid ? raw : undefined;
}

export function resolveTuning(kind: SettingKind, channelId: string, parentId?: string | null): TuningValue {
  const { setting, config } = SETTINGS[kind];
  const ofProfile = kind === "effort" ? profileAt(channelId, parentId)?.effort : undefined;
  if (ofProfile) return { value: ofProfile, source: "profile" };
  const own = valid(kind, getChannelConfig(channelId)?.settings?.[setting]);
  if (own) return { value: own, source: "here" };
  const channel = parentId ? valid(kind, getChannelConfig(parentId)?.settings?.[setting]) : undefined;
  if (channel) return { value: channel, source: "channel" };
  const all = valid(kind, getConfig(config));
  return all ? { value: all, source: "everywhere" } : { source: "default" };
}

export interface CompactAtValue {
  at: CompactAt;
  source: TuningSource | "env";
}

/** When a conversation there is summarised, and who decided it. */
export function compactAtFor(channelId: string, parentId?: string | null): CompactAtValue {
  const { value, source } = resolveTuning("compactAt", channelId, parentId);
  const share = value === undefined ? undefined : readShare(value);
  if (share !== undefined) return { at: share, source };
  return setsCompaction() ? { at: "env", source: "env" } : { at: "usual", source: "default" };
}

/** The same where no place has a setting of its own. */
export const compactAtNow = (): CompactAt => compactAtFor("").at;

export function sessionTuning(channelId: string, parentId?: string | null): SessionTuning {
  return {
    cache: resolveTuning("cache", channelId, parentId).value as CacheTtl | undefined,
    effort: resolveTuning("effort", channelId, parentId).value as Effort | undefined,
    compactAt: compactAtFor(channelId, parentId).at,
  };
}

/** Store a value for one channel or thread, or for everything. No value clears that level. */
export function setTuning(kind: SettingKind, value: string | undefined, target: { channelId: string; guildId?: string | null; parentId?: string | null } | "everywhere"): void {
  const { setting, config } = SETTINGS[kind];
  if (value !== undefined && !valid(kind, value)) throw new Error(`Unknown ${kind} value: ${value}`);
  if (target === "everywhere") {
    if (value) setConfig(config, value);
    else deleteConfig(config);
    return;
  }
  const settings = { ...(getChannelConfig(target.channelId)?.settings ?? {}) };
  if (value) settings[setting] = value;
  else delete settings[setting];
  setChannelConfig(target.channelId, { guildId: target.guildId ?? undefined, ...(target.parentId ? { parentId: target.parentId } : {}), settings });
}
