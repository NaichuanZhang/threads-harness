// Settings for sessions that come from the environment.

/** Read `SDK_<name>`; undefined when it is unset or empty. */
export function pickSdkEnv(
  source: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  return source[`SDK_${name}`] || undefined;
}

const DEFAULT_COMPACT_PCT = 80;

/**
 * How full the context window may get before a conversation is summarised. The
 * variable is Claude's own, so it is not named after this bot.
 */
export function compactAtPercent(env: NodeJS.ProcessEnv = process.env): number {
  const set = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  return set > 0 && set <= 100 ? set : DEFAULT_COMPACT_PCT;
}
