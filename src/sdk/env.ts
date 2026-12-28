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

/** Did the operator set one of the two variables that say when a conversation is summarised? They are Claude's own. */
export function setsCompaction(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
}

/** What the percentage is while only the window is set. */
export const DEFAULT_COMPACT_PCT = 80;

/**
 * The operator's percentage. For Claude it counts from the operator's window, or the
 * model's where that is smaller. Undefined for the documented "0": the provider
 * decides, as it would without this bot.
 */
export function compactAtPercent(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const set = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || DEFAULT_COMPACT_PCT);
  if (set === 0) return undefined;
  return set > 0 && set <= 100 ? set : DEFAULT_COMPACT_PCT;
}
