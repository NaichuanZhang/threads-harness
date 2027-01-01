// ---------------------------------------------------------------------------
// The one list of models, for every command that takes one
//
// `/model set`, `/thread` and `/cron` offer the models of every agent, and those of
// the model servers, side by side. The label says who answers (model-label.ts), the
// value is the id. Somebody who types instead of picking can use either, or a short
// name.
//
// Autocomplete must answer within 3 seconds and cannot be deferred, so it only uses
// what is cached. The lists are fetched in the background for the next keystroke.
// ---------------------------------------------------------------------------

import { getRouterModels, isAutoMode, isModelRouterEnabled, shortModelName } from "../shared/model-router.js";
import { PROVIDERS, plainModelId, providerOf } from "../providers/registry.js";
import type { AgentProvider } from "../providers/types.js";
import {
  isUnlisted,
  listListedServers,
  listModelServers,
  namesServer,
  serverNamed,
  serverNotModelNote,
  serverOf,
  serverOnLine,
  serverProblem,
} from "../shared/local-model.js";
import { modelLabel, OWN_CHOICE, readLabel, serverLabel } from "../shared/model-label.js";
import {
  AUTOCOMPLETE_LIMIT,
  cleanModelName,
  getSelectedModel,
  isModelOffered,
  knownModelIds,
  listModels,
  rankModelIds,
  selectableModelIds,
  warmModelCache,
} from "../shared/models.js";
import { askAboutUnlisted, warmServerLists } from "../shared/server-list-refresh.js";
import { resolveThreadModelChoice, setUpNote, type ThreadModelChoice } from "../shared/thread-model.js";
import { resolveStartModel, startLabel } from "./model-show.js";

export interface Choice {
  name: string;
  value: string;
}

/** What Discord takes, for the name and for the value. */
const MAX_LENGTH = 100;
const MARK = "● ";

const words = (text: string) => text.toLowerCase().split(/[\s·●—]+/).filter(Boolean);

/** Does the text have every word of the query? */
function matches(text: string, query: string): boolean {
  const lower = text.toLowerCase();
  return words(query).every((word) => lower.includes(word));
}

const entry = (name: string, value: string, isActive = false): Choice => ({
  name: `${isActive ? MARK : ""}${name}`.slice(0, MAX_LENGTH),
  value,
});

/** Every id with its label. Two that would look the same show their whole id. */
function labelled(ids: readonly string[]): Map<string, string> {
  const labels = ids.map((id) => modelLabel(id));
  return new Map(
    ids.map((id, index) => {
      const isUnique = labels.indexOf(labels[index]) === labels.lastIndexOf(labels[index]);
      return [id, isUnique ? labels[index] : modelLabel(id, plainModelId(id))];
    }),
  );
}

/** A part of every group, in proportion only when there is room: no agent's models push out another's. */
function share<T>(groups: readonly T[][], limit: number): T[] {
  const each = Math.floor(limit / Math.max(1, groups.length));
  let left = limit - groups.reduce((sum, group) => sum + Math.min(group.length, each), 0);
  return groups.flatMap((group) => {
    const extra = Math.min(Math.max(0, group.length - each), left);
    left -= extra;
    return group.slice(0, each + extra);
  });
}

/** A model with who has it: an agent, or a model server. */
type Offered = Choice & { owner: string };

function agentModels(query: string): Offered[] {
  const ids = knownModelIds();
  warmModelCache();
  const labels = labelled(ids);
  return ids
    .map((id) => ({ name: labels.get(id) ?? id, value: id, owner: providerOf(id).id }))
    .filter(({ name, value }) => matches(`${value} ${name}`, query));
}

/** What the servers list themselves. The config's own are `serverChoices`. */
function listedModels(query: string): Offered[] {
  warmServerLists();
  return listListedServers()
    .filter(({ name, description }) => matches(`${name} ${description}`, query))
    .map((server) => ({ name: serverLabel(server), value: server.name, owner: `${serverOf(server.name)}/` }));
}

