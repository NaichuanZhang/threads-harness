/** Discord refuses a longer message, and a refused alert is no alert. */
const DISCORD_MAX_CHARS = 2000;

/** The facts, then as many of the newest log lines as fit. */
export function crashAlert(facts: readonly string[], logTail: string): string {
  const top = [...facts, "", "```", ""].join("\n");
  const end = "\n```";
  const room = DISCORD_MAX_CHARS - top.length - end.length;
  return top + logTail.replaceAll("```", "'''").slice(-room) + end;
}
