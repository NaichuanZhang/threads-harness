// Claude's CLI on a local model server, which speaks the same API at another address.

import { getLocalModelConfig, type LocalModelConfig } from "../../shared/local-model.js";
import { CLOUD_SWITCHES } from "./auth.js";

/**
 * What the CLI would take along from the bot's own connection: the switches to a
 * cloud account and a socket, which beat the address, the switch for a gateway, and
 * a proxy's headers, body fields and metadata, which can hold a secret. The CLI
 * reads an empty value as not set.
 */
const BOT_CONNECTION: readonly string[] = [
  ...CLOUD_SWITCHES,
  "CLAUDE_CODE_USE_GATEWAY",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_EXTRA_BODY",
  "CLAUDE_CODE_EXTRA_METADATA",
];

/**
 * Lean tool set for local sessions. A 32K window cannot hold the full Claude
 * Code preset plus ~60 bridged tool schemas and still leave room to talk.
 */
export const LOCAL_BUILTIN_TOOLS: readonly string[] = ["Bash", "Read", "Write", "Edit", "Grep", "Glob"];

/**
 * Env overrides that point an SDK child at the local server. Applied last by
 * `buildClaudeEnv`, so they beat `SDK_ANTHROPIC_*` and the cloud credentials.
 * The cloud auth token is replaced (not just shadowed) so it is never sent to
 * the local box.
 */
export function buildLocalModelEnv(cfg: LocalModelConfig = getLocalModelConfig()): Record<string, string> {
  return {
    ...Object.fromEntries(BOT_CONNECTION.map((name) => [name, ""])),
    ANTHROPIC_BASE_URL: cfg.baseUrl,
    ANTHROPIC_API_KEY: "sk-local",
    ANTHROPIC_AUTH_TOKEN: "sk-local",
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