function modelChoices(offered: readonly Offered[], limit: number, active?: string): Choice[] {
  const found = offered.filter(({ value }) => value.length <= MAX_LENGTH);
  const first = found.filter(({ value }) => value === active);
  const rest = found.filter(({ value }) => value !== active);
  const groups = [...new Set(rest.map(({ owner }) => owner))].map((owner) => rest.filter((each) => each.owner === owner));
  return [...first, ...share(groups, limit - first.length)].map(({ name, value }) => entry(name, value, value === active));
}

/** The servers that can be used now. */
function serverChoices(query: string, active?: string): Choice[] {
  return listModelServers()
    .filter(({ name, model, description }) => matches(`${name} ${model} ${description}`, query))
    .map((server) => {
      const about = server.description ? ` (${server.description})` : "";
      return entry(`${serverLabel(server)}${about}`, server.name, server.name === active);
    });
}

const routerWords = () => {
  const { coding, common } = getRouterModels();
  return `the router picks ${shortModelName(coding)} or ${shortModelName(common)}`;
};

/** For one thread or DM, or for a channel and its new threads. */
export function choicesHere(query: string, channelId: string, parentId?: string | null): Choice[] {
  const now = resolveStartModel(channelId, parentId);
  const usual = resolveStartModel(parentId ?? "");
  const special = [
    ...(isAutoMode() ? [entry(`auto — ${routerWords()}`, "auto", !now.model)] : []),
    entry(`default — ${parentId ? "as new threads in this channel" : "the bot-wide model"}: ${startLabel(usual)}`, "default"),
  ].filter(({ name }) => matches(name, query));
  const servers = serverChoices(query, now.server);
  const lead = [...special, ...servers].slice(0, AUTOCOMPLETE_LIMIT);
  const offered = [...agentModels(query), ...listedModels(query)];
  return [...lead, ...modelChoices(offered, AUTOCOMPLETE_LIMIT - lead.length, now.server ?? now.model)];
}

/** For everything without a model of its own. The mark is on what is set, not on what that comes down to. */
export function choicesEverywhere(query: string): Choice[] {
  const isAuto = isAutoMode();
  const pinned = getSelectedModel();
  const lead = [
    entry(`auto — ${routerWords()}, per thread`, "auto", isAuto),
    entry("default — nothing pinned, router off", "default", !isAuto && !pinned),
  ].filter(({ name }) => matches(name, query));
  return [...lead, ...modelChoices(agentModels(query), AUTOCOMPLETE_LIMIT - lead.length, pinned)];
}

export function choicesForThread(query: string): Choice[] {
  const auto = entry(`auto — ${isModelRouterEnabled() ? "the router picks one" : "the bot's current model"}`, "auto");
  const lead = [...[auto].filter(({ name }) => matches(name, query)), ...serverChoices(query)].slice(0, AUTOCOMPLETE_LIMIT);
  return [...lead, ...modelChoices([...agentModels(query), ...listedModels(query)], AUTOCOMPLETE_LIMIT - lead.length)];
}

/** A scheduled job without a model follows the bot, and is never routed. So there is no `auto`. */
export function choicesForJob(query: string): Choice[] {
  return modelChoices(agentModels(query), AUTOCOMPLETE_LIMIT, getSelectedModel());
}

// ---------------------------------------------------------------------------
// What somebody picked or typed
// ---------------------------------------------------------------------------

/** Words for "no model of its own". */
const DEFAULT_WORDS = new Set(["default", "inherit", "global", "none", "clear", "reset"]);

type Typed = { name: string; provider?: AgentProvider } | { nobody: string };

/**
 * A whole label also says who answers, and that counts: two of them can have the same
 * model, and the other one must not get the conversation. A server goes by its own name.
 */
function readTyped(typed: string): Typed {
  const { name, who } = readLabel(cleanModelName(typed));
  if (who === undefined) return { name };
  if (namesServer(who)) return { name: serverOnLine(who, name) };
  const provider = PROVIDERS.find(({ label }) => label.toLowerCase() === who);
  if (!provider) return { nobody: who };
  const isOwnChoice = provider.modelPrefix !== "" && name.toLowerCase() === OWN_CHOICE;
  return { name: isOwnChoice ? `${provider.modelPrefix}default` : name, provider };
}

