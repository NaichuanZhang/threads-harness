// The providers there are. See types.ts for how to add one.

import { claude } from "./claude/index.js";
import { codex } from "./codex/index.js";
import type { AgentProvider } from "./types.js";

/** In order of preference: the first one that is set up answers by default. */
export const PROVIDERS: readonly AgentProvider[] = [claude, codex];

/** Runs `/local` threads. */
export const LOCAL_PROVIDER = PROVIDERS.find((provider) => provider.runsLocalModels) ?? PROVIDERS[0];

/** The provider a model belongs to. */
export function providerOf(model: string): AgentProvider {
  return PROVIDERS.find(({ modelPrefix }) => modelPrefix && model.startsWith(modelPrefix)) ?? claude;
}

/** By its id, as stored with a conversation. Conversations from before there were several are Claude's. */
export function getProvider(id: unknown): AgentProvider {
  return PROVIDERS.find((provider) => provider.id === id) ?? claude;
}

/** Those somebody signed in for this bot. With none, the first: a login on the machine may do. */
export function setUpProviders(): readonly AgentProvider[] {
  const ready = PROVIDERS.filter((provider) => provider.auth() !== "none");
  return ready.length > 0 ? ready : PROVIDERS.slice(0, 1);
}

/** Does this leave the choice to the agent, as `codex/default` does? */
export function isAgentsChoice(model: string): boolean {
  return plainModelId(model) === "default";
}

/** A model's id the way its provider writes it. */
export function plainModelId(model: string): string {
  return model.slice(providerOf(model).modelPrefix.length);
}
