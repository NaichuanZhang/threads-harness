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
// The same switch can name any other server from `modelServers` in
// data/config.json: `settings.localModel === "<name>"`. Each has its own address,
// key and limits. A server that is gone or has no key is an error, never a quiet
// return to the cloud: that would change where the conversation goes and its cost.
//
// Pure apart from reading process.env and data/config.json — no db import, so it is testable and
// importable from the session without widening its module graph.
// ---------------------------------------------------------------------------

import { getAppConfig, type AppConfig } from "./config.js";
import { fillVariables, missingVariable, type ConfigEnv } from "./config-variables.js";
import type { ModelServers } from "./model-servers.js";

export const DEFAULT_LOCAL_LLM_BASE_URL = "http://localhost:8080";
/** llama-server ignores the name; llama-swap needs the real one in config. */
export const DEFAULT_LOCAL_LLM_MODEL = "local-model";
export const DEFAULT_LOCAL_LLM_CONTEXT = 32768;
export const DEFAULT_LOCAL_LLM_MAX_OUTPUT = 8192;

/** Settings key on `channel_configs.settings`: true (local), a server's name, or false. */
export const LOCAL_MODEL_SETTING = "localModel";

/** The server from `localLlm`, which needs no entry in `modelServers`. */
export const LOCAL_SERVER = "local";

/** Sent to a server without a key: the CLI refuses to start without one. */
const NO_KEY = "sk-local";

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

/** A server a session can run on instead of the cloud, ready to use. */
export interface ModelServer extends LocalModelConfig {
  name: string;
  emoji: string;
  description: string;
  lean: boolean;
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
    apiKey: NO_KEY,
  };
}

/**
 * The server with this name. Throws an error worth showing in the channel when
 * it is not in the config or its key is not set.
 */
export function getModelServer(
  name: string,
  env: ConfigEnv = process.env,
  servers: ModelServers = getAppConfig().modelServers,
): ModelServer {
  if (name === LOCAL_SERVER) {
    return {
      ...getLocalModelConfig(),
      name,
      emoji: "🏠",
      description: "your own hardware, private and free",
      lean: isLeanLocal(),
    };
  }
  if (!Object.hasOwn(servers, name)) {
    throw new Error(`Model server "${name}" is not in \`modelServers\` in data/config.json.`);
  }
  const variable = missingVariable(servers[name], env);
  if (variable) throw new Error(`Model server "${name}" needs ${variable} in .env.`);

  const { lean, apiKey, baseUrl, ...rest } = fillVariables(servers[name], env);
  return {
    ...rest,
    name,
    baseUrl: serverRoot(baseUrl),
    apiKey: apiKey ?? NO_KEY,
    lean: lean ?? rest.contextTokens < LEAN_CONTEXT_THRESHOLD,
  };
}

/** The same, or undefined when it cannot be used. */
export function findModelServer(name: string): ModelServer | undefined {
  try {
    return getModelServer(name);
  } catch {
    return undefined;
  }
}

/** Every server that can be chosen now, the local one first. */
export function listModelServers(): ModelServer[] {
  return [LOCAL_SERVER, ...Object.keys(getAppConfig().modelServers)]
    .map(findModelServer)
    .filter((server) => server !== undefined);
}

/** Whether a row decides for itself. Anything else (unset, garbage) inherits. */
export function hasOwnServer(settings: Record<string, unknown> | undefined): boolean {
  const value = settings?.[LOCAL_MODEL_SETTING];
  return typeof value === "boolean" || (typeof value === "string" && value !== "");
}

/** Name of the server a conversation runs on, thread first, then parent. Undefined is the cloud. */
export function resolveServerName(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): string | undefined {
  const value = (hasOwnServer(own) ? own : parent)?.[LOCAL_MODEL_SETTING];
  if (value === true) return LOCAL_SERVER;
  return typeof value === "string" && value ? value : undefined;
}

/** What to store for a server. `true` for the local one, as before there were others. */
export function serverSetting(name: string): string | true {
  return name === LOCAL_SERVER ? true : name;
}

/** True when a conversation runs on any such server, so no cloud model applies. */
export function resolveLocalModelFlag(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): boolean {
  return resolveServerName(own, parent) !== undefined;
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

/** What a turn cost. Only the local server is known to be free; the CLI's figure uses Claude prices. */
export function serverCost(name: string): string {
  return name === LOCAL_SERVER ? "local, $0" : `${name}, cost not tracked`;
}

/** Added to a full session's prompt when it does not run on the cloud. */
export function modelServerNote(server: ModelServer): string {
  const isLocal = server.name === LOCAL_SERVER;
  return [
    "",
    "",
    isLocal ? "## Local model limits" : "## Model limits",
    "",
    `You are running on ${isLocal ? "a local model" : `\`${server.model}\``} for simple-to-medium tasks. If the user asks`,
    "for a change to the bot itself, or for work that needs stronger reasoning,",
    "tell them to start a cloud thread for it.",
  ].join("\n");
}
