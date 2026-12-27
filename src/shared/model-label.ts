// How a model is named in Discord: `opus-5-5 · Claude`.
//
// Models of every agent and server are in one list, so the name says who answers. A
// dot, because model ids are full of hyphens. The label is for people only: what is
// stored, and what a command takes, is the id.

import { isAgentsChoice, plainModelId, providerOf } from "../providers/registry.js";
import { shortModelName } from "./model-router.js";

const SEPARATOR = " · ";

export function modelLabel(id: string): string {
  const { label } = providerOf(id);
  return `${isAgentsChoice(id) ? "own choice" : shortModelName(id)}${SEPARATOR}${label}`;
}

/** The same for the model of a model server. */
export function serverLabel({ name, model }: { name: string; model: string }): string {
  return `${model}${SEPARATOR}${name}`;
}

/** What somebody typed, without the agent's name if they typed the whole label. */
export function withoutLabel(typed: string): string {
  return typed.replace(/^●\s*/, "").split(SEPARATOR)[0].trim();
}
