// ---------------------------------------------------------------------------
// Per-thread model choice — start a thread on a chosen model.
//
// Two entry points share this module: `/thread prompt: model:` and a leading
// `[model]` prefix on a top-level message that opens a thread. Both resolve a
// user token into a choice, then write it onto the *thread's* settings before
// its session starts:
//
//   local      → settings.localModel = true        (see shared/local-model.ts)
//   <server>   → settings.localModel = "<server>"  (a name from `modelServers`)
//   <model id> → settings.threadModel = <id>, localModel = false
//   auto       → neither pinned; localModel = false (router decides)
//
// A pinned `threadModel` is passed as `modelOverride` on every new child of the
// thread, so an idle reap or a restart comes back on the same model, and it
// outranks the bot-wide `/model` pin and `SDK_ANTHROPIC_MODEL` — it is the most
// specific explicit choice there is. The router stands down for pinned threads.
//
// No db, no network. Catalog ids are passed in.
// ---------------------------------------------------------------------------

import { plainModelId, PROVIDERS } from "../providers/registry.js";
import { pickByFamily, resolveModelFor } from "./models.js";
import {
  LOCAL_MODEL_SETTING,
  getModelServer,
  modelServerNames,
  resolveLocalModelFlag,
  serverProblem,
  serverSetting,
} from "./local-model.js";

export const THREAD_MODEL_SETTING = "threadModel";

const FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"];

export type ThreadModelChoice =
  | { kind: "server"; name: string }
  | { kind: "auto" }
  | { kind: "model"; id: string };

function short(id: string): string {
  return plainModelId(id).replace(/^(?:bedrock|anthropic)[-.]claude-/, "").replace(/^claude-/, "").toLowerCase();
}

/**
 * Turn a user token (`local`, a server's name, `auto`, `codex`, `codex/<model>`, `opus`,
 * `opus-5-5`, an exact catalog id) into a choice. Undefined when it names nothing we know —
 * callers must then leave the text alone (a `[urgent]` prefix is just text).
 */
export function resolveThreadModelChoice(
  token: string,
  ids: readonly string[],
): ThreadModelChoice | undefined {
  const t = token.trim().toLowerCase();
  if (!t) return undefined;
  // Also a server that cannot be used right now. Taken for plain text, its name would
  // send the message to the cloud.
  if (modelServerNames().includes(t)) return { kind: "server", name: t };
  if (t === "auto" || t === "router") return { kind: "auto" };

  // "claude", "codex": that agent, on the model it would pick itself.
  const provider = PROVIDERS.find(({ id, modelPrefix }) => t === id || t === modelPrefix);
  if (provider) return provider.isReady() ? { kind: "model", id: resolveModelFor(provider) } : undefined;

  const exact = ids.find((id) => id.toLowerCase() === t);
  if (exact) return { kind: "model", id: exact };

  // "codex/…" says who answers, also while that agent's list is missing or leaves the model out.
  const owner = PROVIDERS.find(({ modelPrefix }) => modelPrefix && t.startsWith(modelPrefix));
  if (owner?.isReady()) {
    return { kind: "model", id: owner.modelPrefix + token.trim().slice(owner.modelPrefix.length) };
  }

  const byShort = ids.find((id) => short(id) === t);
  if (byShort) return { kind: "model", id: byShort };

  if (FAMILIES.includes(t)) {
    const newest = pickByFamily(t, ids);
    if (newest) return { kind: "model", id: newest };
  }

  // A version-less or partial short name, e.g. "opus-5" or "sonnet-5": newest
  // of the matching ids.
  const partial = ids.filter((id) => short(id).startsWith(t));
  if (partial.length > 0) {
    const fam = FAMILIES.find((f) => t.startsWith(f));
    return { kind: "model", id: (fam && pickByFamily(fam, partial)) || partial[0] };
  }
  return undefined;
}

/**
 * What to tell someone whose `[codex]` or `[codex/…]` names an agent that is not
 * set up. Undefined for every other token.
 */
export function notSetUpNote(token: string): string | undefined {
  const t = token.toLowerCase();
  const provider = PROVIDERS.find(({ id, modelPrefix }) => t === id || (modelPrefix && t.startsWith(modelPrefix)));
  if (!provider || provider.isReady()) return undefined;
  const setup = provider.setupCommand ? ` To set it up, run \`${provider.setupCommand}\` on the bot's machine.` : "";
  return `⚠️ ${provider.label} is not set up on this bot, so I did not pass this message on.${setup} Without \`[${token}]\` the default agent answers.`;
}

/**
 * A leading `[token]` on a message. Returns the token and the remaining text,
 * or undefined when the message does not start with a bracketed token. A mention
 * may come first, because a role or @everyone can call the bot too.
 */
export function parseModelPrefix(text: string): { token: string; rest: string } | undefined {
  const m = /^(?:\s|<@&\d+>|@everyone|@here)*\[([A-Za-z0-9._:/-]{2,80})\]\s*/.exec(text);
  if (!m) return undefined;
  return { token: m[1], rest: text.slice(m[0].length) };
}

/** A leading `[token]` that names a model server, usable or not. */
export function parseServerPrefix(text: string): { server: string; rest: string } | undefined {
  const prefix = parseModelPrefix(text);
  const server = prefix?.token.toLowerCase() ?? "";
  return prefix && modelServerNames().includes(server) ? { server, rest: prefix.rest.trim() } : undefined;
}

/** Settings with the choice applied. Never mutates the input. */
export function applyThreadModelChoice(
  settings: Record<string, unknown> | undefined,
  choice: ThreadModelChoice,
): Record<string, unknown> {
  const next = { ...(settings ?? {}) };
  if (choice.kind === "server") {
    next[LOCAL_MODEL_SETTING] = serverSetting(choice.name);
    delete next[THREAD_MODEL_SETTING];
  } else if (choice.kind === "model") {
    next[THREAD_MODEL_SETTING] = choice.id;
    next[LOCAL_MODEL_SETTING] = false;
  } else {
    delete next[THREAD_MODEL_SETTING];
    next[LOCAL_MODEL_SETTING] = false;
  }
  return next;
}

/** The pinned model for a thread: its own row first, then the parent. */
export function resolveThreadModel(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): string | undefined {
  for (const s of [own, parent]) {
    const v = s?.[THREAD_MODEL_SETTING];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/** What a new child of the thread starts on: its pin, unless the thread is on a model server. */
export function pinnedModel(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): string | undefined {
  return resolveLocalModelFlag(own, parent) ? undefined : resolveThreadModel(own, parent);
}

/** Human label for a choice, for confirmations. */
export function describeThreadModelChoice(choice: ThreadModelChoice): string {
  if (choice.kind === "server") {
    return `${serverProblem(choice.name) ? "⚠️" : getModelServer(choice.name).emoji} ${choice.name}`;
  }
  if (choice.kind === "auto") return "🧭 auto";
  return `📌 \`${short(choice.id)}\``;
}
