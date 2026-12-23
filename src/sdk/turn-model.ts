/**
 * Which model a turn ran on, and whether it was a failover.
 *
 * `result.modelUsage` is cumulative over the CLI session — a resumed child
 * carries the transcript it resumed — so its "busiest" model can be one the
 * child never called this turn (e.g. after a `/model` switch, the old model
 * still has far more output tokens). The per-message `model` on main-agent
 * assistant replies is the only per-turn signal, so the footer uses that, and
 * the provider prefix is stripped before comparing (`anthropic.claude-x` and
 * `claude-x` are the same model).
 *
 * Pure: kept out of `session.ts` so a test can import it without the db graph.
 */
export function normalizeModelId(id: string): string {
  return id.trim().replace(/^(anthropic|bedrock|vertex)[./]/i, "");
}

export interface TurnModelDecision {
  /** Model to print in the footer. */
  model: string;
  /** Set only when a main-agent reply this turn came from another model. */
  failoverFrom: string | null;
}

export function decideTurnModel(args: {
  activeModel: string | null;
  /** `message.model` of each main-agent (non-subagent) assistant reply this turn, in order. */
  turnModels: readonly string[];
  /** Fallback label when no main-agent reply was seen (e.g. busiest `modelUsage` entry). */
  usageModel: string | null;
}): TurnModelDecision {
  const { activeModel, turnModels, usageModel } = args;
  const fallback = activeModel ?? usageModel ?? "sdk";
  if (!activeModel || turnModels.length === 0) {
    return { model: fallback, failoverFrom: null };
  }
  const started = normalizeModelId(activeModel);
  const different = turnModels.filter((m) => normalizeModelId(m) !== started);
  if (different.length === 0) return { model: activeModel, failoverFrom: null };
  return { model: different[different.length - 1], failoverFrom: activeModel };
}
