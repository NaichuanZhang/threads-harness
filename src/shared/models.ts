import { getConfig, setConfig, deleteConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { providerOf, setUpProviders } from "../providers/registry.js";
import type { AgentProvider, ProviderId, ProviderModel } from "../providers/types.js";
import { pickSdkEnv } from "../sdk/env.js";
import { getAppConfig } from "./config.js";
import { parseModelFamily } from "./model-id.js";

export { parseModelFamily, type ParsedModelId } from "./model-id.js";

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
  return setUpProviders()[0].builtinModels()[0];
}

/** Order tried when a model (or its whole family) is gone from the catalog. */
export const FAMILY_FALLBACK_ORDER: readonly string[] = ["opus", "sonnet", "haiku"];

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

/** The last list each provider gave. One that fails must not cost the others theirs. */
const catalogs = new Map<ProviderId, { models: ProviderModel[]; fetchedAt: number }>();
/** How large an agent took a model to be when it ran, by id or `local:<server>`. It goes by that, whatever the list says. */
const windowsSeen = new Map<string, number>();
const failedAt = new Map<ProviderId, number>();
const inflight = new Map<ProviderId, Promise<ProviderModel[] | undefined>>();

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

/** What is known without asking anyone. */
function builtinList(provider: AgentProvider): ProviderModel[] {
  return provider.builtinModels().map((id) => ({ id, mode: "chat" }));
}

