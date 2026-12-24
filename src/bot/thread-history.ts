/**
 * When each thread was last cleared with /clear.
 *
 * A session's own context is dropped with the session. This cutoff is for tools
 * that read Discord directly (`get_channel_history`), so they do not bring back
 * messages the user cleared. In memory only: a restart forgets it.
 */

const clearedAt = new Map<string, number>();

export function markThreadCleared(threadId: string): void {
  clearedAt.set(threadId, Date.now());
}

/** Timestamp of the last /clear for a thread, or null if it was never cleared. */
export function getThreadClearCutoff(threadId: string): number | null {
  return clearedAt.get(threadId) ?? null;
}
