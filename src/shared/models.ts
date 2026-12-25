import { getConfig, setConfig, deleteConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { claude } from "../providers/claude/index.js";
import type { ProviderModel } from "../providers/types.js";
import { pickSdkEnv } from "../sdk/env.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const log = createLogger("models");

/** Key in the global `config` table holding the persisted selection. */
export const MODEL_CONFIG_KEY = "selected_model";

/**
 * Key in the `config` table for an explicit `/model set name:auto`. While set, the
 * router outranks the `SDK_ANTHROPIC_MODEL` env pin. Any other explicit model
 * choice (a selection, a reset, router off) clears it.
 */
export const AUTO_CONFIG_KEY = "model_auto";

/** Discord allows at most 25 autocomplete choices per response. */
export const AUTOCOMPLETE_LIMIT = 25;

const CACHE_TTL_MS = 5 * 60_000; // 5min — model catalogs change rarely
const FAILURE_BACKOFF_MS = 30_000; // don't hammer a proxy that is down

/** Built-in default when nothing else is configured. */
export function defaultModel(): string {
  return claude.builtinModels()[0];
}

/** Order tried when a model (or its whole family) is gone from the catalog. */
export const FAMILY_FALLBACK_ORDER: readonly string[] = ["opus", "sonnet", "haiku"];

const KNOWN_FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"] as const;

export interface ParsedModelId {
  family: string;
  /** [major, minor]; minor is 0 when the id carries none. */
  version: [number, number];
}

/**
 * Read the model family and version out of an id, whatever the provider
 * prefix: `anthropic.claude-opus-5-5`, `bedrock-claude-opus-5-1m`,
 * `claude-sonnet-4-20250514`, `claude-3-5-sonnet`, `claude-opus-5.5`. A
 * trailing `-1m` is a context-window suffix and 8 digits are a date; neither
 * is a version. Undefined when no known family appears in the id, and version
 * [0, 0] when the id names a family but no version.
 */
export function parseModelFamily(id: string): ParsedModelId | undefined {
  const s = id.toLowerCase();
  const fam = KNOWN_FAMILIES.join("|");

  const after = new RegExp(`(${fam})-(\\d{1,2})(?!\\d|m\\b)(?:[-.](\\d{1,2})(?!\\d|m\\b))?`).exec(s);
  if (after) {
    return { family: after[1], version: [Number(after[2]), after[3] ? Number(after[3]) : 0] };
  }
  const before = new RegExp(`claude-(\\d+)(?:[-.](\\d{1,2}))?-(${fam})`).exec(s);
  if (before) {
    return { family: before[3], version: [Number(before[1]), before[2] ? Number(before[2]) : 0] };
  }
  const bare = new RegExp(`(${fam})`).exec(s);
  return bare ? { family: bare[1], version: [0, 0] } : undefined;
}

/**
 * The newest model of a family among `ids` (highest version; the first listed
 * wins a tie, so the proxy's own ordering decides between 5-5 and 5-5-1m).
 */
export function pickByFamily(family: string, ids: readonly string[]): string | undefined {
  let best: { id: string; version: [number, number] } | undefined;
  for (const id of ids) {
    const parsed = parseModelFamily(id);
    if (!parsed || parsed.family !== family.toLowerCase()) continue;
    const [maj, min] = parsed.version;
    if (!best || maj > best.version[0] || (maj === best.version[0] && min > best.version[1])) {
      best = { id, version: parsed.version };
    }
  }
  return best?.id;
}

/**
 * Whether the catalog offers `id`. Anthropic lists some models only by their
 * dated id (`claude-sonnet-4-5-20250929`) but also accepts the short one.
 */
export function isModelOffered(id: string, ids: Iterable<string>): boolean {
  for (const offered of ids) {
    if (offered === id) return true;
    if (offered.startsWith(`${id}-`) && /^\d{8}$/.test(offered.slice(id.length + 1))) return true;
  }
  return false;
}

/**
 * Closest available model to `wanted`: its own family first, then each family
 * in `order`, then whatever the catalog lists first. Undefined only when `ids`
 * is empty.
 */
export function pickClosestModel(
  wanted: string | undefined,
  ids: readonly string[],
  order: readonly string[] = FAMILY_FALLBACK_ORDER,
): string | undefined {
  const own = wanted ? parseModelFamily(wanted)?.family : undefined;
  const families = own ? [own, ...order.filter((f) => f !== own)] : [...order];
  for (const f of families) {
    const hit = pickByFamily(f, ids);
    if (hit) return hit;
  }
  return ids[0];
}

/** Modes that cannot serve a chat completion. */
const NON_CHAT_MODES = new Set(["embedding", "image_generation", "rerank"]);

/** Id prefixes for non-chat models that the proxy reports without a mode. */
const NON_CHAT_PREFIXES = ["cohere-embed", "stability"];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ModelListSource = "proxy" | "cache" | "fallback";

export interface ModelList {
  models: ProviderModel[];
  source: ModelListSource;
  /** Epoch ms of the underlying proxy fetch. Absent for "fallback". */
  fetchedAt?: number;
}

export interface ModelResolution {
  /** What will actually be sent to the API. */
  model: string;
  /** Which precedence tier won. */
  source: "override" | "config" | "env" | "default";
  /** Persisted selection, if any. */
  saved?: string;
  /** Raw ANTHROPIC_MODEL value, if any. */
  env?: string;
  /** True when the winning value was absent from a warm catalog and replaced. */
  healed?: boolean;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let cache: ModelList | null = null;
let inflight: Promise<ModelList> | null = null;
let lastFailureAt = 0;

/** Ids already warned about, so a bad selection logs once rather than per turn. */
const warnedIds = new Set<string>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------


/** Strip ANSI escape artifacts from env values (e.g. trailing [1m] from shell). */
export function cleanModelName(s: string): string {
  return s.replace(/\x1b\[[\d;]*m/g, "").replace(/\[[\d;]*m\]?$/g, "").trim();
}

/** Normalize a candidate; empty-after-cleaning counts as unset. */
function candidate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = cleanModelName(raw);
  return cleaned.length > 0 ? cleaned : undefined;
}

function fallbackList(): ModelList {
  return {
    models: claude.builtinModels().map((id) => ({ id, mode: "chat" })),
    source: "fallback",
  };
}

function isChatCapable(model: ProviderModel): boolean {
  if (model.mode && NON_CHAT_MODES.has(model.mode)) return false;
  return !NON_CHAT_PREFIXES.some((p) => model.id.startsWith(p));
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

async function fetchModels(): Promise<ModelList> {
  try {
    const models = await claude.listModels();
    // Nobody to ask is not a failure, so there is nothing to wait for either.
    if (!models) return fallbackList();
    if (models.length === 0) throw new Error("the list came back empty");
    lastFailureAt = 0;
    log.info(`Fetched ${models.length} models`);
    return { models, source: "proxy", fetchedAt: Date.now() };
  } catch (err: unknown) {
    log.warn(`Model list fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    lastFailureAt = Date.now();
    return fallbackList();
  }
}

/**
 * Fetch the model catalog, or return the TTL-cached copy.
 *
 * Never throws. Falls back to claude.builtinModels() when the endpoint is
 * unreachable. Failures are not cached, but are rate-limited by
 * FAILURE_BACKOFF_MS so a down proxy is not hammered.
 */
export async function listModels(opts?: { force?: boolean }): Promise<ModelList> {
  const now = Date.now();

  if (!opts?.force && cache && now - (cache.fetchedAt ?? 0) < CACHE_TTL_MS) {
    return { ...cache, source: "cache" };
  }

  if (!opts?.force && !cache && now - lastFailureAt < FAILURE_BACKOFF_MS) {
    return fallbackList();
  }

  // Collapse concurrent callers (e.g. autocomplete keystrokes) into one request.
  if (!inflight) {
    inflight = fetchModels().finally(() => {
      inflight = null;
    });
  }

  const result = await inflight;
  if (result.source === "proxy") cache = result;
  return result;
}

/** Cached catalog only — undefined when cold. Sync; safe on latency-critical paths. */
export function getCachedModelList(): ModelList | undefined {
  if (!cache) return undefined;
  if (Date.now() - (cache.fetchedAt ?? 0) >= CACHE_TTL_MS) return undefined;
  return { ...cache, source: "cache" };
}

export function invalidateModelCache(): void {
  cache = null;
  lastFailureAt = 0;
}

/**
 * Warm the cache without blocking. Never throws and is never awaited —
 * called at boot so the first autocomplete sees the real catalog.
 */
export function warmModelCache(): void {
  void listModels().catch(() => {
    /* listModels never throws; this is belt-and-braces */
  });
}

/** Chat-capable ids, chat-mode first, preserving proxy order within each tier. */
export function selectableModelIds(list: ModelList): string[] {
  const usable = list.models.filter(isChatCapable);
  const chat = usable.filter((m) => m.mode === "chat").map((m) => m.id);
  const rest = usable.filter((m) => m.mode !== "chat").map((m) => m.id);
  return [...chat, ...rest];
}

/** Sync cache-only variant for the autocomplete path. undefined = cold cache. */
export function getCachedSelectableModelIds(): string[] | undefined {
  const list = getCachedModelList();
  return list ? selectableModelIds(list) : undefined;
}

/** Ids to choose from right now: the cached list, or the built-in one. Sync. */
export function knownModelIds(): string[] {
  return getCachedSelectableModelIds() ?? claude.builtinModels();
}

/**
 * Filter ids by a case-insensitive substring query.
 *
 * The AUTOCOMPLETE_LIMIT slice happens here rather than at call sites — Discord
 * rejects a response with more than 25 choices outright, and the catalog
 * already exceeds that.
 */
export function rankModelIds(ids: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  const matched = q.length === 0 ? [...ids] : ids.filter((id) => id.toLowerCase().includes(q));
  return matched.slice(0, AUTOCOMPLETE_LIMIT);
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

/** Persisted selection, or undefined. Never throws (DB may not be initialized). */
export function getSelectedModel(): string | undefined {
  try {
    return candidate(getConfig(MODEL_CONFIG_KEY));
  } catch {
    return undefined;
  }
}

export function setSelectedModel(id: string): void {
  setConfig(MODEL_CONFIG_KEY, cleanModelName(id));
  deleteConfig(AUTO_CONFIG_KEY);
  warnedIds.clear();
}

export function clearSelectedModel(): void {
  deleteConfig(MODEL_CONFIG_KEY);
  deleteConfig(AUTO_CONFIG_KEY);
  warnedIds.clear();
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the model to use and report which tier won.
 *
 * Precedence: explicit override (per-cron-job, or the model router's pick for
 * a new interactive session — see shared/model-router.ts, which itself yields
 * to a persisted selection) > persisted selection > the ANTHROPIC_MODEL env
 * var > defaultModel().
 *
 * The persisted selection deliberately outranks the env var: a runtime choice
 * that a deploy-time value could override would not be a runtime choice, and a
 * stale env value would silently defeat every selection.
 *
 * Never throws.
 */
export function describeModelResolution(override?: string): ModelResolution {
  const saved = getSelectedModel();
  const env = candidate(process.env.ANTHROPIC_MODEL);
  const cleanOverride = candidate(override);

  let model: string;
  let source: ModelResolution["source"];
  if (cleanOverride) {
    model = cleanOverride;
    source = "override";
  } else if (saved) {
    model = saved;
    source = "config";
  } else if (env) {
    model = env;
    source = "env";
  } else {
    model = defaultModel();
    source = "default";
  }

  const resolution: ModelResolution = { model, source, saved, env };

  // Self-heal a model the proxy no longer advertises. Only acts on a warm
  // catalog — a cold cache must never block a message.
  const cached = getCachedModelIdSet();
  if (cached && !isModelOffered(model, cached)) {
    const ids = getCachedSelectableModelIds() ?? [];
    const sameFamily = (() => {
      const fam = parseModelFamily(model)?.family;
      return fam ? pickByFamily(fam, ids) : undefined;
    })();
    const replacement =
      sameFamily ?? (cached.has(defaultModel()) ? defaultModel() : pickClosestModel(undefined, ids));
    if (replacement && replacement !== model) {
      if (!warnedIds.has(model)) {
        warnedIds.add(model);
        log.warn(
          `Model "${model}" (from ${source}) is not offered by the model endpoint — using "${replacement}"`,
        );
      }
      resolution.model = replacement;
      resolution.healed = true;
    }
  }

  return resolution;
}

function getCachedModelIdSet(): Set<string> | undefined {
  const list = getCachedModelList();
  return list ? new Set(list.models.map((m) => m.id)) : undefined;
}

/**
 * The model to send to the API. Sync, never throws — sits on the message hot path.
 */
export function resolveModel(override?: string): string {
  try {
    return describeModelResolution(override).model;
  } catch {
    return candidate(override) ?? candidate(process.env.ANTHROPIC_MODEL) ?? defaultModel();
  }
}

/**
 * The model for a session. `SDK_ANTHROPIC_MODEL` is the operator's default for
 * sessions: a `/model` selection and an explicit override (a thread's or a cron
 * job's own model) both outrank it.
 */
export function resolveSessionModel(override?: string): string {
  const pin = pickSdkEnv(process.env, "ANTHROPIC_MODEL");
  return pin && !override && !getSelectedModel() ? pin : resolveModel(override);
}

/** Strongest to weakest; a fallback only ever steps down this list. */
const DOWNGRADE_ORDER: readonly string[] = ["mythos", "fable", "opus", "sonnet", "haiku"];

/**
 * The model an SDK session should fail over to when `primary` is overloaded or
 * unavailable. Steps down one family at a time (opus -> sonnet -> haiku), picks
 * the newest of that family from the catalog, and never returns `primary`
 * itself. The weakest family has nowhere to step down to, so it falls back to
 * another haiku version if one exists. `explicit` is the operator override:
 * "off"/"none"/"false" disables, anything else wins verbatim (unless it equals
 * `primary`). Without a pin, `envModel` (the ANTHROPIC_MODEL env value, passed
 * in so this stays pure) is the default fallback unless it equals `primary`.
 * Sync, never throws; undefined means "no fallback".
 */
export function resolveFallbackModel(
  primary: string,
  explicit?: string,
  ids?: readonly string[],
  envModel?: string,
): string | undefined {
  try {
    const pinned = candidate(explicit);
    if (pinned) {
      if (/^(off|none|false|0)$/i.test(pinned)) return undefined;
      return pinned === primary ? undefined : pinned;
    }
    const fromEnv = candidate(envModel);
    if (fromEnv && fromEnv !== primary) return fromEnv;
    const catalog = (ids ?? getCachedSelectableModelIds() ?? claude.builtinModels()).filter(
      (id) => id !== primary,
    );
    const own = parseModelFamily(primary)?.family;
    const idx = own ? DOWNGRADE_ORDER.indexOf(own) : -1;
    const lower = idx >= 0 ? DOWNGRADE_ORDER.slice(idx + 1) : FAMILY_FALLBACK_ORDER;
    for (const family of lower) {
      const hit = pickByFamily(family, catalog);
      if (hit) return hit;
    }
    return own ? pickByFamily(own, catalog) : undefined;
  } catch {
    return undefined;
  }
}