function isChatCapable(model: ProviderModel): boolean {
  if (model.mode && NON_CHAT_MODES.has(model.mode)) return false;
  return !NON_CHAT_PREFIXES.some((p) => model.id.startsWith(p));
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

async function fetchFrom(provider: AgentProvider): Promise<ProviderModel[] | undefined> {
  try {
    const models = await provider.listModels();
    // Nobody to ask is not a failure, so there is nothing to wait for either.
    if (!models) return undefined;
    if (models.length === 0) throw new Error("the list came back empty");
    log.info(`Fetched ${models.length} models from ${provider.label}`);
    catalogs.set(provider.id, { models, fetchedAt: Date.now() });
    failedAt.delete(provider.id);
    return models;
  } catch (err: unknown) {
    log.warn(`${provider.label} model list fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    failedAt.set(provider.id, Date.now());
    return undefined;
  }
}

/** What the provider said, while that is recent enough. Sync. */
function listed(provider: AgentProvider): ProviderModel[] | undefined {
  const catalog = catalogs.get(provider.id);
  return catalog && Date.now() - catalog.fetchedAt < CACHE_TTL_MS ? catalog.models : undefined;
}

/** Chat-capable ids a provider has listed. Undefined when it has not, so nothing can be said to be missing. */
export function listedModelIds(provider: AgentProvider): string[] | undefined {
  const models = listed(provider);
  return models && selectableModelIds({ models, source: "cache" });
}

function listFrom(provider: AgentProvider, force: boolean): Promise<ProviderModel[] | undefined> {
  if (!force) {
    const known = listed(provider);
    if (known) return Promise.resolve(known);
    if (Date.now() - (failedAt.get(provider.id) ?? 0) < FAILURE_BACKOFF_MS) return Promise.resolve(undefined);
  }
  // Collapse concurrent callers (e.g. autocomplete keystrokes) into one request.
  const running = inflight.get(provider.id);
  if (running) return running;
  const request = fetchFrom(provider).finally(() => inflight.delete(provider.id));
  inflight.set(provider.id, request);
  return request;
}

/**
 * The models of every provider somebody signed in for, from the cache while it is
 * fresh. Never throws: a provider that cannot be read contributes its built-in
 * models, and the whole list then counts as "fallback". Failures are not cached,
 * but are rate-limited by FAILURE_BACKOFF_MS so a down proxy is not hammered.
 */
export async function listModels(opts?: { force?: boolean }): Promise<ModelList> {
  const providers = setUpProviders();
  const force = opts?.force === true;
  const cached = !force && providers.every((provider) => listed(provider) !== undefined);
  const lists = await Promise.all(providers.map((provider) => listFrom(provider, force)));
  const models = lists.flatMap((list, index) => list ?? builtinList(providers[index]));
  if (lists.some((list) => list === undefined)) return { models, source: "fallback" };
  const fetchedAt = Math.min(...providers.map(({ id }) => catalogs.get(id)?.fetchedAt ?? Date.now()));
  return { models, source: cached ? "cache" : "proxy", fetchedAt };
}

/** Cached catalog only — undefined while no provider has been read. Sync; safe on latency-critical paths. */
export function getCachedModelList(): ModelList | undefined {
  const providers = setUpProviders();
  if (!providers.some(listed)) return undefined;
  return { models: providers.flatMap((provider) => listed(provider) ?? builtinList(provider)), source: "cache" };
}

export function invalidateModelCache(): void {
  catalogs.clear();
  windowsSeen.clear();
  failedAt.clear();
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

/**
 * Ids somebody can name right now: the last list each provider gave, however old,
 * or its built-in one. Sync.
 */
export function knownModelIds(): string[] {
  const models = setUpProviders().flatMap((provider) => catalogs.get(provider.id)?.models ?? builtinList(provider));
  return selectableModelIds({ models, source: "cache" });
}

/** An agent said how many tokens it takes this model, or the one of `local:<server>`, to hold. */
export function rememberWindow(id: string, tokens: number): void {
  windowsSeen.set(id, tokens);
}

/** How many tokens each model of a provider uses, by id: those it last listed for conversations. Sync. */
export function modelWindows(provider: AgentProvider): Record<string, number> {
  const listed = (catalogs.get(provider.id)?.models ?? []).filter(isChatCapable).map(({ id }) => id);
  const corrected = Object.keys(getAppConfig().modelWindows).filter((id) => providerOf(id) === provider);
  const ids = [...new Set([...listed, ...corrected])];
  return Object.fromEntries(ids.flatMap((id) => {
    const tokens = usedWindow(id);
    return tokens ? [[id, tokens]] : [];
  }));
}

/** How many tokens a model takes, when the operator or its provider said so. Sync. */
export function modelWindow(id: string): number | undefined {
  const { [id]: corrected } = getAppConfig().modelWindows;
  return corrected ?? catalogs.get(providerOf(id).id)?.models.find((model) => model.id === id)?.maxInputTokens;
}

/** How many of them its agent uses: all, or less when it said so. Sync. */
export function usedWindow(id: string, takes = modelWindow(id)): number | undefined {
  const seen = windowsSeen.get(id);
  return seen === undefined ? takes : Math.min(seen, takes ?? seen);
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

  const replacement = replacementFor(model);
  if (!replacement || replacement === model) return resolution;
  if (!warnedIds.has(model)) {
    warnedIds.add(model);
    log.warn(`Model "${model}" (from ${source}) is not offered — using "${replacement}"`);
  }
  return { ...resolution, model: replacement, healed: true };
}

/**
 * Another model for one that is gone, from the same provider. Only acts on a warm
 * catalog — a cold cache must never block a message — or when the provider
 * itself cannot run.
 */
function replacementFor(model: string): string | undefined {
  const provider = providerOf(model);
  if (!provider.isReady()) return defaultModel();
  const own = listedModelIds(provider);
  if (!own || own.length === 0 || isModelOffered(model, listed(provider)!.map(({ id }) => id))) return undefined;
  const family = parseModelFamily(model)?.family;
  const [preferred] = provider.builtinModels();
  return (family && pickByFamily(family, own)) ?? (own.includes(preferred) ? preferred : pickClosestModel(undefined, own));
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

/** The first of these that is the provider's own, or a stand-in for one it no longer has. */
function firstOf(provider: AgentProvider, choices: readonly (string | undefined)[]): string {
  const [preferred] = provider.builtinModels();
  const id = [...choices, preferred].find((choice): choice is string => choice !== undefined && providerOf(choice) === provider);
  // A provider that cannot run keeps the choice: it will say what is wrong itself.
  return id === undefined ? preferred : provider.isReady() ? (replacementFor(id) ?? id) : id;
}

/** A model for one provider, when the bot-wide choice may belong to another. */
export function resolveModelFor(provider: AgentProvider): string {
  return firstOf(provider, [resolveModel(), candidate(process.env.ANTHROPIC_MODEL)]);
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

/** What a session runs on once nothing is chosen with `/model` any more. */
export const unchosenSessionModel = (): string =>
  pickSdkEnv(process.env, "ANTHROPIC_MODEL") ?? resolveModel(candidate(process.env.ANTHROPIC_MODEL) ?? defaultModel());

/**
 * `SDK_ANTHROPIC_MODEL`, where it decides: it is this provider's, and no `/model`
 * selection is. As written, also when the model list does not have it, because
 * the operator may know a model the list leaves out.
 */
export function sessionPinFor(provider: AgentProvider): string | undefined {
  const pin = pickSdkEnv(process.env, "ANTHROPIC_MODEL");
  const saved = getSelectedModel();
  if (!pin || providerOf(pin) !== provider || (saved && providerOf(saved) === provider)) return undefined;
  return pin;
}

/** The same for one provider. `own` are the job's and the thread's models, which come first. */
export function resolveSessionModelFor(provider: AgentProvider, own: readonly (string | undefined)[]): string {
  const pin = sessionPinFor(provider);
  if (pin && !own.some((model) => model && providerOf(model) === provider)) return pin;
  return firstOf(provider, [...own, resolveSessionModel(), candidate(process.env.ANTHROPIC_MODEL)]);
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
    const provider = providerOf(primary);
    const fromEnv = candidate(envModel);
    if (fromEnv && fromEnv !== primary && providerOf(fromEnv) === provider) return fromEnv;
    const catalog = (ids ?? listedModelIds(provider) ?? provider.builtinModels()).filter((id) => id !== primary);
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
