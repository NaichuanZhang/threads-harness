// ---------------------------------------------------------------------------
// SDK sessions — child process environment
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

/** Read `SDK_<name>`; undefined when it is unset or empty. */
export function pickSdkEnv(
  source: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  return source[`SDK_${name}`] || undefined;
}

const pick = pickSdkEnv;

/**
 * When the CLI summarises a conversation: at this percentage of the window, not
 * counting the 20,000 tokens it reserves for a reply. That is 304,000 tokens on
 * a 1M model and 144,000 on a 200K one.
 *
 * Set the two together. A percentage alone makes the CLI drop the 400,000 window
 * it uses by itself behind a proxy, so it summarises later than without one, and
 * it does nothing on a 200K model. The CLI ignores "0" for both.
 *
 * Its getContextUsage() shows the window but not the percentage, so do not check
 * the percentage with that.
 */
const DEFAULT_AUTOCOMPACT_PCT = "80";
const DEFAULT_AUTO_COMPACT_WINDOW = "400000";

export interface BuildSdkEnvOptions {
  /** Source environment. Defaults to process.env. */
  source?: NodeJS.ProcessEnv;
  /** Extra values to set explicitly, applied last so they win. */
  overrides?: Record<string, string | undefined>;
}

/**
 * Build the environment for an SDK child process.
 *
 * The full source environment is forwarded, then the marker and the compaction
 * defaults are set, then the SDK_* model overrides are applied, then explicit
 * `overrides` win. No variable is withheld — including DISCORD_BOT_TOKEN,
 * GH_TOKEN and every provider key.
 */
export function buildSdkEnv(
  options: BuildSdkEnvOptions = {},
): Record<string, string | undefined> {
  const source = options.source ?? process.env;

  // Full inheritance — nothing is filtered out.
  const env: Record<string, string | undefined> = { ...source };

  // Marker so a session child is identifiable from inside the workspace.
  env.DISCORDCLAW_SDK = "1";

  env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ||= DEFAULT_AUTOCOMPACT_PCT;
  env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ||= DEFAULT_AUTO_COMPACT_WINDOW;

  // Session-only overrides, so an operator can point sessions at a separate
  // key/endpoint (or a cheaper model) than the rest of the bot uses.
  const sessionKey = pick(source, "ANTHROPIC_API_KEY");
  if (sessionKey) {
    env.ANTHROPIC_API_KEY = sessionKey;
    delete env.ANTHROPIC_AUTH_TOKEN;
  }

  const baseUrl = pick(source, "ANTHROPIC_BASE_URL");
  if (baseUrl) {
    env.ANTHROPIC_BASE_URL = baseUrl;
  }

  const sessionModel = pick(source, "ANTHROPIC_MODEL");
  if (sessionModel) {
    env.ANTHROPIC_MODEL = sessionModel;
  }

  for (const [key, value] of Object.entries(options.overrides ?? {})) {
    env[key] = value;
  }

  return env;
}
