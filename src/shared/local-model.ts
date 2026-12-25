// ---------------------------------------------------------------------------
// Local model sessions — a thread whose SDK child talks to a self-hosted
// llama.cpp / llama-swap server (`localLlm` in data/config.json) instead of the
// cloud proxy.
//
// llama.cpp serves Anthropic's `/v1/messages` + `/v1/messages/count_tokens`
// natively, so the bundled Claude Code CLI can point straight at it with
// ANTHROPIC_BASE_URL — no translation proxy. Off by default: only a channel or
// thread with `settings.localModel === true` (set by `/local mode:on`) is
// affected. Thread row first, then the parent, so a thread can opt out under a
// local channel (`false` on the thread wins).
//
// The same switch can point at a second server: `settings.localModel === "free"`
// is the free-model gateway (`freeLlm`, e.g. FreeLLMAPI). It has its own address,
// key and limits, and unlike a local model it sends the conversation to outside
// providers.
//
// Pure apart from reading process.env and data/config.json — no db import, so it is testable and
// importable from the session without widening its module graph.
// ---------------------------------------------------------------------------

import { getAppConfig, type AppConfig } from "./config.js";

export const DEFAULT_LOCAL_LLM_BASE_URL = "http://localhost:8080";
/** llama-server ignores the name; llama-swap needs the real one in config. */
export const DEFAULT_LOCAL_LLM_MODEL = "local-model";
export const DEFAULT_LOCAL_LLM_CONTEXT = 32768;
export const DEFAULT_LOCAL_LLM_MAX_OUTPUT = 8192;

export const DEFAULT_FREE_LLM_BASE_URL = "http://localhost:3001";
/** The gateway picks a model for each request. */
export const DEFAULT_FREE_LLM_MODEL = "auto";
export const DEFAULT_FREE_LLM_CONTEXT = 65536;

/** Settings key on `channel_configs.settings`: true (local), "free", or false. */
export const LOCAL_MODEL_SETTING = "localModel";

/** The servers a session can run on instead of the cloud. */
export type LocalEndpoint = "local" | "free";

/**
 * Lean tool set for local sessions. A 32K window cannot hold the full Claude
 * Code preset plus ~60 bridged tool schemas and still leave room to talk.
 */
export const LOCAL_BUILTIN_TOOLS: readonly string[] = ["Bash", "Read", "Write", "Edit", "Grep", "Glob"];
export const LOCAL_BRIDGE_TOOLS: readonly string[] = ["send_message", "send_file", "memory_search"];