const idsOf = (ids: readonly string[], provider?: AgentProvider) =>
  provider ? ids.filter((id) => providerOf(id) === provider) : ids;

/** For a thread. Undefined when it names nothing we know. Sync. */
export function choiceNamed(typed: string): ThreadModelChoice | undefined {
  const read = readTyped(typed);
  if ("nobody" in read) return undefined;
  const { name, provider } = read;
  if (DEFAULT_WORDS.has(name.toLowerCase())) return { kind: "default" };
  const choice = resolveThreadModelChoice(name, idsOf(knownModelIds(), provider));
  // The name can be another agent's: `codex · Claude`.
  return provider && choice?.kind === "model" && providerOf(choice.id) !== provider ? undefined : choice;
}

export type ModelOption = { ok: true; model?: string; warning?: string } | { ok: false; error: string };

/**
 * A model of the bot's own connections, checked against the lists. No model: a word
 * for "none of its own". Waits for the lists, so the interaction has to be deferred.
 */
export async function validateModelOption(typed: string): Promise<ModelOption> {
  const read = readTyped(typed);
  if ("nobody" in read) return { ok: false, error: `❌ \`${read.nobody}\` is no agent or model server of this bot.` };
  const { name, provider } = read;
  if (!name || name.toLowerCase() === "auto" || DEFAULT_WORDS.has(name.toLowerCase())) return { ok: true };
  const id = provider && providerOf(name) !== provider ? provider.modelPrefix + name : name;
  const note = serverNotModelNote(name) ?? setUpNote(id);
  if (note) return { ok: false, error: `❌ ${note}` };

  const offered = (list: { models: { id: string }[] }) =>
    isModelOffered(id, idsOf(list.models.map((model) => model.id), provider));
  let list = await listModels();
  // A model added since the last fetch is not in the cached list yet.
  if (!offered(list) && list.source === "cache") list = await listModels({ force: true });
  if (offered(list)) return { ok: true, model: id };

  const ids = idsOf(selectableModelIds(list), provider);
  // A short name, as the labels have it.
  const short = ids.filter((each) => shortModelName(each).toLowerCase() === name.toLowerCase());
  if (short.length > 0) return { ok: true, model: short[0] };

  // Not a reason to block a model that may well be there, but worth saying.
  if (list.source === "fallback" && (!provider || providerOf(id) === provider)) {
    return { ok: true, model: id, warning: NOT_VERIFIED };
  }
  const suggestions = rankModelIds(ids, name).slice(0, 8);
  const hint = suggestions.length
    ? `\n\nClosest matches:\n${suggestions.map((each) => `• \`${each}\``).join("\n")}`
    : "\n\nStart typing in the option to see what is available.";
  return { ok: false, error: `❌ \`${name}\` is not a model this bot can use.${hint}` };
}

export type ReadChoice = { choice: ThreadModelChoice; warning?: string } | { error: string };

const NOT_VERIFIED = "the model list could not be read, so this is not verified";

async function readServer(typed: string): Promise<ReadChoice> {
  await askAboutUnlisted(typed);
  const name = serverNamed(typed) ?? typed;
  const problem = serverProblem(name);
  if (problem) return { error: `⚠️ ${problem}` };
  return { choice: { kind: "server", name }, ...(isUnlisted(name) ? { warning: NOT_VERIFIED } : {}) };
}

/** The same as `choiceNamed`, but it asks the agents for a name that is not known yet, and says what is wrong with it. */
export async function readChoice(typed: string): Promise<ReadChoice> {
  const known = choiceNamed(typed);
  if (known?.kind === "server") return readServer(known.name);
  if (known && known.kind !== "model") return { choice: known };
  const checked = await validateModelOption(known?.id ?? typed);
  if (!checked.ok) return { error: checked.error };
  if (!checked.model) return { error: "❌ Say which model." };
  return { choice: { kind: "model", id: checked.model }, ...(checked.warning ? { warning: checked.warning } : {}) };
}
