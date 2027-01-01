// Claude's CLI on another model server, which speaks the same API at another address.

import type { LocalModelConfig } from "../../shared/local-model.js";
import { effortTaken, USUAL_EFFORT, type EffortLevel } from "../../shared/server-effort.js";
import { CLOUD_SWITCHES } from "./auth.js";

/**
 * What the CLI would take along from the bot's own connection: the switches to a
 * cloud account and a socket, which beat the address, the switch for a gateway, and
 * a proxy's headers, body fields and metadata, which can hold a secret, and how hard to think. The CLI
 * reads an empty value as not set.
 */
const BOT_CONNECTION: readonly string[] = [
  ...CLOUD_SWITCHES,
  "CLAUDE_CODE_USE_GATEWAY",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_EXTRA_BODY",
  "CLAUDE_CODE_EXTRA_METADATA",
  "CLAUDE_CODE_EFFORT_LEVEL",
];

/** Says no level at all. */
const NO_LEVEL = "unset";

/**
 * What the CLI says about thinking, for the `env` of its settings, which wins over that of a
 * project. It asks every model it does not know for `adaptive` thinking, which some take as
 * none at all, and sends the other kind only from here. The level here counts for everything,
 * also for a subagent or a skill that names its own, which the server may refuse. Empty: the
 * CLI decides.
 */
export function thinkingEnv({ efforts, thinkingTokens }: LocalModelConfig, wanted: EffortLevel = USUAL_EFFORT): Record<string, string> {
  const thinking = { type: "enabled", budget_tokens: thinkingTokens };
  return {
    CLAUDE_CODE_EXTRA_BODY: thinkingTokens ? JSON.stringify({ thinking }) : "",
    CLAUDE_CODE_EFFORT_LEVEL: efforts ? (effortTaken({ efforts }, wanted) ?? NO_LEVEL) : "",
  };
}

/**
 * Lean tool set for local sessions. A 32K window cannot hold the full Claude
 * Code preset plus ~60 bridged tool schemas and still leave room to talk.
 */
export const LOCAL_BUILTIN_TOOLS: readonly string[] = ["Bash", "Read", "Write", "Edit", "Grep", "Glob"];

/**
 * Env overrides that point an SDK child at the server. Applied last by
 * `buildClaudeEnv`, so they beat `SDK_ANTHROPIC_*` and the cloud credentials.
 * Whoever runs the server must not get the cloud's key, so that is replaced.
 */
export function buildLocalModelEnv(cfg: LocalModelConfig): Record<string, string> {
  return {
    ...Object.fromEntries(BOT_CONNECTION.map((name) => [name, ""])),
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