export interface LocalModelConfig {
  baseUrl: string;
  model: string;
  contextTokens: number;
  maxOutputTokens: number;
  /** Sent instead of the cloud credentials. */
  apiKey: string;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The CLI appends /v1/messages itself; tolerate an OpenAI-style …/v1 value. */
function serverRoot(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function getLocalModelConfig(
  source: NodeJS.ProcessEnv = process.env,
  file: AppConfig["localLlm"] = getAppConfig().localLlm,
): LocalModelConfig {
  return {
    baseUrl: serverRoot(source.LOCAL_LLM_BASE_URL?.trim() || file.baseUrl || DEFAULT_LOCAL_LLM_BASE_URL),
    model: source.LOCAL_LLM_MODEL?.trim() || file.model || DEFAULT_LOCAL_LLM_MODEL,
    contextTokens: positiveInt(source.LOCAL_LLM_CONTEXT, DEFAULT_LOCAL_LLM_CONTEXT),
    maxOutputTokens: positiveInt(source.LOCAL_LLM_MAX_OUTPUT, DEFAULT_LOCAL_LLM_MAX_OUTPUT),
    apiKey: "sk-local",
  };
}

export function getFreeModelConfig(
  source: NodeJS.ProcessEnv = process.env,
  file: AppConfig["freeLlm"] = getAppConfig().freeLlm,
): LocalModelConfig {
  return {
    baseUrl: serverRoot(source.FREE_LLM_BASE_URL?.trim() || file.baseUrl || DEFAULT_FREE_LLM_BASE_URL),
    model: source.FREE_LLM_MODEL?.trim() || file.model || DEFAULT_FREE_LLM_MODEL,
    contextTokens: positiveInt(source.FREE_LLM_CONTEXT, DEFAULT_FREE_LLM_CONTEXT),
    maxOutputTokens: positiveInt(source.FREE_LLM_MAX_OUTPUT, DEFAULT_LOCAL_LLM_MAX_OUTPUT),
    apiKey: source.FREE_LLM_API_KEY?.trim() || "sk-free",
  };
}

/** `free` is offered only once an address and a key are set. */
export function isFreeModelConfigured(
  source: NodeJS.ProcessEnv = process.env,
  file: AppConfig["freeLlm"] = getAppConfig().freeLlm,
): boolean {
  return Boolean((source.FREE_LLM_BASE_URL?.trim() || file.baseUrl) && source.FREE_LLM_API_KEY?.trim());
}

export function getEndpointConfig(endpoint: LocalEndpoint): LocalModelConfig {
  return endpoint === "free" ? getFreeModelConfig() : getLocalModelConfig();
}

export function endpointEmoji(endpoint: LocalEndpoint): string {
  return endpoint === "free" ? "🆓" : "🏠";
}

/** Whether a row decides for itself. Anything else (unset, garbage) inherits. */
export function hasOwnEndpoint(settings: Record<string, unknown> | undefined): boolean {
  const value = settings?.[LOCAL_MODEL_SETTING];
  return typeof value === "boolean" || value === "free";
}

/** The server a conversation runs on, thread first, then parent. Undefined is the cloud. */
export function resolveLocalEndpoint(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): LocalEndpoint | undefined {
  const value = (hasOwnEndpoint(own) ? own : parent)?.[LOCAL_MODEL_SETTING];
  if (value === "free") return "free";
  return value === true ? "local" : undefined;
}

/** True when a conversation runs on either server, so no cloud model applies. */
export function resolveLocalModelFlag(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): boolean {
  return resolveLocalEndpoint(own, parent) !== undefined;
}

/**
 * Env overrides that point an SDK child at the local server. Applied last by
 * `buildSdkEnv`, so they beat `SDK_ANTHROPIC_*` and the cloud credentials.
 * The cloud auth token is replaced (not just shadowed) so it is never sent to
 * the local box.
 */
export function buildLocalModelEnv(cfg: LocalModelConfig = getLocalModelConfig()): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: cfg.baseUrl,
    ANTHROPIC_API_KEY: cfg.apiKey,
    ANTHROPIC_AUTH_TOKEN: cfg.apiKey,
    ANTHROPIC_MODEL: cfg.model,
    // Background calls (titles, summaries, compaction helpers) ask for these
    // aliases; the local server only knows one model id.
    ANTHROPIC_SMALL_FAST_MODEL: cfg.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: cfg.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: cfg.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: cfg.model,
    CLAUDE_CODE_SUBAGENT_MODEL: cfg.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
    // The CLI assumes a 1M window for an unknown model id; tell it the truth so
    // it compacts before llama.cpp rejects the prompt.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(cfg.contextTokens),
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(cfg.contextTokens),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(cfg.maxOutputTokens),
    // A cold llama-swap load takes minutes before the first byte.
    API_TIMEOUT_MS: "600000",
    // Tool search answers ToolSearch with Anthropic-only `tool_reference`
    // content blocks; llama.cpp's Jinja chat templates raise on them (API 500)
    // and the block stays in the transcript, so every resume fails again.
    // Load every tool up front instead.
    ENABLE_TOOL_SEARCH: "false",
  };
}

/** Below this window the full claude_code preset + tool schemas do not fit. */
export const LEAN_CONTEXT_THRESHOLD = 65536;

/**
 * Lean (short prompt, 6 built-ins + 3 bridged tools) or full (normal preset,
 * skills, project CLAUDE.md, every bridged tool).
 * `LOCAL_LLM_LEAN=on|off|auto` (default auto: lean below 64K context).
 */
export function isLeanLocal(source: NodeJS.ProcessEnv = process.env): boolean {
  const mode = (source.LOCAL_LLM_LEAN ?? "auto").trim().toLowerCase();
  if (["on", "1", "true", "yes"].includes(mode)) return true;
  if (["off", "0", "false", "no"].includes(mode)) return false;
  return getLocalModelConfig(source).contextTokens < LEAN_CONTEXT_THRESHOLD;
}

/**
 * Free-gateway sessions are lean unless `FREE_LLM_LEAN=off`: the full prompt and
 * tool list use up free quotas quickly, and carry more of the operator's notes
 * to outside providers.
 */
export function isLeanFree(source: NodeJS.ProcessEnv = process.env): boolean {
  return !["off", "0", "false", "no"].includes((source.FREE_LLM_LEAN ?? "").trim().toLowerCase());
}

/** Added to a full local session's prompt. */
export const LOCAL_MODEL_NOTE = [
  "",
  "",
  "## Local model limits",
  "",
  "You are running on a local model for simple-to-medium tasks. If the user asks",
  "for a change to the bot itself, or for work that needs stronger reasoning,",
  "tell them to start a cloud thread for it.",
].join("\n");

/** The same, for a full session on the free gateway. */
export const FREE_MODEL_NOTE = LOCAL_MODEL_NOTE.replace("## Local model limits", "## Free model limits").replace(
  "running on a local model",
  "running on a free hosted model",
);
