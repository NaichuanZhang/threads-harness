// The providers there are. See types.ts for how to add one.

import { claude } from "./claude/index.js";
import { codex } from "./codex/index.js";
import type { ServerProtocol } from "../shared/model-servers.js";
import type { AgentProvider } from "./types.js";

/**
 * In order of preference: the first one that is set up answers by default.
 *
 * From a module that needs this list (`shared/local-model.ts`, say) a provider may import
 * only types. Otherwise the list can be made before the provider is.
 */
export const PROVIDERS: readonly AgentProvider[] = [claude, codex];

/** Runs the conversations on a model server that speaks this. */
export function serverProvider(protocol: ServerProtocol): AgentProvider {
  return PROVIDERS.find(({ serverProtocol }) => serverProtocol === protocol) ?? claude;
}

/** The provider a model belongs to. */
export function providerOf(model: string): AgentProvider {
  return PROVIDERS.find(({ modelPrefix }) => modelPrefix && model.startsWith(modelPrefix)) ?? claude;
}

/** By its id, as stored with a conversation. Conversations from before there were several are Claude's. */
export function getProvider(id: unknown): AgentProvider {
  return PROVIDERS.find((provider) => provider.id === id) ?? claude;
}

/** Those somebody signed in for this bot. With none, the first, whose sessions then say what is missing. */
export function setUpProviders(): readonly AgentProvider[] {
  const ready = PROVIDERS.filter((provider) => provider.auth() !== "none");
  return ready.length > 0 ? ready : PROVIDERS.slice(0, 1);
}

/** For the boot log. What one provider lacks is only a problem while nobody else can answer. */
export function startupReport(): { summaries: string[]; warnings: string[] } {
  const nobodyCan = PROVIDERS.every((provider) => provider.auth() === "none");
  const reports = PROVIDERS.map((provider) => ({ label: provider.label, ...provider.status() }));
  return {
    summaries: reports.map(({ label, summary }) => `${label}: ${summary}`),
    warnings: reports.flatMap(({ warnings, missing }) => (nobodyCan && missing ? [missing, ...warnings] : warnings)),
  };
}

/** Does this leave the choice to the agent, as `codex/default` does? */
export function isAgentsChoice(model: string): boolean {
  return plainModelId(model) === "default";
}

/** A model's id the way its provider writes it. */
export function plainModelId(model: string): string {
  return model.slice(providerOf(model).modelPrefix.length);
}
