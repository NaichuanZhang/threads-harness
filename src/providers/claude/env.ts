// ---------------------------------------------------------------------------
// The environment of Claude's CLI
//
// The Claude Agent SDK forks its own CLI as a child process, and that child
// inherits our entire environment. This is a deliberate operator choice: the
// session is unrestricted, so it sees every secret this process holds
// (Discord token, GitHub token, provider API keys) and anything it runs
// through Bash sees them too.
//
// There used to be an allowlist here that stripped secrets. It was removed on
// request, along with the (already unenforced) tool-call policy that lived
// beside it.
// To restore the boundary, filter `source` through an explicit allowlist again
// instead of spreading it.
// ---------------------------------------------------------------------------

import { pickSdkEnv } from "../../sdk/env.js";

/**
 * The window that `StartOptions.compactAtPercent` counts from, in tokens. The CLI
 * takes the model's own window when that is smaller, and keeps 20,000 tokens free
 * for a reply: with 80%, a 1M model is summarised at 304,000 tokens and a 200K
 * one at 144,000.
 *
 * Set the two together. A percentage alone makes the CLI drop the 400,000 window
 * it uses by itself behind a proxy, so it summarises later than without one, and
 * it does nothing on a 200K model. The CLI ignores "0" for both.
 *
 * Its getContextUsage() shows the window but not the percentage, so do not check
 * the percentage with that.
 */
const DEFAULT_AUTO_COMPACT_WINDOW = "400000";

export interface ClaudeEnvOptions {
  /** Source environment. Defaults to process.env. */
  source?: NodeJS.ProcessEnv;
  /** Extra values to set explicitly, applied last so they win. */
  overrides?: Record<string, string | undefined>;
}

/**
 * Build the environment for an SDK child process.
 *
 * The full source environment is forwarded, then the marker, the memory switch and
 * the compaction window are set, then the SDK_* model overrides are applied, then
 * explicit `overrides` win. No variable is withheld — including DISCORD_BOT_TOKEN,
 * GH_TOKEN and every provider key.
 */
export function buildClaudeEnv(
  options: ClaudeEnvOptions = {},
): Record<string, string | undefined> {
  const source = options.source ?? process.env;

  // Full inheritance — nothing is filtered out.
  const env: Record<string, string | undefined> = { ...source };

  // Marker so a session child is identifiable from inside the workspace.
  env.DISCORDCLAW_SDK = "1";

  // Off: Claude Code's own memory of this checkout, which belongs to the person
  // hosting the bot. The bot has its own. Not the `autoMemoryEnabled` setting,
  // because a 0 for this variable in the shell outranks that. A settings file
  // outranks this in turn, so conversations also get it in session.ts.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";

  env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ||= DEFAULT_AUTO_COMPACT_WINDOW;

  // Session-only overrides, so an operator can point sessions at a separate
  // key/endpoint (or a cheaper model) than the rest of the bot uses.
  const sessionKey = pickSdkEnv(source, "ANTHROPIC_API_KEY");
  if (sessionKey) {
    env.ANTHROPIC_API_KEY = sessionKey;
    delete env.ANTHROPIC_AUTH_TOKEN;
  }

  const baseUrl = pickSdkEnv(source, "ANTHROPIC_BASE_URL");
  if (baseUrl) {
    env.ANTHROPIC_BASE_URL = baseUrl;
  }

  const sessionModel = pickSdkEnv(source, "ANTHROPIC_MODEL");
  if (sessionModel) {
    env.ANTHROPIC_MODEL = sessionModel;
  }

  for (const [key, value] of Object.entries(options.overrides ?? {})) {
    env[key] = value;
  }

  return env;
}
