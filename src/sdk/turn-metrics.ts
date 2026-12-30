// One turn's usage as it is stored with the answer.

import type { TokenUsage } from "../db/index.js";
import type { AgentProvider, TurnUsage } from "../providers/types.js";
import type { ModelServer } from "../shared/local-model.js";
import type { TurnFigures } from "../shared/thread-events.js";
import type { SessionTuning } from "./tuning.js";
import { computeTurnCost } from "./turn-cost.js";
import { decideTurnModel } from "./turn-model.js";

export interface RanOn {
  /** What the agent said it runs on. */
  activeModel: string | null;
  /** The models its own replies came from. */
  turnModels: readonly string[];
  earlierModels?: readonly string[];
  provider: AgentProvider;
  local?: ModelServer;
  tuning: SessionTuning;
  /** The running total before this turn. */
  costBefore: number;
  forkedFrom?: string | null;
}

/** Does it cost money by the turn? Not on a model server, which the CLI prices as Claude, and not on a plan. */
export const isBilled = ({ provider, local }: Pick<RanOn, "provider" | "local">): boolean => !local && provider.auth() !== "plan";

/** The same for whoever counts what is used. */
export const figuresOf = ({ model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd, durationMs }: TokenUsage): TurnFigures => ({
  model: model ?? null,
  inputTokens,
  outputTokens,
  cacheReadTokens: cacheReadTokens ?? 0,
  cacheWriteTokens: cacheCreationTokens ?? 0,
  costUsd: costUsd ?? null,
  durationMs: durationMs ?? null,
});

export function turnMetrics(usage: TurnUsage, ran: RanOn): TokenUsage {
  const { activeModel, turnModels, earlierModels = [], provider, local, tuning, costBefore, forkedFrom } = ran;
  const { model } = decideTurnModel({ activeModel, turnModels, earlierModels, usageModel: usage.model ?? null });
  return {
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheCreationTokens: usage.cacheWriteTokens,
    cacheReadTokens: usage.cacheReadTokens,
    provider: local ? `local:${local.name}` : provider.id,
    ...(tuning.effort ? { effort: tuning.effort } : {}),
    ...(isBilled(ran) && usage.totalCostUsd !== undefined ? { costUsd: computeTurnCost(usage.totalCostUsd, costBefore) } : {}),
    ...(usage.durationMs > 0 ? { durationMs: usage.durationMs } : {}),
    ...(forkedFrom ? { forkedFrom } : {}),
  };
}
