// How a model is named in Discord: `opus-5-5 · Claude`.
//
// Models of every agent and server are in one list, so the name says who answers. A
// dot, because model ids are full of hyphens. The label is for people only: what is
// stored, and what a command takes, is the id.

import { isAgentsChoice, plainModelId, providerOf } from "../providers/registry.js";
import { shortModelName } from "./model-router.js";

const SEPARATOR = " · ";
/** Stands for `codex/default`: the agent picks the model itself. */
export const OWN_CHOICE = "own choice";

export function modelLabel(id: string): string {
  const { label } = providerOf(id);
  return `${isAgentsChoice(id) ? OWN_CHOICE : shortModelName(id)}${SEPARATOR}${label}`;
}

/** The same for the model of a model server. */
export function serverLabel({ name, model }: { name: string; model: string }): string {
  return `${model}${SEPARATOR}${name}`;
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
  // A server's line can end with its description, in brackets.
  return { name: name.trim(), ...(who === undefined ? {} : { who: who.replace(/\s*\(.*$/, "").trim().toLowerCase() }) };
}
