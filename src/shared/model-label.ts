// How a model is named in Discord: `opus-5-5 · Claude`, or `opus-5-5 · Claude (proxy)`.
//
// Models of every agent and server are in one list, so the name says who answers. A
// dot, because model ids are full of hyphens. The label is for people only: what is
// stored, and what a command takes, is the id.

import { isAgentsChoice, plainModelId, providerOf } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";
import { serverTitle } from "./local-model.js";
import { shortModelName } from "./model-router.js";

const SEPARATOR = " · ";
/** Stands for `codex/default`: the agent picks the model itself. */
export const OWN_CHOICE = "own choice";

/** Who answers, and what the conversation goes through on its way there. */
export function providerLabel(provider: AgentProvider): string {
  const via = provider.via?.();
  return via ? `${provider.label} (${via})` : provider.label;
}

/** `name`: how to show the model, when not by its short name. */
export function modelLabel(id: string, name = isAgentsChoice(id) ? OWN_CHOICE : shortModelName(id)): string {
  return `${name}${SEPARATOR}${providerLabel(providerOf(id))}`;
}

/** The same for the model of a model server. */
export function serverLabel({ name, model }: { name: string; model: string }): string {
  return `${model}${SEPARATOR}${serverTitle(name)}`;
}

/**
 * What somebody typed: a name, and who answers if it was a whole line of the list. Of
 * the lines for `default` and `auto` only that word counts, the rest explains it.
 */
export function readLabel(typed: string): { name: string; who?: string } {
  const line = typed.replace(/^●\s*/, "");
  const word = /^(?:default|auto)(?= — )/i.exec(line)?.[0];
  if (word) return { name: word };
  const [name, who] = line.split(SEPARATOR);
  // What follows in brackets is no name: a server's description, or that there is a proxy.
  return { name: name.trim(), ...(who === undefined ? {} : { who: who.replace(/\s*\(.*$/, "").trim().toLowerCase() }) };
}
