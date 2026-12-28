// Settings for sessions that come from the environment.

/** Read `SDK_<name>`; undefined when it is unset or empty. */
export function pickSdkEnv(
  source: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  return source[`SDK_${name}`] || undefined;
}

/** How long a turn may take before it is ended. */
export const turnTimeoutMs = (env: NodeJS.ProcessEnv = process.env): number =>
  Number(pickSdkEnv(env, "TURN_TIMEOUT_MS") || 15 * 60 * 1000);

export const DEFAULT_COMPACT_PCT = 80;

/**
 * How full the context window may get before a conversation is summarised. The
 * variable is Claude's own, so it is not named after this bot. Undefined for the
 * documented "0": the provider decides, as it would without this bot.
 */
export function compactAtPercent(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const set = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || DEFAULT_COMPACT_PCT);
  if (set === 0) return undefined;
  return set > 0 && set <= 100 ? set : DEFAULT_COMPACT_PCT;
}
