// How hard the model of a server from `modelServers` thinks. Every one takes other levels,
// and many refuse a request with one they do not know, so the operator says which.

import type { ModelServer } from "./local-model.js";

/** From little to much. The ones of `/effort`. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

type Takes = Pick<ModelServer, "efforts">;

/** What an agent asks for while nobody has set anything. */
export const USUAL_EFFORT: EffortLevel = "high";

/**
 * The level to ask for: the wanted one, or else the next lower that the model takes, or
 * else its lowest. Undefined when it takes none, or nobody has said which.
 */
export function effortTaken({ efforts = [] }: Takes, wanted: EffortLevel): EffortLevel | undefined {
  const most = EFFORT_LEVELS.indexOf(wanted);
  const taken = EFFORT_LEVELS.filter((level) => efforts.includes(level));
  return taken.filter((level) => EFFORT_LEVELS.indexOf(level) <= most).at(-1) ?? taken[0];
}

/**
 * Which level applies there and why, for `/effort` and `/model show`. Undefined when none
 * is sent that somebody could choose. `source` says who chose `wanted`.
 */
export function describeServerEffort(server: Takes, wanted: EffortLevel | undefined, source: string): { words: string; source: string } | undefined {
  const asked = wanted ?? USUAL_EFFORT;
  const level = effortTaken(server, asked);
  if (!level) return undefined;
  return { words: level, source: level === asked ? source : `${source}: ${asked}, which this model does not take` };
}

/** Undefined while nobody has turned thinking on for it. */
export function describeThinking({ thinkingTokens }: Pick<ModelServer, "thinkingTokens">): string | undefined {
  return thinkingTokens ? `thinks, with up to ${thinkingTokens.toLocaleString("en-US")} tokens` : undefined;
}
